'use strict';
// The phone's reachability notice — the transport predicate and the unreachable state's HTML.
// The module is a classic script (window.CTMReachabilityNotice), so the browser-global half is
// loaded the way a <script src> loads it (a fake `window`, no CommonJS on the global) and the
// pure-function half is also exercised through its own module export.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MODULE_PATH = path.join(__dirname, '..', 'public', 'm', 'reachability-notice.js');
const SOURCE = fs.readFileSync(MODULE_PATH, 'utf8');
const api = require('../public/m/reachability-notice');

/** The module as a page sees it: one classic script into a realm that only has `window`. */
function loadAsClassicScript() {
  const sandbox = { console };
  sandbox.window = sandbox;
  vm.runInContext(SOURCE, vm.createContext(sandbox), { filename: 'reachability-notice.js' });
  return sandbox.CTMReachabilityNotice;
}

/** The app's own escaper's contract, reduced to what this module must route every value through. */
function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

test('public/m/reachability-notice.js attaches window.CTMReachabilityNotice as a classic script', () => {
  assert.ok(fs.existsSync(MODULE_PATH), 'public/m/reachability-notice.js exists');
  const global = loadAsClassicScript();
  assert.equal(typeof global, 'object', 'the script defines the page global');
  assert.equal(typeof global.isTransportFailure, 'function');
  assert.equal(typeof global.renderUnreachable, 'function');
  assert.equal(typeof global.runReachabilityRetry, 'function');
});

test('isTransportFailure reads the recorded boolean, never a guessed code spelling', () => {
  assert.equal(api.isTransportFailure({ transport: true }), true);
  assert.equal(api.isTransportFailure({ transport: false }), false);
  assert.equal(api.isTransportFailure(null), false);
  assert.equal(api.isTransportFailure(undefined), false);
  // A held auth failure of any other shape (a real HTTP status) is not this state, and neither is a
  // truthy-but-not-true value: the predicate is a witness, never a classifier.
  assert.equal(api.isTransportFailure({ code: 'device_token_lookup_failed', status: 503 }), false);
  assert.equal(api.isTransportFailure({ transport: 'true' }), false);
  assert.equal(api.isTransportFailure({ transport: 1 }), false);
  // The classic-script global and the module export agree (one implementation).
  assert.equal(loadAsClassicScript().isTransportFailure({ transport: true }), true);
});

test('renderUnreachable escapes the host and states the fact, not an auth claim', () => {
  const html = api.renderUnreachable({ host: 'evil.example"><script>alert(1)</script>', esc });
  assert.ok(html.includes('Can&#39;t reach') || html.includes("Can't reach"), 'says "Can\'t reach"');
  assert.ok(html.includes('Try again'), 'the button offers "Try again"');
  assert.ok(html.includes('data-private-scope-retry'), 'the existing retry hook is the one entry point');
  assert.ok(html.includes('Saved sessions and queued actions were not opened or sent.'), 'states what did not happen');
  assert.equal(html.includes('<script>'), false, 'the host is escaped, never interpolated raw');
  assert.ok(html.includes('&quot;&gt;&lt;script&gt;'), 'the host went through the passed escaper');
  // No last-check line before the first check, and no auth-recovery copy in this state.
  assert.equal(html.includes('Last check'), false, 'nothing has been checked yet');
  assert.equal(html.includes('reconnecting this phone'), false, 'an unreachable host is never called an auth problem');
});

test('renderUnreachable shows the checking state as disabled + aria-busy', () => {
  const html = api.renderUnreachable({ host: 'phone.example.test:41234', checking: true, esc });
  assert.ok(html.includes('Checking…'), 'the button says "Checking…"');
  assert.ok(html.includes('disabled'), 'the button is disabled while the check runs');
  assert.ok(html.includes('aria-busy="true"'), 'and announces itself busy to assistive tech');
  assert.equal(html.includes('>Try again<'), false, 'the idle label is gone while checking');
  const idle = api.renderUnreachable({ host: 'phone.example.test:41234', esc });
  assert.ok(idle.includes('>Try again</button>'));
  assert.equal(idle.includes('disabled'), false, 'the idle button is live');
});

test('renderUnreachable names the last check once one has run', () => {
  const at = new Date(2026, 10, 15, 9, 4, 7).getTime();
  const html = api.renderUnreachable({ host: 'phone.example.test:41234', lastCheckAt: at, esc });
  assert.ok(html.includes('Last check'), 'the last-check line is present');
  assert.ok(html.includes('09:04:07'), `the line carries the local HH:MM:SS (${html})`);
  assert.ok(html.includes('aria-live="polite"'), 'and is announced without stealing focus');
  // A missing or unusable stamp only omits the line; it never breaks the notice.
  for (const bad of [null, undefined, 0, 'nonsense']) {
    const bare = api.renderUnreachable({ host: 'phone.example.test:41234', lastCheckAt: bad, esc });
    assert.equal(bare.includes('Last check'), false, `lastCheckAt=${String(bad)} renders no line`);
    assert.ok(bare.includes('Try again'), 'the notice itself still renders');
  }
});

test('renderUnreachable works without an escaper and never emits undefined', () => {
  const html = api.renderUnreachable({});
  assert.ok(html.includes('Can\'t reach'), 'a missing host still renders the notice');
  assert.equal(html.includes('undefined'), false);
  assert.equal(html.includes('null'), false);
});

test('runReachabilityRetry paints the checking state first and always settles the outcome', async () => {
  const state = {};
  const seen = [];
  const render = () => seen.push({ checking: state.reachChecking, at: state.reachCheckAt });
  const result = await api.runReachabilityRetry({
    state,
    render,
    retry: async () => true,
    refresh: () => null,
  });
  assert.equal(result, true, 'a successful retry reports ready');
  assert.deepEqual(seen, [
    { checking: true, at: undefined },
    { checking: false, at: state.reachCheckAt },
  ], 'the click paints Checking… before the await and the outcome after it');
  assert.equal(typeof state.reachCheckAt, 'number', 'the check is stamped');

  // A failed retry still settles: the button may never be left in its checking state.
  const failing = { reachChecking: false };
  const failed = await api.runReachabilityRetry({ state: failing, render: () => {}, retry: async () => false });
  assert.equal(failed, false);
  assert.equal(failing.reachChecking, false, 'the checking flag is cleared on failure');

  // A rejected retry propagates (the caller owns that tail) and STILL settles the state.
  const rejecting = {};
  await assert.rejects(
    api.runReachabilityRetry({ state: rejecting, render: () => {}, retry: async () => { throw new Error('offline'); } }),
    /offline/,
  );
  assert.equal(rejecting.reachChecking, false, 'a rejected retry still clears the checking flag');
  assert.equal(typeof rejecting.reachCheckAt, 'number');

  // A second click while one is running is ignored (the button is disabled, and a re-entrant call
  // may not double-stamp or run two retries).
  const busy = { reachChecking: true };
  let calls = 0;
  assert.equal(await api.runReachabilityRetry({ state: busy, render: () => {}, retry: async () => { calls += 1; return true; } }), false);
  assert.equal(calls, 0, 'no second retry while one is in flight');
});

// The phone re-runs its own
// identity check when the WebSocket opens again after a TRANSPORT pause — the same single sequence
// the "Retry identity check"/"Try again" button runs, once, without a tap.
test('autoRetryOnLinkBack is exposed by the classic script and skips a tap on link-back', () => {
  assert.equal(typeof api.autoRetryOnLinkBack, 'function');
  assert.equal(typeof loadAsClassicScript().autoRetryOnLinkBack, 'function', 'the page global carries it too');
});

test('autoRetryOnLinkBack runs the button sequence exactly once for a transport pause', async () => {
  const state = { privateScopeError: 'private_scope_unavailable' };
  const seen = [];
  let retries = 0;
  let refreshes = 0;
  const result = await api.autoRetryOnLinkBack({
    state,
    render: () => seen.push({ checking: state.reachChecking, at: state.reachCheckAt }),
    refresh: () => { refreshes += 1; return null; },
    retry: async () => { retries += 1; return true; },
    now: () => 1700000000000,
  });
  assert.equal(result, true, 'a ready retry reports ready, exactly as the button path does');
  assert.equal(retries, 1, 'the identity check ran once');
  assert.equal(refreshes, 1, 'the health re-check rode along once');
  assert.deepEqual(seen, [
    { checking: true, at: undefined },
    { checking: false, at: 1700000000000 },
  ], 'the same Checking… first / outcome after sequence the button uses');
  assert.equal(state.reachCheckAt, 1700000000000, 'the check stamp rides the caller-supplied clock');
});

test('autoRetryOnLinkBack fires at most once per paused episode and never in flight', async () => {
  const state = { privateScopeError: 'private_scope_unavailable' };
  let calls = 0;
  const deps = { render: () => {}, refresh: () => null, retry: async () => { calls += 1; return false; } };

  // A retry is already running (the button paints Checking…): the second open does nothing.
  const inFlight = { privateScopeError: 'private_scope_unavailable', reachChecking: true };
  assert.equal(await api.autoRetryOnLinkBack({ ...deps, state: inFlight }), false);
  assert.equal(calls, 0, 'no second retry while one is in flight');

  // First open of the episode.
  assert.equal(await api.autoRetryOnLinkBack({ ...deps, state }), false);
  assert.equal(calls, 1, 'the first open runs the retry');

  // Settled with the pause still recorded, same episode: the once-guard holds.
  assert.equal(await api.autoRetryOnLinkBack({ ...deps, state }), false);
  assert.equal(calls, 1, 'a settled pause in the same episode never retries twice');

  // The pause cleared (the phone came back), then a later open with no pause: nothing runs.
  state.privateScopeError = '';
  assert.equal(await api.autoRetryOnLinkBack({ ...deps, state }), false);
  assert.equal(calls, 1, 'a healthy page runs nothing');

  // A NEW episode — the error was cleared then set again — runs once more.
  state.privateScopeError = 'private_scope_unavailable';
  assert.equal(await api.autoRetryOnLinkBack({ ...deps, state }), false);
  assert.equal(calls, 2, 'a new episode may try once more');
});

test('a successful auto retry re-arms the guard for the next outage with the same code', async () => {
  // The retry clears the pause (as prepareMobilePrivateState does on success); no clean `open` follows
  // before the next outage, so the guard must already be released or the next episode never retries.
  const state = { privateScopeError: 'private_scope_unavailable' };
  let calls = 0;
  const deps = { render: () => {}, refresh: () => null, retry: async () => { calls += 1; state.privateScopeError = ''; return true; } };
  assert.equal(await api.autoRetryOnLinkBack({ ...deps, state }), true);
  assert.equal(calls, 1);
  state.privateScopeError = 'private_scope_unavailable'; // the link drops again; the next open sees the pause
  assert.equal(await api.autoRetryOnLinkBack({ ...deps, state }), true);
  assert.equal(calls, 2, 'the second outage gets its own automatic retry');
});

test('autoRetryOnLinkBack never re-runs an access refusal', async () => {
  // Every auth/config refusal phone-blocked-state.js can name: a link coming back proves nothing
  // about any of them, so the owner's tap stays the only entry point.
  const refusals = [
    'unauthorized', 'missing_token', 'missing-token', 'auth_required',
    'token_revoked', 'token_expired', 'invalid_token', 'signed_out',
    'device_revoked', 'device_expired', 'iphone_revoked', 'device_token_lookup_failed',
    'instance_changed', 'identity_mismatch', 'ip_locked',
  ];
  for (const code of refusals) {
    const state = { privateScopeError: code };
    let calls = 0;
    assert.equal(await api.autoRetryOnLinkBack({ state, render: () => {}, refresh: () => null, retry: async () => { calls += 1; return true; } }), false, code);
    assert.equal(calls, 0, `never auto-retries ${code}`);
  }
  // A transport scope code with a refusal recorded alongside it is still never auto-retried.
  const mixed = { privateScopeError: 'private_scope_unavailable', authActionReason: 'unauthorized' };
  let mixedCalls = 0;
  assert.equal(await api.autoRetryOnLinkBack({ state: mixed, render: () => {}, refresh: () => null, retry: async () => { mixedCalls += 1; return true; } }), false);
  assert.equal(mixedCalls, 0, 'an auth reason outranks a transport scope code');
});

test('autoRetryOnLinkBack does nothing when no pause is recorded', async () => {
  for (const value of ['', undefined, null, '   ']) {
    const state = { privateScopeError: value };
    let calls = 0;
    assert.equal(await api.autoRetryOnLinkBack({ state, render: () => {}, retry: async () => { calls += 1; return true; } }), false, `value=${String(value)}`);
    assert.equal(calls, 0, `no retry for value=${String(value)}`);
  }
});

// ── The edge probe — was the RELAY EDGE itself refusing this phone? ────────────────────
// The relay's apex still answers HTTP while its subdomains are refused, so a probe of the parent
// domain's own origin tells a relay refusal apart from a computer that is simply offline. The probe is
// injected (fetch + clock) so no test opens a socket and the 30 s cache is exactly observable.

test('the classic script and the module export expose the edge probe', () => {
  assert.equal(typeof api.edgeCheckOrigin, 'function');
  assert.equal(typeof api.runEdgeCheck, 'function');
  assert.equal(typeof api.armEdgeCheckOnTransportFailure, 'function');
  const global = loadAsClassicScript();
  assert.equal(typeof global.edgeCheckOrigin, 'function', 'the page global carries the probe');
  assert.equal(typeof global.runEdgeCheck, 'function');
  assert.equal(typeof global.armEdgeCheckOnTransportFailure, 'function');
});

test('edgeCheckOrigin derives the relay apex for an eligible https host, port off', () => {
  const eligible = [
    ['mac.r.example.test', 'https://r.example.test'],
    ['a.b.c.d', 'https://b.c.d'],
    ['phone.relay.example.test', 'https://relay.example.test'],
    ['mac.r.example.test', 'https://r.example.test', '41234'],
  ];
  for (const [hostname, expected, port] of eligible) {
    assert.equal(api.edgeCheckOrigin({ protocol: 'https:', hostname, port }), expected, hostname);
  }
});

test('edgeCheckOrigin refuses a host that is not a 3+-label public https name', () => {
  const ineligible = [
    [{ protocol: 'https:', hostname: 'example.test' }, 'two labels'],
    [{ protocol: 'https:', hostname: 'a.b' }, 'two labels'],
    [{ protocol: 'http:', hostname: 'mac.r.example.test' }, 'plain http'],
    [{ protocol: 'https:', hostname: '127.0.0.1' }, 'IPv4 literal'],
    [{ protocol: 'https:', hostname: '10.0.0.1' }, 'IPv4 literal'],
    [{ protocol: 'https:', hostname: '[::1]' }, 'IPv6 literal'],
    [{ protocol: 'https:', hostname: '::1' }, 'IPv6 literal'],
    [{ protocol: 'https:', hostname: 'localhost' }, 'localhost'],
    [{ protocol: 'https:', hostname: 'box.tailnet.ts.net' }, 'tailscale .ts.net'],
    [{ protocol: 'https:', hostname: '' }, 'empty hostname'],
    [{ protocol: 'https:' }, 'no hostname'],
    [{}, 'no location'],
    [null, 'null location'],
    [undefined, 'undefined location'],
  ];
  for (const [loc, why] of ineligible) assert.equal(api.edgeCheckOrigin(loc), null, why);
});

test('runEdgeCheck reports edge_answers for any response and edge_silent for a refusal', async () => {
  let seen = null;
  const answered = await api.runEdgeCheck({
    origin: 'https://ok.relay-probe.example.test',
    fetchImpl: (url, opts) => { seen = { url, opts }; return Promise.resolve({ type: 'opaque' }); },
    now: () => 1,
  });
  assert.equal(answered, 'edge_answers', 'an opaque response still means the edge answered');
  assert.equal(seen.url, 'https://ok.relay-probe.example.test/', 'the probe asks the origin root');
  assert.equal(seen.opts.mode, 'no-cors');
  assert.equal(seen.opts.cache, 'no-store');
  assert.equal(seen.opts.credentials, 'omit');
  assert.ok(seen.opts.signal, 'the fetch carries an abort signal for the timeout');

  const silent = await api.runEdgeCheck({
    origin: 'https://refused.relay-probe.example.test',
    fetchImpl: () => Promise.reject(new TypeError('Failed to fetch')),
    now: () => 1,
  });
  assert.equal(silent, 'edge_silent', 'a refused connection is edge_silent');

  assert.equal(await api.runEdgeCheck({ origin: null, fetchImpl: () => Promise.resolve({}) }), 'skipped');
  assert.equal(await api.runEdgeCheck({}), 'skipped', 'no origin is skipped');
});

test('runEdgeCheck is edge_silent when the probe times out', async () => {
  const hang = (url, opts) => new Promise((resolve, reject) => { opts.signal.addEventListener('abort', () => reject(new Error('aborted'))); });
  const verdict = await api.runEdgeCheck({ origin: 'https://slow.relay-probe.example.test', fetchImpl: hang, timeoutMs: 5, now: () => 1 });
  assert.equal(verdict, 'edge_silent');
});

test('runEdgeCheck probes once per 30 s and shares one in-flight fetch', async () => {
  const origin = 'https://cache.relay-probe.example.test';
  let clock = 1000;
  let calls = 0;
  const fetchImpl = () => { calls += 1; return Promise.resolve({}); };
  assert.equal(await api.runEdgeCheck({ origin, fetchImpl, now: () => clock }), 'edge_answers');
  clock += 29_999;
  assert.equal(await api.runEdgeCheck({ origin, fetchImpl, now: () => clock }), 'edge_answers');
  assert.equal(calls, 1, 'inside the 30 s window the cached verdict is served');
  clock += 2;
  assert.equal(await api.runEdgeCheck({ origin, fetchImpl, now: () => clock }), 'edge_answers');
  assert.equal(calls, 2, 'after 30 s the edge is probed again');

  const sharedOrigin = 'https://shared.relay-probe.example.test';
  let sharedCalls = 0;
  const slow = () => new Promise((resolve) => setTimeout(() => { sharedCalls += 1; resolve({}); }, 10));
  const [a, b] = await Promise.all([
    api.runEdgeCheck({ origin: sharedOrigin, fetchImpl: slow, now: () => 5000 }),
    api.runEdgeCheck({ origin: sharedOrigin, fetchImpl: slow, now: () => 5000 }),
  ]);
  assert.equal(a, 'edge_answers');
  assert.equal(b, 'edge_answers');
  assert.equal(sharedCalls, 1, 'two concurrent checks share one fetch');
});

test('armEdgeCheckOnTransportFailure probes once, then repaints the card and the pill', async () => {
  const state = { transientAuth: { transport: true }, edgeCheck: null };
  const pill = [];
  const renders = [];
  let calls = 0;
  const deps = {
    state,
    locationLike: { protocol: 'https:', hostname: 'mac.r.example.test' },
    render: () => renders.push(state.edgeCheck),
    setConnection: (kind, text) => pill.push(`${kind}:${text}`),
    fetchImpl: () => { calls += 1; return Promise.resolve({}); },
    now: () => 1000,
  };
  assert.equal(await api.armEdgeCheckOnTransportFailure(deps), 'edge_answers');
  assert.equal(state.edgeCheck, 'edge_answers');
  assert.deepEqual(pill, ['stale:Relay refused'], 'a relay refusal reads "Relay refused" in the pill');
  assert.deepEqual(renders, ['edge_answers'], 'the card is repainted exactly once, from the verdict');

  // A second transport hold in the same episode does not probe again (the guard, plus the 30 s cache).
  assert.equal(await api.armEdgeCheckOnTransportFailure(deps), 'edge_answers');
  assert.equal(calls, 1, 'one fetch for the episode');
  assert.deepEqual(pill, ['stale:Relay refused'], 'the pill is not rewritten');

  // A read that succeeded clears the guard; a later episode probes again.
  state.edgeCheck = null;
  assert.equal(await api.armEdgeCheckOnTransportFailure(deps), 'edge_answers');
  assert.equal(calls, 1, 'the module still serves the cached verdict inside 30 s');
});

test('armEdgeCheckOnTransportFailure repaints but keeps the pill for edge_silent and skipped', async () => {
  const silent = { transientAuth: { transport: true }, edgeCheck: null };
  const silentCalls = { pill: 0, render: 0 };
  assert.equal(await api.armEdgeCheckOnTransportFailure({
    state: silent,
    locationLike: { protocol: 'https:', hostname: 'mac.s.example.test' },
    render: () => { silentCalls.render += 1; },
    setConnection: () => { silentCalls.pill += 1; },
    fetchImpl: () => Promise.reject(new TypeError('Failed to fetch')),
    now: () => 2000,
  }), 'edge_silent');
  assert.equal(silentCalls.render, 1, 'the card still repaints');
  assert.equal(silentCalls.pill, 0, 'a silent edge never claims a relay refusal');

  // A page that is not behind a probeable relay (localhost) settles as skipped without a fetch.
  const local = { transientAuth: { transport: true }, edgeCheck: null };
  let localFetches = 0;
  assert.equal(await api.armEdgeCheckOnTransportFailure({
    state: local,
    locationLike: { protocol: 'http:', hostname: 'localhost' },
    render: () => {},
    fetchImpl: () => { localFetches += 1; return Promise.resolve({}); },
  }), 'skipped');
  assert.equal(localFetches, 0, 'no probe for a non-relay page');
  assert.equal(local.edgeCheck, 'skipped');
});

test('armEdgeCheckOnTransportFailure swallows a throwing probe and reports a rejected one', async () => {
  const throwState = { transientAuth: { transport: true }, edgeCheck: null };
  assert.equal(await api.armEdgeCheckOnTransportFailure({
    state: throwState,
    locationLike: { protocol: 'https:', hostname: 'mac.t.example.test' },
    fetchImpl: () => { throw new Error('sync-boom'); },
    reportError: () => { throw new Error('the probe swallowed it, so nothing is reported'); },
    now: () => 3000,
  }), 'edge_silent');
  assert.equal(throwState.edgeCheck, 'edge_silent', 'a synchronously throwing probe is edge_silent, never a throw');

  // runEdgeCheck itself never rejects for a fetch failure; the defensive tail is proven with a clock
  // that does, which is the only way the probe can reject.
  const rejectState = { transientAuth: { transport: true }, edgeCheck: null };
  const reported = [];
  assert.equal(await api.armEdgeCheckOnTransportFailure({
    state: rejectState,
    locationLike: { protocol: 'https:', hostname: 'mac.u.example.test' },
    fetchImpl: () => Promise.resolve({}),
    now: () => { throw new Error('clock-boom'); },
    reportError: (err) => reported.push(err),
  }), 'edge_silent');
  assert.equal(reported.length, 1, 'the caller\'s sink saw the rejection');
  assert.match(String(reported[0] && reported[0].message), /clock-boom/);
});
