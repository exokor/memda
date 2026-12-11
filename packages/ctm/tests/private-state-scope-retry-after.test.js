'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { createPrivateStateScope } = require('../public/js/private-state-scope');

// A 429/503 identity response carries the server's Retry-After on the scope snapshot.
async function blockedSnapshot(status, headerValue) {
  const backing = new Map();
  const scope = createPrivateStateScope({
    fetch: async () => ({
      ok: false,
      status,
      headers: { get: name => (name === 'Retry-After' ? headerValue : null) },
      json: async () => ({}),
    }),
    location: { origin: 'https://retry-after.test' },
    crypto: webcrypto,
    storage: {
      getItem: key => (backing.has(key) ? backing.get(key) : null),
      setItem: (key, value) => backing.set(key, String(value)),
      removeItem: key => backing.delete(key),
    },
  });
  await scope.prepare();
  return scope.snapshot();
}

test('Retry-After delay-seconds becomes retryAfterMs on a 429', async () => {
  const snap = await blockedSnapshot(429, '7');
  assert.equal(snap.httpStatus, 429);
  assert.equal(snap.retryAfterMs, 7000);
});

test('Retry-After HTTP-date becomes a non-negative retryAfterMs on a 503', async t => {
  const nowMs = Date.UTC(2026, 9, 31, 12, 0, 0);
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  const snap = await blockedSnapshot(503, new Date(nowMs + 20_000).toUTCString());
  assert.equal(snap.httpStatus, 503);
  assert.equal(snap.retryAfterMs, 20_000);
  const past = await blockedSnapshot(429, new Date(nowMs - 60_000).toUTCString());
  assert.equal(past.retryAfterMs, 0);
});

test('a garbage or absent Retry-After omits retryAfterMs; other statuses never carry it', async () => {
  assert.equal('retryAfterMs' in await blockedSnapshot(429, 'soon-ish'), false);
  assert.equal('retryAfterMs' in await blockedSnapshot(429, null), false);
  assert.equal('retryAfterMs' in await blockedSnapshot(500, '5'), false);
});

// ---------------------------------------------------------------------------------------------
// WHERE THE PAGE OPTS IN
// (`transientVerifyKeepsReady` — the phone's scopeFactory in public/m/app.js), a verify of an
// ALREADY-READY lease that is answered with an availability failure fails the OPERATION and keeps
// the scope ready; only a genuine identity boundary (401/403/mismatch) retires it. WITHOUT the
// opt-in the scope keeps its original contract — a response-bearing transient retires the scope and
// notifies — because that is what asks the desktop root runtime's single recovery owner for its
// bounded backoff. Both sides are pinned below.
// ---------------------------------------------------------------------------------------------

const READY_AUTH = Object.freeze({ authenticated: true, source: 'device-token', deviceId: 'device-1', isLoopback: false });
const PHONE = Object.freeze({ transientVerifyKeepsReady: true });   // the phone page's opt-in

/** A scope that becomes ready with READY_AUTH, then answers verify reads through `verifier`. */
function readyScope(verifier, extra = {}) {
  const backing = new Map();
  let phase = 'prepare';
  const snapshots = [];
  const scope = createPrivateStateScope({
    fetch: async (input) => {
      if (phase === 'prepare') {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({ ok: true, auth: READY_AUTH, manifest: { ok: true, instanceId: 'r3-instance', identity: { instanceId: 'r3-instance' } } }),
        };
      }
      return verifier(input);
    },
    location: { origin: 'https://scope.test' },
    crypto: webcrypto,
    // The 429 backoff wait is injectable; fire it at once so the retry path costs no real time, and
    // keep the read deadline short so a real AbortSignal.timeout cannot hold the test process open.
    timers: { setTimeout: (fn) => { fn(); return 0; }, clearTimeout: () => {} },
    readTimeoutMs: 300,
    storage: {
      getItem: (key) => (backing.has(key) ? backing.get(key) : null),
      setItem: (key, value) => backing.set(key, String(value)),
      removeItem: (key) => backing.delete(key),
    },
    onStateChange: (snapshot) => snapshots.push(snapshot),
    ...extra,
  });
  return { scope, snapshots, verified: () => { phase = 'verify'; } };
}

function identityResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => body };
}

test('a 503 or 429 verify keeps the phone scope ready (no rejectFor, no notify)', async () => {
  for (const status of [503, 429]) {
    const { scope, snapshots, verified } = readyScope(async () => identityResponse(status, { error: 'unauthorized', auth_error: 'device_token_lookup_failed' }), PHONE);
    const lease = await scope.prepare();
    assert.ok(lease, 'the scope prepared');
    verified();
    const before = snapshots.length;
    assert.equal(await scope.verifyCurrent(lease), false, `a ${status} verify answers false`);
    assert.equal(scope.isCurrent(lease), true, `a ${status} verify leaves the lease current`);
    assert.equal(scope.snapshot().status, 'ready', `a ${status} verify leaves the scope ready`);
    assert.equal(snapshots.length, before, `a ${status} verify fires no notify()`);
  }
});

test('a transient BODY code on a non-5xx verify also keeps the phone scope ready', async () => {
  const { scope, verified } = readyScope(async () => identityResponse(400, { error: 'unauthorized', auth_error: 'device_token_lookup_failed' }), PHONE);
  const lease = await scope.prepare();
  verified();
  assert.equal(await scope.verifyCurrent(lease), false);
  assert.equal(scope.isCurrent(lease), true, 'a retryable body code is an operation failure, never an identity verdict');
  assert.equal(scope.snapshot().status, 'ready');
});

test('machine_restarting is transient too', async () => {
  const { scope, verified } = readyScope(async () => identityResponse(400, { error: 'machine_restarting' }), PHONE);
  const lease = await scope.prepare();
  verified();
  assert.equal(await scope.verifyCurrent(lease), false);
  assert.equal(scope.snapshot().status, 'ready');
});

// The other half of the option (the scope DEFAULT): without the opt-in a RESPONSE-BEARING transient
// still retires the scope and notifies, carrying the 429. The desktop runtime opts in,
// so this default is no longer its verify contract. (The no-response case is unchanged.)
test('WITHOUT the phone opt-in: a 503 or 429 verify still retires the scope and notifies (the desktop contract)', async () => {
  for (const status of [503, 429]) {
    const { scope, snapshots, verified } = readyScope(async () => identityResponse(status, { error: 'unavailable' }));
    const lease = await scope.prepare();
    verified();
    const before = snapshots.length;
    assert.equal(await scope.verifyCurrent(lease), false, `a ${status} verify answers false`);
    assert.equal(scope.isCurrent(lease), false, `a ${status} verify retires the lease`);
    assert.equal(scope.snapshot().status, 'blocked', `a ${status} verify blocks the scope`);
    assert.equal(scope.snapshot().httpStatus, status, `the ${status} reaches the observer`);
    assert.ok(snapshots.length > before, `a ${status} verify notifies`);
  }
});

test('401, 403, a principal mismatch and an instance mismatch still retire the scope, with and without the opt-in', async () => {
  const cases = [
    { name: '401', verifier: async () => identityResponse(401, { error: 'unauthorized' }) },
    { name: '403', verifier: async () => identityResponse(403, { error: 'forbidden' }) },
    { name: 'principal mismatch', verifier: async () => identityResponse(200, { ok: true, auth: { ...READY_AUTH, deviceId: 'other-device' }, manifest: { ok: true, instanceId: 'r3-instance', identity: { instanceId: 'r3-instance' } } }) },
    { name: 'instance mismatch', verifier: async () => identityResponse(200, { ok: true, auth: READY_AUTH, manifest: { ok: true, instanceId: 'another-instance', identity: { instanceId: 'another-instance' } } }) },
  ];
  for (const extra of [{}, PHONE]) {
    for (const { name, verifier } of cases) {
      const { scope, verified } = readyScope(verifier, extra);
      const lease = await scope.prepare();
      verified();
      assert.equal(await scope.verifyCurrent(lease), false, `${name}: the verify answers false`);
      assert.equal(scope.isCurrent(lease), false, `${name}: the scope is retired`);
      assert.equal(scope.snapshot().status, 'blocked', `${name}: the snapshot reads blocked`);
    }
  }
});
