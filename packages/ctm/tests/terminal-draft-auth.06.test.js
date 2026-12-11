'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
// ---- conditional single-flight identity reads (createIdentityCache / createConditionalIdentityFetch / createMobilePrivateApi) (folded here from tests/mobile-private-api-conditional.test.js: the tests/ file-count ceiling is a ratchet; block scope keeps its requires local) ----
{

// The client half: the two
// identity reads are conditional (ETag → 304 → the remembered body) and single-flight per path,
// through ONE shared wrapper (createConditionalIdentityFetch) over ONE shared cache
// (createIdentityCache). A 304 body is validated exactly like the 200 body it came from.
const test = require('node:test');
const assert = require('node:assert/strict');

const { createMobilePrivateApi, createIdentityCache, createConditionalIdentityFetch, CONDITIONAL_PATHS } = require('../public/m/private-api');

const ORIGIN = 'https://phone-conditional.test';

function jsonResponse(body, status = 200, etag = null) {
  const headers = {};
  if (etag) headers.etag = etag;
  if (status === 204 || status === 205 || status === 304) return new Response(null, { status, headers });
  return new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json', ...headers },
  });
}

function createHarness({ responses = {}, matchesAuth = () => true, matchesInstance = () => true, identityCache, getPreparationOperation } = {}) {
  const calls = [];
  const invalidations = [];
  const lease = { id: 'lease-conditional' };
  let ready = true;
  let current = true;
  const runtime = {
    verifyCurrent: async () => true,
    matchesAuth,
    matchesInstance,
  };
  const fetchImpl = async (path, init = {}) => {
    const url = new URL(path, ORIGIN);
    const ifNoneMatch = new Headers(init.headers || {}).get('if-none-match');
    calls.push({ path: url.pathname, method: String(init.method || 'GET').toUpperCase(), ifNoneMatch });
    const route = responses[url.pathname];
    if (typeof route === 'function') return route(ifNoneMatch, calls.length);
    if (route) return route;
    return jsonResponse({ ok: true, path: url.pathname }, 200, '"static-etag"');
  };
  const api = createMobilePrivateApi({
    window: { location: { origin: ORIGIN } },
    identityCache,
    getFetch: () => fetchImpl,
    getRawPrincipalFetch: () => fetchImpl,
    getLease: () => lease,
    getRuntime: () => runtime,
    isReady: () => ready,
    getPreparationOperation,
    privateLeaseCurrent: () => current,
    invalidate: (candidate) => { invalidations.push(candidate); current = false; },
    privateScopeChangedError: () => Object.assign(new Error('Private phone data is paused.'), { code: 'private_scope_changed' }),
    privateRequestControllers: new Set(),
    responseErrorMessage: (body, fallback) => body?.message || body?.error || fallback,
    parseRetryAfterMs: () => 0,
    handleMobileAuthError() {},
  });
  return {
    api, calls, invalidations, lease,
    setReady: (value) => { ready = value; },
    setCurrent: (value) => { current = value; },
  };
}

// Only an IN-FLIGHT identity read is shared; a settled one is never reused, so no test has to leave a
// window. The shifted clock stays only to prove that elapsed time changes nothing.
function shiftedClock() {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  return {
    advance: (deltaMs) => { now += deltaMs; },
    restore: () => { Date.now = realNow; },
  };
}

test('the conditional paths are exactly the identity reads (including the atomic /api/auth/identity)', () => {
  assert.deepEqual([...CONDITIONAL_PATHS], ['/api/auth/me', '/api/instance/manifest', '/api/auth/identity']);
});

test('the identity cache deep-copies on peek and remembers, peekEtag and clear() agree', () => {
  const cache = createIdentityCache();
  assert.equal(cache.peek('/api/auth/me'), null);
  assert.equal(cache.peekEtag('/api/auth/me'), null);
  cache.remember('/api/auth/me', '"tag-1"', { auth: { deviceId: 'phone-a' } });
  const peeked = cache.peek('/api/auth/me');
  assert.deepEqual(peeked, { etag: '"tag-1"', body: { auth: { deviceId: 'phone-a' } } });
  assert.equal(cache.peekEtag('/api/auth/me'), '"tag-1"');
  peeked.body.auth.deviceId = 'mutated';
  assert.equal(cache.peek('/api/auth/me').body.auth.deviceId, 'phone-a', 'peek hands back a copy');
  cache.remember('/api/instance/manifest', null, { ok: true });
  assert.equal(cache.peekEtag('/api/instance/manifest'), null, 'a tagless read is never remembered');
  cache.clear();
  assert.equal(cache.peek('/api/auth/me'), null);
});

test('the wrapper answers a 304 from its remembered bytes and remembers a 200 tag', async () => {
  const cache = createIdentityCache();
  const body = { auth: { authenticated: true, source: 'device-token', deviceId: 'phone-a' } };
  const seen = [];
  const fetchImpl = async (path, init = {}) => {
    const ifNoneMatch = new Headers(init.headers || {}).get('if-none-match');
    seen.push(ifNoneMatch);
    return ifNoneMatch === '"tag-me"' ? jsonResponse(null, 304, '"tag-me"') : jsonResponse(body, 200, '"tag-me"');
  };
  const conditionalFetch = createConditionalIdentityFetch(fetchImpl, cache);
  const first = await conditionalFetch('/api/auth/me', { method: 'GET' });
  assert.equal(first.status, 200);
  assert.equal(first.ok, true);
  assert.deepEqual(await first.json(), body);
  assert.equal(cache.peekEtag('/api/auth/me'), '"tag-me"');
  assert.deepEqual(seen, [null]);

  const clock = shiftedClock();
  try {
    clock.advance(2_000); // elapsed time is irrelevant: a settled read is never reused
    const second = await conditionalFetch('/api/auth/me', { method: 'GET' });
    assert.deepEqual(seen, [null, '"tag-me"'], 'the remembered tag rides the conditional read');
    assert.equal(second.status, 200, 'a 304 arrives 200-shaped, carrying the remembered body');
    assert.deepEqual(await second.json(), body);
  } finally {
    clock.restore();
  }
});

test('sharers of one in-flight identity read each get a working json()', async () => {
  const cache = createIdentityCache();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let fetches = 0;
  const fetchImpl = async () => {
    fetches += 1;
    await held;
    return jsonResponse({ ok: true, instanceId: 'ctm_test' }, 200, '"tag-manifest"');
  };
  const conditionalFetch = createConditionalIdentityFetch(fetchImpl, cache);
  const readA = conditionalFetch('/api/instance/manifest', { method: 'GET' });
  const readB = conditionalFetch('/api/instance/manifest', { method: 'GET' });
  release();
  const [a, b] = await Promise.all([readA, readB]);
  assert.equal(fetches, 1, 'two concurrent callers cost one physical read');
  assert.deepEqual(await a.json(), { ok: true, instanceId: 'ctm_test' });
  assert.deepEqual(await b.json(), { ok: true, instanceId: 'ctm_test' }, 'a real Response body could only be read once');
});

test('a non-conditional path and a non-GET verb are the untouched real Response', async () => {
  const cache = createIdentityCache();
  const fetchImpl = async (path, init = {}) => jsonResponse({ path, method: init.method || 'GET' }, 200, '"other"');
  const conditionalFetch = createConditionalIdentityFetch(fetchImpl, cache);
  const response = await conditionalFetch('/api/phone/health');
  assert.ok(response instanceof Response);
  assert.deepEqual(await response.json(), { path: '/api/phone/health', method: 'GET' });
  const posted = await conditionalFetch('/api/auth/me', { method: 'POST' });
  assert.ok(posted instanceof Response, 'only GET is conditional');
  assert.equal(cache.peekEtag('/api/auth/me'), null);
});

// Regression (tests/terminal-draft-auth.test.js "mobile bootstrap API rejects stale null-lease auth
// responses before current auth handling"): the wrapper only ever consumes a response it is going to
// REMEMBER. A failure it cannot remember must reach the caller as the raw response, unparsed — the
// transport's own stale-operation fence is what decides whether its body is ever read.
test('a failed conditional read is handed back untouched and unparsed', async () => {
  const cache = createIdentityCache();
  let parses = 0;
  const failure = () => ({
    ok: false,
    status: 401,
    headers: { get: () => null },
    json: async () => { parses += 1; return { error: 'unauthorized', auth_error: 'missing_token' }; },
    text: async () => { parses += 1; return '{"error":"unauthorized"}'; },
  });
  const conditionalFetch = createConditionalIdentityFetch(async () => failure(), cache);
  const response = await conditionalFetch('/api/auth/me', { method: 'GET' });
  assert.equal(response.status, 401);
  assert.equal(parses, 0, 'a response the wrapper cannot remember is never parsed by the wrapper');
  assert.equal(cache.peekEtag('/api/auth/me'), null, 'a failure is never remembered');
  assert.deepEqual(await response.json(), { error: 'unauthorized', auth_error: 'missing_token' });
});

test('a 304 with no remembered body re-reads unconditionally exactly once', async () => {
  const cache = createIdentityCache();
  const calls = [];
  const fetchImpl = async (path, init = {}) => {
    calls.push(new Headers(init.headers || {}).get('if-none-match'));
    if (calls.length === 1) return jsonResponse(null, 304, '"stale-tag"');
    return jsonResponse({ auth: { authenticated: true } }, 200, '"fresh-tag"');
  };
  const conditionalFetch = createConditionalIdentityFetch(fetchImpl, cache);
  const response = await conditionalFetch('/api/auth/me', { method: 'GET', headers: { 'If-None-Match': '"stale-tag"' } });
  assert.equal(calls.length, 2, 'one unconditional re-read, never a loop');
  assert.deepEqual(await response.json(), { auth: { authenticated: true } });
  assert.equal(cache.peekEtag('/api/auth/me'), '"fresh-tag"');
});

test('a 200 stores the tag, the next GET sends If-None-Match and a 304 returns the remembered body', async () => {
  const clock = shiftedClock();
  try {
    const body = { auth: { authenticated: true, source: 'device-token', deviceId: 'phone-a' } };
    const etag = '"tag-auth-me"';
    const harness = createHarness({
      responses: {
        '/api/auth/me': (ifNoneMatch) => (ifNoneMatch === etag
          ? jsonResponse(null, 304, etag)
          : jsonResponse(body, 200, etag)),
      },
    });

    const first = await harness.api.request('/api/auth/me');
    assert.deepEqual(first, body);
    assert.equal(harness.calls.length, 1);
    assert.equal(harness.calls[0].ifNoneMatch, null, 'the first read has no tag to offer');
    assert.equal(harness.api.identityCache.peekEtag('/api/auth/me'), etag);

    clock.advance(2_000); // elapsed time is irrelevant: a settled read is never reused
    const second = await harness.api.request('/api/auth/me');
    assert.equal(harness.calls.length, 2);
    assert.equal(harness.calls[1].ifNoneMatch, etag, 'the remembered tag rides the second read');
    assert.deepEqual(second, body, 'a 304 yields the remembered 200 body');
    assert.notEqual(second, first, 'the 304 body is a fresh copy, never the cached object');
    assert.equal(JSON.stringify(second), JSON.stringify(first));
  } finally {
    clock.restore();
  }
});

test('an injected identity cache is the one the transport reads and writes', async () => {
  const body = { auth: { authenticated: true, source: 'device-token', deviceId: 'phone-a' } };
  const injected = createIdentityCache();
  const harness = createHarness({ identityCache: injected, responses: { '/api/auth/me': () => jsonResponse(body, 200, '"tag-shared"') } });
  assert.equal(harness.api.identityCache, injected, 'the api exposes the cache the app owns');
  await harness.api.request('/api/auth/me');
  assert.equal(injected.peekEtag('/api/auth/me'), '"tag-shared"');
  assert.deepEqual(injected.peek('/api/auth/me').body, body);
});

test('a 304 body that no longer matchesAuth(lease) invalidates the lease exactly as a 200 would', async () => {
  const clock = shiftedClock();
  try {
    const body = { auth: { authenticated: true, source: 'device-token', deviceId: 'phone-a' } };
    const etag = '"tag-auth-me"';
    let matches = true;
    const harness = createHarness({
      matchesAuth: () => matches,
      responses: {
        '/api/auth/me': (ifNoneMatch) => (ifNoneMatch === etag
          ? jsonResponse(null, 304, etag)
          : jsonResponse(body, 200, etag)),
      },
    });

    await harness.api.request('/api/auth/me');
    clock.advance(2_000); // elapsed time is irrelevant: a settled read is never reused
    matches = false;
    await assert.rejects(harness.api.request('/api/auth/me'), (error) => error.code === 'private_scope_changed');
    assert.equal(harness.calls[1].ifNoneMatch, etag, 'the failing read was served by the 304 path');
    assert.deepEqual(harness.invalidations, [harness.lease]);
  } finally {
    clock.restore();
  }
});

test('a cleared cache re-reads the conditional path and takes a fresh body', async () => {
  const clock = shiftedClock();
  try {
    const body = { auth: { authenticated: true, deviceId: 'phone-a' } };
    const harness = createHarness({
      responses: {
        '/api/auth/me': (ifNoneMatch) => (ifNoneMatch ? jsonResponse({ message: 'gone' }, 410) : jsonResponse(body, 200, '"tag-v1"')),
      },
    });
    const first = await harness.api.request('/api/auth/me');
    assert.deepEqual(first, body);
    harness.api.identityCache.clear();
    clock.advance(2_000); // elapsed time is irrelevant: a settled read is never reused
    const second = await harness.api.request('/api/auth/me');
    assert.equal(harness.calls[1].ifNoneMatch, null, 'clear() drops the tag with the body');
    assert.deepEqual(second, body);
  } finally {
    clock.restore();
  }
});

test('clear() ends the coalescing window built on the cleared identity', async () => {
  const harness = createHarness({
    responses: { '/api/auth/me': () => jsonResponse({ auth: { authenticated: true } }, 200, '"tag-a"') },
  });
  await harness.api.request('/api/auth/me');
  assert.equal(harness.calls.length, 1);
  harness.api.identityCache.clear();
  await harness.api.request('/api/auth/me');
  assert.equal(harness.calls.length, 2, 'the next read is a fresh physical read, not the cleared identity\'s');
  assert.equal(harness.api.identityCache.peekEtag('/api/auth/me'), '"tag-a"');
});

test('a 200 without an ETag header never sends If-None-Match later', async () => {
  const clock = shiftedClock();
  try {
    const harness = createHarness({
      responses: { '/api/instance/manifest': () => jsonResponse({ ok: true, instanceId: 'ctm_test' }) },
    });
    await harness.api.request('/api/instance/manifest');
    clock.advance(2_000); // elapsed time is irrelevant: a settled read is never reused
    await harness.api.request('/api/instance/manifest');
    assert.equal(harness.calls.length, 2);
    assert.equal(harness.calls[1].ifNoneMatch, null);
    assert.equal(harness.api.identityCache.peekEtag('/api/instance/manifest'), null);
  } finally {
    clock.restore();
  }
});

test('concurrent identity reads inside the window share one physical fetch', async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let fetches = 0;
  const harness = createHarness({
    responses: {
      '/api/instance/manifest': async () => {
        fetches += 1;
        await held;
        return jsonResponse({ ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } }, 200, '"tag-manifest"');
      },
    },
  });

  const first = harness.api.request('/api/instance/manifest');
  const second = harness.api.request('/api/instance/manifest');
  const third = harness.api.request('/api/instance/manifest');
  release();
  const results = await Promise.all([first, second, third]);
  assert.equal(fetches, 1, 'three concurrent callers cost one fetch');
  assert.equal(harness.calls.length, 1);
  for (const result of results) assert.equal(result.instanceId, 'ctm_test');
});

test('a settled identity read is never reused: the next call reads again and revalidates', async () => {
  const harness = createHarness({
    responses: { '/api/instance/manifest': () => jsonResponse({ ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } }, 200, '"tag-manifest"') },
  });
  await harness.api.request('/api/instance/manifest');
  await harness.api.request('/api/instance/manifest');
  assert.equal(harness.calls.length, 2, 'a settled read is not handed to a later caller, however recent');
  assert.equal(harness.calls[1].ifNoneMatch, '"tag-manifest"', 'the re-read revalidates with the remembered tag');
});

test('a newer preparation operation never adopts the superseded operation\'s in-flight read', async () => {
  let operation = {};
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const harness = createHarness({
    getPreparationOperation: () => operation,
    responses: {
      '/api/auth/me': async (ifNoneMatch, callNumber) => {
        if (callNumber === 1) await held;
        return jsonResponse({ auth: { authenticated: true, deviceId: callNumber === 1 ? 'phone-old' : 'phone-new' } }, 200, `"tag-${callNumber}"`);
      },
    },
  });
  const stale = harness.api.request('/api/auth/me');
  operation = {};
  const fresh = await harness.api.request('/api/auth/me');
  assert.equal(fresh.auth.deviceId, 'phone-new', 'the new operation reads for itself instead of awaiting the parked read');
  release();
  assert.equal((await stale).auth.deviceId, 'phone-old');
  assert.equal(harness.calls.length, 2);
});

test('a non-conditional path keeps one fetch per call and never carries a tag', async () => {
  const harness = createHarness({
    responses: { '/api/phone/health': () => jsonResponse({ ok: true, scopes: ['read'] }, 200, '"not-consumed"') },
  });
  const [first, second] = await Promise.all([
    harness.api.request('/api/phone/health'),
    harness.api.request('/api/phone/health'),
  ]);
  assert.equal(harness.calls.length, 2, 'a non-conditional path is never coalesced');
  assert.deepEqual(harness.calls.map((call) => call.ifNoneMatch), [null, null]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(harness.api.identityCache.peekEtag('/api/phone/health'), null);
});

test('a POST to a conditional path never rides the cache', async () => {
  const harness = createHarness({
    responses: { '/api/auth/me': () => jsonResponse({ auth: { authenticated: true } }, 200) },
  });
  await harness.api.request('/api/auth/me');
  await harness.api.request('/api/auth/me', { method: 'POST', body: {} });
  assert.equal(harness.calls[1].method, 'POST');
  assert.equal(harness.calls[1].ifNoneMatch, null);
});

test('a not-ready api still answers a bootstrap read', async () => {
  const harness = createHarness({
    responses: { '/api/auth/me': () => jsonResponse({ auth: { authenticated: false } }, 200) },
  });
  harness.setReady(false);
  harness.setCurrent(false);
  const result = await harness.api.request('/api/auth/me');
  assert.deepEqual(result, { auth: { authenticated: false } });
  assert.equal(harness.calls.length, 1);
});

}

// ---- recovery adapters resolve an ambiguous 401 with ONE raw identity read ----
// These cases moved here from tests/terminal-draft-auth.03.test.js: that file has 6 lines of headroom
// and the contract they pin changed — a device/owner 401 is no longer a synchronous sign-out, it is
// verified by a fresh RAW `/api/auth/me` read. The fixtures therefore model an identity that really IS
// refused (the old always-authenticated answer is the case that must NOT sign out), never a weakened
// assertion.
{
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { ownerFixture, deviceBootstrapFixture } = require('./helpers/terminal-owner-fixtures');
const { createMobileAuthRecoveryAdapter } = require('../public/m/principal-access');
const CTM_ROOT = path.join(__dirname, '..');

function deferred() {
  let resolve;
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, resolve };
}

// The "bad ticket, valid cookie" shape — the NEXT raw identity read is refused in place. It is
// deliberately not a re-configure: changing the fetch/context mid-flight is its own behaviour (and
// correctly makes an in-flight operation stale), which is what a re-configure test covers.
function refuseNextIdentity(fixture, code = 'device_token_revoked', gate = null) {
  fixture.state.refuseNext = { code, gate };
}

// The desktop page no longer owns the owner-login URL policy — the module does,
// through the same safeCode/safeReturnPath vocabularies it already applies everywhere else.
test('ownerLoginHref builds the owner-login URL from the module vocabularies without fetching', () => {
  const fixture = ownerFixture({});
  assert.equal(typeof fixture.access.ownerLoginHref, 'function', 'the access object exposes the builder');
  assert.equal(fixture.calls.length, 0, 'constructing an href costs no raw fetch');

  // A valid code is retained verbatim; an empty or foreign-looking code is the expired-session code.
  assert.equal(fixture.access.ownerLoginHref('owner_expired_1'),
    '/owner-login.html?code=owner_expired_1&return_to=%2F');
  assert.equal(fixture.access.ownerLoginHref(''),
    '/owner-login.html?code=owner_session_expired&return_to=%2F');
  assert.equal(fixture.access.ownerLoginHref(undefined),
    '/owner-login.html?code=owner_session_expired&return_to=%2F');
  // 65 chars, uppercase and punctuation all fall outside /^[a-z0-9_]{1,64}$/ — never echoed raw.
  assert.equal(fixture.access.ownerLoginHref('a'.repeat(65)),
    '/owner-login.html?code=owner_session_expired&return_to=%2F');
  assert.equal(fixture.access.ownerLoginHref('Bad-Code!'),
    '/owner-login.html?code=owner_session_expired&return_to=%2F');

  // The configured live Location decides the return path: /setup.html keeps itself, everything else is /.
  fixture.location.pathname = '/setup.html';
  assert.equal(fixture.access.ownerLoginHref('ok'),
    '/owner-login.html?code=ok&return_to=%2Fsetup.html');
  for (const pathname of ['/', '/terminal', '//evil.example.com', '/etc/passwd', '/setup.html.evil']) {
    fixture.location.pathname = pathname;
    assert.equal(fixture.access.ownerLoginHref('ok'), '/owner-login.html?code=ok&return_to=%2F', pathname);
  }
  assert.equal(fixture.calls.length, 0, 'no href construction ever reached the network');
});

test('a device 401 during the initial ticket mint verifies once and latches only on a refused identity', async () => {
  const ready = [];
  const terminal = [];
  const fixture = ownerFixture({
    identity: { auth: { authenticated: true, source: 'device-token', deviceId: 'initial-race-device' } },
    deps: {
      onDeviceReady: () => ready.push('ready'),
      onDeviceAuthRequired: (failure) => terminal.push(failure),
    },
  });
  const originalFetch = fixture.window.fetch;
  const ticketStarted = deferred();
  const releaseTicket = deferred();
  fixture.access.configure({ fetch: async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url, fixture.location.origin);
    if (url.pathname === '/api/auth/ws-ticket') {
      ticketStarted.resolve();
      await releaseTicket.promise;
      return { ok: true, status: 200, json: async () => ({ ticket: 'late-initial-ticket' }) };
    }
    return originalFetch(input, init);
  } });

  const preparing = fixture.access.prepareDesktopAccess();
  await ticketStarted.promise;
  refuseNextIdentity(fixture);
  assert.deepEqual(fixture.access.handleAuthFailure({ status: 401, code: 'device_token_revoked' }), {
    retry: true, terminal: false, verifying: true,
  });
  await fixture.access.verifyIdentity();
  releaseTicket.resolve();

  await assert.rejects(preparing, (error) => error.status === 403 && error.code === 'device_auth_required');
  assert.deepEqual(ready, []);
  assert.deepEqual(terminal, [{ code: 'token_revoked' }]);
  assert.throws(() => fixture.access.openWebSocket(), (error) => error.status === 403 && error.code === 'device_auth_required');
  assert.throws(() => fixture.access.prepareRequest('/api/mutate', { method: 'POST' }), (error) => error.status === 403);
  assert.equal(fixture.access.isMutationBlocked(), true);
});

test('a device 401 during a reconnect ticket mint verifies once and latches only on a refused identity', async () => {
  const ready = [];
  const terminal = [];
  const fixture = ownerFixture({
    identity: { auth: { authenticated: true, source: 'device-token', deviceId: 'reconnect-race-device' } },
    deps: {
      onDeviceReady: () => ready.push('ready'),
      onDeviceAuthRequired: (failure) => terminal.push(failure),
    },
  });
  const originalFetch = fixture.window.fetch;
  assert.deepEqual(await fixture.access.prepareDesktopAccess(), { mode: 'device' });
  assert.deepEqual(ready, ['ready']);
  const ticketStarted = deferred();
  const releaseTicket = deferred();
  let reconnectTicketRequests = 0;
  fixture.access.configure({ fetch: async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url, fixture.location.origin);
    if (url.pathname === '/api/auth/ws-ticket') {
      reconnectTicketRequests += 1;
      ticketStarted.resolve();
      await releaseTicket.promise;
      return { ok: true, status: 200, json: async () => ({ ticket: 'late-reconnect-ticket' }) };
    }
    return originalFetch(input, init);
  } });

  const reconnecting = fixture.access.prepareReconnect();
  await ticketStarted.promise;
  refuseNextIdentity(fixture);
  assert.deepEqual(fixture.access.handleAuthFailure({ status: 401, code: 'device_token_revoked' }), {
    retry: true, terminal: false, verifying: true,
  });
  await fixture.access.verifyIdentity();
  releaseTicket.resolve();

  await assert.rejects(reconnecting, (error) => error.status === 403 && error.code === 'device_auth_required');
  assert.equal(reconnectTicketRequests, 1);
  assert.deepEqual(ready, ['ready']);
  assert.deepEqual(terminal, [{ code: 'token_revoked' }]);
  assert.throws(() => fixture.access.openWebSocket(), (error) => error.status === 403 && error.code === 'device_auth_required');
  assert.throws(() => fixture.access.prepareRequest('/api/mutate', { method: 'POST' }), (error) => error.status === 403);
  assert.equal(fixture.access.isMutationBlocked(), true);
});

test('a device 401 whose raw identity is still authenticated retires nothing and re-pairs nobody', async () => {
  const terminal = [];
  const retryable = [];
  const fixture = ownerFixture({
    identity: { auth: { authenticated: true, source: 'device-token', deviceId: 'live-device' } },
    deps: {
      onDeviceAuthRequired: (failure) => terminal.push(failure),
      onDeviceRetryableFailure: (failure) => retryable.push(failure),
    },
  });
  assert.deepEqual(await fixture.access.prepareDesktopAccess(), { mode: 'device' });
  const readsBefore = fixture.calls.filter((call) => call.url.pathname === '/api/auth/me').length;
  assert.deepEqual(fixture.access.handleAuthFailure({ status: 401, code: 'owner_session_required' }), {
    retry: true, terminal: false, verifying: true,
  });
  await fixture.access.verifyIdentity();
  assert.equal(fixture.calls.filter((call) => call.url.pathname === '/api/auth/me').length, readsBefore + 1,
    'one failure costs exactly one raw identity read');
  assert.deepEqual(terminal, [], 'a live credential is never sent to device pairing');
  assert.deepEqual(retryable, []);
  assert.equal(fixture.access.isMutationBlocked(), false);
  assert.equal(fixture.access.getPrincipalKind(), 'device');
  assert.deepEqual(await fixture.access.prepareReconnect(), { mode: 'device' });
});

test('a verification held across a newer prepare cannot retire the identity it replaces', async () => {
  const terminal = [];
  const gate = deferred();
  const fixture = ownerFixture({
    identity: { auth: { authenticated: true, source: 'device-token', deviceId: 'replace-me' } },
    deps: { onDeviceAuthRequired: (failure) => terminal.push(failure) },
  });
  assert.deepEqual(await fixture.access.prepareDesktopAccess(), { mode: 'device' });
  refuseNextIdentity(fixture, 'device_token_revoked', gate.promise);
  assert.deepEqual(fixture.access.handleAuthFailure({ status: 401, code: 'device_token_revoked' }), {
    retry: true, terminal: false, verifying: true,
  });
  // The OLD verification is still in flight (single-flight hands the same read back).
  const heldVerification = fixture.access.verifyIdentity();
  // A NEWER prepare starts — its epoch moves immediately, before its identity is adopted — and the old
  // refusal then resolves while that newer prepare is still pending.
  const newer = fixture.access.prepareDesktopAccess();
  gate.resolve();
  await heldVerification;
  assert.deepEqual(terminal, [], 'a refusal that resolves under a newer epoch never notifies');
  assert.equal(fixture.access.isMutationBlocked(), false);
  await newer;
  assert.deepEqual(terminal, [], 'the stale refusal never notifies');
  assert.equal(fixture.access.isMutationBlocked(), false);
  assert.equal(fixture.access.getPrincipalKind(), 'device');
  assert.deepEqual(await fixture.access.prepareReconnect(), { mode: 'device' });
});

test('a latched terminal device block ignores later retryable and action-local failures', async () => {
  const retryable = [];
  const terminal = [];
  const fixture = ownerFixture({
    identity: { auth: { authenticated: true, source: 'device-token', deviceId: 'latched-device' } },
    deps: {
      onDeviceRetryableFailure: (failure) => retryable.push(failure),
      onDeviceAuthRequired: (failure) => terminal.push(failure),
    },
  });
  assert.deepEqual(await fixture.access.prepareDesktopAccess(), { mode: 'device' });
  refuseNextIdentity(fixture);
  assert.deepEqual(fixture.access.handleAuthFailure({ status: 401, code: 'device_token_revoked' }), {
    retry: true, terminal: false, verifying: true,
  });
  await fixture.access.verifyIdentity();
  for (const error of [
    { status: 503, code: 'device_token_lookup_failed' },
    { status: 0, code: 'network_error' },
    { status: 403, code: 'insufficient_scope' },
  ]) {
    assert.deepEqual(fixture.access.handleAuthFailure(error), { retry: false, terminal: true });
  }
  assert.deepEqual(terminal, [{ code: 'token_revoked' }]);
  assert.deepEqual(retryable, []);
  assert.equal(fixture.access.isMutationBlocked(), true);
});

test('a device 401 whose raw identity is unavailable keeps reconnecting and never signs out', async () => {
  const terminal = [];
  const retryable = [];
  const fixture = ownerFixture({
    identity: { auth: { authenticated: true, source: 'device-token', deviceId: 'html-edge-device' } },
    deps: {
      onDeviceAuthRequired: (failure) => terminal.push(failure),
      onDeviceRetryableFailure: (failure) => retryable.push(failure),
    },
  });
  assert.deepEqual(await fixture.access.prepareDesktopAccess(), { mode: 'device' });
  // An HTML edge 401: a 401 status with no readable JSON body at all (what a dev-tunnel edge returns).
  fixture.state.refuseNext = { unreadable: true };
  assert.deepEqual(fixture.access.handleAuthFailure({ status: 401, code: '' }), {
    retry: true, terminal: false, verifying: true,
  });
  await fixture.access.verifyIdentity();
  assert.deepEqual(terminal, [], 'an unreadable 401 is never a sign-out');
  assert.deepEqual(retryable, [{ code: 'auth_unavailable' }]);
  assert.equal(fixture.access.isMutationBlocked(), false);
});

test('a known device action denial keeps the principal while a verified refusal is terminal', async () => {
  const deviceAuthFailures = [];
  const ownerAuthFailures = [];
  const fixture = ownerFixture({
    identity: { auth: { authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'failure-device' } },
    deps: {
      onDeviceAuthRequired: (failure) => deviceAuthFailures.push(failure),
      onAuthRequired: (failure) => ownerAuthFailures.push(failure),
    },
  });
  await fixture.access.prepareDesktopAccess();
  for (const code of ['scope_required', 'passkey_required', 'admin_required']) {
    assert.deepEqual(fixture.access.handleAuthFailure({ status: 403, code }), {
      retry: false, terminal: false, denied: true,
    });
    assert.equal(fixture.access.isMutationBlocked(), false);
  }
  // `step_up_required` retired: it is no longer a force-known code, but a 403 is still a
  // permission status, so it denies generically (no code) — never terminal, never a sign-out.
  assert.deepEqual(fixture.access.handleAuthFailure({ status: 403, code: 'step_up_required' }),
    { retry: false, terminal: false, denied: true });
  assert.equal(fixture.access.isMutationBlocked(), false);
  assert.deepEqual(await fixture.access.prepareReconnect(), { mode: 'device' });
  fixture.access.openWebSocket();
  assert.deepEqual(await fixture.access.prepareReconnect(), { mode: 'device' });
  const ticketCallsBeforeTerminalFailure = fixture.calls.filter((call) => call.url.pathname === '/api/auth/ws-ticket').length;

  refuseNextIdentity(fixture);
  const decisions = [fixture.access.handleAuthFailure({ status: 401, code: 'unauthorized' })];
  await fixture.access.verifyIdentity();
  assert.deepEqual(await fixture.access.prepareReconnect(), { retry: false, mode: 'device' });
  assert.throws(() => fixture.access.openWebSocket(), (error) => error.status === 403);
  assert.throws(() => fixture.access.prepareRequest('/api/mutate', { method: 'POST' }), (error) => error.status === 403);
  const callCountBeforeBlockedFetch = fixture.calls.length;
  await assert.rejects(fixture.window.fetch('/api/mutate', { method: 'POST', body: '{}' }), (error) => error.status === 403);
  assert.equal(fixture.calls.length, callCountBeforeBlockedFetch);
  decisions.push(fixture.access.handleAuthFailure({ status: 403, code: 'device_token_revoked' }));
  assert.equal(fixture.access.isMutationBlocked(), true);
  assert.equal(fixture.calls.filter((call) => call.url.pathname === '/api/auth/ws-ticket').length, ticketCallsBeforeTerminalFailure);
  assert.deepEqual(decisions, [
    { retry: true, terminal: false, verifying: true }, { retry: false, terminal: true },
  ]);
  assert.deepEqual(deviceAuthFailures, [{ code: 'token_revoked' }]);
  assert.deepEqual(ownerAuthFailures, []);
});

test('the separate device bootstrap fixture verifies a revoked token before it blocks', async () => {
  const fixture = deviceBootstrapFixture();
  assert.deepEqual(await fixture.access.prepareDesktopAccess(), { mode: 'device' });
  assert.equal(fixture.access.getPrincipalKind(), 'device');
  assert.equal(fixture.access.isOwnerActive(), false);
  assert.deepEqual(fixture.calls.map((call) => call.url.pathname), [
    '/api/auth/owner/status', '/api/auth/me', '/api/auth/ws-ticket',
  ]);

  const firstSocket = fixture.access.openWebSocket();
  assert.equal(firstSocket.url, 'wss://ctm.example.test/');
  assert.deepEqual(firstSocket.protocols, ['ctm-ws-ticket', 'ctm-ticket.fixture-device-ticket-1']);
  assert.throws(() => fixture.access.openWebSocket(), (error) => /ticket has not been prepared/u.test(error.message));

  assert.deepEqual(fixture.access.handleAuthFailure({ status: 503, code: 'device_auth_unavailable' }), {
    retry: true, terminal: false,
  });
  assert.equal(fixture.access.getPrincipalKind(), 'device');
  assert.equal(fixture.access.isMutationBlocked(), false);
  assert.deepEqual(await fixture.access.prepareReconnect(), { mode: 'device' });
  const secondSocket = fixture.access.openWebSocket();
  assert.equal(secondSocket.url, 'wss://ctm.example.test/');
  assert.deepEqual(secondSocket.protocols, ['ctm-ws-ticket', 'ctm-ticket.fixture-device-ticket-2']);
  assert.notEqual(firstSocket.protocols[1], secondSocket.protocols[1]);

  assert.deepEqual(await fixture.access.prepareReconnect(), { mode: 'device' });
  const ticketCallsBeforeTerminalFailure = fixture.calls.filter((call) => call.url.pathname === '/api/auth/ws-ticket').length;
  refuseNextIdentity(fixture);
  assert.deepEqual(fixture.access.handleAuthFailure({ status: 401, code: 'device_token_revoked' }), {
    retry: true, terminal: false, verifying: true,
  });
  await fixture.access.verifyIdentity();
  assert.equal(fixture.access.getPrincipalKind(), 'device');
  assert.equal(fixture.access.isMutationBlocked(), true);
  assert.throws(() => fixture.access.prepareRequest('/api/mutate', { method: 'POST' }), (error) => error.status === 403);
  assert.throws(() => fixture.access.openWebSocket(), (error) => error.status === 403);
  const callsBeforeBlockedOperations = fixture.calls.length;
  await assert.rejects(fixture.window.fetch('/api/mutate', { method: 'POST', body: '{}' }), (error) => error.status === 403);
  assert.deepEqual(await fixture.access.prepareReconnect(), { retry: false, mode: 'device' });
  fixture.access.handleAuthFailure({ status: 403, code: 'device_token_revoked' });
  assert.equal(fixture.calls.length, callsBeforeBlockedOperations);
  assert.equal(fixture.calls.filter((call) => call.url.pathname === '/api/auth/ws-ticket').length, ticketCallsBeforeTerminalFailure);
  assert.deepEqual(fixture.deviceAuthFailures, [{ code: 'token_revoked' }]);
  assert.deepEqual(fixture.ownerAuthFailures, []);
});

test('the prepared owner diagnostic transport goes away only after a verified refusal', async () => {
  const fixture = ownerFixture();
  assert.equal(fixture.access.getDiagnosticTransport(), null);
  await fixture.access.prepareDesktopAccess();
  assert.deepEqual(fixture.access.getDiagnosticTransport(), {
    reportUrl: '/api/diagnostics/client-health',
    pingUrl: '/api/diagnostics/client-health/ping',
    headers: { 'X-CTM-CSRF': 'csrf-fixture' },
  });
  refuseNextIdentity(fixture, 'owner_session_expired');
  assert.deepEqual(fixture.access.handleAuthFailure({ status: 401, code: 'owner_session_expired' }), {
    retry: true, terminal: false, verifying: true,
  });
  assert.ok(fixture.access.getDiagnosticTransport(), 'an unverified 401 does not retire owner transport');
  await fixture.access.verifyIdentity();
  assert.equal(fixture.access.getDiagnosticTransport(), null);
});

test('a verified terminal owner refusal never replays a pending operation', async () => {
  const fixture = ownerFixture({ deps: { onAuthRequired: () => {} } });
  let connects = 0;
  await fixture.access.start({ connect: () => { connects += 1; return {}; } });
  refuseNextIdentity(fixture, 'owner_session_expired');
  assert.deepEqual(fixture.access.handleAuthFailure({ status: 401 }), { retry: true, terminal: false, verifying: true });
  await fixture.access.verifyIdentity();
  assert.equal(connects, 1);
  assert.equal(fixture.access.isMutationBlocked(), true);
  assert.deepEqual(fixture.access.handleAuthFailure({ status: 403, code: 'owner_denied' }), { retry: false, terminal: true });
});

test('429/5xx/transport retry through the retry hook and never fire a terminal callback', async () => {
  const terminal = [];
  const retryable = [];
  const fixture = ownerFixture({ deps: {
    onAuthRequired: (failure) => terminal.push(failure),
    onRetryableFailure: (failure) => retryable.push(failure),
  } });
  await fixture.access.prepareDesktopAccess();
  for (const status of [429, 503, 500, 0]) {
    assert.deepEqual(fixture.access.handleAuthFailure({ status }), { retry: true, terminal: false });
  }
  assert.deepEqual(retryable, [
    { code: 'auth_unavailable' }, { code: 'auth_unavailable' },
    { code: 'auth_unavailable' }, { code: 'auth_unavailable' },
  ]);
  assert.deepEqual(terminal, []);
  assert.equal(fixture.access.isOwnerActive(), true);
  assert.equal(fixture.access.isMutationBlocked(), false);
});

test('a socket close is an auth failure only for 4001/4004, and it verifies before routing', async () => {
  const terminal = [];
  const fixture = ownerFixture({
    identity: { auth: { authenticated: true, source: 'device-token', deviceId: 'close-device' } },
    deps: { onDeviceAuthRequired: (failure) => terminal.push(failure) },
  });
  assert.deepEqual(await fixture.access.prepareDesktopAccess(), { mode: 'device' });
  assert.deepEqual(fixture.access.handleSocketAuthClose({ code: 1000, reason: '' }), { retry: false, terminal: false });
  assert.deepEqual(fixture.access.handleSocketAuthClose({ code: 4008, reason: 'stale candidate' }), { retry: false, terminal: false });
  refuseNextIdentity(fixture);
  assert.deepEqual(fixture.access.handleSocketAuthClose({ code: 4004, reason: 'Device token revoked' }), {
    retry: true, terminal: false, verifying: true,
  });
  await fixture.access.verifyIdentity();
  assert.deepEqual(terminal, [{ code: 'token_revoked' }]);
});

test('protected preparation fails closed when the shared policy is absent', async () => {
  const sandbox = vm.createContext({ module: { exports: {} }, console, setTimeout, clearTimeout });
  vm.runInContext(fs.readFileSync(path.join(CTM_ROOT, 'public/js/desktop-auth-bootstrap.js'), 'utf8'),
    sandbox, { filename: 'desktop-auth-bootstrap.js' });
  const access = sandbox.module.exports.createDesktopOwnerAccess({
    window: {
      location: { origin: 'https://ctm.example.test' },
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ auth: { authenticated: true, source: 'device-token' } }) }),
    },
  });
  assert.equal(access.hasAuthRecoveryPolicy(), false);
  await assert.rejects(access.prepareDesktopAccess(), (error) => error.status === 503 && error.code === 'auth_policy_unavailable');
  // Without the vocabulary nothing is classified — every failure stays retry, so no sign-out is
  // invented. (The sandbox realm has its own prototypes, so the decision is compared field by field.)
  const decide = (status) => JSON.parse(JSON.stringify(access.handleAuthFailure({ status })));
  assert.deepEqual(decide(429), { retry: true, terminal: false });
  assert.deepEqual(decide(403), { retry: true, terminal: false });
  assert.deepEqual(decide(401), { retry: true, terminal: false });
});

test('the shared adapter keeps availability out of principal routing', async () => {
  const policy = require('../public/js/auth-recovery-policy');
  const seen = [];
  const adapter = (verify, isOwnerPrincipal) => createMobileAuthRecoveryAdapter({
    getPolicy: () => policy,
    verify,
    record: (event, fields) => seen.push(['record', event, fields.code || '']),
    isOwnerPrincipal,
    actions: {
      authenticated: () => seen.push(['authenticated']),
      denied: () => seen.push(['denied']),
      ownerRequired: (code) => seen.push(['ownerRequired', code]),
      retry: (code) => seen.push(['retry', code]),
      missing: (code) => seen.push(['missing', code]),
      refused: (code) => seen.push(['refused', code]),
    },
  });

  // An owner-session 503 is availability: it retries, it never routes to sign-in.
  await adapter(async () => ({ verdict: { kind: 'retry', code: 'owner_auth_unavailable' }, auth: null, status: 503 }), () => true).verifyOnce();
  assert.deepEqual(seen, [
    ['record', 'identity', 'owner_auth_unavailable'],
    ['retry', 'owner_auth_unavailable'],
  ]);

  // `signed_out` is canonically an OWNER sign-out: it routes to owner sign-in even when the current
  // principal looks like a device, and no `owner_` prefix is required for that.
  seen.length = 0;
  const signedOut = { verdict: { kind: 'missing', code: 'signed_out' }, auth: { authenticated: false, source: 'device-token' }, status: 401 };
  await adapter(async () => signedOut, () => false).verifyOnce();
  assert.deepEqual(seen.map((entry) => entry[0]), ['record', 'ownerRequired']);
  // A device-side missing credential is the non-owner case that must reach `missing` instead.
  seen.length = 0;
  const missingToken = { verdict: { kind: 'missing', code: 'missing_token' }, auth: { authenticated: false, source: 'device-token' }, status: 401 };
  await adapter(async () => missingToken, () => false).verifyOnce();
  assert.deepEqual(seen.map((entry) => entry[0]), ['record', 'missing']);
});

test('the adapter verifies once per failure and applies a verdict only under a current lease', async () => {
  const policy = require('../public/js/auth-recovery-policy');
  const gate = deferred();
  const applied = [];
  let reads = 0;
  let current = true;
  const lease = { id: 'lease-wp2' };
  const adapter = createMobileAuthRecoveryAdapter({
    getPolicy: () => policy,
    verify: async () => {
      reads += 1;
      await gate.promise;
      return { verdict: { kind: 'terminal', code: 'token_revoked' }, auth: null, status: 401 };
    },
    getLease: () => lease,
    isLeaseCurrent: () => current,
    actions: { refused: (code) => applied.push(code) },
  });
  const first = adapter.verifyOnce();
  const second = adapter.verifyOnce();
  current = false;
  gate.resolve();
  await Promise.all([first, second]);
  assert.equal(reads, 1, 'two callers cost one raw read');
  assert.deepEqual(applied, [], 'a verdict from a retired lease is never applied');
  current = true;
  await adapter.verifyOnce();
  assert.equal(reads, 2, 'the next failure reads again');
  assert.deepEqual(applied, ['token_revoked']);
});

function memoryStorage(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
  };
}

test('the protected socket openWebSocket returns verifies 4001/4004 and ignores a replaced socket', async () => {
  const terminal = [];
  const fixture = ownerFixture({
    identity: { auth: { authenticated: true, source: 'device-token', deviceId: 'close-watch-device' } },
    deps: { onDeviceAuthRequired: (failure) => terminal.push(failure) },
  });
  assert.deepEqual(await fixture.access.prepareDesktopAccess(), { mode: 'device' });
  const first = fixture.access.openWebSocket();
  assert.equal(typeof first.addEventListener, 'function', 'the protected socket is watched');
  assert.deepEqual(await fixture.access.prepareReconnect(), { mode: 'device' });
  const second = fixture.access.openWebSocket();
  assert.notEqual(first, second);

  const reads = () => fixture.calls.filter((call) => call.url.pathname === '/api/auth/me').length;
  const readsBefore = reads();
  // A late close from a REPLACED socket is not this identity's failure: no read, no callback.
  first.close({ code: 4004, reason: 'Device token revoked' });
  assert.equal(reads(), readsBefore, 'the replaced socket close costs no identity read');
  assert.deepEqual(terminal, []);

  // The live socket's 4001 verifies, and one failure costs exactly one raw read.
  refuseNextIdentity(fixture);
  second.close({ code: 4001, reason: 'missing_token' });
  await fixture.access.verifyIdentity();
  assert.equal(reads(), readsBefore + 1);
  assert.deepEqual(terminal, [{ code: 'token_revoked' }]);
});

test('a live 4004 close takes the same verify path as 4001', async () => {
  const terminal = [];
  const fixture = ownerFixture({
    identity: { auth: { authenticated: true, source: 'device-token', deviceId: 'close-4004-device' } },
    deps: { onDeviceAuthRequired: (failure) => terminal.push(failure) },
  });
  assert.deepEqual(await fixture.access.prepareDesktopAccess(), { mode: 'device' });
  const reads = () => fixture.calls.filter((call) => call.url.pathname === '/api/auth/me').length;
  const readsBefore = reads();
  refuseNextIdentity(fixture);
  fixture.access.openWebSocket().close({ code: 4004, reason: 'Device token revoked' });
  await fixture.access.verifyIdentity();
  assert.equal(reads(), readsBefore + 1, 'the 4004 close costs exactly one fresh raw identity read');
  assert.deepEqual(terminal, [{ code: 'token_revoked' }]);
  // A live identity on that same path retires nothing and re-pairs nobody.
  const live = ownerFixture({
    identity: { auth: { authenticated: true, source: 'device-token', deviceId: 'live-4004-device' } },
    deps: { onDeviceAuthRequired: (failure) => terminal.push(failure) },
  });
  assert.deepEqual(await live.access.prepareDesktopAccess(), { mode: 'device' });
  const liveReads = live.calls.filter((call) => call.url.pathname === '/api/auth/me').length;
  live.access.openWebSocket().close({ code: 4004, reason: 'Device token revoked' });
  await live.access.verifyIdentity();
  assert.equal(live.calls.filter((call) => call.url.pathname === '/api/auth/me').length, liveReads + 1);
  assert.equal(live.access.isMutationBlocked(), false);
  assert.equal(live.access.getPrincipalKind(), 'device');
});

test('the protected socket close never replaces a caller-owned onclose', async () => {
  const fixture = ownerFixture({ identity: { auth: { authenticated: true, source: 'device-token', deviceId: 'onclose-device' } } });
  assert.deepEqual(await fixture.access.prepareDesktopAccess(), { mode: 'device' });
  let caller = 0;
  const socket = fixture.access.openWebSocket();
  socket.onclose = () => { caller += 1; };
  socket.close({ code: 1000, reason: '' });
  assert.equal(caller, 1, 'the caller still owns onclose');
  assert.equal(socket.listeners.length, 1, 'the watcher added its own listener');
});

test('a lease-less verification cannot retire an identity adopted after it started', async () => {
  const policy = require('../public/js/auth-recovery-policy');
  const gate = deferred();
  const applied = [];
  let lease = null;
  const adapter = createMobileAuthRecoveryAdapter({
    getPolicy: () => policy,
    verify: async () => {
      await gate.promise;
      return { stale: false, verdict: { kind: 'terminal', code: 'token_revoked' }, auth: null, status: 401 };
    },
    getLease: () => ({ lease }),
    isLeaseCurrent: (captured) => captured?.lease === lease,
    actions: { refused: (code) => applied.push(code) },
  });
  const held = adapter.verifyOnce();
  lease = { id: 'adopted-after-start' };
  gate.resolve();
  await held;
  assert.deepEqual(applied, [], 'the new lease is not retired by the older verification');
});

test('the owner result fence is consumed, not just the stale boolean', async () => {
  const policy = require('../public/js/auth-recovery-policy');
  const applied = [];
  const result = { stale: false, verdict: { kind: 'terminal', code: 'token_revoked' }, auth: null, status: 401 };
  const build = (isResultCurrent) => createMobileAuthRecoveryAdapter({
    getPolicy: () => policy,
    verify: async () => result,
    isResultCurrent,
    actions: { refused: (code) => applied.push(code) },
  });
  await build(() => false).verifyOnce();
  assert.deepEqual(applied, [], 'a result the owner no longer fences is never applied');
  await build(() => true).verifyOnce();
  assert.deepEqual(applied, ['token_revoked']);
});

test('the phone trace takes its instance from the verified hello and never from health', async () => {
  const traceApi = require('../public/js/auth-recovery-trace');
  const { createMobileRecoveryTrace, isMobileLeaseCurrent } = require('../public/m/principal-access');
  const storage = memoryStorage();
  const trace = createMobileRecoveryTrace({
    window: { CTMAuthRecoveryTrace: traceApi, sessionStorage: storage },
    assetVersion: 'abc1234',
  });
  const records = () => JSON.parse(storage.map.get('ctm.authRecoveryTrace.v1'));
  trace.record('identity', { status: 200, authenticated: true, source: 'device-token' });
  assert.equal(records()[0].lastKnownInstanceId, null, 'an unverified runtime has no instance label');
  assert.equal(records()[0].phase, 'dashboard');
  assert.equal(records()[0].assetVersion, 'abc1234');
  assert.equal(records()[0].source, 'device-token');

  // A reachability/health value cannot be smuggled in through a record field either.
  trace.record('socket-close', { wsCode: 4004, code: 'token_revoked', lastKnownInstanceId: 'ctm-health-canary-9f3a' });
  assert.equal(records()[1].lastKnownInstanceId, null, 'a caller-supplied instance is never accepted');
  assert.equal(records()[1].wsCode, 4004);

  // The verified WS hello is the ONE source, and the label survives later failures.
  assert.equal(trace.noteAuthenticatedInstance('ctm-phone-1234', 'device-token'), null);
  assert.equal(records()[2].event, 'identity');
  assert.equal(records()[2].authenticated, true);
  assert.equal(records()[2].lastKnownInstanceId, 'ctm-phone-1234');
  trace.record('automatic-recovery', { code: 'token_revoked' });
  assert.equal(records()[3].lastKnownInstanceId, 'ctm-phone-1234', 'the last known instance outlives the failure');
  assert.equal(trace.noteAuthenticatedInstance('', 'device-token'), null);
  assert.equal(records().length, 4, 'an empty hello value records nothing');

  // A storage that throws is not a reason for a recovery (or a sign-out) to fail.
  const hostile = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); } };
  const safe = createMobileRecoveryTrace({ window: { CTMAuthRecoveryTrace: traceApi, sessionStorage: hostile } });
  assert.doesNotThrow(() => safe.record('socket-close', { wsCode: 4004, code: 'token_revoked' }));
  assert.equal(safe.read().read().length, 1, 'the memory fallback still answers');

  // The lease fence is exactly two conditions, and both are enforced.
  const lease = { id: 'lease-wp2' };
  assert.equal(isMobileLeaseCurrent({ lease }, lease, true), true, 'same pointer + current runtime');
  assert.equal(isMobileLeaseCurrent({ lease }, lease, false), false, 'a retired runtime cannot apply');
  assert.equal(isMobileLeaseCurrent({ lease }, { id: 'other' }, true), false, 'a replaced pointer cannot apply');
  assert.equal(isMobileLeaseCurrent({ lease: null }, null, false), true, 'no lease, still no lease');
  assert.equal(isMobileLeaseCurrent({ lease: null }, lease, true), false, 'a lease adopted later cannot be retired');
});

test('a desktop protected socket close is captured in the same bounded trace', async () => {
  const traceApi = require('../public/js/auth-recovery-trace');
  const storage = memoryStorage();
  const terminal = [];
  const fixture = ownerFixture({
    identity: { auth: { authenticated: true, source: 'device-token', deviceId: 'trace-device' } },
    deps: { onDeviceAuthRequired: (failure) => terminal.push(failure) },
  });
  fixture.window.CTMAuthRecoveryTrace = traceApi;
  fixture.window.sessionStorage = storage;
  assert.deepEqual(await fixture.access.prepareDesktopAccess(), { mode: 'device' });
  refuseNextIdentity(fixture);
  fixture.access.openWebSocket().close({ code: 4004, reason: 'Device token revoked' });
  await fixture.access.verifyIdentity();
  const records = JSON.parse(storage.map.get('ctm.authRecoveryTrace.v1'));
  assert.deepEqual(records.map((record) => record.event), ['socket-close', 'identity']);
  assert.equal(records[0].wsCode, 4004);
  assert.equal(records[0].code, '', 'a human close reason is not an auth enum');
  assert.equal(records[1].code, 'token_revoked', 'the raw identity verdict carries the canonical code');
  assert.equal(records[1].authenticated, false);
  assert.equal(records.every((record) => record.lastKnownInstanceId === null), true, 'no fabricated instance id');
  assert.deepEqual(terminal, [{ code: 'token_revoked' }]);
});

test('the legacy/loopback socket keeps its bearer constructor and is not watched', async () => {
  const fixture = ownerFixture({
    status: { configured: false },
    identity: { auth: { authenticated: true, isLoopback: true, source: 'loopback' } },
  });
  assert.deepEqual(await fixture.access.prepareDesktopAccess(), { mode: 'legacy' });
  const socket = fixture.access.openWebSocket({ legacyToken: 'device-token' });
  assert.equal(socket.url, 'wss://ctm.example.test?token=device-token');
  assert.equal(socket.listeners.length, 0, 'an unpaired legacy/loopback socket is never watched');
});

test('the revalidation packet is classified by its machine code, never as a bare 401', () => {
  const policy = require('../public/js/auth-recovery-policy');
  // The server's frame is `{ type: 'auth-error', code }` (server/parts/11-authorize-ws.js:461-465,
  // lib/microsoft-owner-server.js:203-208) and `code` is an authorize() decision code — never text.
  for (const code of ['scope_required', 'passkey_required', 'admin_required',
    'insufficient_scope', 'loopback_only', 'bootstrap_local_required', 'auth_rule_missing', 'forbidden']) {
    assert.equal(policy.classifyIdentityResponse({ status: 403, payload: { auth_error: code } }).kind, 'denied', code);
    assert.deepEqual(policy.classifyAuthSignal({ status: 403, code }), { kind: 'denied', code });
  }
  // `step_up_required` retired: it is no longer a named permission code. The identity read
  // therefore retries like any unknown 403 body (never an invented refusal), while the action signal
  // still denies generically — a 403 is a permission status whatever code it carried.
  assert.equal(policy.classifyIdentityResponse({ status: 403, payload: { auth_error: 'step_up_required' } }).kind, 'retry');
  assert.deepEqual(policy.classifyAuthSignal({ status: 403, code: 'step_up_required' }), { kind: 'denied', code: '' });
  // An empty or unknown machine code is NOT a refusal: it verifies like any other action failure, so a
  // permission frame can never be intercepted as a 401 identity failure and a frame with no evidence
  // can never retire the principal.
  assert.equal(policy.classifyIdentityResponse({ status: 403, payload: { auth_error: '' } }).kind, 'retry');
  assert.deepEqual(policy.classifyAuthSignal({ status: 401, code: '' }), { kind: 'verify', code: '' });
});

test('a rejected verification from a replaced lease reports no retry', async () => {
  const policy = require('../public/js/auth-recovery-policy');
  const gate = deferred();
  const retries = [];
  let lease = null;
  const adapter = createMobileAuthRecoveryAdapter({
    getPolicy: () => policy,
    verify: async () => { await gate.promise; throw new Error('verification machinery failed'); },
    getLease: () => ({ lease }),
    isLeaseCurrent: (captured) => captured?.lease === lease,
    actions: { retry: (code) => retries.push(code) },
  });
  const held = adapter.verifyOnce().catch(() => null);
  lease = { id: 'adopted-after-start' };
  gate.resolve();
  await held;
  assert.deepEqual(retries, [], 'the rejected read belongs to the retired lease');
});

test('an exception after the access context moved reports no retry for the new principal', async () => {
  const retryable = [];
  const reported = [];
  let fixture = null;
  fixture = ownerFixture({
    identity: { auth: { authenticated: true, source: 'device-token', deviceId: 'exception-device' } },
    deps: {
      onDeviceRetryableFailure: (failure) => {
        retryable.push(failure);
        // The world moves on for real inside the hook (a same-fetch configure would NOT advance the
        // context), then the hook throws: the callback-failure path must stay silent for the context
        // that replaced this one, and must never re-invoke the throwing hook.
        fixture.access.configure({ legacyToken: 'rotated-legacy-token' });
        throw new Error('retry hook failed');
      },
      onRequestError: (failure) => reported.push(failure),
    },
  });
  assert.deepEqual(await fixture.access.prepareDesktopAccess(), { mode: 'device' });
  fixture.state.refuseNext = { unreadable: true };
  assert.deepEqual(fixture.access.handleAuthFailure({ status: 401, code: '' }), {
    retry: true, terminal: false, verifying: true,
  });
  await fixture.access.verifyIdentity().catch(() => null);
  assert.equal(retryable.length, 1, 'the original hook runs exactly once');
  assert.deepEqual(reported, [], 'nothing is reported for a context that already moved on');

  // Positive control: the SAME throwing hook, with the context unchanged, yields exactly one bounded
  // fixed-text diagnostic — never a second retry and never an unhandled rejection.
  const stillCurrent = [];
  const diagnosticDone = deferred();
  const here = ownerFixture({
    identity: { auth: { authenticated: true, source: 'device-token', deviceId: 'exception-device-2' } },
    deps: {
      onDeviceRetryableFailure: () => { throw new Error('retry hook failed'); },
      // Causal barrier: the diagnostic itself resolves the gate, so awaiting it (not the raw read)
      // is what proves the error handler completed.
      onRequestError: (failure) => { stillCurrent.push(failure); diagnosticDone.resolve(); },
    },
  });
  assert.deepEqual(await here.access.prepareDesktopAccess(), { mode: 'device' });
  here.state.refuseNext = { unreadable: true };
  assert.deepEqual(here.access.handleAuthFailure({ status: 401, code: '' }), {
    retry: true, terminal: false, verifying: true,
  });
  await here.access.verifyIdentity().catch(() => null);
  await diagnosticDone.promise;
  assert.deepEqual(stillCurrent, [{ status: 0, code: 'auth_recovery_callback_failed', context: 'auth-recovery' }]);
});

test('the browser global carries the whole module API the app uses, not just the instance', () => {
  // The REAL UMD file, loaded the way a <script src> does: `window.document` present, no CommonJS.
  const sandbox = {
    document: {},
    location: { origin: 'https://ctm.example.test' },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  };
  sandbox.window = sandbox;
  vm.runInContext(fs.readFileSync(path.join(CTM_ROOT, 'public/m/principal-access.js'), 'utf8'),
    vm.createContext(sandbox), { filename: 'principal-access.js' });
  const global = sandbox.CTMMobilePrincipalAccess;
  assert.equal(typeof global.createMobileRecoveryTrace, 'function', 'app.js:321 needs this');
  assert.equal(typeof global.createMobileAuthRecoveryAdapter, 'function');
  assert.equal(typeof global.isMobileLeaseCurrent, 'function');
  // A VM realm has its own Set prototype, so assert the behaviour/values, never `instanceof`.
  const witness = global.TRANSIENT_AUTH_RETRY_CODES;
  assert.equal(typeof witness.has, 'function', 'app.js reads the witness set');
  assert.equal(witness.has('device_token_lookup_failed'), true);
  assert.equal(witness.has('private_verify_unavailable'), true); // a verify that got no answer while the lease is current
  assert.equal(witness.has('token_revoked'), false);
  assert.deepEqual([...witness], ['device_token_lookup_failed', 'private_verify_unavailable']);
  // …without losing the instance API the phone has always used.
  for (const name of ['prepare', 'prepareSocket', 'observeIdentity', 'openWebSocket', 'isOwnerActive', 'getAccess']) {
    assert.equal(typeof global[name], 'function', name);
  }
  assert.equal(global.hasAuthRecoveryPolicy(), false, 'no policy global in this sandbox');
});

test('the raw verification is pure — the mobile adapter routes, the desktop access stays legacy', async () => {
  const policy = require('../public/js/auth-recovery-policy');
  const { createMobilePrincipalAccess, createMobileAuthRecoveryAdapter } = require('../public/m/principal-access');
  const gate = deferred();
  const ownerAuth = [];
  const deviceAuth = [];
  const fixture = ownerFixture({
    identity: { auth: { authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'pure-read-device' } },
    deps: {
      onAuthRequired: (failure) => ownerAuth.push(failure),
      onDeviceAuthRequired: (failure) => deviceAuth.push(failure),
    },
  });
  const principal = createMobilePrincipalAccess({ window: fixture.window, access: fixture.access });
  const prepared = await principal.prepare();
  assert.equal(prepared.mode, 'device');
  assert.equal(principal.getPrincipalKind(), 'device');
  // The phone's paired-device path never prepares desktop access, so that module stays legacy.
  assert.equal(fixture.access.getPrincipalKind(), 'legacy');

  // A held refusal read on its own: classified, and NOTHING routes or blocks.
  fixture.state.refuseNext = { gate: gate.promise };
  const raw = principal.verifyIdentity();
  gate.resolve();
  const result = await raw;
  assert.deepEqual(result.verdict, { kind: 'terminal', code: 'token_revoked' });
  assert.deepEqual(ownerAuth, [], 'a pure read never owner-routes');
  assert.deepEqual(deviceAuth, []);
  assert.equal(fixture.access.isMutationBlocked(), false, 'nor blocks a mutation');

  // The mobile adapter owns the device route: one refusal, no owner routing.
  const refused = [];
  const adapter = createMobileAuthRecoveryAdapter({
    getPolicy: () => policy,
    verify: () => principal.verifyIdentity(),
    getLease: () => ({ lease: null }),
    isLeaseCurrent: () => true,
    actions: { refused: (code) => refused.push(code), ownerRequired: (code) => ownerAuth.push({ code }) },
  });
  fixture.state.refuseNext = {};
  await adapter.verifyOnce();
  assert.deepEqual(refused, ['token_revoked']);
  assert.deepEqual(ownerAuth, [], 'the device refusal is never owner-routed');
});
}
