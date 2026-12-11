'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createObjectiveContractForRequest,
  ProofPolicy,
} = require('../coding/goal/objective-contract');
const { createOrdinaryFinalizationResult } = require('../coding/ordinary-finalization-adapter');

function contractFor(text) {
  return createObjectiveContractForRequest({
    objectiveText: text,
    sessionId: 'session-1',
    runtimeTurnId: 'turn-1',
    request: { mode: 'build' },
  });
}

test('publish and push objectives require external-action proof, not an arbitrary file change', () => {
  const publish = contractFor('Publish this workspace to an external remote.');
  const push = contractFor('Push the current branch to origin.');
  const edit = contractFor('Create output.txt with hello.');
  assert.equal(publish.requirements[0].proofPolicy, ProofPolicy.EXTERNAL_ACTION);
  assert.equal(push.requirements[0].proofPolicy, ProofPolicy.EXTERNAL_ACTION);
  assert.equal(edit.requirements[0].proofPolicy, ProofPolicy.ARTIFACT);
});

test('an unrelated changed file cannot commit an external-action objective', () => {
  const objectiveContract = contractFor('Publish this workspace to an external remote.');
  const finalization = createOrdinaryFinalizationResult({
    runId: 'run-1', objectiveContract,
    result: { changedFiles: ['$HOME/helper.sh'], externalActionLedger: { actions: [] } },
    outcome: { success: true, status: 'completed_with_changes', changedFiles: ['$HOME/helper.sh'], hasAnswer: true },
    summary: 'I did not publish anything.',
  });
  assert.equal(finalization.verdict, 'blocked');
  assert.equal(finalization.claimResults[0].verdict, 'unsatisfied');
  assert.equal(finalization.remainingWork.length, 1);
});

test('a verified external read-back receipt can commit an external-action objective', () => {
  const objectiveContract = contractFor('Publish this workspace to an external remote.');
  const finalization = createOrdinaryFinalizationResult({
    runId: 'run-2', objectiveContract,
    result: { externalActionLedger: { actions: [{
      status: 'executed',
      verification: { state: 'verified', evidence: { kind: 'external_action_read_back' } },
    }] } },
    outcome: { success: true, status: 'completed', changedFiles: [], hasAnswer: true },
    summary: 'Published and verified.',
  });
  assert.equal(finalization.verdict, 'committed');
  assert.equal(finalization.claimResults[0].verdict, 'satisfied');
});
