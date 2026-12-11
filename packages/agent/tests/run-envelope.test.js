'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createExecutionTrace,
  finalizeTrace,
  recordAttemptFinish,
  recordAttemptStart,
  recordContextCompaction,
  recordToolEvent,
} = require('../runtime/execution-trace');
const {
  createRunEnvelope,
  envelopeFromExecutionTrace,
  normalizeRunStatus,
  toBrainMemorySummary,
  toCtmSessionPatch,
  updateRunEnvelope,
} = require('../runtime/run-envelope');
const { createRunTrace } = require('../runtime/run-trace');

test('run envelope normalizes identity and CTM session patch fields', () => {
  const envelope = createRunEnvelope({
    runId: 'run-1',
    sessionId: 'ctm-1',
    sessionKey: 'agent-1',
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    status: 'running',
    cwd: '/repo',
  }, { clock: () => '2026-05-06T00:00:00.000Z' });

  const patch = toCtmSessionPatch(envelope);
  assert.equal(envelope.status, 'running');
  assert.equal(patch.id, 'ctm-1');
  assert.equal(patch.running, true);
  assert.equal(patch.provider, 'deepseek');
  assert.equal(patch.model, 'deepseek-v4-pro');
  assert.equal(patch.lastActiveAt, '2026-05-06T00:00:00.000Z');
});

test('run envelope updates preserve nested counters and terminal state', () => {
  const first = createRunEnvelope({ runId: 'run-2', status: 'running' }, { clock: () => 't1' });
  const second = updateRunEnvelope(first, {
    status: 'done',
    compaction: { count: 2, compacted: true },
    toolSummary: { total: 3, write: 1, changedFiles: ['a.js'] },
    terminal: { stopReason: 'end_turn' },
  }, { clock: () => 't2' });

  assert.equal(normalizeRunStatus('done'), 'completed');
  assert.equal(second.status, 'completed');
  assert.equal(second.updatedAt, 't2');
  assert.equal(second.compaction.count, 2);
  assert.equal(second.toolSummary.write, 1);
  assert.equal(second.terminal.stopReason, 'end_turn');
});

test('execution trace can be adapted into a run envelope', () => {
  const trace = createExecutionTrace({
    runId: 'run-3',
    sessionId: 'session-3',
    provider: 'openai',
    model: 'gpt-5.5',
    cwd: '/repo',
  });
  const attempt = recordAttemptStart(trace, { providerType: 'openai', model: 'gpt-5.5' });
  recordToolEvent(trace, { toolName: 'read_file', readOnly: true });
  recordToolEvent(trace, { toolName: 'edit_file', changedFiles: ['file.js'] });
  recordContextCompaction(trace, { compacted: true, tokensBeforeCompaction: 1000, tokensAfterCompaction: 300 });
  recordAttemptFinish(trace, attempt.id, { success: true, stopReason: 'stop' });
  finalizeTrace(trace, { status: 'completed' });

  const envelope = envelopeFromExecutionTrace(trace, { sessionKey: 'codex-thread' });
  assert.equal(envelope.sessionKey, 'codex-thread');
  assert.equal(envelope.status, 'completed');
  assert.equal(envelope.toolSummary.total, 2);
  assert.equal(envelope.toolSummary.write, 1);
  assert.equal(envelope.compaction.compacted, true);
  assert.equal(envelope.compaction.tokensBefore, 1000);
});

test('run trace appends events and derives summaries', () => {
  const trace = createRunTrace({
    runId: 'run-4',
    sessionId: 'session-4',
    agentKind: 'memda-coding',
    cwd: '/repo',
    status: 'queued',
  }, { clock: () => '2026-05-06T00:00:00.000Z' });

  trace.append('status', { status: 'running' });
  trace.append('tool', { sideEffect: 'write', changedFiles: ['a.js'] });
  trace.append('compaction', { compactionId: 'compact-1', tokensBefore: 1200, tokensAfter: 400 });
  trace.append('status', { status: 'waiting', reason: 'awaiting input' });

  const snapshot = trace.snapshot();
  assert.equal(snapshot.envelope.status, 'waiting');
  assert.equal(snapshot.envelope.toolSummary.total, 1);
  assert.equal(snapshot.envelope.compaction.count, 1);
  assert.equal(trace.toCtmSessionPatch().waiting, true);
  assert.match(trace.toBrainMemorySummary(), /compactions=1/);
  assert.match(toBrainMemorySummary(snapshot.envelope), /tools=1/);
});
