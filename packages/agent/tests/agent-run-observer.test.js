'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createAgentRunObserver } = require('../runtime/agent-run-observer');
const { resolveAgentRunContext } = require('../runtime/agent-run-context');
const { createOrdinaryFinalizationResult } = require('../coding/ordinary-finalization-adapter');
const { createObjectiveContractForRequest } = require('../coding/goal/objective-contract');

function objective(runId, text, request = {}) {
  return createObjectiveContractForRequest({ objectiveText: text, sessionId: 'session', runtimeTurnId: runId, request });
}

test('typed-only AgentRun owns one coding exchange without shadow comparison effects', async () => {
  const observer = createAgentRunObserver({
    runId: 'coding-observed',
    turnId: 'turn-observed',
    promptEnvelopeId: 'prompt-observed',
    context: resolveAgentRunContext({
      channel: 'ctm-session',
      agentMode: 'coding',
      sessionId: 'session-observed',
    }),
  });

  assert.equal(observer.snapshot().mode, 'typed-only');
  assert.deepEqual(observer.snapshot().serviceKeys, []);
  assert.equal(observer.snapshot().state.status, 'running');

  observer.observeProgress({ type: 'coding_run_started' });
  assert.equal(observer.snapshot().turn.phase, 'model-calling');
  observer.observeProgress({ type: 'tool_started', callId: 'call-1', name: 'read_file' });
  assert.equal(observer.snapshot().turn.phase, 'tool-dispatch');
  observer.observeProgress({ type: 'tool_finished', callId: 'call-1' });
  assert.equal(observer.snapshot().turn.phase, 'model-calling');

  const finalization = await observer.finalize({
    outcome: { success: true, status: 'completed_with_changes', verified: true, changedFiles: ['site/index.html'] },
    response: { reply: 'Done.', changedFiles: ['site/index.html'], finalizationResult: createOrdinaryFinalizationResult({
      runId: 'coding-observed', objectiveContract: objective('coding-observed', 'Update site/index.html'),
      result: { changedFiles: ['site/index.html'], log: [] },
      outcome: { success: true, status: 'completed_with_changes', verified: true, changedFiles: ['site/index.html'] },
      summary: 'Done.',
    }) },
  });
  assert.equal(finalization.verdict, 'committed');
  assert.equal(observer.snapshot().state.status, 'completed');
  assert.equal(await observer.finalize({}), finalization);
});

test('observer maps non-success outcomes without inventing completion', async () => {
  const observer = createAgentRunObserver({
    runId: 'coding-blocked',
    turnId: 'turn-blocked',
    context: resolveAgentRunContext({
      channel: 'ctm-session',
      agentMode: 'coding',
      sessionId: 'session-blocked',
    }),
  });
  observer.observeProgress({ type: 'coding_run_started' });
  const result = await observer.finalize({
    outcome: { success: false, status: 'blocked', reason: 'permission_required' },
    response: { reply: 'Permission required.', finalizationResult: createOrdinaryFinalizationResult({
      runId: 'coding-blocked', objectiveContract: objective('coding-blocked', 'Update the site'),
      result: { changedFiles: [], log: [] },
      outcome: { success: false, status: 'blocked', reason: 'permission_required', changedFiles: [] },
      summary: 'Permission required.',
    }) },
  });
  assert.equal(result.verdict, 'blocked');
  assert.equal(observer.snapshot().state.status, 'blocked');
});
