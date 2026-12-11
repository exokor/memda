'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { projectSessionStatus } = require('../lib/session-status');
const {
  computeSessionRuntimeCutoverReadiness,
  normalizeSessionRuntimeShadowObservation,
} = require('../lib/session-runtime/shadow-evidence-store');

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);

test('session status remains a direct projection of production session fields', () => {
  assert.deepEqual(projectSessionStatus(null), { phase: 'detached', activeFlags: [] });
  assert.deepEqual(projectSessionStatus({ _lifecycleState: 'waking' }), { phase: 'attaching', activeFlags: [] });
  assert.deepEqual(
    projectSessionStatus({ _resumeAttemptState: { phase: 'awaiting_user' }, _pendingApproval: true }),
    { phase: 'resuming', activeFlags: ['waiting-approval', 'waiting-input'] },
  );
  assert.deepEqual(
    projectSessionStatus({ _lifecycleState: 'exited', _resumeBlocked: true }),
    { phase: 'exited', activeFlags: ['resume-blocked'] },
  );
});

test('shadow evidence normalization accepts only bounded digest-only observations', () => {
  const observation = normalizeSessionRuntimeShadowObservation({
    observationId: 'observation-1',
    sessionId: 'session-1',
    authority: 'attachment',
    scenarioClass: 'restart-reconnect',
    eventType: 'attach-requested',
    legacyDigest: DIGEST_A,
    runtimeDigest: DIGEST_A,
    matched: true,
    observedAt: '2026-08-31T10:00:00.000Z',
  }, { now: () => Date.parse('2026-08-31T10:00:00.000Z') });
  assert.equal(observation.mismatchCode, null);
  assert.equal(observation.expiresAt, '2026-09-30T10:00:00.000Z');
  assert.equal(Object.isFrozen(observation), true);
  assert.throws(
    () => normalizeSessionRuntimeShadowObservation({ ...observation, prompt: 'private' }),
    /unknown session runtime shadow observation field: prompt/,
  );
  assert.throws(
    () => normalizeSessionRuntimeShadowObservation({ ...observation, legacyDigest: 'raw-state' }),
    /legacyDigest must be a sha256 digest/,
  );
});

test('SessionRuntime cutover readiness requires volume, scenario coverage, restart evidence, and zero mismatch', () => {
  const requiredScenarioClasses = ['cold-start', 'reconnect', 'restart-reconnect'];
  const observations = Array.from({ length: 200 }, (_, index) => ({
    observationId: `observation-${index}`,
    sessionId: `session-${index % 10}`,
    authority: 'attachment',
    scenarioClass: requiredScenarioClasses[index % requiredScenarioClasses.length],
    eventType: 'attach-requested',
    legacyDigest: DIGEST_A,
    runtimeDigest: DIGEST_A,
    matched: true,
    mismatchCode: null,
    observedAt: '2026-08-31T10:00:00.000Z',
    expiresAt: '2026-09-30T10:00:00.000Z',
  }));
  const ready = computeSessionRuntimeCutoverReadiness(observations, {
    authority: 'attachment',
    minimumObservations: 200,
    requiredScenarioClasses,
    now: Date.parse('2026-09-01T10:00:00.000Z'),
  });
  assert.equal(ready.ready, true);
  assert.equal(ready.total, 200);
  assert.equal(ready.restartReconnectObserved, true);
  assert.deepEqual(ready.missingScenarioClasses, []);

  observations[0] = {
    ...observations[0],
    runtimeDigest: DIGEST_B,
    matched: false,
    mismatchCode: 'STATUS_MISMATCH',
  };
  const mismatch = computeSessionRuntimeCutoverReadiness(observations, {
    authority: 'attachment',
    minimumObservations: 200,
    requiredScenarioClasses,
    now: Date.parse('2026-09-01T10:00:00.000Z'),
  });
  assert.equal(mismatch.ready, false);
  assert.equal(mismatch.mismatches, 1);
  assert.ok(mismatch.reasons.includes('mismatches_present'));
});
