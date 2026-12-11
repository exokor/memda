'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRecoverySchedulingPolicy } = require('../lib/recovery-scheduling-policy');
const { createLoadPressureController } = require('../lib/load-pressure');

test('chronic swap occupancy does not throttle recovery when the kernel is not thrashing', () => {
  const policy = createRecoverySchedulingPolicy();
  const decision = policy.evaluate({
    jobName: 'conversation-byte-backfill',
    pressure: { shedding: true, capacityConstrained: true, activeThrash: false },
    status: { remaining: 100 },
  });

  assert.deepEqual(decision, {
    allowed: true,
    reason: 'green',
    sliceBudgetScale: 1,
    forced: false,
    reasonBreakdown: { hard: null, activeThrash: false, shedding: true },
  });
});

test('active thrash admits each recovery job once per minimum-progress generation at half budget', () => {
  const policy = createRecoverySchedulingPolicy();
  const pressure = { shedding: true, activeThrash: true, batchTokenGeneration: 7 };

  assert.equal(policy.evaluate({ jobName: 'conversation-import', pressure }).allowed, true);
  assert.equal(policy.evaluate({ jobName: 'conversation-import', pressure }).allowed, false);
  const backfill = policy.evaluate({ jobName: 'conversation-byte-backfill', pressure });
  assert.equal(backfill.allowed, true, 'token generations are consumed independently per recovery job');
  assert.equal(backfill.sliceBudgetScale, 0.5);

  const next = policy.evaluate({
    jobName: 'conversation-import',
    pressure: { ...pressure, batchTokenGeneration: 8 },
  });
  assert.equal(next.allowed, true);
  assert.equal(next.reason, 'minimum-progress-token');
});

test('admitting a recovery generation consumes the controller token so the next window can issue', () => {
  let now = 0;
  const pressure = createLoadPressureController({
    now: () => now,
    minimumProgressMs: 1_000,
    hysteresisMs: 0,
  });
  const policy = createRecoverySchedulingPolicy({
    now: () => now,
    consumeMinimumProgressToken: () => pressure.consumeBatchToken(),
  });
  const sampleThrash = () => pressure.sample({ kernelLevel: 'critical' });

  now = 1_001;
  const firstPressure = sampleThrash();
  assert.equal(firstPressure.batchTokenGeneration, 1);
  assert.equal(firstPressure.allowBatchSlice, true);
  assert.equal(policy.evaluate({
    jobName: 'conversation-byte-backfill', pressure: firstPressure,
  }).allowed, true);
  assert.equal(pressure.getStatus().allowBatchSlice, false);

  now += 1_001;
  const secondPressure = sampleThrash();
  assert.equal(secondPressure.batchTokenGeneration, 2,
    'consumption must let the controller issue a fresh generation next window');
  assert.equal(policy.evaluate({
    jobName: 'conversation-byte-backfill', pressure: secondPressure,
  }).allowed, true);
});

test('restore and sleep gates remain hard even when a pressure token is available', () => {
  const policy = createRecoverySchedulingPolicy();
  const pressure = { shedding: true, activeThrash: true, batchTokenGeneration: 1 };

  const restore = policy.evaluate({
    jobName: 'conversation-import', pressure, hardGate: { allowed: false, reason: 'restore-storm' },
  });
  assert.equal(restore.allowed, false);
  assert.equal(restore.reason, 'restore-storm');

  const sleep = policy.evaluate({
    jobName: 'conversation-import', pressure, hardGate: { allowed: false, reason: 'sleep-wake-grace' },
  });
  assert.equal(sleep.allowed, false);
  assert.equal(sleep.reason, 'sleep-wake-grace');
});

test('starvation deadline force-admits a pending job with an unchanged progress cursor', () => {
  let now = 1_000;
  const policy = createRecoverySchedulingPolicy({ now: () => now, starvationAlarmMs: 10_000 });
  const pressure = { shedding: true, activeThrash: true, batchTokenGeneration: 0 };
  const status = { remaining: 100, productiveSteps: 0 };

  assert.equal(policy.evaluate({ jobName: 'conversation-byte-backfill', pressure, status }).allowed, false);
  now += 10_001;
  const forced = policy.evaluate({ jobName: 'conversation-byte-backfill', pressure, status });
  assert.equal(forced.allowed, true);
  assert.equal(forced.forced, true);
  assert.equal(forced.reason, 'starvation-deadline');
  assert.equal(forced.sliceBudgetScale, 0.5);
});

test('deferred backlog force-admits even when the last slice reported no hasMore', () => {
  let now = 1_000;
  const policy = createRecoverySchedulingPolicy({ now: () => now, starvationAlarmMs: 10_000 });
  const pressure = { shedding: true, activeThrash: true, batchTokenGeneration: 0 };
  const input = {
    jobName: 'conversation-import',
    pressure,
    status: { remaining: 0, productiveSteps: 0, lastResult: { hasMore: false } },
    backlog: { count: 3, oldestFirstObservedMs: 100, lagBytes: 4096 },
  };

  assert.equal(policy.evaluate(input).allowed, false);
  now += 10_001;
  const forced = policy.evaluate(input);
  assert.equal(forced.allowed, true);
  assert.equal(forced.reason, 'starvation-deadline');
  assert.equal(forced.forced, true);
});

test('hard gates admit one bounded slice after their continuous denial deadline', () => {
  let now = 1_000;
  const policy = createRecoverySchedulingPolicy({ now: () => now });
  const input = {
    jobName: 'conversation-integrity-audit',
    pressure: { activeThrash: true },
    hardGate: { allowed: false, reason: 'db-worker-degraded', maxDenialMs: 10_000 },
    backlog: { count: 1, oldestFirstObservedMs: 100, lagBytes: 0 },
  };

  assert.equal(policy.evaluate(input).allowed, false);
  now += 10_001;
  const forced = policy.evaluate(input);
  assert.equal(forced.allowed, true);
  assert.equal(forced.reason, 'hard-gate-deadline');
  assert.equal(forced.sliceBudgetScale, 0.25);
});

test('paced-degradation kill switch restores the legacy shedding gate', () => {
  const policy = createRecoverySchedulingPolicy({ pacedDegradationEnabled: false });
  const denied = policy.evaluate({
    jobName: 'conversation-import',
    pressure: { shedding: true, activeThrash: false, batchTokenGeneration: 1 },
  });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, 'load-shedding-legacy');
});
