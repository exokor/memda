'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  CANDIDATE_CONTRACTS,
  buildAuthorityReadinessRequest,
  unavailableAuthorityReadiness,
} = require('../lib/session-runtime/authority-readiness');

const SHA = 'a'.repeat(40);

test('readiness requests bind every authority contract to one exact committed build', () => {
  const request = buildAuthorityReadinessRequest({ sha: SHA, source: 'build-info.json' });
  assert.equal(request.candidateBuildSha, SHA);
  assert.deepEqual(request.candidateContracts, CANDIDATE_CONTRACTS);
  assert.equal(Object.isFrozen(request), true);
  assert.equal(Object.isFrozen(request.candidateContracts), true);
});

test('short, dirty, missing, and malformed build identities fail closed before database reads', () => {
  for (const buildInfo of [
    {},
    { sha: SHA },
    { sha: 'abc123' },
    { sha: SHA, dirty: true },
    { sha: SHA + '-dirty' },
    { sha: 'g'.repeat(40) },
  ]) {
    assert.equal(buildAuthorityReadinessRequest(buildInfo), null);
    const snapshot = unavailableAuthorityReadiness(buildInfo);
    assert.equal(snapshot.qualifiable, false);
    assert.equal(snapshot.reason, 'candidate_build_unavailable');
    assert.deepEqual(Object.keys(snapshot.authorities).sort(), Object.keys(CANDIDATE_CONTRACTS).sort());
    assert.ok(Object.values(snapshot.authorities).every((row) => row.ready === false));
  }
});
