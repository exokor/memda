'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createExecutionTrace,
  decideRetry,
  finalizeTrace,
  hasWriteSideEffects,
  recordAttemptFinish,
  recordAttemptStart,
  recordContextCompaction,
  recordReview,
  recordSelection,
  recordToolEvent,
} = require('../coding/execution-trace');
const { CompactionService } = require('../coding/compaction-service');
const { runCodingQuorum } = require('../evaluation/coding-quorum');
const { AgentSessionStore } = require('../agent-runtime');
const { AgentRuntimeRegistry } = require('../agent-runtime');
const { spawnAgentSession } = require('../agent-runtime/spawn');

test('execution trace records selection, attempts, tools, and final status', () => {
  const trace = createExecutionTrace({ runId: 'run-1', mode: 'build', runnerId: 'codex' });
  recordSelection(trace, { selected: { id: 'codex' }, candidates: [{ id: 'codex' }], reason: 'test' });
  const attempt = recordAttemptStart(trace, { runnerId: 'codex', providerType: 'openai' });
  recordToolEvent(trace, { toolName: 'read_file', readOnly: true });
  recordAttemptFinish(trace, attempt.id, { success: true, usage: { input: 10, output: 20 } });
  finalizeTrace(trace, { status: 'completed' });

  assert.equal(trace.selection.winner, 'codex');
  assert.equal(trace.attempts[0].status, 'completed');
  assert.equal(trace.tools[0].sideEffect, 'read');
  assert.equal(trace.status, 'completed');
  assert.equal(trace.liveness, 'finished');
});

test('side-effect-aware retry allows no-tool and read-only attempts', () => {
  const empty = createExecutionTrace();
  assert.deepEqual(decideRetry(empty), { retry: true, reason: 'no-tool-side-effects' });

  const readOnly = createExecutionTrace();
  recordToolEvent(readOnly, { toolName: 'read_file', readOnly: true });
  assert.deepEqual(decideRetry(readOnly), { retry: true, reason: 'read-only-tools' });
});

test('side-effect-aware retry blocks unrecorded write effects', () => {
  const trace = createExecutionTrace();
  recordToolEvent(trace, { toolName: 'edit_file', status: 'completed', changedFiles: ['a.js'] });
  assert.equal(hasWriteSideEffects(trace), true);
  assert.deepEqual(decideRetry(trace), { retry: false, reason: 'write-side-effects-not-safe-to-retry' });
  assert.deepEqual(decideRetry(trace, { toolResultPersisted: true, fileChangesRecorded: true }), {
    retry: true,
    reason: 'write-side-effects-recorded',
  });
});

test('side-effect-aware retry treats outbound external actions as unsafe', () => {
  const trace = createExecutionTrace();
  recordToolEvent(trace, { toolName: 'mail_send', status: 'completed' });

  assert.equal(trace.tools[0].sideEffect, 'external_write');
  assert.equal(hasWriteSideEffects(trace), true);
  assert.deepEqual(decideRetry(trace), { retry: false, reason: 'write-side-effects-not-safe-to-retry' });

  const replyTrace = createExecutionTrace();
  recordToolEvent(replyTrace, { toolName: 'mail_reply', status: 'completed' });
  assert.equal(replyTrace.tools[0].sideEffect, 'external_write');
});

test('compaction preparation does not write context metadata into execution trace', async () => {
  const trace = createExecutionTrace();
  const service = new CompactionService({ contextWindow: 200000, tailTokenBudget: 1, keepRecentUserTurns: 1 });
  const messages = [
    { role: 'user', id: 'u1', content: 'old' },
    { role: 'assistant', id: 'a1', content: 'old answer' },
    { role: 'user', id: 'u2', content: 'new' },
  ];

  const result = await service.compact(messages, { reason: 'manual', trace });
  assert.equal(result.compacted, true);
  assert.equal(trace.context.compacted, false);
  assert.equal(trace.context.compactionCount, 0);
  assert.equal(trace.context.inputTokensBefore, null);
});

test('coding quorum records review verdict on trace', async () => {
  const trace = createExecutionTrace();
  await runCodingQuorum({
    request: 'fix bug',
    trace,
    reviewers: [{ id: 'reviewer', providerType: 'anthropic' }],
  }, {
    runReview: async () => ({
      verdict: 'revise',
      severity: 'major',
      issues: [{ severity: 'major', file: 'a.js', description: 'missing test' }],
      confidence: 0.8,
      scores: { correctness: 3, completeness: 3, tests: 2, maintainability: 4, security: 5 },
    }),
  });

  assert.equal(trace.review.verdict, 'revise');
  assert.equal(trace.review.confidence, 0.8);
  assert.equal(trace.review.blockers, 0);
});

test('spawnAgentSession attaches normalized execution trace', async () => {
  const store = new AgentSessionStore();
  const registry = new AgentRuntimeRegistry();
  registry.registerRuntime({
    id: 'mock',
    run: async request => ({
      success: true,
      runnerId: request.runnerId,
      providerType: 'test',
      sessionId: request.sessionId,
      output: 'ok',
    }),
  });

  const result = await spawnAgentSession({
    runtime: 'mock',
    runnerId: 'mock-runner',
    providerType: 'test',
    prompt: 'work',
  }, { registry, sessionStore: store });

  assert.equal(result.success, true);
  assert.equal(result.trace.status, 'completed');
  assert.equal(result.trace.attempts.length, 1);
  assert.equal(result.trace.sessionId, result.sessionId);
});
