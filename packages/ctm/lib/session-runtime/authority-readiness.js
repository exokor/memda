'use strict';

const CANDIDATE_CONTRACTS = Object.freeze({
  attachment: 'session-runtime-attachment-v1',
  geometry: 'session-runtime-geometry-v1',
  baseline: 'session-runtime-baseline-v1',
  paint: 'session-runtime-paint-v1',
  input: 'session-runtime-input-v1',
});

const BUILD_SHA_RE = /^[a-f0-9]{40}$/;

function committedBuildSha(buildInfo = {}) {
  if (buildInfo?.dirty === true) return '';
  const trustedProvenance = buildInfo?.dirty === false
    || buildInfo?.committed === true
    || buildInfo?.source === 'build-info.json';
  if (!trustedProvenance) return '';
  const sha = String(buildInfo?.sha || '').trim().toLowerCase();
  return BUILD_SHA_RE.test(sha) ? sha : '';
}

function buildAuthorityReadinessRequest(buildInfo = {}) {
  const candidateBuildSha = committedBuildSha(buildInfo);
  if (!candidateBuildSha) return null;
  return Object.freeze({
    candidateBuildSha,
    candidateContracts: CANDIDATE_CONTRACTS,
  });
}

function unavailableAuthorityReadiness(buildInfo = {}, reason = 'candidate_build_unavailable') {
  const authorities = {};
  for (const [authority, candidateContract] of Object.entries(CANDIDATE_CONTRACTS)) {
    authorities[authority] = Object.freeze({
      authority,
      candidateContract,
      candidateBuildSha: committedBuildSha(buildInfo),
      ready: false,
      reasons: Object.freeze([reason]),
    });
  }
  return Object.freeze({
    schemaVersion: 1,
    qualifiable: false,
    reason,
    authorities: Object.freeze(authorities),
  });
}

module.exports = {
  CANDIDATE_CONTRACTS,
  buildAuthorityReadinessRequest,
  committedBuildSha,
  unavailableAuthorityReadiness,
};
