'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { buildAcceptanceContract } = require('../coding/acceptance-contract');
const {
  ObjectiveMode,
  ProofPolicy,
  createObjectiveContractForRequest,
} = require('../coding/goal/objective-contract');

function contractFor(request = {}, objectiveText = 'Inspect the implementation and report whether it is correct.') {
  return createObjectiveContractForRequest({
    objectiveText,
    contractVersion: 1,
    sessionId: 'session-1',
    runtimeTurnId: 'turn-1',
    source: 'user',
    request,
  });
}

test('canonical objective mode and proof policy come from explicit coding intent', () => {
  const readOnly = contractFor({ codingIntent: { kind: 'read_only', readOnly: true, expectsChange: false } });
  assert.equal(readOnly.mode, ObjectiveMode.READ_ONLY);
  assert.equal(readOnly.requirements[0].proofPolicy, ProofPolicy.READ_EVIDENCE);

  const mutation = contractFor({ mode: 'build' }, 'Fix the bug in the implementation.');
  assert.equal(mutation.mode, ObjectiveMode.MUTATION);
  assert.equal(mutation.requirements[0].proofPolicy, ProofPolicy.ARTIFACT);
});

// Default/build mode with no explicit intent and a purely inspective
// objective (no action-required verb) is READ_ONLY, not MUTATION — this is
// the fix: request.codingIntent is never set by any live caller and
// request.mode defaults to 'build', so a plain question used to be recorded
// as a mutation needing an artifact (objectivePolicyForRequest,
// coding/goal/objective-contract.js).
test('default/build mode with no explicit intent and no action-required verb is READ_ONLY', () => {
  const readOnly = contractFor({ mode: 'build' });
  assert.equal(readOnly.mode, ObjectiveMode.READ_ONLY);
  assert.equal(readOnly.requirements[0].proofPolicy, ProofPolicy.READ_EVIDENCE);
});

test('acceptance contract is a one-way validator plan derived from ObjectiveContract', () => {
  const objective = contractFor({ codingIntent: { readOnly: true, expectsChange: false } });
  const acceptance = buildAcceptanceContract({
    request: objective.objectiveText,
    objectiveContract: objective,
    subtask: {
      acceptance: {
        writePolicy: 'must-write',
        validators: ['custom.read-check'],
        requirements: [{ text: 'invented requirement' }],
      },
    },
    frontend: true,
    requiresFileChanges: true,
  });

  assert.equal(acceptance.source, 'objective-contract');
  assert.equal(acceptance.objectiveHash, objective.objectiveHash);
  assert.equal(acceptance.writePolicy, 'may-write', 'heuristic/explicit policy cannot override read-only intent');
  assert.deepEqual(acceptance.requirementIds, objective.requirements.map((item) => item.requirementId));
  assert.deepEqual(acceptance.proofPolicies, [ProofPolicy.READ_EVIDENCE]);
  assert.ok(acceptance.validators.includes('custom.read-check'));
  assert.ok(acceptance.validators.includes('frontend.browser_runtime'));
  assert.equal(Object.isFrozen(acceptance), true);
});

test('legacy callers remain an explicit heuristic adapter, not canonical truth', () => {
  const acceptance = buildAcceptanceContract({
    request: 'Build a web page.',
    requiresFileChanges: true,
  });
  assert.equal(acceptance.source, 'legacy-heuristic');
  assert.equal(acceptance.objectiveHash, null);
  assert.deepEqual(acceptance.requirementIds, []);
  assert.equal(acceptance.writePolicy, 'must-write');
});
