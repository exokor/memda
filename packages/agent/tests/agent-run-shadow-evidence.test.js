'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  computeCutoverReadiness,
  normalizeShadowObservation,
} = require('../runtime/agent-run-shadow-evidence');
const {
  REQUIRED_MINIMUM_OBSERVATIONS,
  REQUIRED_SCENARIO_CLASSES,
} = require('../bin/agent-run-truth-lint');
const cutoverPolicy = require('../runtime/agent-run-truth-policy.json');

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);

test('normalizes bounded digest-only observations and rejects raw payloads', () => {
  const observed = normalizeShadowObservation({
    observationId: 'observation-1',
    runId: 'run-1',
    authority: 'sampling',
    scenarioClass: 'edit',
    legacyDigest: DIGEST_A,
    candidateDigest: DIGEST_A,
    matched: true,
    observedAt: '2026-08-30T10:00:00.000Z',
  }, { now: () => Date.parse('2026-08-30T10:00:00.000Z') });
  assert.equal(observed.mismatchCode, null);
  assert.equal(observed.expiresAt, '2026-09-29T10:00:00.000Z');
  assert.equal(Object.isFrozen(observed), true);

  assert.throws(() => normalizeShadowObservation({ ...observed, prompt: 'private' }), /unknown shadow observation field: prompt/);
  assert.throws(() => normalizeShadowObservation({ ...observed, legacyDigest: 'raw-output' }), /legacyDigest must be a sha256 digest/);
  assert.throws(() => normalizeShadowObservation({ ...observed, runId: 'r'.repeat(257) }), /runId exceeds 256 characters/);
  assert.throws(() => normalizeShadowObservation({
    ...observed,
    observationId: 'observation-2',
    matched: false,
    candidateDigest: DIGEST_B,
  }), /mismatchCode is required/);
});

test('readiness requires volume, every scenario, zero mismatch, and restart coverage', () => {
  const observations = Array.from({ length: 200 }, (_, index) => ({
    observationId: `observation-${index}`,
    runId: `run-${index}`,
    authority: 'sampling',
    scenarioClass: REQUIRED_SCENARIO_CLASSES[index % REQUIRED_SCENARIO_CLASSES.length],
    legacyDigest: DIGEST_A,
    candidateDigest: DIGEST_A,
    matched: true,
    mismatchCode: null,
    observedAt: '2026-08-30T10:00:00.000Z',
    expiresAt: '2026-09-29T10:00:00.000Z',
  }));
  const ready = computeCutoverReadiness(observations, {
    authority: 'sampling',
    minimumObservations: 200,
    requiredScenarioClasses: REQUIRED_SCENARIO_CLASSES,
    now: Date.parse('2026-08-31T10:00:00.000Z'),
  });
  assert.equal(ready.ready, true);
  assert.equal(ready.total, 200);
  assert.deepEqual(ready.missingScenarioClasses, []);
  assert.equal(ready.restartReconnectObserved, true);

  observations[0] = { ...observations[0], matched: false, mismatchCode: 'FOLLOWUP_DRIFT' };
  const mismatch = computeCutoverReadiness(observations, {
    authority: 'sampling',
    minimumObservations: 200,
    requiredScenarioClasses: REQUIRED_SCENARIO_CLASSES,
    now: Date.parse('2026-08-31T10:00:00.000Z'),
  });
  assert.equal(mismatch.ready, false);
  assert.equal(mismatch.mismatches, 1);
  assert.ok(mismatch.reasons.includes('mismatches_present'));
});

// The runtime used to read its cutover contract out of packages/agent/lint/agent-run-truth.json --
// a developer-only tree the public payload excludes -- so every shipped caller failed to load.
// The runtime now owns packages/agent/runtime/agent-run-truth-policy.json and the lint reads the SAME
// file, so a change to one cannot silently disagree with the other.
test('the runtime policy is the single cutover contract shared by runtime and lint', () => {
  const runtimeSource = fs.readFileSync(path.join(__dirname, '..', 'runtime', 'agent-run-shadow-evidence.js'), 'utf8');
  assert.doesNotMatch(runtimeSource, /\.\.\/lint\//u, 'the runtime must not reach into the excluded lint tree');

  assert.equal(cutoverPolicy.cutover.minimumObservations, 200);
  assert.deepEqual(cutoverPolicy.cutover.requiredScenarioClasses, [...REQUIRED_SCENARIO_CLASSES]);
  assert.equal(REQUIRED_MINIMUM_OBSERVATIONS, cutoverPolicy.cutover.minimumObservations);
  assert.equal(REQUIRED_SCENARIO_CLASSES.length, 10);
  assert.equal(new Set(REQUIRED_SCENARIO_CLASSES).size, REQUIRED_SCENARIO_CLASSES.length);

  // Defaults path: no options, so these values can only come from the policy file above.
  const empty = computeCutoverReadiness([], { authority: 'sampling', now: Date.parse('2026-08-31T00:00:00.000Z') });
  assert.equal(empty.minimumObservations, cutoverPolicy.cutover.minimumObservations);
  assert.deepEqual([...empty.missingScenarioClasses], [...cutoverPolicy.cutover.requiredScenarioClasses]);
  assert.equal(empty.ready, false);
  assert.deepEqual([...empty.reasons], ['insufficient_observations', 'missing_scenario_classes', 'restart_reconnect_missing']);

  // Defaults path for validation too: a class outside the shipped policy is refused.
  assert.throws(
    () => normalizeShadowObservation({
      observationId: 'observation-policy',
      runId: 'run-policy',
      authority: 'sampling',
      scenarioClass: 'not-a-shipped-scenario',
      legacyDigest: DIGEST_A,
      candidateDigest: DIGEST_A,
      matched: true,
      observedAt: '2026-08-30T10:00:00.000Z',
    }, { now: () => Date.parse('2026-08-30T10:00:00.000Z') }),
    /unknown scenarioClass: not-a-shipped-scenario/,
  );
});
