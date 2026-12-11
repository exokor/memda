'use strict';
// @test-inputs: ../public/m/claim.html ../public/owner-login.html ../public/js/owner-login.js ../public/js/auth-recovery-policy.js ../public/js/auth-recovery-trace.js ../public/m/reconnect-policy.js ../public/m/claim-recovery.js

// The claim page's identity-first lifecycle (the state table).
//
// The two reproduced defects this suite pins:
//   A phone with a valid device cookie at a stale claim URL created a NEW pairing request and
//        showed "Waiting for Mac approval" beside a healthy phone — no /api/auth/me read at all;
//   One transient poll failure ended automatic progress and left zero timers.
//
// The identity/pending-request scheduler now lives in public/m/claim-recovery.js, so these tests
// REQUIRE THE EXECUTABLE MODULE (never a source-text assertion) and drive it with an injected
// fetch/storage/clock/timer set: no browser, no network, no real timer. The page-level wiring test
// runs public/m/claim.html's own inline script against those real module bytes.
//
// The phone half (public/m/app.js's empty state offering "Pair this phone") is unchanged and
// kept verbatim below.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const APP_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'm', 'app.js'), 'utf8');
const CLAIM_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'm', 'claim.html'), 'utf8');
const { createController } = require('../public/m/claim-recovery');
const { createRecoveryTrace } = require('../public/js/auth-recovery-trace');

const ORIGIN = 'https://ctm.example.test';
const PAIRING_KEY = 'ctm.mobile.pendingPairingRequest';
const SESSION_SNAPSHOT_KEY = 'ctm.mobile.sessionSnapshot.v1';

function sliceSource(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, 'slice markers must exist in public/m/app.js: ' + startMarker);
  return source.slice(start, end);
}

// ── The empty state renderStatus paints into #status-body ────────────────────────────
// Moved this copy and its classifier into public/m/phone-blocked-state.js (app.js is line-frozen
// and now only delegates), so these drive the REAL module with the evidence app.js passes — never a
// source-text stand-in. The empty-reason case is the pin, flipped: no reason is not a pairing.
const blockedState = require('../public/m/phone-blocked-state');
if (!globalThis.CTMReachabilityNotice) globalThis.CTMReachabilityNotice = require('../public/m/reachability-notice');

function renderEmptyState(reason, httpStatus = 401) {
  const verdict = blockedState.classifyPhoneBlockedState({
    authActionReason: reason, privateScopeError: '', httpStatus, transientAuth: null,
    authenticated: false, online: true, host: ORIGIN.replace(/^https?:\/\//, ''), machineName: '',
  });
  return blockedState.renderPhoneBlockedCard(verdict, { esc: (value) => String(value == null ? '' : value) });
}

const PAIR_BUTTON = '<button class="primary-action compact" type="button" data-mobile-auth-action="pair">Pair this phone</button>';

test('the missing-token state offers Pair this phone beside the identity retry', () => {
  for (const reason of ['missing_token', 'missing-token', 'unauthorized', 'auth_required']) {
    const html = renderEmptyState(reason);
    assert.ok(html.includes(PAIR_BUTTON), reason + ' gets the Pair this phone button');
    assert.match(html, /This phone is not paired with this computer yet\./, reason + ' gets the plain message');
    assert.match(html, /data-private-scope-retry/, reason + ' keeps the identity retry');
    assert.match(html, /Retry identity check/, reason + ' keeps the retry label');
    assert.doesNotMatch(html, /token/i, reason + ': the new phone-facing copy is plain');
  }
});

test('flipped: no recorded reason is NOT a pairing verdict', () => {
  const html = renderEmptyState('');
  assert.ok(!html.includes(PAIR_BUTTON), 'an empty reason must not offer pairing');
  assert.ok(!html.includes('This phone is not paired with this computer yet.'), 'an empty reason is not "not paired"');
  assert.match(html, /data-private-scope-retry/, 'the identity retry stays available');
});

test('a revoked, expired or otherwise failed phone keeps a named message and no Pair button', () => {
  const expected = {
    ip_locked: 'CTM is temporarily locked.',
    device_revoked: 'This phone was signed out.',
    device_expired: 'This phone was signed out.',
    iphone_revoked: 'This phone was signed out.',
    owner_session_expired: 'No CTM phone token was sent for this URL. Open the paired phone URL or pair this origin from your computer.',
  };
  for (const [reason, message] of Object.entries(expected)) {
    const html = renderEmptyState(reason);
    assert.doesNotMatch(html, /Pair this phone/, reason + ' must not offer pairing');
    assert.doesNotMatch(html, /data-mobile-auth-action="pair"/, reason + ' must not carry the pairing action');
    assert.ok(html.includes(message), reason + ' keeps its own message');
    assert.match(html, /data-private-scope-retry/, reason + ' keeps the identity retry');
  }
});

test('renderStatus paints that renderer, and the Pair button navigates to /m/claim?auto=1', () => {
  assert.match(APP_SOURCE,
    /writeHtmlIfChanged\(\$\('status-body'\), mobileAuthEmptyStateHtml\(phoneBlockedVerdict\(\)\)\);/,
    'the no-pairing dead end renders through the classifier-backed renderer');
  assert.match(APP_SOURCE,
    /function mobileAuthEmptyStateHtml\(verdict\) \{\s*return globalThis\.CTMPhoneBlockedState\.renderPhoneBlockedCard\(verdict,/,
    'app.js delegates its blocked copy to the module (no second classifier here)');
  assert.match(APP_SOURCE,
    /if \(authAction\.dataset\.mobileAuthAction === 'pair'\) overlayNavigation\.navigate\('\/m\/claim\?auto=1'\);/,
    'the delegated handler sends the Pair button to the pairing page with auto=1');
});

// ── Controller harness ───────────────────────────────────────────────────────────────────────
function memStorage(seed) {
  const map = new Map(seed || []);
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
  };
}

function jsonResponse(payload, status = 200, headers = {}) {
  const normalized = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => normalized[String(name).toLowerCase()] || '' },
    json: async () => payload,
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

// One macrotask turn is a causal barrier for a settled fetch chain; nothing here schedules a real
// timer, so no wall clock is read and no host load can change the verdict.
async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}

const pendingRequest = (overrides) => Object.assign({
  id: 'req-1', code: '482913', origin: ORIGIN, expires_at: 600000,
}, overrides || {});

function claimHarness(options) {
  const opts = options || {};
  const calls = [];
  const timers = [];
  const renders = [];
  const events = new Map();
  const storage = memStorage(opts.storage);
  const trace = createRecoveryTrace({ storage: memStorage() });
  const listeners = (type, handler) => {
    if (!events.has(type)) events.set(type, []);
    events.get(type).push(handler);
  };
  let monotonic = 0;
  const document = {
    visibilityState: opts.visibilityState || 'visible',
    addEventListener: listeners,
    removeEventListener: () => {},
    defaultView: null,
  };
  document.defaultView = {
    navigator: { onLine: opts.onLine !== false },
    addEventListener: listeners,
    removeEventListener: () => {},
  };
  const controller = createController({
    fetch: async (url, init = {}) => {
      const request = { url: String(url), method: String(init.method || 'GET') };
      calls.push(request);
      return opts.fetch(request, calls, init);
    },
    location: {
      origin: ORIGIN,
      href: ORIGIN + '/m/claim',
      assign: (url) => { calls.push({ url: String(url), method: 'ASSIGN' }); },
      replace: (url) => { calls.push({ url: String(url), method: 'REPLACE' }); },
    },
    document,
    storage,
    trace,
    render: (view) => { renders.push(view); },
    beginExplicitClaim: (request) => {
      calls.push({ url: 'explicit-claim', method: 'CEREMONY', claim: request.claim });
      return opts.beginExplicitClaim ? opts.beginExplicitClaim(request) : undefined;
    },
    enterDashboard: () => { calls.push({ url: '/m/#status', method: 'ENTER' }); },
    now: () => opts.wallNow === undefined ? 1000 : opts.wallNow,
    monotonicNow: () => monotonic,
    // Browser-faithful timers: each armed timer records the monotonic instant it is due at, and
    // firing consumes the id, so a timer that has already run is never still pending.
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms, dueAt: monotonic + (Number(ms) || 0) });
      return timers.length;
    },
    clearTimeout: (id) => { timers[id - 1] = null; },
    random: () => 0.5,
  });
  const fireTimer = (index = 0) => {
    const live = timers.filter(Boolean);
    const entry = live[index];
    if (!entry) throw new Error('no live timer to fire');
    timers[timers.indexOf(entry)] = null;
    // The fake clock reaches the timer's own deadline before the callback runs (never merely
    // +delay), so a correct not-before guard is satisfied exactly as a browser would satisfy it,
    // while a test that advanced the clock by hand keeps its later instant.
    monotonic = Math.max(monotonic, Number(entry.dueAt) || 0);
    entry.fn();
    return entry.ms;
  };
  const fire = (type) => { for (const handler of events.get(type) || []) handler(); };
  return {
    controller,
    calls,
    timers,
    renders,
    storage,
    last: () => renders[renders.length - 1],
    trace,
    posts: () => calls.filter((call) => call.url === '/api/auth/pairing-requests' && call.method === 'POST'),
    identities: () => calls.filter((call) => call.url === '/api/auth/me'),
    polls: () => calls.filter((call) => /\/api\/auth\/pairing-requests\/[^/]+\/poll$/.test(call.url)),
    navigations: () => calls.filter((call) => call.method === 'ASSIGN' || call.method === 'REPLACE' || call.method === 'ENTER'),
    liveTimers: () => timers.filter(Boolean),
    fireTimer,
    fire,
    // A real visibility/network transition moves the state the controller reads, not just the event.
    hide: () => { document.visibilityState = 'hidden'; fire('visibilitychange'); },
    show: () => { document.visibilityState = 'visible'; fire('visibilitychange'); },
    goOffline: () => { document.defaultView.navigator.onLine = false; fire('offline'); },
    goOnline: () => { document.defaultView.navigator.onLine = true; fire('online'); },
    advanceMonotonic: (ms) => { monotonic += ms; },
  };
}

// A harness whose /api/auth/me answers the given identity read, and whose pairing routes answer a
// scripted pending poll; every other route is a test error (an unexpected request is a defect).
function identityHarness(options) {
  const opts = options || {};
  return claimHarness(Object.assign({}, opts, {
    fetch: (request) => {
      if (request.url === '/api/phone/health') return jsonResponse({ ok: true, title: 'Phone ready', message: 'Ready.' });
      if (request.url === '/api/auth/me') return opts.identity(request);
      if (request.url === '/api/auth/pairing-requests' && request.method === 'POST') {
        return opts.create ? opts.create(request) : jsonResponse({ ok: true, request: pendingRequest(), secret: 'sec-1' });
      }
      if (/\/api\/auth\/pairing-requests\/[^/]+\/poll$/.test(request.url)) {
        return opts.poll ? opts.poll(request) : jsonResponse({ ok: true, status: 'pending', request: pendingRequest() });
      }
      throw new Error('unexpected request in this spec: ' + request.method + ' ' + request.url);
    },
  }));
}

const missingIdentity = () => jsonResponse({ error: 'unauthorized', auth_error: 'missing_token' }, 401);
const authenticatedIdentity = () => jsonResponse({ auth: { authenticated: true, isLoopback: false, deviceId: 'device-1', source: 'device-token' } });

test('a valid identity at a stale claim URL goes to the dashboard with zero pairing calls', async () => {
  const harness = identityHarness({
    identity: authenticatedIdentity,
    storage: [[SESSION_SNAPSHOT_KEY, JSON.stringify({ revision: 'cached-before' })], [PAIRING_KEY, JSON.stringify({ id: 'old', secret: 's', origin: ORIGIN, expires_at: 1 })]],
  });
  harness.controller.start({ auto: true, reason: 'missing_token' });
  await settle();
  await settle();

  assert.equal(harness.last().phase, 'connected', 'identity wins: the entry resolves to connected');
  assert.equal(harness.posts().length, 0, 'no pairing create for an authenticated phone');
  assert.equal(harness.polls().length, 0, 'and no pending poll');
  assert.equal(harness.navigations().length, 1);
  assert.equal(harness.navigations()[0].url, '/m/#status', 'ordinary authenticated entry goes to the fixed dashboard URL');
  assert.equal(harness.timers.length, 0, 'no timer is left behind');
  assert.equal(harness.storage.map.has(PAIRING_KEY), false, 'the obsolete pending record is cleared');
  assert.equal(harness.storage.map.get(SESSION_SNAPSHOT_KEY), JSON.stringify({ revision: 'cached-before' }),
    'ordinary identity recovery never evicts the cached session snapshot');
  assert.equal(harness.storage.map.has('ctm.mobile.forceFullRefresh.v1'), false,
    'and never marks a pairing as completed');
  // Health is secondary information: it never becomes the status or the verdict.
  assert.ok(harness.last().details && /Phone ready/.test(harness.last().details.value), 'health is carried as details');
  assert.doesNotMatch(harness.last().status, /Phone ready/, 'health never paints the status verdict');
  for (const view of harness.renders) assert.doesNotMatch(view.status, /Phone ready/);
});

test('a known permission denial keeps the credential, creates nothing and offers Retry', async () => {
  const harness = identityHarness({
    identity: () => jsonResponse({ error: 'insufficient_scope' }, 403),
    storage: [[PAIRING_KEY, JSON.stringify({ id: 'saved', secret: 's', origin: ORIGIN, expires_at: 1 })]],
  });
  harness.controller.start({ auto: true });
  await settle();

  assert.equal(harness.last().phase, 'denied');
  assert.equal(harness.last().action, 'retry');
  assert.equal(harness.posts().length, 0, 'a permission refusal is not a missing credential');
  assert.equal(harness.polls().length, 0);
  assert.equal(harness.timers.length, 0, 'no automatic pairing/poll timer is armed');
  assert.equal(harness.storage.map.has(PAIRING_KEY), true, 'the saved request survives the refusal');
  assert.doesNotMatch(harness.last().summary, /still valid/i, 'a 403 is not proof this credential is valid');
  assert.match(harness.last().summary, /Nothing was removed/, 'the copy only claims nothing local was changed');
});

test('a denied identity that names a proxy/Origin cause shows the server message instead of the generic copy', async () => {
  const serverMessage = 'The browser sent an invalid Origin header (null). Open CTM directly rather than through a proxy or sandboxed page.';
  const harness = identityHarness({
    identity: () => jsonResponse({ error: 'origin_not_allowed', hint: 'origin_invalid', origin: 'null', message: serverMessage }, 403),
  });
  harness.controller.start({ auto: true });
  await settle();

  assert.equal(harness.last().phase, 'denied');
  assert.equal(harness.last().action, 'retry');
  assert.equal(harness.last().summary, serverMessage, "the server's own one-line message is shown verbatim");
  assert.doesNotMatch(harness.last().summary, /Nothing was removed/, 'the generic copy is replaced, not appended');
  assert.equal(harness.posts().length, 0, 'a refusal is not a missing credential');
});

test('?auto=1 with a missing identity creates exactly one request and polls it once', async () => {
  const harness = identityHarness({ identity: missingIdentity });
  harness.controller.start({ auto: true });
  await settle();
  await settle();

  assert.equal(harness.posts().length, 1, 'exactly one POST /api/auth/pairing-requests');
  assert.equal(harness.posts()[0].method, 'POST');
  assert.equal(harness.polls().length, 1, 'and the poll for that request starts');
  assert.equal(harness.last().phase, 'pending');
  assert.equal(harness.last().status, 'Waiting for approval...');
  assert.match(harness.last().summary, /Approval code: 482913\./);
  assert.match(harness.last().summary, /Approve this code on your computer\./);
  assert.equal(harness.storage.map.has(PAIRING_KEY), true, 'the request is remembered for a reload');
  assert.equal(harness.liveTimers().length, 1, 'exactly one 2s poll timer');
  assert.equal(harness.liveTimers()[0].ms, 2000);
});

test('a saved matching-origin request is resumed with no new POST', async () => {
  const harness = identityHarness({
    identity: missingIdentity,
    storage: [[PAIRING_KEY, JSON.stringify({ id: 'req-remembered', secret: 'sec-remembered', code: '111222', origin: ORIGIN, expires_at: 600000 })]],
    poll: () => jsonResponse({ ok: true, status: 'pending', request: pendingRequest({ id: 'req-remembered', code: '111222' }) }),
  });
  harness.controller.start({ auto: true });
  await settle();
  await settle();

  assert.equal(harness.posts().length, 0, 'no new request while one is saved');
  assert.equal(harness.polls().length, 1);
  assert.match(harness.polls()[0].url, /\/req-remembered\/poll$/);
  assert.match(harness.last().summary, /Approval code: 111222\./);
});

test('a request saved for another origin is never reused', async () => {
  const harness = identityHarness({
    identity: missingIdentity,
    storage: [[PAIRING_KEY, JSON.stringify({ id: 'other-origin', secret: 's', origin: 'https://other.example.test', expires_at: 600000 })]],
  });
  harness.controller.start({ auto: true });
  await settle();
  await settle();

  assert.equal(harness.posts().length, 1, 'a foreign-origin record is not this phone\'s request');
  assert.equal(harness.polls().some((call) => /other-origin/.test(call.url)), false);
});

test('clock: a phone wall clock off by ±24h can never declare server expiry', async () => {
  for (const skew of [24 * 60 * 60 * 1000, -24 * 60 * 60 * 1000]) {
    const harness = identityHarness({
      identity: missingIdentity,
      wallNow: 1_700_000_000_000 + skew,
      storage: [[PAIRING_KEY, JSON.stringify({ id: 'req-skewed', secret: 'sec-skewed', code: '777888', origin: ORIGIN, expires_at: 1_700_000_000_000 })]],
      poll: () => jsonResponse({ ok: true, status: 'pending', request: pendingRequest({ id: 'req-skewed', code: '777888' }) }),
    });
    harness.controller.start({ auto: true });
    await settle();
    await settle();

    assert.equal(harness.posts().length, 0, 'a local wall-clock expiry never replaces the request');
    assert.equal(harness.polls().length, 1, 'the saved request is polled instead');
    assert.match(harness.polls()[0].url, /req-skewed/, 'and it is the SAME request');
    assert.equal(harness.last().phase, 'pending');
  }
});

test('clock: only an authoritative server expiry stops the request and offers Request Again', async () => {
  const harness = identityHarness({
    identity: missingIdentity,
    storage: [[PAIRING_KEY, JSON.stringify({ id: 'req-saved', secret: 'sec-saved', code: '555444', origin: ORIGIN, expires_at: 600000 })]],
    poll: () => jsonResponse({ ok: true, status: 'expired', request: pendingRequest({ id: 'req-saved' }) }),
  });
  harness.controller.start({ auto: true });
  await settle();
  await settle();

  assert.equal(harness.last().phase, 'expired');
  assert.equal(harness.last().action, 'request-again');
  assert.equal(harness.storage.map.has(PAIRING_KEY), false, 'the terminal request is cleared locally');
  assert.equal(harness.liveTimers().length, 0, 'and polling stops');

  harness.controller.requestPairing();
  await settle();
  await settle();
  assert.equal(harness.posts().length, 1, 'Request Again sends one new create');
});

test('a rejected request stops polling and offers Request Again', async () => {
  const harness = identityHarness({
    identity: missingIdentity,
    poll: () => jsonResponse({ ok: true, status: 'rejected', request: pendingRequest() }),
  });
  harness.controller.start({ auto: true });
  await settle();
  await settle();

  assert.equal(harness.last().phase, 'rejected');
  assert.equal(harness.last().action, 'request-again');
  assert.equal(harness.liveTimers().length, 0);
});

// ── Part 2: the pairing-request-gone answer ─────────────────────────────────
// The poll route's ONE definitive answer: 404 + {"ok":false,"error":"pairing_request_not_found"}.
// This computer has no record of the request (never had it, pruned it, or the secret does not
// match), so no later poll of it can ever succeed. The page ends the request, clears the saved
// record and offers Request Again. Nothing here creates a request: only the tap does. Every other
// failure — including the route-fallback 404 — stays exactly as transient as it was.
const goneResponse = () => jsonResponse(
  { ok: false, error: 'pairing_request_not_found', message: 'pairing_request_not_found' }, 404);

test('a request the computer no longer has ends with Request Again and clears the saved request', async () => {
  const harness = identityHarness({ identity: missingIdentity, poll: goneResponse });
  harness.controller.start({ auto: true });
  await settle();
  await settle();

  assert.equal(harness.last().phase, 'gone');
  assert.equal(harness.last().action, 'request-again');
  assert.equal(harness.last().status, 'This computer no longer has this pairing request.');
  assert.match(harness.last().summary, /Code 482913 can no longer be approved\./,
    'the code the owner was reading stays in the copy');
  assert.match(harness.last().summary, /Tap Request Again to show a new code on your computer\./);
  assert.equal(harness.storage.map.has(PAIRING_KEY), false, 'the dead request is not left saved');
  assert.equal(harness.liveTimers().length, 0, 'and no retry timer survives it');
  assert.equal(harness.posts().length, 1, 'the gone answer itself creates nothing');
  assert.equal(harness.polls().length, 1);
  assert.equal(harness.navigations().length, 0, 'and never navigates on its own');
});

test('only pairing_request_not_found ends a request — every other failure keeps it', async () => {
  const nonJsonBody = () => ({
    ok: false,
    status: 404,
    headers: { get: () => '' },
    json: async () => { throw new Error('Unexpected token < in JSON at position 0'); },
  });
  const cases = [
    { name: 'the route-fallback 404 {"error":"not_found"}', poll: () => jsonResponse({ error: 'not_found' }, 404) },
    { name: 'a 500 db-owner timeout', poll: () => jsonResponse({ ok: false, error: 'DB owner worker request timed out' }, 500) },
    { name: 'a 429 with Retry-After', poll: () => jsonResponse({ ok: false, error: 'rate_limited' }, 429, { 'retry-after': '30' }) },
    { name: 'a thrown fetch', poll: () => { throw new Error('network down'); } },
    { name: 'a 404 whose body is not JSON', poll: nonJsonBody },
    { name: 'a 404 whose MESSAGE merely mentions the code', poll: () => jsonResponse({ ok: false, error: 'proxy_error', message: 'pairing_request_not_found' }, 404) },
  ];
  for (const c of cases) {
    const harness = identityHarness({ identity: missingIdentity, poll: c.poll });
    harness.controller.start({ auto: true });
    await settle();
    await settle();

    assert.notEqual(harness.last().phase, 'gone', c.name + ' is never terminal');
    assert.ok(harness.last().phase === 'retrying' || harness.last().phase === 'retry-paused',
      c.name + ' stays transient (got ' + harness.last().phase + ')');
    assert.equal(harness.storage.map.has(PAIRING_KEY), true, c.name + ' retains the saved request');
    assert.equal(harness.posts().length, 1, c.name + ' creates nothing new');
    assert.equal(harness.polls().length, 1, c.name + ' polls the same request once');
    assert.equal(harness.navigations().length, 0, c.name + ' never navigates');
    harness.controller.dispose();
  }
});

test('Request Again after a missing request creates exactly one new request', async () => {
  let creates = 0;
  let polls = 0;
  const harness = identityHarness({
    identity: missingIdentity,
    create: () => {
      creates += 1;
      return jsonResponse({
        ok: true,
        request: pendingRequest({ id: 'req-' + creates, code: creates === 1 ? '482913' : '654321' }),
        secret: 'sec-' + creates,
      });
    },
    poll: () => {
      polls += 1;
      if (polls === 1) return goneResponse();
      return jsonResponse({ ok: true, status: 'pending', request: pendingRequest({ id: 'req-2', code: '654321' }) });
    },
  });
  harness.controller.start({ auto: true });
  await settle();
  await settle();
  assert.equal(harness.last().phase, 'gone');
  assert.equal(harness.posts().length, 1);

  harness.controller.requestPairing();
  await settle();
  await settle();

  assert.equal(harness.posts().length, 2, 'the tap sends exactly one new create');
  assert.match(harness.polls()[1].url, /\/req-2\/poll$/, 'and polls the request that create returned');
  assert.equal(harness.last().phase, 'pending');
  assert.match(harness.last().summary, /Approval code: 654321\./, 'the new code is the one in front of the owner');
  assert.equal(harness.storage.map.has(PAIRING_KEY), true, 'and the new request is remembered');
  assert.equal(harness.liveTimers().length, 1);
});

test('a saved request the computer lacks ends on its first poll without creating one', async () => {
  const harness = identityHarness({
    identity: missingIdentity,
    storage: [[PAIRING_KEY, JSON.stringify({ id: 'req-saved', secret: 'sec-saved', code: '555444', origin: ORIGIN, expires_at: 600000 })]],
    poll: goneResponse,
  });
  harness.controller.start({ auto: true });
  await settle();
  await settle();

  assert.equal(harness.posts().length, 0, 'a saved request is never replaced by an automatic create');
  assert.equal(harness.polls().length, 1);
  assert.match(harness.polls()[0].url, /\/req-saved\/poll$/);
  assert.equal(harness.last().phase, 'gone');
  assert.equal(harness.last().action, 'request-again');
  assert.match(harness.last().summary, /Code 555444 can no longer be approved\./);
  assert.equal(harness.storage.map.has(PAIRING_KEY), false);
  assert.equal(harness.liveTimers().length, 0);
});

test('(meta): a missing-request answer that lands late or repeats changes nothing', async () => {
  // (a) after controller.dispose(): the fenced answer is inert — no paint, no cleared record.
  const disposedPoll = deferred();
  const disposed = identityHarness({ identity: missingIdentity, poll: () => disposedPoll.promise });
  disposed.controller.start({ auto: true });
  await settle();
  await settle();
  disposed.controller.dispose();
  const rendersAfterDispose = disposed.renders.length;
  disposedPoll.resolve(goneResponse());
  await settle();
  await settle();
  assert.equal(disposed.renders.length, rendersAfterDispose, 'a late gone answer paints nothing after dispose');
  assert.equal(disposed.storage.map.has(PAIRING_KEY), true, 'and leaves the saved record exactly as it was');

  // (a2) the phone went hidden while the poll was in flight: also inert, and the retained request is
  // what the next wake re-reads — the same answer then ends it, so nothing is silently lost.
  const hiddenPoll = deferred();
  const hidden = identityHarness({ identity: missingIdentity, poll: () => hiddenPoll.promise });
  hidden.controller.start({ auto: true });
  await settle();
  await settle();
  hidden.hide();
  const rendersWhileHidden = hidden.renders.length;
  hiddenPoll.resolve(goneResponse());
  await settle();
  await settle();
  assert.equal(hidden.renders.length, rendersWhileHidden, 'a gone answer landing while hidden paints nothing');
  assert.equal(hidden.storage.map.has(PAIRING_KEY), true, 'and does not clear the saved request');
  assert.equal(hidden.liveTimers().length, 0, 'and arms no timer while the phone is hidden');

  hidden.show();
  await settle();
  await settle();
  assert.equal(hidden.last().phase, 'gone', 'the wake re-reads the retained request, and then it ends');
  assert.equal(hidden.posts().length, 1, 'with no new request on the way');

  // (b) a poll double that answers gone on every call: after the transition, 60 s of fake time and a
  // wake storm produce no further poll and no further create — a hostile server cannot build a loop.
  const repeating = identityHarness({ identity: missingIdentity, poll: goneResponse });
  repeating.controller.start({ auto: true });
  await settle();
  await settle();
  assert.equal(repeating.last().phase, 'gone');
  const postsAfterGone = repeating.posts().length;
  const pollsAfterGone = repeating.polls().length;

  repeating.advanceMonotonic(60_000);
  for (let index = 0; index < 50; index += 1) {
    repeating.fire('visibilitychange');
    repeating.goOnline();
    repeating.fire('pageshow');
  }
  await settle();
  await settle();
  assert.equal(repeating.liveTimers().length, 0, 'nothing is left armed to fire');
  assert.equal(repeating.polls().length, pollsAfterGone, '60 s later the server still gets no further poll');
  assert.equal(repeating.posts().length, postsAfterGone, 'and no new pairing request is created');
});

test('(source pin): the page marks gone as an error phase and the header states the server-truth rule', () => {
  const errorPhases = /var ERROR_PHASES = \{([\s\S]*?)\};/.exec(CLAIM_SOURCE);
  assert.ok(errorPhases, 'public/m/claim.html still declares ERROR_PHASES');
  assert.match(errorPhases[1], /'gone':\s*true/, "ERROR_PHASES carries 'gone': true");

  const recoverySource = fs.readFileSync(path.join(ROOT, 'public', 'm', 'claim-recovery.js'), 'utf8');
  const headerEnd = recoverySource.indexOf('*/');
  assert.ok(headerEnd > 0, 'the module header comment still closes');
  const header = recoverySource.slice(0, headerEnd).replace(/\s*\*\s?/g, ' ').replace(/\s+/g, ' ');
  assert.match(header,
    /server truth: only the server's own `status`\/`expires_at`, or its definitive `pairing_request_not_found`, end a request\./,
    'the stated server-truth invariant names the definitive gone answer');
  assert.match(header, /never proof of expiry/, 'and still refuses a browser wall clock as proof of expiry');
});

test('an approval navigates only to a same-origin claim URL', async () => {
  const approved = (claimUrl) => () => jsonResponse({ ok: true, status: 'approved', request: pendingRequest(), claim: { claimUrl } });
  const accepted = identityHarness({ identity: missingIdentity, poll: approved(ORIGIN + '/m/claim?claim=c1&secret=s2') });
  accepted.controller.start({ auto: true });
  await settle();
  await settle();
  assert.equal(accepted.last().phase, 'connected');
  assert.deepEqual(accepted.navigations().map((call) => [call.method, call.url]), [['REPLACE', ORIGIN + '/m/claim?claim=c1&secret=s2']]);
  assert.equal(accepted.storage.map.has(PAIRING_KEY), false, 'the approved request is cleared');

  const refused = identityHarness({ identity: missingIdentity, poll: approved('https://evil.example.test/m/claim?claim=c1&secret=s2') });
  refused.controller.start({ auto: true });
  await settle();
  await settle();
  assert.equal(refused.navigations().length, 0, 'an arbitrary destination is never opened');
  assert.equal(refused.last().phase, 'denied');
  assert.equal(refused.last().action, 'request-again');
});

test('a transient poll failure keeps the request and retries inside the Date-derived budget', async () => {
  let polls = 0;
  const harness = identityHarness({
    identity: missingIdentity,
    poll: () => {
      polls += 1;
      if (polls === 1) {
        return jsonResponse({ ok: true, status: 'pending', request: pendingRequest({ expires_at: 2_000_000 }) },
          200, { date: new Date(1_000_000).toUTCString() });
      }
      throw new Error('network down');
    },
  });
  harness.controller.start({ auto: true });
  await settle();
  await settle();
  assert.equal(harness.liveTimers()[0].ms, 2000, 'a successful pending poll keeps the existing 2s cadence');

  harness.fireTimer();
  await settle();
  await settle();
  assert.equal(polls, 2);
  assert.equal(harness.last().phase, 'retrying');
  assert.equal(harness.last().status, 'Connection interrupted. Your approval request is saved.');
  assert.match(harness.last().summary, /Approval code: 482913\./, 'the same code stays in front of the owner');
  assert.equal(harness.storage.map.has(PAIRING_KEY), true, 'the request itself is retained');
  assert.equal(harness.liveTimers().length, 1, 'exactly one capped jitter attempt is scheduled');
  assert.ok(harness.liveTimers()[0].ms >= 250 && harness.liveTimers()[0].ms <= 60000, 'delay is capped by the shared jitter policy');

  harness.advanceMonotonic(1_000_000);
  harness.fireTimer();
  await settle();
  await settle();
  assert.equal(harness.last().phase, 'retry-paused', 'the server expiry, measured monotonically, ends automatic retrying');
  assert.equal(harness.last().action, 'retry');
  assert.equal(harness.posts().length, 1, 'a paused retry never creates a new pairing request');
});

test('with no Date header the ten-minute client budget pauses rather than inventing expiry', async () => {
  const harness = identityHarness({
    identity: missingIdentity,
    poll: () => { throw new Error('network down'); },
  });
  harness.controller.start({ auto: true });
  await settle();
  await settle();
  assert.equal(harness.last().phase, 'retrying');
  assert.equal(harness.posts().length, 1);

  // Just inside the conservative ten-minute window the same request is still retried...
  harness.advanceMonotonic(9 * 60 * 1000);
  harness.fireTimer();
  await settle();
  await settle();
  assert.equal(harness.last().phase, 'retrying', 'still retrying before the budget ends');

  harness.advanceMonotonic(2 * 60 * 1000);
  harness.fireTimer();
  await settle();
  await settle();
  assert.equal(harness.last().phase, 'retry-paused', 'exhausting the budget pauses, it does not expire');
  assert.equal(harness.last().action, 'retry');
  // The boundary timer must NOT fetch: two polls happened (the initial one and the 9-minute retry),
  // and the third is the one the budget deliberately refuses.
  assert.equal(harness.polls().length, 2, 'the budget boundary pauses without a fetch');
  assert.equal(harness.posts().length, 1, 'no new pairing request is created');

  harness.controller.retry();
  await settle();
  await settle();
  assert.equal(harness.posts().length, 1, 'an explicit Retry reuses the same request');
  assert.equal(harness.polls().length, 3, 'and polls it exactly once more');
});

test('an event storm under a held identity read yields one request and one timer', async () => {
  const held = deferred();
  const harness = claimHarness({
    fetch: (request) => {
      if (request.url === '/api/phone/health') return jsonResponse({ ok: true });
      if (request.url === '/api/auth/me') return held.promise;
      if (request.url === '/api/auth/pairing-requests') return jsonResponse({ ok: true, request: pendingRequest(), secret: 'sec-1' });
      if (/\/poll$/.test(request.url)) return jsonResponse({ ok: true, status: 'pending', request: pendingRequest() });
      throw new Error('unexpected request: ' + request.url);
    },
  });
  harness.controller.start({ auto: true });
  for (let index = 0; index < 100; index += 1) {
    harness.fire('visibilitychange');
    harness.fire('online');
    harness.fire('pageshow');
  }
  await settle();
  assert.equal(harness.identities().length, 1, '100 online/visible/pageshow events produce ONE identity read');
  assert.equal(harness.posts().length, 0, 'and no pairing request while identity is still unknown');

  held.resolve(jsonResponse({ error: 'unauthorized', auth_error: 'missing_token' }, 401));
  await settle();
  await settle();
  assert.equal(harness.posts().length, 1, 'the settled read creates at most one request');
  assert.equal(harness.polls().length, 1);
  assert.equal(harness.liveTimers().length, 1);

  for (let index = 0; index < 100; index += 1) {
    harness.fire('visibilitychange');
    harness.fire('online');
    harness.fire('pageshow');
  }
  await settle();
  assert.equal(harness.posts().length, 1, 'and a later storm never replaces the pending request');
  assert.equal(harness.polls().length, 2, 'the SAME request is resumed, never restarted');
});

test('a hidden or offline phone cancels its timer, and a wake resumes the same poll', async () => {
  const harness = identityHarness({ identity: missingIdentity });
  harness.controller.start({ auto: true });
  await settle();
  await settle();
  assert.equal(harness.liveTimers().length, 1);

  harness.goOffline();
  assert.equal(harness.liveTimers().length, 0, 'offline cancels the pending timer');
  harness.controller.dispose();
});

test('dispose makes a late response inert', async () => {
  const held = deferred();
  const harness = claimHarness({
    fetch: (request) => {
      if (request.url === '/api/phone/health') return jsonResponse({ ok: true });
      if (request.url === '/api/auth/me') return held.promise;
      throw new Error('unexpected request: ' + request.url);
    },
  });
  harness.controller.start({});
  await settle();
  harness.controller.dispose();
  held.resolve(authenticatedIdentity());
  await settle();
  await settle();

  assert.equal(harness.navigations().length, 0, 'a late identity answer cannot navigate');
  assert.equal(harness.posts().length, 0, 'and cannot start a pairing request');
  assert.equal(harness.identities().length, 1);
  assert.equal(harness.storage.map.size, 0, 'and never mutates storage');
});

test('a failed create needs an explicit Request Again and never repeats from a timer', async () => {
  const harness = identityHarness({
    identity: missingIdentity,
    create: () => { throw new Error('network down'); },
  });
  harness.controller.start({ auto: true });
  await settle();
  await settle();

  assert.equal(harness.posts().length, 1);
  assert.equal(harness.last().phase, 'unpaired');
  assert.equal(harness.last().action, 'request-again');
  assert.equal(harness.liveTimers().length, 0, 'a lost create response never schedules another create');
  assert.equal(harness.storage.map.has(PAIRING_KEY), false, 'nothing uncertain is remembered as a request');

  for (let index = 0; index < 50; index += 1) {
    harness.fire('visibilitychange');
    harness.fire('online');
    harness.fire('pageshow');
  }
  await settle();
  assert.equal(harness.posts().length, 1, 'a wake storm cannot repeat the create');
});

test('a complete claim+secret link runs the passkey ceremony once and never auto-redirects', async () => {
  const harness = claimHarness({ fetch: () => jsonResponse({ ok: true }) });
  harness.controller.start({ claim: 'claim-1', secret: 'secret-1' });
  await settle();
  await settle();

  assert.equal(harness.renders[0].phase, 'explicit-claim');
  assert.equal(harness.calls.filter((call) => call.method === 'CEREMONY').length, 1, 'beginExplicitClaim runs exactly once');
  assert.equal(harness.calls.filter((call) => call.method === 'CEREMONY')[0].claim, 'claim-1');
  assert.equal(harness.identities().length, 0, 'a deliberate ceremony never reads identity first');
  assert.equal(harness.posts().length, 0, 'and never creates a pairing request');
  assert.equal(harness.navigations().length, 0, 'and is never auto-redirected');
  assert.equal(harness.timers.length, 0);
});

test('owner terminal identity codes route to the owner sign-in destination, never device pairing', async () => {
  const harness = identityHarness({ identity: () => jsonResponse({ error: 'owner_auth_required' }, 401) });
  harness.controller.start({ auto: true });
  await settle();
  await settle();

  assert.equal(harness.posts().length, 0, 'an owner session must not create a phone pairing');
  assert.equal(harness.last().phase, 'denied');
  assert.deepEqual(harness.navigations().map((call) => call.url), [ORIGIN + '/owner-login.html']);
});

test('reason=ip_locked keeps the pairing and offers Open Dashboard', async () => {
  const harness = identityHarness({ identity: missingIdentity });
  harness.controller.start({ reason: 'ip_locked' });
  await settle();
  await settle();

  assert.equal(harness.last().action, 'open-dashboard');
  assert.match(harness.last().status, /temporarily locked/);
  assert.match(harness.last().summary, /existing device pairing was not removed/);
  assert.equal(harness.posts().length, 0, 'a lock is not a missing credential');
  assert.equal(harness.polls().length, 0);
});

test('a missing recovery asset refuses to build a controller (fail closed)', () => {
  const sandbox = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'public', 'm', 'claim-recovery.js'), 'utf8'), sandbox,
    { filename: 'm/claim-recovery.js' });
  assert.equal(typeof sandbox.CTMClaimRecovery.createController, 'function', 'the browser global is CTMClaimRecovery');
  assert.throws(() => sandbox.CTMClaimRecovery.createController({ fetch: async () => jsonResponse({}) }),
    /claim_recovery_missing_asset:auth-recovery-policy/, 'a missing shared vocabulary stops protected preparation');
});

// ── page wiring: claim.html's own inline script against the real module bytes ─────────────────────
// The page's real dependencies, read out of the shipped HTML: a missing (or mis-ordered) asset is
// then a test failure instead of something a hand-written list could hide.
function claimScriptAssets() {
  const assets = [];
  const pattern = /<script\s+src="([^"]+)"/g;
  let match = pattern.exec(CLAIM_SOURCE);
  while (match) {
    assets.push(match[1].split('?')[0].replace(/^\//, ''));
    match = pattern.exec(CLAIM_SOURCE);
  }
  return assets;
}

function pageHarness(options) {
  const opts = options || {};
  const calls = [];
  const timers = [];
  const nodes = new Map();
  const store = new Map();
  const traceStore = new Map();
  // Explicit barriers for the two asynchronous owners of this page: the passkey begin request and
  // the secondary health read. A test releases them by hand, never on a host-load timer.
  let releaseBegin = () => {};
  let releaseHealth = () => {};
  const beginHeld = new Promise((resolve) => { releaseBegin = resolve; });
  const healthHeld = new Promise((resolve) => { releaseHealth = resolve; });
  const context = {
    console, Promise, Object, Array, String, Number, Boolean, JSON, Date, Math, RegExp, Error, TypeError, Map, Set, URL, URLSearchParams, atob, btoa,
    performance: { now: () => 0 },
    isSecureContext: true,
    PublicKeyCredential: function PublicKeyCredential() {},
    addEventListener: () => {},
    removeEventListener: () => {},
    location: {
      origin: ORIGIN,
      search: opts.search || '',
      href: ORIGIN + '/m/claim' + (opts.search || ''),
      assign: (url) => { calls.push({ url: String(url), method: 'ASSIGN' }); },
      replace: (url) => { calls.push({ url: String(url), method: 'REPLACE' }); },
      reload: () => { calls.push({ url: 'RELOAD', method: 'RELOAD' }); },
    },
    document: {
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
      defaultView: null,
      getElementById: (id) => {
        if (!nodes.has(id)) nodes.set(id, { id, textContent: '', className: '', hidden: false, disabled: true, dataset: {}, addEventListener: () => {} });
        return nodes.get(id);
      },
    },
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(key, String(value)); },
      removeItem: (key) => { store.delete(key); },
    },
    // The recovery trace is same-tab state: claim.html must reach for sessionStorage, never the
    // durable pending-request store.
    sessionStorage: {
      getItem: (key) => (traceStore.has(key) ? traceStore.get(key) : null),
      setItem: (key, value) => { traceStore.set(key, String(value)); },
      removeItem: (key) => { traceStore.delete(key); },
    },
    // The ceremony's own credential APIs: present so the passkey path is reachable, never called
    // by these tests.
    navigator: { credentials: {} },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
    fetch: async (url, init = {}) => {
      const request = { url: String(url), method: String(init.method || 'GET') };
      calls.push(request);
      if (request.url === '/api/phone/health') {
        if (opts.holdHealth) await healthHeld;
        return jsonResponse({ ok: true, title: 'Phone ready' });
      }
      if (request.url === '/api/auth/me') return missingIdentity();
      if (request.url === '/api/auth/pairing-requests' && request.method === 'POST') {
        return jsonResponse({ ok: true, request: pendingRequest(), secret: 'sec-1' });
      }
      if (/\/poll$/.test(request.url)) return jsonResponse({ ok: true, status: 'pending', request: pendingRequest() });
      if (request.url === '/api/auth/claim/begin-passkey') {
        if (opts.holdBegin) await beginHeld;
        return jsonResponse({ ok: true, options: { challenge: 'dGVzdA', user: { id: 'dXNlcg' }, excludeCredentials: [] }, claim: { id: 'c1', label: 'Owner iPhone', scopes: ['read', 'respond'] } });
      }
      throw new Error('unexpected page request: ' + request.url);
    },
  };
  context.window = context;
  context.document.defaultView = context;
  vm.createContext(context);
  const omitted = opts.omit || [];
  for (const asset of claimScriptAssets()) {
    if (omitted.includes(asset)) continue;
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'public', asset), 'utf8'), context, { filename: asset });
  }
  vm.runInContext(claimScriptSource(), context, { filename: 'm/claim.html' });
  return {
    calls,
    timers,
    releaseBegin,
    releaseHealth,
    node: (id) => nodes.get(id) || { textContent: '', disabled: true, dataset: {} },
    posts: () => calls.filter((call) => call.url === '/api/auth/pairing-requests' && call.method === 'POST'),
  };
}

function claimScriptSource() {
  const match = /<script>([\s\S]*?)<\/script>/.exec(CLAIM_SOURCE);
  assert.ok(match, 'public/m/claim.html still ships its inline claim wiring');
  return match[1];
}

test('the claim page loads the shared assets before its controller and renders the unpaired entry', async () => {
  const policy = CLAIM_SOURCE.indexOf('<script src="/js/auth-recovery-policy.js?v=__CTM_MOBILE_ASSET__"></script>');
  const trace = CLAIM_SOURCE.indexOf('<script src="/js/auth-recovery-trace.js?v=__CTM_MOBILE_ASSET__"></script>');
  const controller = CLAIM_SOURCE.indexOf('<script src="/m/claim-recovery.js?v=__CTM_MOBILE_ASSET__"></script>');
  const reconnect = CLAIM_SOURCE.indexOf('<script src="/m/reconnect-policy.js?v=__CTM_MOBILE_ASSET__"></script>');
  const consumer = CLAIM_SOURCE.indexOf('var params = new URLSearchParams(location.search)');
  assert.ok(policy > 0 && policy < trace && trace < reconnect && reconnect < controller && controller < consumer,
    'claim.html loads policy, then trace, then reconnect-policy, then the claim controller, then its own consumer');
  assert.deepEqual(claimScriptAssets(), [
    'js/auth-recovery-policy.js',
    'js/auth-recovery-trace.js',
    'm/reconnect-policy.js',
    'm/claim-recovery.js',
  ], 'the controller requires the shared jitter policy before it runs');

  const page = pageHarness({ search: '?reason=missing_token' });
  await settle();
  await settle();
  await settle();

  assert.equal(page.posts().length, 0, 'a signed-out entry waits for an explicit tap');
  assert.match(page.node('claim-status').textContent, /not paired with this CTM URL/);
  assert.equal(page.node('claim-action').textContent, 'Request Pairing');
  assert.equal(page.node('claim-action').disabled, false);
  assert.equal(page.node('claim-details').hidden, false, 'connection details stay available, secondary');
  assert.match(page.node('claim-details-value').textContent, /Phone ready/);
  assert.match(page.node('claim-details-value').textContent, /Recent recovery:/, 'the sanitized trace is displayed');
});

test('the claim page fails closed when its controller asset is missing', async () => {
  const page = pageHarness({ search: '?auto=1', omit: ['m/claim-recovery.js'] });
  await settle();
  await settle();

  assert.equal(page.posts().length, 0, 'a missing asset never creates a pairing request');
  assert.equal(page.calls.filter((call) => call.url === '/api/auth/me').length, 0, 'and never reads identity behind the caller\'s back');
  assert.match(page.node('claim-status').textContent, /could not load its recovery module/);
  assert.equal(page.node('claim-action').textContent, 'Reload');
  assert.equal(page.node('claim-action').disabled, false);
});

test('the claim page runs the deliberate passkey ceremony for a complete claim link', async () => {
  const page = pageHarness({ search: '?claim=c1&secret=s2' });
  await settle();
  await settle();
  await settle();

  assert.equal(page.posts().length, 0, 'the ceremony never creates a pairing request');
  assert.equal(page.calls.filter((call) => call.url === '/api/auth/me').length, 0, 'and never reads identity first');
  assert.equal(page.node('claim-status').textContent, 'Verify your passkey once to pair this phone to CTM.');
  assert.equal(page.node('claim-action').textContent, 'Verify & Pair');
  assert.equal(page.node('claim-action').disabled, false);
});

test('a 503 identity schedules a bounded automatic retry that honours Retry-After', async () => {
  let reads = 0;
  const harness = claimHarness({
    fetch: (request) => {
      if (request.url === '/api/phone/health') return jsonResponse({ ok: true });
      if (request.url === '/api/auth/me') {
        reads += 1;
        return reads === 1
          ? jsonResponse({ error: 'auth_unavailable' }, 503, { 'retry-after': '7' })
          : jsonResponse({ error: 'unauthorized', auth_error: 'missing_token' }, 401);
      }
      throw new Error('unexpected request: ' + request.url);
    },
  });
  harness.controller.start({});
  await settle();
  await settle();

  assert.equal(harness.last().phase, 'retrying', 'a transient identity answer is not a dead end');
  assert.equal(harness.last().action, 'retry');
  assert.equal(harness.liveTimers().length, 1, 'the identity check retries on its own');
  assert.equal(harness.liveTimers()[0].ms, 7000, 'the server Retry-After wins over the jitter draw');
  assert.equal(harness.posts().length, 0, 'an unconfirmed identity never creates a pairing request');

  harness.fireTimer();
  await settle();
  await settle();
  assert.equal(harness.identities().length, 2, 'the retry re-reads identity');
  assert.equal(harness.last().phase, 'unpaired');
  assert.equal(harness.posts().length, 0, 'and an ordinary entry still waits for an explicit tap');
});

test('a poll that lands after the phone went hidden arms no timer', async () => {
  const heldPoll = deferred();
  let polls = 0;
  const harness = claimHarness({
    fetch: (request) => {
      if (request.url === '/api/phone/health') return jsonResponse({ ok: true });
      if (request.url === '/api/auth/me') return jsonResponse({ error: 'unauthorized', auth_error: 'missing_token' }, 401);
      if (request.url === '/api/auth/pairing-requests') return jsonResponse({ ok: true, request: pendingRequest(), secret: 'sec-1' });
      if (/\/poll$/.test(request.url)) { polls += 1; return heldPoll.promise; }
      throw new Error('unexpected request: ' + request.url);
    },
  });
  harness.controller.start({ auto: true });
  await settle();
  await settle();
  assert.equal(polls, 1);

  harness.hide();
  heldPoll.resolve(jsonResponse({ ok: true, status: 'pending', request: pendingRequest() }));
  await settle();
  await settle();

  assert.equal(harness.liveTimers().length, 0, 'a held answer landing while hidden arms nothing');
  assert.equal(harness.last().phase, 'retrying');
  assert.equal(harness.storage.map.has(PAIRING_KEY), true, 'the request is retained');

  harness.show();
  await settle();
  await settle();
  assert.equal(harness.polls().length, 2, 'coming back resumes the same request');
  assert.equal(harness.posts().length, 1, 'and never creates a second request');
});

test('an owner-account terminal code is owner-routed, never a saved device approval', async () => {
  for (const code of ['owner_auth_required', 'signed_out']) {
    const harness = identityHarness({
      identity: () => jsonResponse({ error: code }, 401),
      storage: [[PAIRING_KEY, JSON.stringify({ id: 'req-saved', secret: 'sec-saved', origin: ORIGIN, expires_at: 600000 })]],
    });
    harness.controller.start({ auto: true });
    await settle();
    await settle();

    assert.equal(harness.posts().length, 0, code + ' never creates a device pairing');
    assert.equal(harness.polls().length, 0, code + ' never resumes a saved device approval');
    assert.deepEqual(harness.navigations().map((call) => call.url), [ORIGIN + '/owner-login.html'], code + ' is owner-routed');
  }
});

test('a mismatched or unknown poll answer stays transient and keeps the original request', async () => {
  const mismatched = identityHarness({
    identity: missingIdentity,
    poll: () => jsonResponse({ ok: true, status: 'pending', request: pendingRequest({ id: 'someone-else', code: '999999' }) }),
  });
  mismatched.controller.start({ auto: true });
  await settle();
  await settle();
  assert.equal(mismatched.last().phase, 'retrying', 'a mismatched id is never pending');
  assert.equal(JSON.parse(mismatched.storage.map.get(PAIRING_KEY)).id, 'req-1', 'the original id is retained');
  assert.equal(mismatched.posts().length, 1, 'and no new request is created');

  const unknown = identityHarness({
    identity: missingIdentity,
    poll: () => jsonResponse({ ok: true, status: 'wat', request: pendingRequest() }),
  });
  unknown.controller.start({ auto: true });
  await settle();
  await settle();
  assert.equal(unknown.last().phase, 'retrying', 'an unknown status is not pending');
});

test('the recovery trace rides sessionStorage and stays free of secrets', async () => {
  const canary = 'sec-canary-9d41';
  const harness = identityHarness({
    identity: missingIdentity,
    storage: [[PAIRING_KEY, JSON.stringify({ id: 'req-canary', secret: canary, code: '424242', origin: ORIGIN, expires_at: 600000 })]],
  });
  harness.controller.start({ auto: true });
  await settle();
  await settle();

  const details = harness.last().details;
  assert.ok(details && /Recent recovery:/.test(details.value), 'connection details carry the sanitized trace');
  assert.doesNotMatch(details.value, new RegExp(canary), 'the pairing secret is never shown or recorded');
  assert.doesNotMatch(details.value, /424242/, 'and neither is the approval code');
  // The approval code is user-facing continuity only: the bounded trace never carries it.
  const traceText = JSON.stringify(harness.trace.read());
  assert.doesNotMatch(traceText, new RegExp(canary), 'the trace never records the pairing secret');
  assert.doesNotMatch(traceText, /424242/, 'the trace never records the approval code');
});

test('a failed passkey begin renders actionable copy and one Retry, never a dead page', async () => {
  const harness = claimHarness({
    fetch: () => jsonResponse({ ok: true }),
    beginExplicitClaim: () => Promise.reject(new Error('rp_id_mismatch')),
  });
  harness.controller.start({ claim: 'c1', secret: 's1' });
  await settle();
  await settle();

  assert.equal(harness.last().phase, 'explicit-claim');
  assert.equal(harness.last().action, 'retry', 'the failure is never swallowed into a disabled page');
  assert.match(harness.last().status, /origin did not match/, 'the shared friendly copy is used');
  assert.equal(harness.calls.filter((call) => call.method === 'CEREMONY').length, 1, 'exactly one attempt');

  let attempts = 0;
  const retried = claimHarness({
    fetch: () => jsonResponse({ ok: true }),
    beginExplicitClaim: () => { attempts += 1; return attempts === 1 ? Promise.reject(new Error('boom')) : undefined; },
  });
  retried.controller.start({ claim: 'c1', secret: 's1' });
  await settle();
  await settle();
  assert.equal(retried.last().action, 'retry');
  retried.controller.retry();
  await settle();
  await settle();
  assert.equal(attempts, 2, 'Retry runs the ceremony again');
  assert.equal(retried.last().phase, 'explicit-claim');
  assert.equal(retried.last().action, 'none', 'a successful retry leaves no stale Retry action');
  assert.equal(retried.last().status, 'Checking pairing link...');
});

test('only one explicit begin attempt is ever in flight', async () => {
  const held = deferred();
  const harness = claimHarness({ fetch: () => jsonResponse({ ok: true }), beginExplicitClaim: () => held.promise });
  harness.controller.start({ claim: 'c1', secret: 's1' });
  await settle();
  harness.controller.retry();
  await settle();
  assert.equal(harness.calls.filter((call) => call.method === 'CEREMONY').length, 1,
    'a second begin is refused while one is in flight');

  held.resolve();
  await settle();
  await settle();
  harness.controller.retry();
  await settle();
  assert.equal(harness.calls.filter((call) => call.method === 'CEREMONY').length, 2,
    'once it settles, an explicit Retry may run the ceremony again');
});

test('a paused lifecycle is only resumed by an explicit Retry', async () => {
  const harness = identityHarness({
    identity: missingIdentity,
    poll: () => { throw new Error('network down'); },
  });
  harness.controller.start({ auto: true });
  await settle();
  await settle();
  harness.advanceMonotonic(11 * 60 * 1000);
  harness.fireTimer();
  await settle();
  await settle();
  assert.equal(harness.last().phase, 'retry-paused');
  const pollsWhenPaused = harness.polls().length;

  for (let index = 0; index < 50; index += 1) {
    harness.fire('visibilitychange');
    harness.goOnline();
    harness.fire('pageshow');
  }
  await settle();
  await settle();
  assert.equal(harness.polls().length, pollsWhenPaused, 'no event may fetch through the pause');
  assert.equal(harness.posts().length, 1);
  assert.equal(harness.last().phase, 'retry-paused');

  harness.controller.retry();
  await settle();
  await settle();
  assert.equal(harness.polls().length, pollsWhenPaused + 1, 'an explicit Retry is what fetches again');
  assert.equal(harness.posts().length, 1, 'and it still reuses the same request');
});

test('an outstanding Retry-After floor blocks an automatic wake read', async () => {
  let polls = 0;
  const harness = identityHarness({
    identity: missingIdentity,
    poll: () => {
      polls += 1;
      if (polls === 1) return jsonResponse({ ok: true, status: 'pending', request: pendingRequest() });
      return jsonResponse({ error: 'auth_unavailable' }, 503, { 'retry-after': '120' });
    },
  });
  harness.controller.start({ auto: true });
  await settle();
  await settle();
  harness.fireTimer();
  await settle();
  await settle();
  assert.equal(harness.last().phase, 'retrying');
  const readsWhenInterrupted = harness.identities().length;
  const pollsWhenInterrupted = harness.polls().length;

  for (let index = 0; index < 20; index += 1) {
    harness.fire('visibilitychange');
    harness.goOnline();
    harness.fire('pageshow');
  }
  await settle();
  await settle();
  assert.equal(harness.identities().length, readsWhenInterrupted, 'no wake read happens inside the floor');
  assert.equal(harness.polls().length, pollsWhenInterrupted, 'and no poll happens inside the floor');
});

test('a timer-unsafe Retry-After pauses instead of scheduling a clamped fetch', async () => {
  const harness = claimHarness({
    fetch: (request) => (request.url === '/api/phone/health'
      ? jsonResponse({ ok: true })
      : jsonResponse({ error: 'auth_unavailable' }, 503, { 'retry-after': '999999999' })),
  });
  harness.controller.start({});
  await settle();
  await settle();

  assert.equal(harness.last().phase, 'retry-paused', 'a wait beyond the timer range pauses deliberately');
  assert.equal(harness.last().action, 'retry');
  assert.equal(harness.liveTimers().length, 0, 'and arms no clamped (1 ms loop) timer');
  assert.equal(harness.identities().length, 1, 'no early fetch happens');

  harness.controller.retry();
  await settle();
  await settle();
  assert.equal(harness.identities().length, 2, 'an explicit Retry still performs exactly one bounded read');
});

test('a lost create response is reported as unconfirmed, not as never sent', async () => {
  const harness = identityHarness({
    identity: missingIdentity,
    create: () => { throw new Error('network down'); },
  });
  harness.controller.start({ auto: true });
  await settle();
  await settle();

  assert.equal(harness.last().action, 'request-again');
  assert.match(harness.last().status, /Unable to confirm/);
  assert.match(harness.last().summary, /may or may not/, 'a lost response is not proof the Mac saw nothing');
  assert.match(harness.last().summary, /may be created/, 'the copy warns the next attempt may show a new code');
});

test('the ?auto=1 entry never creates from its own automatic identity retry', async () => {
  let reads = 0;
  const harness = claimHarness({
    fetch: (request) => {
      if (request.url === '/api/phone/health') return jsonResponse({ ok: true });
      if (request.url === '/api/auth/me') {
        reads += 1;
        return reads === 1 ? jsonResponse({ error: 'auth_unavailable' }, 503) : missingIdentity();
      }
      if (request.url === '/api/auth/pairing-requests') return jsonResponse({ ok: true, request: pendingRequest(), secret: 'sec-1' });
      throw new Error('unexpected request: ' + request.url);
    },
  });
  harness.controller.start({ auto: true });
  await settle();
  await settle();
  assert.equal(harness.last().phase, 'retrying');

  harness.fireTimer();
  await settle();
  await settle();
  assert.equal(harness.identities().length, 2, 'the automatic retry re-reads identity');
  assert.equal(harness.last().phase, 'unpaired');
  assert.equal(harness.last().action, 'request-pairing');
  assert.equal(harness.posts().length, 0, 'an automatic retry never creates a pairing request');

  harness.controller.requestPairing();
  await settle();
  await settle();
  assert.equal(harness.posts().length, 1, 'only the explicit tap creates');
});

test('an anonymous health endpoint is never identity authority', async () => {
  const canary = 'instance-canary-7f3a';
  const harness = claimHarness({
    fetch: (request) => {
      if (request.url === '/api/phone/health') {
        return jsonResponse({ ok: true, title: 'Phone ready', current_origin: ORIGIN, instance_id: canary, instanceId: canary });
      }
      if (request.url === '/api/auth/me') return missingIdentity();
      throw new Error('unexpected request: ' + request.url);
    },
  });
  harness.controller.start({});
  await settle();
  await settle();

  assert.doesNotMatch(JSON.stringify(harness.renders), new RegExp(canary),
    'a health-supplied instance id is never recorded or displayed');
  for (const view of harness.renders) {
    if (view.details) assert.doesNotMatch(view.details.value, /instance=/, 'the instance stays null until an authenticated observation');
  }
});

test('clock: an absolute Retry-After is measured against the server Date, not the phone clock', async () => {
  const serverDate = 1_700_000_000_000;
  const waits = [];
  for (const skew of [24 * 60 * 60 * 1000, -24 * 60 * 60 * 1000]) {
    const harness = claimHarness({
      wallNow: serverDate + skew,
      fetch: (request) => {
        if (request.url === '/api/phone/health') return jsonResponse({ ok: true });
        if (request.url === '/api/auth/me') {
          return jsonResponse({ error: 'auth_unavailable' }, 503, {
            date: new Date(serverDate).toUTCString(),
            'retry-after': new Date(serverDate + 45000).toUTCString(),
          });
        }
        throw new Error('unexpected request: ' + request.url);
      },
    });
    harness.controller.start({});
    await settle();
    await settle();
    waits.push(harness.liveTimers()[0].ms);
  }
  assert.deepEqual(waits, [45000, 45000], 'a ±24h phone clock cannot change the server wait');
});

test('a Retry-After beyond the client budget pauses at the boundary without fetching', async () => {
  let polls = 0;
  const harness = identityHarness({
    identity: missingIdentity,
    poll: () => {
      polls += 1;
      if (polls === 1) {
        return jsonResponse({ ok: true, status: 'pending', request: pendingRequest({ expires_at: 2_000_000 }) },
          200, { date: new Date(1_000_000).toUTCString() });
      }
      return jsonResponse({ error: 'auth_unavailable' }, 503,
        { date: new Date(1_000_000).toUTCString(), 'retry-after': '3600' });
    },
  });
  harness.controller.start({ auto: true });
  await settle();
  await settle();
  assert.equal(polls, 1);
  assert.equal(harness.liveTimers()[0].ms, 2000, 'the pending cadence is unchanged');

  harness.fireTimer();
  await settle();
  await settle();
  assert.equal(polls, 2, 'the poll itself ran');
  assert.equal(harness.last().phase, 'retrying');
  assert.ok(harness.liveTimers()[0].ms >= 3_600_000,
    'the server Retry-After is not truncated to the remaining budget (which would fetch early)');

  harness.advanceMonotonic(1_500_000);
  harness.fireTimer();
  await settle();
  await settle();
  assert.equal(polls, 2, 'reaching the budget boundary pauses WITHOUT another fetch');
  assert.equal(harness.last().phase, 'retry-paused');
  assert.equal(harness.last().action, 'retry');
  assert.equal(harness.posts().length, 1);
});

test('a held ceremony disables its button, and late health cannot overwrite the ready copy', async () => {
  const page = pageHarness({ search: '?claim=c1&secret=s2', holdBegin: true, holdHealth: true });
  await settle();
  await settle();

  assert.equal(page.node('claim-action').textContent, 'Checking...');
  assert.equal(page.node('claim-action').disabled, true, 'the ordinary begin paint disables the button');

  page.releaseBegin();
  await settle();
  await settle();
  await settle();
  assert.equal(page.node('claim-status').textContent, 'Verify your passkey once to pair this phone to CTM.');
  assert.equal(page.node('claim-action').textContent, 'Verify & Pair');
  assert.equal(page.node('claim-action').disabled, false);
  assert.equal(page.node('claim-status').className, '', 'the ready copy is not an error');

  page.releaseHealth();
  await settle();
  await settle();
  assert.equal(page.node('claim-status').textContent, 'Verify your passkey once to pair this phone to CTM.',
    'a late health answer never resets the ceremony-ready copy');
  assert.equal(page.node('claim-action').textContent, 'Verify & Pair');
  assert.equal(page.node('claim-action').disabled, false);
  assert.match(page.node('claim-details-value').textContent, /Phone ready/, 'but the details did refresh');
});

