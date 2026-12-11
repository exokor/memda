'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { GoalControllerCheckpointError } = require('../coding/goal/goal-controller');

// Recovery is exercised by a compact durable harness exported only from the
// test fixture module. The production controller sees only the store adapter.
const {
  RecoveryHarness,
  durableCheckpointNames,
} = require('./helpers/goal-controller-recovery-harness');

for (const checkpoint of durableCheckpointNames) {
  test(`restart after ${checkpoint} resumes from the last durable checkpoint exactly once`, async () => {
    const harness = new RecoveryHarness({ crashAfter: checkpoint });
    await assert.rejects(
      harness.first.drive('goal-recovery'),
      (error) => error instanceof GoalControllerCheckpointError && error.checkpoint === checkpoint,
    );

    harness.advancePastLease();
    const result = await harness.restart().drive('goal-recovery');
    assert.equal(result.status, 'completed');
    assert.equal(harness.providerCallsForAnyLeaseAtMostOne(), true);
    assert.equal(harness.eventCount('goal.completed'), 1);
    assert.equal(harness.eventIdsAreUnique(), true);
    assert.equal(harness.durableFactsAreUnique(), true);
  });
}

test('a live running lease short-circuits a duplicate driver without invoking provider twice', async () => {
  const harness = new RecoveryHarness({ holdProvider: true });
  const first = harness.first.drive('goal-recovery');
  await harness.waitUntilProviderStarted();
  const duplicate = await harness.restart().drive('goal-recovery');
  assert.equal(duplicate.outcome, 'lease_held');
  assert.equal(harness.providerCalls(), 1);
  harness.releaseProvider();
  assert.equal((await first).status, 'completed');
});

test('durable cancellation aborts a running provider attempt and releases the lease', async () => {
  const harness = new RecoveryHarness({ holdProvider: true });
  const running = harness.first.drive('goal-recovery');
  await harness.waitUntilProviderStarted();
  const cancelled = await harness.first.cancel('goal-recovery', { reason: 'user_cancelled' });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.leaseOwner, '');
  assert.equal((await running).status, 'cancelled');
  assert.equal(harness.snapshot().attempts[0].status, 'interrupted');
  assert.equal(harness.eventCount('goal.cancelled'), 1);
});

test('real SQLite store blocks an exhausted unleased goal without malformed lease credentials', async () => {
  const harness = new RecoveryHarness();
  harness.db.prepare(`
    UPDATE ctm_runtime_goals
    SET token_budget = 10, tokens_used = 10
    WHERE goal_id = 'goal-recovery'
  `).run();

  const result = await harness.first.drive('goal-recovery');
  assert.equal(result.status, 'blocked');
  assert.equal(result.statusReason, 'budget_exhausted');
  assert.equal(harness.providerCalls(), 0);
  assert.equal(harness.eventCount('goal.blocked'), 1);
});

test('heartbeat retains the lease through a long verifier so a second controller cannot take over', async () => {
  const harness = new RecoveryHarness({ holdVerification: true, manualHeartbeat: true });
  const first = harness.first.drive('goal-recovery');
  try {
    await harness.waitUntilVerificationStarted();
    const initialLeaseExpiresAtMs = harness.snapshot().goal.leaseExpiresAtMs;
    harness.advanceClock(20);
    await harness.pulseHeartbeat();
    const renewedLeaseExpiresAtMs = harness.snapshot().goal.leaseExpiresAtMs;
    assert.ok(renewedLeaseExpiresAtMs > initialLeaseExpiresAtMs);
    harness.advanceClock(20);
    assert.ok(harness.now > initialLeaseExpiresAtMs);
    assert.ok(harness.now < renewedLeaseExpiresAtMs);
    const duplicate = await harness.restart().drive('goal-recovery');
    assert.equal(duplicate.outcome, 'lease_held');
    assert.equal(harness.providerCalls(), 1);
    harness.releaseVerification();
    assert.equal((await first).status, 'completed');
  } finally {
    harness.releaseVerification();
    await first.catch(() => {});
  }
});

test('pre-mutation lease fence survives event-loop starvation after a long verifier', async () => {
  const harness = new RecoveryHarness({ holdVerification: true, starveBeforeMutation: 'recordVerification' });
  const first = harness.first.drive('goal-recovery');
  try {
    await harness.waitUntilVerificationStarted();
    harness.releaseVerification();
    assert.equal((await first).status, 'completed');
  } finally {
    harness.releaseVerification();
    await first.catch(() => {});
  }
});

test('completion is discarded if contract or workspace revision changes before decision CAS', async () => {
  const harness = new RecoveryHarness({ steerBeforeDecision: true });
  const result = await harness.first.drive('goal-recovery');
  assert.notEqual(result.status, 'completed');
  assert.equal(harness.eventCount('goal.completed'), 0);
  assert.ok(harness.providerCalls() >= 2);
});

for (const checkpoint of [
  'after_attempt_started', 'after_attempt_finished', 'after_evidence',
  'after_verification', 'after_evaluation',
]) {
  test(`steering at ${checkpoint} preserves old attempt facts but re-evaluates the current contract`, async () => {
    const harness = new RecoveryHarness({ steerAt: checkpoint });
    const result = await harness.first.drive('goal-recovery');
    const snapshot = harness.snapshot();
    assert.notEqual(result.status, 'completed');
    assert.equal(snapshot.goal.contractVersion, 2);
    assert.equal(snapshot.attempts[0].contractVersion, 1);
    assert.ok(snapshot.attempts[0].result, 'attempt result survives steering');
    assert.ok(snapshot.evidence.some((item) => item.attemptNo === 1), 'old evidence remains durable');
    assert.equal(harness.eventCount('goal.completed'), 0);
  });
}

for (const mutation of ['finishAttempt', 'appendEvidence', 'recordVerification', 'recordEvaluation']) {
  test(`steering version conflict at ${mutation} reloads and preserves attempt facts without stale completion`, async () => {
    const harness = new RecoveryHarness({ steerBeforeMutation: mutation });
    const result = await harness.first.drive('goal-recovery');
    const snapshot = harness.snapshot();
    assert.notEqual(result.status, 'completed');
    assert.equal(snapshot.goal.contractVersion, 2);
    assert.equal(snapshot.attempts[0].contractVersion, 1);
    assert.ok(snapshot.attempts[0].result);
    assert.equal(harness.eventCount('goal.completed'), 0);
  });
}

test('restart compares exact durable revision identity and reruns verification after an edit', async () => {
  const harness = new RecoveryHarness({ crashAfter: 'after_verification' });
  await assert.rejects(harness.first.drive('goal-recovery'), GoalControllerCheckpointError);
  const durable = harness.snapshot().attempts[0];
  assert.equal(durable.endRevisionIdentity.snapshotDigest, 'a'.repeat(64));
  assert.equal(harness.verificationCalls(), 1);
  harness.editWorkspace();
  harness.advancePastLease();
  const result = await harness.restart().drive('goal-recovery');
  assert.equal(result.status, 'completed');
  assert.equal(harness.verificationCalls(), 2,
    'verification bound to the prior workspace digest must not be reused');
  const latest = harness.snapshot().verificationFacts.at(-1);
  assert.equal(latest.result.workspaceRevisionIdentity.snapshotDigest, 'b'.repeat(64));
});
