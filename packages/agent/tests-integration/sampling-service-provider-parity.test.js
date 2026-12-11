'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { SamplingService } = require('../runtime/sampling-service');
const { createStepContext } = require('../runtime/step-context');

function context(revision = 1) {
  return createStepContext({
    runId: 'run-1',
    turnId: 'turn-1',
    stepId: 'step-1',
    stepIndex: 0,
    objectiveContractHash: 'a'.repeat(64),
    agentRunContext: { agentMode: 'coding', sessionId: 'session-1' },
    promptEnvelope: { systemDigest: 'b'.repeat(64) },
    promptManifestDigest: 'c'.repeat(64),
    conversationSnapshot: { messageCount: 1, digest: 'd'.repeat(64) },
    inputQueueRevision: revision,
    workspaceRevision: { kind: 'git', digest: 'e'.repeat(64) },
    modelRoute: { provider: 'fake', model: 'fake-1' },
    toolDefinitionDigest: 'f'.repeat(64),
    permissionSnapshot: { profile: 'coding-workspace' },
    budgetSnapshot: { revision: 1, turnsRemaining: 2 },
    evidenceSnapshot: { revision: 1, entries: 0 },
    abortSignal: new AbortController().signal,
  });
}

test('SamplingService calls the existing sampler exactly once and preserves its legacy result', async () => {
  const calls = [];
  const legacy = {
    messageId: 'assistant-1',
    text: 'Done.',
    reasoning: '',
    toolCalls: [],
    toolResults: [],
    usage: { input: 1, output: 1 },
    provider: 'fake',
    model: 'fake-1',
    stopReason: 'end_turn',
    status: 'finished',
    next: 'stop',
  };
  const service = new SamplingService({
    sampler: async (request, engineContext) => {
      calls.push({ request, engineContext });
      return legacy;
    },
    currentInputQueueRevision: () => 1,
  });
  const request = { sessionId: 'session-1', messages: [{ role: 'user', content: 'hello' }] };
  const sampled = await service.sample(context(1), request, { mode: 'coding', turnIndex: 0 });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].request.messages, request.messages);
  assert.equal(sampled.legacyResult, legacy);
  assert.equal(sampled.result.needsFollowUp.value, false);
  assert.equal(sampled.result.needsFollowUp.reason, 'terminal');
});

test('SamplingService rejects stale queued input before provider execution', async () => {
  let calls = 0;
  const service = new SamplingService({
    sampler: async () => { calls += 1; return {}; },
    currentInputQueueRevision: () => 2,
  });
  await assert.rejects(
    service.sample(context(1), { messages: [] }, { mode: 'coding' }),
    (error) => error.code === 'MEMDA_STEP_CONTEXT_STALE',
  );
  assert.equal(calls, 0);
});
