'use strict';

// The primary-safety test (arming refused on a primary/absent instance tag) is the important
// one here -- everything else is ordinary state-machine coverage.

const assert = require('node:assert/strict');
const test = require('node:test');

const devFaultInjection = require('../lib/dev-fault-injection');
const { LAUNCH_PLAN_DEFAULT_REQUEST_TIMEOUT_MS } = require('../lib/launch-plan-pool');

test.beforeEach(() => {
  devFaultInjection._resetForTests();
});

test('arm() REFUSES on instance tag "primary" (the launchd-default value)', () => {
  assert.throws(
    () => devFaultInjection.arm({ instanceTag: 'primary', sessionId: 'abc123', mode: 'drop-claim-ack' }),
    devFaultInjection.PrimaryRefusalError,
  );
  assert.equal(devFaultInjection.activeMode('abc123'), null);
});

test('arm() REFUSES when instanceTag is absent/empty/undefined (unset CTM_INSTANCE_TAG resolves to "primary" at the call site, but this must ALSO refuse a caller bug that forgets to pass one)', () => {
  for (const tag of [undefined, null, '', '   ']) {
    assert.throws(
      () => devFaultInjection.arm({ instanceTag: tag, sessionId: 'abc123', mode: 'drop-claim-ack' }),
      devFaultInjection.PrimaryRefusalError,
    );
  }
});

test('arm() REFUSES before validating sessionId/mode -- a primary call never leaks whether its payload was well-formed', () => {
  assert.throws(
    () => devFaultInjection.arm({ instanceTag: 'primary', sessionId: '', mode: 'not-a-real-mode' }),
    devFaultInjection.PrimaryRefusalError,
  );
});

test('clear() also REFUSES on primary', () => {
  assert.throws(
    () => devFaultInjection.clear({ instanceTag: 'primary', sessionId: 'abc123' }),
    devFaultInjection.PrimaryRefusalError,
  );
});

test('arm() succeeds on a dev instance tag and the mode becomes active', () => {
  const result = devFaultInjection.arm({ instanceTag: 'dev-4456', sessionId: 'abc123', mode: 'drop-claim-ack', ttlMs: 5000 });
  assert.equal(result.sessionId, 'abc123');
  assert.equal(result.mode, 'drop-claim-ack');
  assert.equal(devFaultInjection.shouldDropClaimAck('abc123'), true);
  assert.equal(devFaultInjection.shouldWithholdInputReady('abc123'), false);
});

test('unknown mode is rejected on an otherwise-armable dev instance', () => {
  assert.throws(
    () => devFaultInjection.arm({ instanceTag: 'dev-4456', sessionId: 'abc123', mode: 'delete-database' }),
    /unknown mode/,
  );
});

test('sessionId is validated: empty and over-length strings are rejected', () => {
  assert.throws(
    () => devFaultInjection.arm({ instanceTag: 'dev-4456', sessionId: '', mode: 'drop-claim-ack' }),
    /sessionId/,
  );
  assert.throws(
    () => devFaultInjection.arm({ instanceTag: 'dev-4456', sessionId: 'x'.repeat(129), mode: 'drop-claim-ack' }),
    /sessionId/,
  );
});

test('TTL is capped at MAX_TTL_MS and floored at MIN_TTL_MS', () => {
  const tooLong = devFaultInjection.arm({ instanceTag: 'dev-4456', sessionId: 'a', mode: 'drop-claim-ack', ttlMs: 999_999 });
  assert.equal(tooLong.ttlMs, devFaultInjection.MAX_TTL_MS);
  const tooShort = devFaultInjection.arm({ instanceTag: 'dev-4456', sessionId: 'b', mode: 'drop-claim-ack', ttlMs: 1 });
  assert.equal(tooShort.ttlMs, devFaultInjection.MIN_TTL_MS);
});

test('TTL expiry clears the fault on the next read (no explicit clear needed)', () => {
  devFaultInjection.arm({ instanceTag: 'dev-4456', sessionId: 'abc123', mode: 'withhold-input-ready', ttlMs: 1000 });
  assert.equal(devFaultInjection.shouldWithholdInputReady('abc123'), true);
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 5000;
    assert.equal(devFaultInjection.shouldWithholdInputReady('abc123'), false);
    assert.equal(devFaultInjection.status('abc123'), null);
  } finally {
    Date.now = realNow;
  }
});

test('DELETE-equivalent clear() removes an active fault immediately and reports whether one was armed', () => {
  devFaultInjection.arm({ instanceTag: 'dev-4456', sessionId: 'abc123', mode: 'drop-claim-ack' });
  const cleared = devFaultInjection.clear({ instanceTag: 'dev-4456', sessionId: 'abc123' });
  assert.equal(cleared, true);
  assert.equal(devFaultInjection.shouldDropClaimAck('abc123'), false);
  const clearedAgain = devFaultInjection.clear({ instanceTag: 'dev-4456', sessionId: 'abc123' });
  assert.equal(clearedAgain, false);
});

test('arming a fault for one session never affects another session', () => {
  devFaultInjection.arm({ instanceTag: 'dev-4456', sessionId: 'session-a', mode: 'drop-claim-ack' });
  assert.equal(devFaultInjection.shouldDropClaimAck('session-a'), true);
  assert.equal(devFaultInjection.shouldDropClaimAck('session-b'), false);
});

// 'lease-belief-desync' is a
// ONE-SHOT fault -- consumeLeaseBeliefDesync() both checks AND clears in one call, unlike the
// other two (sustained, TTL-only) modes.
test('lease-belief-desync arms like any other mode and is refused on primary', () => {
  assert.throws(
    () => devFaultInjection.arm({ instanceTag: 'primary', sessionId: 'abc123', mode: 'lease-belief-desync' }),
    devFaultInjection.PrimaryRefusalError,
  );
  const result = devFaultInjection.arm({ instanceTag: 'dev-4456', sessionId: 'abc123', mode: 'lease-belief-desync', ttlMs: 5000 });
  assert.equal(result.mode, 'lease-belief-desync');
});

test('consumeLeaseBeliefDesync() is one-shot: true once, then false without a fresh arm()', () => {
  devFaultInjection.arm({ instanceTag: 'dev-4456', sessionId: 'abc123', mode: 'lease-belief-desync' });
  assert.equal(devFaultInjection.consumeLeaseBeliefDesync('abc123'), true);
  assert.equal(devFaultInjection.consumeLeaseBeliefDesync('abc123'), false);
  assert.equal(devFaultInjection.status('abc123'), null, 'the arm entry itself is gone after being consumed');
});

test('consumeLeaseBeliefDesync() returns false for an unarmed session, an empty id, or a different mode', () => {
  assert.equal(devFaultInjection.consumeLeaseBeliefDesync('never-armed'), false);
  assert.equal(devFaultInjection.consumeLeaseBeliefDesync(''), false);
  devFaultInjection.arm({ instanceTag: 'dev-4456', sessionId: 'abc123', mode: 'drop-claim-ack' });
  assert.equal(devFaultInjection.consumeLeaseBeliefDesync('abc123'), false, 'a different armed mode must not be consumed as a desync');
  assert.equal(devFaultInjection.shouldDropClaimAck('abc123'), true, 'consuming the wrong mode must not clear it');
});

test('consumeLeaseBeliefDesync() respects TTL expiry like the other modes', () => {
  devFaultInjection.arm({ instanceTag: 'dev-4456', sessionId: 'abc123', mode: 'lease-belief-desync', ttlMs: 1000 });
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 5000;
    assert.equal(devFaultInjection.consumeLeaseBeliefDesync('abc123'), false);
  } finally {
    Date.now = realNow;
  }
});

test('applyLeaseBeliefDesyncIfArmed: revokes the lease and records a diagnostic when armed', () => {
  devFaultInjection.arm({ instanceTag: 'dev-4456', sessionId: 'sess-1', mode: 'lease-belief-desync' });
  let currentLease = { ownerGeneration: 3, clientId: 'client-abc' };
  const revokeLease = (lease) => {
    currentLease = { ownerGeneration: Number(lease?.ownerGeneration || 0) + 1, clientId: '' };
    return { receipt: { status: 'applied' }, lease: currentLease };
  };
  const recorded = [];
  const applied = devFaultInjection.applyLeaseBeliefDesyncIfArmed({
    sessionId: 'sess-1', lease: currentLease, revokeLease,
    recordDiagnostic: (sid, event, details) => recorded.push({ sid, event, details }),
    clientId: 'client-abc',
  });
  assert.equal(applied, true);
  assert.deepEqual(currentLease, { ownerGeneration: 4, clientId: '' });
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].event, 'dev-fault-lease-belief-desync-applied');
  assert.equal(recorded[0].details.ownerGeneration, 4);
});

test('applyLeaseBeliefDesyncIfArmed: a no-op when not armed, no session, or already consumed', () => {
  const never = () => { throw new Error('must not be called'); };
  assert.equal(devFaultInjection.applyLeaseBeliefDesyncIfArmed({ sessionId: 'never-armed', lease: { clientId: 'x' }, revokeLease: never }), false);
  assert.equal(devFaultInjection.applyLeaseBeliefDesyncIfArmed({ sessionId: 'sess-2', lease: null, revokeLease: never }), false);
  devFaultInjection.arm({ instanceTag: 'dev-4456', sessionId: 'sess-3', mode: 'lease-belief-desync' });
  let lease = { ownerGeneration: 1, clientId: 'x' };
  const revokeLease = current => ({ receipt: { status: 'applied' }, lease: (lease = { ownerGeneration: current.ownerGeneration + 1, clientId: '' }) });
  assert.equal(devFaultInjection.applyLeaseBeliefDesyncIfArmed({ sessionId: 'sess-3', lease, revokeLease }), true);
  assert.equal(devFaultInjection.applyLeaseBeliefDesyncIfArmed({ sessionId: 'sess-3', lease, revokeLease }), false, 'one-shot: a second call without a fresh arm() must be a no-op');
});

// Unlike
// lease-belief-desync, 'measurement-skew-persist' is SUSTAINED -- shouldSkewMeasurement()/
// applyMeasurementSkewIfArmed() do not consume/clear the arm entry, so repeated calls within the
// TTL window all re-apply.
test('measurement-skew-persist arms like any other mode and is refused on primary', () => {
  assert.throws(
    () => devFaultInjection.arm({ instanceTag: 'primary', sessionId: 'abc123', mode: 'measurement-skew-persist' }),
    devFaultInjection.PrimaryRefusalError,
  );
  const result = devFaultInjection.arm({ instanceTag: 'dev-4456', sessionId: 'abc123', mode: 'measurement-skew-persist', ttlMs: 5000 });
  assert.equal(result.mode, 'measurement-skew-persist');
  assert.equal(devFaultInjection.shouldSkewMeasurement('abc123'), true);
});

test('applyMeasurementSkewIfArmed: bumps measurementId past whatever it currently is, on EVERY call while armed', () => {
  devFaultInjection.arm({ instanceTag: 'dev-4456', sessionId: 'sess-1', mode: 'measurement-skew-persist' });
  const recorded = [];
  let lease = { ownerGeneration: 1, measurementId: 5, clientId: 'client-abc' };
  const commitLease = next => { lease = next; return { status: 'applied' }; };
  const recordDiagnostic = (sid, event, details) => recorded.push({ sid, event, details });

  const applied1 = devFaultInjection.applyMeasurementSkewIfArmed({ sessionId: 'sess-1', lease, commitLease, recordDiagnostic, clientId: 'client-abc' });
  assert.equal(applied1, true);
  assert.equal(lease.measurementId, 6);

  // The client "catches up" to 6 (as it would after a converge-geometry rung) -- a SUSTAINED
  // fault must still be armed and bump it again on the very next report, unlike the one-shot mode.
  const applied2 = devFaultInjection.applyMeasurementSkewIfArmed({ sessionId: 'sess-1', lease, commitLease, recordDiagnostic, clientId: 'client-abc' });
  assert.equal(applied2, true, 'sustained: a second call without a fresh arm() must still apply');
  assert.equal(lease.measurementId, 7);

  assert.equal(recorded.length, 2);
  assert.equal(recorded[0].event, 'dev-fault-measurement-skew-applied');
  assert.deepEqual(recorded.map((r) => r.details.measurementId), [6, 7]);
  assert.equal(devFaultInjection.shouldSkewMeasurement('sess-1'), true, 'still armed after two applications, unlike the one-shot mode');
});

test('applyMeasurementSkewIfArmed: a no-op when not armed, no session, no lease, or a different mode', () => {
  const commitLease = () => { throw new Error('must not be called'); };
  assert.equal(devFaultInjection.applyMeasurementSkewIfArmed({ sessionId: 'never-armed', lease: { clientId: 'x', measurementId: 1 }, commitLease }), false);
  assert.equal(devFaultInjection.applyMeasurementSkewIfArmed({ sessionId: 'sess-2', lease: null, commitLease }), false);
  devFaultInjection.arm({ instanceTag: 'dev-4456', sessionId: 'sess-3', mode: 'measurement-skew-persist' });
  assert.equal(devFaultInjection.applyMeasurementSkewIfArmed({ sessionId: 'sess-3', lease: null, commitLease }), false, 'no lease to skew');
  devFaultInjection.arm({ instanceTag: 'dev-4456', sessionId: 'sess-4', mode: 'lease-belief-desync' });
  const lease = { clientId: 'x', measurementId: 9 };
  assert.equal(devFaultInjection.applyMeasurementSkewIfArmed({ sessionId: 'sess-4', lease, commitLease }), false, 'a different armed mode must not be skewed');
  assert.equal(lease.measurementId, 9, 'unchanged');
});

test('applyMeasurementSkewIfArmed: respects TTL expiry like the other modes', () => {
  devFaultInjection.arm({ instanceTag: 'dev-4456', sessionId: 'sess-5', mode: 'measurement-skew-persist', ttlMs: 1000 });
  const lease = { clientId: 'x', measurementId: 1 };
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 5000;
    assert.equal(devFaultInjection.applyMeasurementSkewIfArmed({ sessionId: 'sess-5', lease, commitLease: () => ({ status: 'applied' }) }), false);
  } finally {
    Date.now = realNow;
  }
});

// 'force-launch-plan-timeout' is a global countdown (not session-keyed) that makes the next
// `count` consumeLaunchPlanTimeoutFault() calls return a LaunchPlanUnavailableError, then real
// attempts resume, without ever touching a real launch-plan-pool worker.
test('armLaunchPlanTimeout() REFUSES on instance tag "primary"', () => {
  assert.throws(
    () => devFaultInjection.armLaunchPlanTimeout({ instanceTag: 'primary', count: 2 }),
    devFaultInjection.PrimaryRefusalError,
  );
  assert.equal(devFaultInjection.consumeLaunchPlanTimeoutFault(), null);
});

test('armLaunchPlanTimeout() REFUSES when instanceTag is absent/empty/undefined', () => {
  for (const tag of [undefined, null, '', '   ']) {
    assert.throws(
      () => devFaultInjection.armLaunchPlanTimeout({ instanceTag: tag, count: 2 }),
      devFaultInjection.PrimaryRefusalError,
    );
  }
});

test('clearLaunchPlanTimeout() also REFUSES on primary', () => {
  assert.throws(
    () => devFaultInjection.clearLaunchPlanTimeout({ instanceTag: 'primary' }),
    devFaultInjection.PrimaryRefusalError,
  );
});

test('armLaunchPlanTimeout() rejects a non-positive/non-numeric count on an otherwise-armable dev instance', () => {
  for (const bad of [0, -1, NaN, 'nope', undefined]) {
    assert.throws(
      () => devFaultInjection.armLaunchPlanTimeout({ instanceTag: 'dev-4456', count: bad }),
      /count must be a positive integer/,
    );
  }
});

test('consumeLaunchPlanTimeoutFault(): the next N calls reject, the (N+1)th returns null', () => {
  const armed = devFaultInjection.armLaunchPlanTimeout({ instanceTag: 'dev-4456', count: 2 });
  assert.equal(armed.count, 2);
  const e1 = devFaultInjection.consumeLaunchPlanTimeoutFault();
  assert.ok(e1 instanceof Error);
  assert.equal(e1.name, 'LaunchPlanUnavailableError');
  assert.equal(e1.code, 'launch_preflight_unavailable');
  // The synthesized message/detail must quote the POOL's own default
  // deadline, not a second hardcoded 15000 that can silently drift out of agreement with it.
  assert.match(e1.message, new RegExp(`Launch planning timed out after ${LAUNCH_PLAN_DEFAULT_REQUEST_TIMEOUT_MS}ms`));
  assert.equal(e1.detail.runningMs, LAUNCH_PLAN_DEFAULT_REQUEST_TIMEOUT_MS);
  assert.equal(devFaultInjection.launchPlanTimeoutRemaining(), 1);
  const e2 = devFaultInjection.consumeLaunchPlanTimeoutFault();
  assert.ok(e2 instanceof Error);
  assert.equal(devFaultInjection.launchPlanTimeoutRemaining(), 0);
  assert.equal(devFaultInjection.consumeLaunchPlanTimeoutFault(), null, 'the count-plus-oneth call is a real (non-faulted) attempt');
});

test('consumeLaunchPlanTimeoutFault() with nothing armed always returns null', () => {
  assert.equal(devFaultInjection.consumeLaunchPlanTimeoutFault(), null);
});

test('clearLaunchPlanTimeout() on a dev instance zeroes the remaining count and reports whether one was armed', () => {
  devFaultInjection.armLaunchPlanTimeout({ instanceTag: 'dev-4456', count: 3 });
  const cleared = devFaultInjection.clearLaunchPlanTimeout({ instanceTag: 'dev-4456' });
  assert.equal(cleared, true);
  assert.equal(devFaultInjection.consumeLaunchPlanTimeoutFault(), null);
  const clearedAgain = devFaultInjection.clearLaunchPlanTimeout({ instanceTag: 'dev-4456' });
  assert.equal(clearedAgain, false);
});

test('isDevInstanceTag: only an explicit non-empty non-"primary" tag counts as dev', () => {
  assert.equal(devFaultInjection.isDevInstanceTag('dev-4456'), true);
  assert.equal(devFaultInjection.isDevInstanceTag('primary'), false);
  assert.equal(devFaultInjection.isDevInstanceTag(''), false);
  assert.equal(devFaultInjection.isDevInstanceTag(undefined), false);
  assert.equal(devFaultInjection.isDevInstanceTag(null), false);
});
