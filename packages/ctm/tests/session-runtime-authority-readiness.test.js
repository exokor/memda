'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  computeAuthorityReadiness,
  normalizeAuthorityObservation,
} = require('../lib/session-runtime/authority-evidence-store');

const BUILD = 'a'.repeat(40);
const OTHER_BUILD = 'b'.repeat(40);
const CONTROL_DIGEST = 'c'.repeat(64);
const CANDIDATE_DIGEST = 'd'.repeat(64);
const OBSERVED_AT = '2026-09-03T12:00:00.000Z';
const EXPIRES_AT = '2026-10-03T12:00:00.000Z';
const REQUIRED = ['cold-start', 'reconnect', 'restart-reconnect'];

function row(index, {
  stage = 'candidate',
  scenarioClass = REQUIRED[index % REQUIRED.length],
  candidateBuildSha = BUILD,
  comparisonDisposition = 'comparable',
  outcome = 'match',
  mismatchCode = null,
  criticalFailureCount = 0,
} = {}) {
  return {
    observationId: 'observation-' + stage + '-' + index,
    episodeId: 'episode-' + stage + '-' + index,
    sessionId: 'session-' + (index % 4),
    viewerKeyDigest: 'e'.repeat(64),
    authority: 'attachment',
    scenarioClass,
    eventType: 'episode-complete',
    controlContract: 'legacy-attachment-v1',
    candidateContract: 'session-aggregate-v5',
    candidateBuildSha,
    controlDigest: comparisonDisposition === 'comparable' ? CONTROL_DIGEST : null,
    candidateDigest: comparisonDisposition === 'comparable'
      ? (outcome === 'match' ? CONTROL_DIGEST : CANDIDATE_DIGEST)
      : null,
    comparisonDisposition,
    outcome,
    mismatchCode,
    criticalFailureCount,
    stage,
    observedAt: OBSERVED_AT,
    expiresAt: EXPIRES_AT,
  };
}

function qualifyingRows() {
  return [
    ...Array.from({ length: 30 }, (_, index) => row(index)),
    ...Array.from({ length: 5 }, (_, index) => row(index, { stage: 'rollback' })),
    ...Array.from({ length: 30 }, (_, index) => row(index, { stage: 'post-deletion' })),
  ];
}

test('normalizes one build-bound, digest-only authority episode', () => {
  const observation = normalizeAuthorityObservation(row(1), {
    now: () => Date.parse(OBSERVED_AT),
  });

  assert.equal(observation.candidateBuildSha, BUILD);
  assert.equal(observation.stage, 'candidate');
  assert.equal(observation.outcome, 'match');
  assert.equal(observation.mismatchCode, null);
  assert.equal(Object.isFrozen(observation), true);
  assert.throws(
    () => normalizeAuthorityObservation({ ...row(1), prompt: 'private' }),
    /unknown authority observation field: prompt/,
  );
  assert.throws(
    () => normalizeAuthorityObservation({ ...row(1), candidateBuildSha: 'dirty' }),
    /candidateBuildSha must be a 40-character git commit/,
  );
  assert.throws(
    () => normalizeAuthorityObservation({ ...row(1), viewerKeyDigest: 'desktop@1' }),
    /viewerKeyDigest must be a sha256 digest/,
  );
});

test('incomplete observations are explicit and never require invented digests', () => {
  const observation = normalizeAuthorityObservation(row(2, {
    comparisonDisposition: 'incomplete',
    outcome: 'candidate_error',
    mismatchCode: 'unknown-viewer',
  }));

  assert.equal(observation.controlDigest, null);
  assert.equal(observation.candidateDigest, null);
  assert.equal(observation.comparisonDisposition, 'incomplete');
  assert.throws(
    () => normalizeAuthorityObservation(row(2, {
      comparisonDisposition: 'incomplete',
      outcome: 'match',
    })),
    /incomplete observations require an error outcome/,
  );
});

test('readiness is bound to one candidate build and complete episode stages', () => {
  const observations = [
    ...qualifyingRows(),
    row(900, {
      candidateBuildSha: OTHER_BUILD,
      outcome: 'mismatch',
      mismatchCode: 'old-build-mismatch',
    }),
  ];
  const readiness = computeAuthorityReadiness(observations, {
    authority: 'attachment',
    candidateContract: 'session-aggregate-v5',
    candidateBuildSha: BUILD,
    requiredScenarioClasses: REQUIRED,
    now: Date.parse('2026-09-04T12:00:00.000Z'),
  });

  assert.equal(readiness.ready, true);
  assert.equal(readiness.candidateEpisodes, 30);
  assert.equal(readiness.rollbackEpisodes, 5);
  assert.equal(readiness.postDeletionEpisodes, 30);
  assert.equal(readiness.ignoredBuildRows, 1);
  assert.deepEqual(readiness.missingScenarioClasses, []);
  assert.deepEqual(readiness.reasons, []);
});

test('one unknown viewer, mismatch, or critical fallback blocks the exact build', () => {
  const observations = qualifyingRows();
  observations[0] = row(0, {
    comparisonDisposition: 'incomplete',
    outcome: 'candidate_error',
    mismatchCode: 'unknown-viewer',
  });
  observations[1] = row(1, {
    outcome: 'mismatch',
    mismatchCode: 'projection-mismatch',
  });
  observations[2] = row(2, { criticalFailureCount: 1 });

  const readiness = computeAuthorityReadiness(observations, {
    authority: 'attachment',
    candidateContract: 'session-aggregate-v5',
    candidateBuildSha: BUILD,
    requiredScenarioClasses: REQUIRED,
    now: Date.parse('2026-09-04T12:00:00.000Z'),
  });

  assert.equal(readiness.ready, false);
  assert.equal(readiness.incomplete, 1);
  assert.equal(readiness.mismatches, 1);
  assert.equal(readiness.criticalFailures, 1);
  assert.ok(readiness.reasons.includes('incomplete_present'));
  assert.ok(readiness.reasons.includes('mismatches_present'));
  assert.ok(readiness.reasons.includes('critical_failures_present'));
});

test('v19 event rows and not-applicable rows cannot inflate episode readiness', () => {
  const v19Row = {
    authority: 'attachment',
    scenarioClass: 'cold-start',
    matched: true,
    observedAt: OBSERVED_AT,
    expiresAt: EXPIRES_AT,
  };
  const observations = [
    v19Row,
    row(1, {
      comparisonDisposition: 'not_applicable',
      outcome: 'not_applicable',
    }),
  ];

  const readiness = computeAuthorityReadiness(observations, {
    authority: 'attachment',
    candidateContract: 'session-aggregate-v5',
    candidateBuildSha: BUILD,
    requiredScenarioClasses: REQUIRED,
    now: Date.parse('2026-09-04T12:00:00.000Z'),
  });

  assert.equal(readiness.ready, false);
  assert.equal(readiness.candidateEpisodes, 0);
  assert.equal(readiness.notApplicable, 1);
  assert.ok(readiness.reasons.includes('insufficient_candidate_episodes'));
  assert.ok(readiness.reasons.includes('missing_scenario_classes'));
});
