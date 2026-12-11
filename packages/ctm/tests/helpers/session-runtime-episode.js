'use strict';

const { normalizeAuthorityObservation } = require('../../lib/session-runtime/authority-evidence-store');
const { stableDigest } = require('../../lib/session-runtime/evidence-digest');
const { assertIsolatedPath } = require('../../lib/test-isolation');

const BUILD_RE = /^[a-f0-9]{40}$/;
const PRIMARY_PORTS = new Set([3456, 3457]);

function assertResources(resources = {}) {
  const ctmPort = Number(resources.ctmPort);
  const memdaPort = Number(resources.memdaPort);
  if (PRIMARY_PORTS.has(ctmPort) || PRIMARY_PORTS.has(memdaPort)) {
    throw new Error('session runtime episodes cannot use a primary port');
  }
  if (!Number.isSafeInteger(ctmPort) || !Number.isSafeInteger(memdaPort)
      || ctmPort < 1024 || memdaPort < 1024 || ctmPort === memdaPort) {
    throw new Error('session runtime episodes require distinct non-privileged ports');
  }
  if (typeof resources.isolatedHome === 'boolean' || typeof resources.isolatedData === 'boolean') {
    throw new Error('session runtime episodes must pass resources.dataDir/resources.home, not a caller-asserted boolean');
  }
  const isolatedData = assertIsolatedPath(resources.dataDir);
  const isolatedHome = assertIsolatedPath(resources.home);
  if (!isolatedData || !isolatedHome) {
    throw new Error('session runtime episodes require isolated home and data roots');
  }
}

function createSessionRuntimeEpisode(config = {}, {
  appendObservation = null,
  expectedBuildSha = '',
  now = Date.now,
} = {}) {
  assertResources(config.resources);
  const candidateBuildSha = String(config.candidateBuildSha || '').toLowerCase();
  if (!BUILD_RE.test(candidateBuildSha)) throw new TypeError('episode requires a committed candidate build');
  if (expectedBuildSha && candidateBuildSha !== String(expectedBuildSha).toLowerCase()) {
    throw new Error('session runtime episode mixed build');
  }
  if (typeof appendObservation !== 'function') {
    throw new TypeError('appendObservation is required');
  }

  const notes = new Set();
  const comparisons = [];
  let skipped = false;
  let incompleteCode = '';
  let criticalFailureCount = 0;
  let completionPromise = null;

  function compare(eventType, control, candidate) {
    comparisons.push(Object.freeze({
      eventType: String(eventType || 'unknown'),
      controlDigest: stableDigest(control),
      candidateDigest: stableDigest(candidate),
    }));
  }

  function note(name) {
    notes.add(String(name || ''));
  }

  function skip() {
    skipped = true;
  }

  function incomplete(code = 'episode-incomplete') {
    incompleteCode = String(code || 'episode-incomplete');
  }

  function critical() {
    criticalFailureCount += 1;
  }

  async function completeOnce() {
    let failureCode = incompleteCode;
    if (!notes.has('viewer-registered')) failureCode = failureCode || 'viewer-not-registered';
    if (!notes.has('scenario-complete')) failureCode = failureCode || 'scenario-incomplete';
    if (!comparisons.length) failureCode = failureCode || 'comparison-missing';
    if (skipped) failureCode = failureCode || 'scenario-skipped';
    if (criticalFailureCount > 0) failureCode = failureCode || 'critical-failure';
    const mismatch = comparisons.some((row) => row.controlDigest !== row.candidateDigest);
    const comparisonDisposition = failureCode ? 'incomplete' : 'comparable';
    const outcome = failureCode ? 'candidate_error' : (mismatch ? 'mismatch' : 'match');
    const observedAt = new Date(now()).toISOString();
    const aggregateControl = comparisonDisposition === 'comparable'
      ? stableDigest(comparisons.map((row) => [row.eventType, row.controlDigest]))
      : null;
    const aggregateCandidate = comparisonDisposition === 'comparable'
      ? stableDigest(comparisons.map((row) => [row.eventType, row.candidateDigest]))
      : null;
    const observation = normalizeAuthorityObservation({
      observationId: 'episode-' + stableDigest({
        episodeId: config.episodeId,
        authority: config.authority,
        stage: config.stage,
        candidateBuildSha,
      }),
      episodeId: String(config.episodeId || ''),
      sessionId: String(config.sessionId || ''),
      viewerKeyDigest: stableDigest({
        clientId: String(config.viewer?.clientId || ''),
        socketGeneration: Number(config.viewer?.socketGeneration || 0),
      }),
      authority: config.authority,
      scenarioClass: config.scenarioClass,
      eventType: 'episode-complete',
      controlContract: config.controlContract,
      candidateContract: config.candidateContract,
      candidateBuildSha,
      controlDigest: aggregateControl,
      candidateDigest: aggregateCandidate,
      comparisonDisposition,
      outcome,
      mismatchCode: failureCode || (mismatch ? 'projection-mismatch' : null),
      criticalFailureCount,
      stage: config.stage,
      observedAt,
    }, { now });
    try {
      await appendObservation(observation);
    } catch (error) {
      return Object.freeze({ ok: false, reason: 'evidence_write_failed', observation: null });
    }
    return Object.freeze({
      ok: outcome === 'match',
      reason: failureCode || (mismatch ? 'projection_mismatch' : ''),
      observation,
    });
  }

  function complete() {
    if (!completionPromise) completionPromise = completeOnce();
    return completionPromise;
  }

  return Object.freeze({ compare, critical, incomplete, note, skip, complete });
}

module.exports = { createSessionRuntimeEpisode };
