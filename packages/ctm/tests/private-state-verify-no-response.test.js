'use strict';

// A verification read of an already-ready lease that ends with NO response
// (status 0 — the browser aborted it behind clean-copy traffic) is a transport miss, not a
// rejected identity. runVerification retries that read ONCE with a fresh deadline; if it
// still has no response, verifyCurrent resolves false WITHOUT rejectFor, so the scope stays
// ready, no onStateChange fires and the lease stays current. Every response-bearing failure
// (401/403/5xx, 429 exhausted, malformed JSON, principal mismatch, instance mismatch,
// origin change) keeps retiring the scope exactly as before.
//
// The failure mode these tests pin (the reason this file exists): today a starved read
// rejects -> rejectFor -> notify(blocked) -> root-private-state-runtime retires the page
// state and closes the socket 4001 "private state paused". The second verification case fails on the
// unmodified file (the snapshot goes blocked); after the fix the operation just answers false.

const test = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { createPrivateStateScope } = require('../public/js/private-state-scope');

const ORIGIN = 'https://verify-fixture.example';
const OWNER = Object.freeze({
  authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
  principal: { kind: 'owner' }, ownerSessionId: 'verify-fixture-owner', ownerGeneration: 3,
});
const INSTANCE = 'verify-fixture-instance';

function identityResponse(auth = OWNER, instanceId = INSTANCE) {
  return { ok: true, status: 200, json: async () => ({ ok: true, auth, manifest: { ok: true, instanceId, identity: { instanceId } } }) };
}

function httpResponse(status) {
  return { ok: false, status, headers: { get: () => null }, json: async () => ({}) };
}

// Builds a real scope with the module's own injection points. `onStateChange` records every
// snapshot the scope publishes, so a test can prove no non-ready snapshot escaped.
function scopeWith(fetchImpl, overrides = {}) {
  const snapshots = [];
  const scope = createPrivateStateScope({
    fetch: fetchImpl,
    location: { origin: ORIGIN },
    crypto: webcrypto,
    storage: { getItem: () => null, setItem() {}, removeItem() {} },
    onStateChange: snapshot => snapshots.push({ ...snapshot }),
    ...overrides,
  });
  return { scope, snapshots };
}

// A fetcher whose verification-phase behaviour is driven by a script. `phase` is flipped by
// the test after prepare() so the "verification" fetch count is separate from preparation's.
function scriptedFetcher(run) {
  const state = { verifying: false, verificationReads: 0 };
  const fetchImpl = (url, init) => {
    if (!state.verifying) return Promise.resolve(identityResponse());
    state.verificationReads += 1;
    return run(state.verificationReads, url, init);
  };
  return { fetchImpl, state };
}

test('a starved first verification read is retried once and can still succeed', async () => {
  const { fetchImpl, state } = scriptedFetcher((read) => {
    if (read === 1) throw new TypeError('fixture transport disconnected');
    return identityResponse();
  });
  const { scope, snapshots } = scopeWith(fetchImpl);

  const lease = await scope.prepare();
  assert.ok(lease, 'preparation must produce a ready lease');
  const observerCallsAtReady = snapshots.length;

  state.verifying = true;
  assert.equal(await scope.verifyCurrent(lease), true, 'a no-response read must be retried into success');
  assert.equal(state.verificationReads, 2, 'exactly two fetch calls: the starved read plus one retry');
  assert.equal(scope.snapshot().status, 'ready');
  assert.equal(scope.isCurrent(lease), true);
  assert.equal(snapshots.length, observerCallsAtReady,
    'onStateChange must never be called with a non-ready snapshot during a recovered verification');
});

test('a verification with no response twice leaves the scope ready, current, and silent', async () => {
  const { fetchImpl, state } = scriptedFetcher(() => { throw new TypeError('fixture transport disconnected'); });
  const { scope, snapshots } = scopeWith(fetchImpl);

  const lease = await scope.prepare();
  const observerCallsAtReady = snapshots.length;

  state.verifying = true;
  assert.equal(await scope.verifyCurrent(lease), false, 'the operation fails closed');
  assert.equal(state.verificationReads, 2, 'exactly two fetch calls (the read plus one retry)');

  const snap = scope.snapshot();
  assert.equal(snap.status, 'ready', 'the scope must stay ready — a non-answer is not a verdict');
  assert.equal('httpStatus' in snap, false);
  assert.equal(scope.isCurrent(lease), true, 'the lease is still current');
  assert.equal(snapshots.length, observerCallsAtReady,
    'onStateChange must not be called at all for a starved verification');
});

test('two timed-out verification reads each get a FRESH deadline signal and still leave the scope ready', async () => {
  const signals = [];
  const { fetchImpl, state } = scriptedFetcher((read, url, init) => new Promise((resolve, reject) => {
    signals.push(init && init.signal);
    const signal = init && init.signal;
    if (signal) {
      signal.addEventListener('abort', () => {
        const error = new Error('The operation was aborted');
        error.name = 'TimeoutError';
        reject(error);
      });
    }
  }));
  const { scope, snapshots } = scopeWith(fetchImpl, { readTimeoutMs: 20 });

  const lease = await scope.prepare();
  const observerCallsAtReady = snapshots.length;

  state.verifying = true;
  assert.equal(await scope.verifyCurrent(lease), false);
  assert.equal(state.verificationReads, 2);
  assert.ok(signals[0] && signals[1], 'each read is handed a deadline signal');
  assert.notEqual(signals[0], signals[1], 'the retry must get a fresh AbortSignal, not the spent one');
  assert.equal(scope.snapshot().status, 'ready');
  assert.equal(scope.isCurrent(lease), true);
  assert.equal(snapshots.length, observerCallsAtReady);
});

test('a 401 verification still retires the scope in one call', async () => {
  const { fetchImpl, state } = scriptedFetcher(() => httpResponse(401));
  const { scope, snapshots } = scopeWith(fetchImpl);

  const lease = await scope.prepare();
  state.verifying = true;
  assert.equal(await scope.verifyCurrent(lease), false);
  assert.equal(state.verificationReads, 1, 'a response-bearing failure is never retried');

  const snap = scope.snapshot();
  assert.equal(snap.status, 'blocked');
  assert.equal(snap.httpStatus, 401);
  assert.equal(scope.isCurrent(lease), false);
  assert.equal(snapshots[snapshots.length - 1].status, 'blocked', 'the retirement is published');
});

test('a 503 verification is unchanged from today (blocked, httpStatus 503, one call)', async () => {
  const { fetchImpl, state } = scriptedFetcher(() => httpResponse(503));
  const { scope } = scopeWith(fetchImpl);

  const lease = await scope.prepare();
  state.verifying = true;
  assert.equal(await scope.verifyCurrent(lease), false);
  assert.equal(state.verificationReads, 1);
  const snap = scope.snapshot();
  assert.equal(snap.status, 'blocked');
  assert.equal(snap.httpStatus, 503);
  assert.equal(scope.isCurrent(lease), false);
});

test('a 200 with a different principal is unchanged (blocked, principal unavailable)', async () => {
  const other = Object.freeze({
    authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'verify-fixture-other-owner', ownerGeneration: 9,
  });
  const { fetchImpl, state } = scriptedFetcher(() => identityResponse(other));
  const { scope } = scopeWith(fetchImpl);

  const lease = await scope.prepare();
  state.verifying = true;
  assert.equal(await scope.verifyCurrent(lease), false);
  assert.equal(state.verificationReads, 1);
  const snap = scope.snapshot();
  assert.equal(snap.status, 'blocked');
  assert.equal(snap.code, 'private_scope_principal_unavailable');
  assert.equal(scope.isCurrent(lease), false);
});

test('runPreparation is unchanged — a no-response preparation read blocks with httpStatus 0 and is not retried', async () => {
  let calls = 0;
  const { scope } = scopeWith(async () => { calls += 1; throw new TypeError('fixture transport disconnected'); });

  const lease = await scope.prepare();
  assert.equal(lease, null);
  assert.equal(calls, 1, 'preparation must not gain a retry');
  const snap = scope.snapshot();
  assert.equal(snap.status, 'blocked');
  assert.equal(snap.httpStatus, 0);
});

test('a starved first read retried into a 401 still retires the scope', async () => {
  const { fetchImpl, state } = scriptedFetcher((read) => {
    if (read === 1) throw new TypeError('fixture transport disconnected');
    return httpResponse(401);
  });
  const { scope } = scopeWith(fetchImpl);

  const lease = await scope.prepare();
  state.verifying = true;
  assert.equal(await scope.verifyCurrent(lease), false);
  assert.equal(state.verificationReads, 2);
  const snap = scope.snapshot();
  assert.equal(snap.status, 'blocked');
  assert.equal(snap.httpStatus, 401);
  assert.equal(scope.isCurrent(lease), false);
});
