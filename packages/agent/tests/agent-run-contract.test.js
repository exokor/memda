'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { AgentRun } = require('../runtime/agent-run');
const { createFinalizationResult } = require('../runtime/finalization-result');
const { createRunServices } = require('../runtime/run-services');
const { createTurn, advanceTurn } = require('../runtime/turn');
const { resolveAgentRunContext, snapshotAgentRunContext } = require('../runtime/agent-run-context');

test('run services are immutable named dependencies and reject accessor aliases', () => {
  const model = { call: async () => ({ text: 'ok' }) };
  const services = createRunServices({ model });
  assert.equal(Object.isFrozen(services), true);
  assert.equal(services.model, model);
  assert.throws(() => createRunServices(Object.defineProperty({}, 'brain', { get() { return {}; }, enumerable: true })), /accessor service aliases are forbidden/);
  assert.throws(() => createRunServices({ ambient: {} }), /unknown AgentRun service: ambient/);
});

test('Turn is immutable and transitions return a new exact turn', () => {
  const turn = createTurn({ runId: 'r1', turnId: 't1', index: 1, promptEnvelopeId: 'p1' });
  const calling = advanceTurn(turn, 'model-calling', { modelDecision: { provider: 'openai', model: 'gpt' } });
  assert.equal(Object.isFrozen(turn), true);
  assert.equal(turn.phase, 'created');
  assert.equal(calling.phase, 'model-calling');
  assert.notEqual(calling, turn);
  assert.throws(() => advanceTurn(turn, 'completed'), /illegal Turn transition/);
});

test('FinalizationResult is a closed typed terminal receipt', () => {
  const result = createFinalizationResult({
    runId: 'r1', verdict: 'failed', summary: 'failed honestly', changedFiles: ['a.js'], verification: { verdict: 'FAIL' },
  });
  assert.equal(Object.isFrozen(result), true);
  assert.deepEqual(result.changedFiles, ['a.js']);
  assert.throws(() => createFinalizationResult({ runId: 'r1', verdict: 'maybe' }), /invalid finalization verdict/);
});

test('AgentRun owns turns and emits an idempotent complete cancellation receipt', async () => {
  const calls = [];
  const run = new AgentRun({
    context: resolveAgentRunContext({ channel: 'web', agentMode: 'coding', sessionId: 's1' }),
    services: {
      childProcesses: { cancel: async (id, reason) => calls.push(['child', id, reason]) },
      connections: { close: async (id, reason) => calls.push(['connection', id, reason]) },
      writes: { cancelPending: async (count, reason) => calls.push(['writes', count, reason]) },
      finalizer: { cancel: async (reason) => calls.push(['finalizer', reason]) },
      deadlines: { cancel: async (reason) => calls.push(['deadline', reason]) },
    },
  });
  run.start();
  run.registerChild('child-1');
  run.registerConnection('conn-1');
  run.queueWrite();
  const turn = run.beginTurn({ turnId: 'turn-1', promptEnvelopeId: 'prompt-1' });
  assert.equal(turn.runId, run.runId);
  const receipt = await run.cancel('user-request');
  assert.equal(receipt.verdict, 'canceled');
  assert.deepEqual(receipt.children, { requested: 1, settled: 1 });
  assert.deepEqual(receipt.connections, { requested: 1, settled: 1 });
  assert.deepEqual(receipt.queuedWrites, { requested: 1, settled: 1 });
  assert.equal(receipt.finalization.verdict, 'canceled');
  assert.equal(receipt.deadline.verdict, 'canceled');
  assert.equal((await run.cancel('again')), receipt);
  assert.equal(calls.length, 5);
});

test('AgentRun cancellation fails closed when an owned resource has no service', async () => {
  const run = new AgentRun({
    context: resolveAgentRunContext({ channel: 'web', agentMode: 'coding', sessionId: 's1' }),
  });
  run.start();
  run.registerChild('child-1');
  await assert.rejects(() => run.cancel('shutdown'), /childProcesses\.cancel service is required/);
  assert.equal(run.snapshot().state.status, 'canceling');
  assert.equal(run.snapshot().state.cancellation, null);
});

test('concurrent AgentRun cancellation aborts once and drains each owner once', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const run = new AgentRun({
    context: resolveAgentRunContext({ channel: 'web', agentMode: 'coding', sessionId: 's-concurrent' }),
    services: {
      childProcesses: { cancel: async (id) => { calls.push(['child', id]); await gate; } },
      finalizer: { cancel: async () => calls.push(['finalizer']) },
      deadlines: { cancel: async () => calls.push(['deadline']) },
    },
  });
  run.start();
  run.registerChild('child-1');
  let aborts = 0;
  run.signal.addEventListener('abort', () => { aborts += 1; });
  const first = run.cancel('first');
  const second = run.cancel('second');
  assert.equal(run.signal.aborted, true);
  release();
  const [firstReceipt, secondReceipt] = await Promise.all([first, second]);
  assert.strictEqual(firstReceipt, secondReceipt);
  assert.equal(aborts, 1);
  assert.deepEqual(calls, [['child', 'child-1'], ['finalizer'], ['deadline']]);
});

test('AgentRun finalization owns the terminal run and turn verdict', () => {
  const run = new AgentRun({
    runId: 'run-finalize',
    mode: 'legacy-observed',
    context: resolveAgentRunContext({ channel: 'ctm-session', agentMode: 'coding', sessionId: 's1' }),
  });
  run.start();
  run.beginTurn({ turnId: 'turn-finalize', promptEnvelopeId: 'prompt-finalize' });
  run.advanceTurn('model-calling');

  const result = run.finalize({
    verdict: 'committed',
    summary: 'Done.',
    changedFiles: ['site/index.html'],
    verification: { verdict: 'PASS' },
  });

  assert.equal(result.verdict, 'committed');
  assert.equal(run.snapshot().mode, 'legacy-observed');
  assert.equal(run.snapshot().state.status, 'completed');
  assert.equal(run.snapshot().state.phase, 'terminal');
  assert.equal(run.snapshot().state.activeTurnId, null);
  assert.equal(run.snapshot().state.finalization, result);
  assert.equal(run.finalize(result), result, 'finalization is idempotent');
});

test('typed-authoritative AgentRun refuses a committed verdict without v2 objective evidence', () => {
  const run = new AgentRun({
    runId: 'run-typed-finalize',
    mode: 'typed-authoritative',
    context: resolveAgentRunContext({ channel: 'ctm-session', agentMode: 'coding', sessionId: 's1' }),
  });
  run.start();
  run.beginTurn({ turnId: 'turn-typed-finalize' });
  run.advanceTurn('model-calling');
  assert.throws(() => run.finalize({ verdict: 'committed', summary: 'Trust me.' }), /objectiveContract/);
  assert.equal(run.snapshot().state.status, 'running');
});

test('AgentRun preserves blocked as a distinct terminal state', () => {
  const run = new AgentRun({
    runId: 'run-blocked',
    context: resolveAgentRunContext({ channel: 'ctm-session', agentMode: 'coding', sessionId: 's1' }),
  });
  run.start();
  run.beginTurn({ turnId: 'turn-blocked' });
  run.advanceTurn('model-calling');
  run.finalize({ verdict: 'blocked', summary: 'Permission required.' });
  assert.equal(run.snapshot().state.status, 'blocked');
  assert.equal(run.snapshot().state.finalization.verdict, 'blocked');
});

test('agent run context snapshot fails on undeclared keys and contains no accessors', () => {
  const context = resolveAgentRunContext({ channel: 'web', agentMode: 'assistant', sessionId: 's1' });
  assert.equal(Object.isFrozen(context), true);
  for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(context))) {
    assert.equal(typeof descriptor.get, 'undefined');
    assert.equal(typeof descriptor.set, 'undefined');
  }
  assert.throws(() => snapshotAgentRunContext({ ...context, surprise: true }), /undeclared AgentRun context key: surprise/);
});
