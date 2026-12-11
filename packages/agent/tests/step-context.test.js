'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createStepContext, stepContextDigest } = require('../runtime/step-context');

function input(overrides = {}) {
  return {
    runId: 'run-1',
    turnId: 'turn-1',
    stepId: 'step-1',
    stepIndex: 0,
    objectiveContractHash: 'a'.repeat(64),
    agentRunContext: { agentMode: 'coding', sessionId: 'session-1' },
    promptEnvelope: { systemDigest: 'b'.repeat(64) },
    promptManifestDigest: 'c'.repeat(64),
    conversationSnapshot: { messageCount: 2, digest: 'd'.repeat(64) },
    inputQueueRevision: 3,
    workspaceRevision: { kind: 'git', digest: 'e'.repeat(64) },
    modelRoute: { provider: 'fake', model: 'fake-1' },
    toolDefinitionDigest: 'f'.repeat(64),
    permissionSnapshot: { profile: 'coding-workspace' },
    budgetSnapshot: { revision: 4, turnsRemaining: 2 },
    evidenceSnapshot: { revision: 5, entries: 3 },
    abortSignal: new AbortController().signal,
    ...overrides,
  };
}

test('StepContext is a deep-frozen closed snapshot with stable digest', () => {
  const first = createStepContext(input());
  const second = createStepContext(input({
    modelRoute: { model: 'fake-1', provider: 'fake' },
    budgetSnapshot: { turnsRemaining: 2, revision: 4 },
  }));
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.modelRoute), true);
  assert.equal(stepContextDigest(first), stepContextDigest(second));
  assert.throws(() => { first.modelRoute.model = 'changed'; }, /read only|Cannot assign/);
  assert.throws(() => createStepContext(input({ surprise: true })), /unknown StepContext field: surprise/);
});

test('AbortSignal is an execution capability excluded from persistence and digest', () => {
  const first = createStepContext(input({ abortSignal: new AbortController().signal }));
  const second = createStepContext(input({ abortSignal: new AbortController().signal }));
  assert.equal(stepContextDigest(first), stepContextDigest(second));
  assert.equal(Object.hasOwn(first.persistable, 'abortSignal'), false);
});

test('revision changes alter the StepContext digest', () => {
  const first = createStepContext(input({ inputQueueRevision: 3 }));
  const second = createStepContext(input({ inputQueueRevision: 4 }));
  assert.notEqual(stepContextDigest(first), stepContextDigest(second));
});
