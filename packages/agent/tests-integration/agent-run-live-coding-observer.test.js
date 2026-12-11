'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { CodingRunController } = require('../coding/coding-run-controller');

test('CodingRunController creates one observer and never repeats model execution', async () => {
  const observerCalls = [];
  let modelExecutions = 0;
  const controller = new CodingRunController({
    durableGoalsEnabled: false,
    agentRunObserverFactory: (input) => {
      observerCalls.push(['create', input]);
      return {
        observeProgress: (event) => observerCalls.push(['progress', event.type]),
        finalize: (payload) => {
          observerCalls.push(['finalize', payload.outcome.status]);
          return { verdict: 'committed' };
        },
        fail: (error) => observerCalls.push(['fail', error.code || error.message]),
        interrupt: (reason) => observerCalls.push(['interrupt', reason]),
      };
    },
    runAgentLoop: async (_prompt, options) => {
      modelExecutions += 1;
      options.onProgress({ type: 'tool_started', callId: 'call-1', name: 'read_file' });
      options.onProgress({ type: 'tool_finished', callId: 'call-1' });
      return {
        success: true,
        exitCode: 0,
        output: 'Done.',
        changedFiles: ['site/index.html'],
        log: [],
        usage: { input: 1, output: 1 },
        provider: 'fake',
        model: 'fake-1',
        outcome: 'verified',
        finalAnswerAuthor: 'model',
        finalAnswerDelivered: true,
      };
    },
  });

  const response = await controller.runTurn({
    codingRunId: 'observer-run',
    chatSessionId: 'observer-session',
    currentMessageId: 'observer-turn',
    message: 'do the thing',
    cwd: process.cwd(),
    model: 'fake-1',
    providerFactory: () => ({ type: 'fake' }),
    headless: true,
  });

  assert.equal(response.success, true);
  assert.equal(response.agentRun.authorityMode, 'typed-authoritative');
  assert.equal(response.agentRun.finalization.verdict, 'committed');
  assert.equal(modelExecutions, 1);
  assert.equal(observerCalls.filter(([kind]) => kind === 'create').length, 1);
  assert.deepEqual(
    observerCalls.filter(([kind]) => kind === 'progress').map(([, type]) => type),
    ['coding_run_started', 'tool_started', 'tool_finished', 'coding_outcome', 'coding_summary'],
  );
  assert.deepEqual(observerCalls.filter(([kind]) => kind === 'finalize'), [['finalize', 'completed_with_changes']]);
});

test('typed-only AgentRun construction failure is terminal without repeating model execution', async () => {
  const telemetry = [];
  let modelExecutions = 0;
  const controller = new CodingRunController({
    durableGoalsEnabled: false,
    lifecycleTelemetry: { emit: (event) => telemetry.push(event) },
    agentRunObserverFactory: () => {
      const error = new Error('fixture observer failed');
      error.code = 'FIXTURE_OBSERVER_FAILED';
      throw error;
    },
    runAgentLoop: async () => {
      modelExecutions += 1;
      return {
        success: true,
        exitCode: 0,
        output: 'Legacy result remains available.',
        changedFiles: [],
        log: [],
        usage: { input: 1, output: 1 },
        provider: 'fake',
        model: 'fake-1',
        outcome: 'delivered_unverified',
        finalAnswerAuthor: 'model',
        finalAnswerDelivered: true,
      };
    },
  });

  await assert.rejects(controller.runTurn({
    codingRunId: 'observer-failure-run', chatSessionId: 'observer-failure-session',
    currentMessageId: 'observer-failure-turn', message: 'inspect the thing', cwd: process.cwd(),
    model: 'fake-1', providerFactory: () => ({ type: 'fake' }), headless: true,
  }), (error) => error.code === 'FIXTURE_OBSERVER_FAILED');
  assert.equal(modelExecutions, 1);
  assert.deepEqual(telemetry, [{
    type: 'agent_run_observer_error',
    code: 'FIXTURE_OBSERVER_FAILED',
    phase: 'create',
  }]);
});
