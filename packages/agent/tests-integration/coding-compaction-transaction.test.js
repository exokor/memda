'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  normalizeCompactionReason,
  runCompactionTransaction,
  stableCompactionSourceHash,
} = require('../coding/compaction-transaction');
const { CompactionService } = require('../coding/compaction-service');
const { CodingTranscript } = require('../coding/transcript-writer');
const { WorkspaceReplay } = require('../coding/workspace-replay');
const errorSink = require('../lib/error-sink');

const SOURCE = Object.freeze([
  Object.freeze({ role: 'user', content: 'old request' }),
  Object.freeze({ role: 'assistant', content: 'old answer' }),
  Object.freeze({ role: 'user', content: 'new request' }),
]);

const CANDIDATE = Object.freeze([
  Object.freeze({ role: 'user', content: '[Compaction] prior context' }),
  Object.freeze({ role: 'assistant', content: 'Compaction summary:\ncondensed' }),
  Object.freeze({ role: 'user', content: 'new request' }),
]);

function clone(value) {
  return structuredClone(value);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function prepared(messages = clone(CANDIDATE)) {
  return {
    compacted: true,
    messages,
    summary: 'condensed',
    tokensBeforeCompaction: 100,
    tokensAfterCompaction: 40,
    metadata: { compactionId: 'compaction-test', source_hash: 'caller-controlled' },
  };
}

function durableTranscript(rows, { beforeCommit = null } = {}) {
  const sourceToken = { version: 1, device: 1, inode: 1, size: 0 };
  return {
    async getCompactionSourceToken() { return sourceToken; },
    async captureCompactionSource({ snapshotLive }) {
      return { durableSourceToken: sourceToken, snapshot: snapshotLive() };
    },
    async commitCompactionCheckpoint(checkpoint) {
      assert.deepEqual(checkpoint.expectedDurableSourceToken, sourceToken);
      if (beforeCommit) await beforeCommit(checkpoint);
      if (!checkpoint.validateLive()) return { committed: false, code: 'COMPACTION_SOURCE_CHANGED' };
      rows.push(checkpoint.row);
      checkpoint.applyLive();
      return { committed: true };
    },
  };
}

test('compaction reason policy is closed and normalizes only legacy caller aliases', () => {
  for (const reason of ['manual', 'token_pressure', 'context_overflow', 'model_transition']) {
    assert.equal(normalizeCompactionReason(reason), reason);
  }
  assert.equal(normalizeCompactionReason('user_compact'), 'manual');
  assert.equal(normalizeCompactionReason('context_threshold'), 'token_pressure');
  assert.equal(normalizeCompactionReason('stream_pre_turn'), 'token_pressure');
  assert.equal(normalizeCompactionReason('hard_context_overflow'), 'context_overflow');

  const forbiddenLegacyReason = ['invalid', 'request', 'repair'].join('_');
  assert.throws(
    () => normalizeCompactionReason(forbiddenLegacyReason),
    (error) => error?.code === 'MEMDA_INVALID_COMPACTION_REASON'
      && error?.reason === forbiddenLegacyReason,
  );
  assert.throws(() => normalizeCompactionReason('anything'), /Unknown compaction reason/);
});

test('unknown reason is rejected before preparation, persistence, or canonical mutation', async () => {
  const messages = clone(SOURCE);
  const before = clone(messages);
  let prepareCalls = 0;
  let persistenceCalls = 0;

  await assert.rejects(runCompactionTransaction({
    messages,
    reason: 'request_repair',
    compactionService: { async prepare() { prepareCalls += 1; return prepared(); } },
    transcript: { async appendPart() { persistenceCalls += 1; } },
  }), { code: 'MEMDA_INVALID_COMPACTION_REASON' });

  assert.equal(prepareCalls, 0);
  assert.equal(persistenceCalls, 0);
  assert.deepEqual(messages, before);
});

test('CompactionService preparation does not commit transcript, state, journal, trace, or canonical history', async () => {
  const messages = [
    { role: 'user', content: 'old request ' + 'x'.repeat(6000) },
    { role: 'assistant', content: 'old answer ' + 'y'.repeat(6000) },
    { role: 'user', content: 'continue' },
  ];
  const before = clone(messages);
  const transcriptRows = [];
  const journalRows = [];
  const state = { _lastCompactionSummary: 'stable' };
  const trace = { context: { stable: true } };
  const service = new CompactionService({ contextWindow: 200000, tailTokenBudget: 1, keepRecentUserTurns: 1 });

  const result = await service.prepare(messages, {
    reason: 'manual',
    transcript: { async appendPart(row) { transcriptRows.push(row); } },
    journal: { runId: 'run-1', dispatcher: { enqueue(row) { journalRows.push(row); } } },
    state,
    trace,
  });

  assert.equal(result.compacted, true);
  assert.deepEqual(messages, before);
  assert.deepEqual(transcriptRows, []);
  assert.deepEqual(journalRows, []);
  assert.deepEqual(state, { _lastCompactionSummary: 'stable' });
  assert.deepEqual(trace, { context: { stable: true } });
});

test('CompactionService preparation repairs pairs without incrementing global repair telemetry', async () => {
  const { getContextValidationStats } = require('../conversation/turn-context');
  const before = getContextValidationStats().memda_pair_repairs.missing_result;
  const messages = [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'missing', name: 'read_file', input: {} }] },
    { role: 'user', content: 'continue' },
  ];
  const service = new CompactionService({ contextWindow: 200000, tailTokenBudget: 1, keepRecentUserTurns: 0 });
  const result = await service.prepare(messages, { reason: 'manual', tailMode: 'continue' });
  assert.equal(result.compacted, true);
  assert.equal(getContextValidationStats().memda_pair_repairs.missing_result, before);
  assert.ok(result.preparationDiagnostics.some((diagnostic) => diagnostic.type === 'tool_pair_repair'));
});

test('transaction persists one completed candidate before atomically swapping canonical history', async () => {
  const messages = clone(SOURCE);
  const original = clone(messages);
  const rows = [];
  const lifecycle = [];
  const state = { _lastCompactionSummary: 'old', _compactionGeneration: 7 };
  const trace = { context: { compacted: false, compactionCount: 0 } };
  const callerHash = 'not-the-real-source-hash';

  const result = await runCompactionTransaction({
    messages,
    state,
    trace,
    generation: 7,
    sourceSnapshotId: 'caller-snapshot',
    sourceHash: callerHash,
    reason: 'manual',
    sessionId: 's1',
    cwd: '/repo',
    compactionService: { async prepare(source, options) {
      assert.notEqual(source, messages);
      assert.deepEqual(source, original);
      assert.equal(options.reason, 'manual');
      return prepared();
    } },
    transcript: durableTranscript(rows, { async beforeCommit({ row }) {
      assert.deepEqual(messages, original, 'durability happens before the live swap');
      assert.equal(row.data.status, 'completed');
    } }),
    onLifecycle(event) { lifecycle.push(event.status); },
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.historyUnchanged, false);
  assert.deepEqual(messages, CANDIDATE);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].partType, 'compaction');
  assert.equal(rows[0].data.status, 'completed');
  assert.equal(rows[0].data.compactionId, result.operationId);
  assert.equal(rows[0].data.operation_id, result.operationId);
  assert.deepEqual(rows[0].data.messages, CANDIDATE);
  assert.equal(rows[0].data.reason, 'manual');
  assert.equal(rows[0].data.source_generation, 7);
  assert.equal(rows[0].data.generation, 8);
  assert.equal(rows[0].data.source_hash, stableCompactionSourceHash(original));
  assert.notEqual(rows[0].data.source_hash, callerHash);
  assert.equal(state._lastCompactionSummary, 'condensed');
  assert.equal(state._compactionGeneration, 8);
  assert.equal(trace.context.compacted, true);
  assert.equal(trace.context.compactionCount, 1);
  assert.deepEqual(lifecycle, ['started', 'prepared', 'committed', 'completed']);
});

test('cancellation after preparation prevents late persistence and swap', async () => {
  const messages = clone(SOURCE);
  const before = clone(messages);
  const gate = deferred();
  const entered = deferred();
  const controller = new AbortController();
  const rows = [];
  const lifecycle = [];

  const pending = runCompactionTransaction({
    messages,
    reason: 'token_pressure',
    signal: controller.signal,
    compactionService: { async prepare() { entered.resolve(); return gate.promise; } },
    transcript: durableTranscript(rows),
    onLifecycle(event) { lifecycle.push(event.status); },
  });
  await entered.promise;
  controller.abort();
  gate.resolve(prepared());
  const result = await pending;

  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'COMPACTION_CANCELLED');
  assert.equal(result.historyUnchanged, true);
  assert.deepEqual(messages, before);
  assert.deepEqual(rows, []);
  assert.deepEqual(lifecycle, ['started', 'prepared', 'failed']);
});

test('queued append during preparation loses CAS without losing the append', async () => {
  const messages = clone(SOURCE);
  const gate = deferred();
  const rows = [];
  const pending = runCompactionTransaction({
    messages,
    reason: 'token_pressure',
    compactionService: { async prepare() { return gate.promise; } },
    transcript: durableTranscript(rows),
  });

  const queued = { role: 'user', content: 'steering appended while summarizing' };
  messages.push(queued);
  gate.resolve(prepared());
  const result = await pending;

  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'COMPACTION_SOURCE_CHANGED');
  assert.equal(result.historyUnchanged, true);
  assert.deepEqual(messages.at(-1), queued);
  assert.deepEqual(rows, []);
});

test('persistence rejection leaves history/state unchanged and emits failed only', async () => {
  const messages = clone(SOURCE);
  const before = clone(messages);
  const state = { _lastCompactionSummary: 'stable', _compactionGeneration: 2 };
  const lifecycle = [];

  const result = await runCompactionTransaction({
    messages,
    state,
    reason: 'context_overflow',
    compactionService: { async prepare() { return prepared(); } },
    transcript: {
      async getCompactionSourceToken() { return { version: 1, exists: false, device: null, inode: null, size: 0 }; },
      async captureCompactionSource({ snapshotLive }) { return { durableSourceToken: await this.getCompactionSourceToken(), snapshot: snapshotLive() }; },
      async commitCompactionCheckpoint() { throw new Error('disk full'); },
    },
    onLifecycle(event) { lifecycle.push(event.status); },
  });

  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'COMPACTION_PERSISTENCE_FAILED');
  assert.match(result.message, /disk full/);
  assert.equal(result.historyUnchanged, true);
  assert.deepEqual(messages, before);
  assert.deepEqual(state, { _lastCompactionSummary: 'stable', _compactionGeneration: 2 });
  assert.deepEqual(lifecycle, ['started', 'prepared', 'failed']);
});

test('immutable canonical history or state is rejected before the durable completed row', async () => {
  for (const fixture of [
    { messages: Object.freeze(clone(SOURCE)), state: {} },
    { messages: clone(SOURCE), state: Object.freeze({ _lastCompactionSummary: 'stable' }) },
  ]) {
    const rows = [];
    const result = await runCompactionTransaction({
      ...fixture,
      reason: 'manual',
      compactionService: { async prepare() { return prepared(); } },
      transcript: durableTranscript(rows),
    });

    assert.equal(result.status, 'failed');
    assert.equal(result.code, 'COMPACTION_TARGET_IMMUTABLE');
    assert.equal(result.historyUnchanged, true);
    assert.deepEqual(rows, []);
  }
});

test('candidate pair/wire validation failure happens before persistence and mutation', async () => {
  const messages = clone(SOURCE);
  const before = clone(messages);
  const rows = [];
  const invalid = [
    { role: 'user', content: 'context' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'orphan', name: 'read_file', input: {} }] },
  ];

  const result = await runCompactionTransaction({
    messages,
    reason: 'model_transition',
    provider: 'anthropic',
    compactionService: { async prepare() { return prepared(invalid); } },
    transcript: durableTranscript(rows),
  });

  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'COMPACTION_CANDIDATE_INVALID');
  assert.equal(result.historyUnchanged, true);
  assert.deepEqual(messages, before);
  assert.deepEqual(rows, []);
});

test('two compactions prepared from one source produce exactly one completed row', async () => {
  const messages = clone(SOURCE);
  const firstGate = deferred();
  const secondGate = deferred();
  const rows = [];
  const transcript = durableTranscript(rows);

  const first = runCompactionTransaction({
    messages,
    reason: 'token_pressure',
    compactionService: { async prepare() { return firstGate.promise; } },
    transcript,
  });
  const second = runCompactionTransaction({
    messages,
    reason: 'token_pressure',
    compactionService: { async prepare() { return secondGate.promise; } },
    transcript,
  });

  firstGate.resolve(prepared());
  assert.equal((await first).status, 'completed');
  secondGate.resolve(prepared([
    { role: 'user', content: '[Compaction] losing candidate' },
    { role: 'assistant', content: 'Compaction summary:\nloser' },
  ]));
  const loser = await second;

  assert.equal(loser.status, 'failed');
  assert.equal(loser.code, 'COMPACTION_SOURCE_CHANGED');
  assert.equal(rows.length, 1);
  assert.deepEqual(messages, CANDIDATE);
});

test('commit reservation prevents two durable appends while the winning checkpoint is awaiting I/O', async () => {
  const messages = clone(SOURCE);
  const prepareFirst = deferred();
  const prepareSecond = deferred();
  const durableWrite = deferred();
  const firstAppendEntered = deferred();
  const rows = [];
  let appendCalls = 0;
  const transcript = durableTranscript(rows, { async beforeCommit() {
    appendCalls += 1;
    firstAppendEntered.resolve();
    await durableWrite.promise;
  } });

  const first = runCompactionTransaction({
    messages,
    reason: 'token_pressure',
    compactionService: { async prepare() { return prepareFirst.promise; } },
    transcript,
  });
  const second = runCompactionTransaction({
    messages,
    reason: 'token_pressure',
    compactionService: { async prepare() { return prepareSecond.promise; } },
    transcript,
  });

  prepareFirst.resolve(prepared());
  prepareSecond.resolve(prepared());
  await firstAppendEntered.promise;
  const loser = await second;

  assert.equal(loser.status, 'failed');
  assert.equal(loser.code, 'COMPACTION_SOURCE_CHANGED');
  assert.equal(appendCalls, 1, 'the loser never enters the durable completed-row append');
  durableWrite.resolve();
  assert.equal((await first).status, 'completed');
  assert.equal(rows.length, 1);
});

test('source append while durable checkpoint awaits is fenced before completed persistence', async () => {
  const messages = clone(SOURCE);
  const gate = deferred();
  const entered = deferred();
  const rows = [];
  const transcript = durableTranscript(rows, { async beforeCommit() {
    entered.resolve();
    await gate.promise;
  } });

  const pending = runCompactionTransaction({
    messages,
    reason: 'token_pressure',
    compactionService: { async prepare() { return prepared(); } },
    transcript,
  });
  await entered.promise;
  const appended = { role: 'user', content: 'arrived during durable wait' };
  messages.push(appended);
  gate.resolve();
  const result = await pending;

  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'COMPACTION_SOURCE_CHANGED');
  assert.equal(result.historyUnchanged, true);
  assert.equal(rows.filter((row) => row.partType === 'compaction' && row.data.status === 'completed').length, 0);
  assert.deepEqual(messages.at(-1), appended);
});

test('abort while durable checkpoint awaits is fenced before completed persistence', async () => {
  const messages = clone(SOURCE);
  const gate = deferred();
  const entered = deferred();
  const rows = [];
  const controller = new AbortController();
  const transcript = durableTranscript(rows, { async beforeCommit() {
    entered.resolve();
    await gate.promise;
  } });

  const pending = runCompactionTransaction({
    messages,
    reason: 'manual',
    signal: controller.signal,
    compactionService: { async prepare() { return prepared(); } },
    transcript,
  });
  await entered.promise;
  controller.abort();
  gate.resolve();
  const result = await pending;

  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'COMPACTION_CANCELLED');
  assert.equal(rows.filter((row) => row.partType === 'compaction' && row.data.status === 'completed').length, 0);
  assert.deepEqual(messages, SOURCE);
});

test('headless compaction requires explicit ephemeral durability opt-in', async () => {
  const messages = clone(SOURCE);
  let prepareCalls = 0;
  const rejected = await runCompactionTransaction({
    messages,
    reason: 'manual',
    compactionService: { async prepare() { prepareCalls += 1; return prepared(); } },
  });
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.code, 'COMPACTION_DURABILITY_REQUIRED');
  assert.equal(prepareCalls, 0);
  assert.deepEqual(messages, SOURCE);

  const result = await runCompactionTransaction({
    messages,
    reason: 'manual',
    durability: 'ephemeral',
    compactionService: { async prepare() { return prepared(); } },
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.durability, 'ephemeral');
});

test('accessor state and proxied canonical targets fail before durability', async () => {
  const fixtures = [];
  const accessorState = {};
  Object.defineProperty(accessorState, '_lastCompactionSummary', {
    configurable: true,
    get() { return 'stable'; },
    set() { throw new Error('setter must not run'); },
  });
  fixtures.push({ messages: clone(SOURCE), state: accessorState });
  fixtures.push({ messages: new Proxy(clone(SOURCE), { set() { throw new Error('set trap'); } }), state: {} });
  const revocable = Proxy.revocable(clone(SOURCE), {});
  revocable.revoke();
  fixtures.push({ messages: revocable.proxy, state: {} });

  for (const fixture of fixtures) {
    let durableCalls = 0;
    const result = await runCompactionTransaction({
      ...fixture,
      reason: 'manual',
      compactionService: { async prepare() { return prepared(); } },
      transcript: {
        async getCompactionSourceToken() { return { version: 1, exists: false, device: null, inode: null, size: 0 }; },
        async captureCompactionSource({ snapshotLive }) { return { durableSourceToken: await this.getCompactionSourceToken(), snapshot: snapshotLive() }; },
        async commitCompactionCheckpoint() { durableCalls += 1; },
      },
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.code, 'COMPACTION_TARGET_IMMUTABLE');
    assert.equal(durableCalls, 0);
  }
});

test('non-configurable generation metadata is rejected before durable I/O', async () => {
  for (const fixture of [
    { target: 'messages', key: '_compactionGeneration' },
    { target: 'messages', key: 'compactionGeneration' },
    { target: 'state', key: '_compactionGeneration' },
    { target: 'state', key: 'compactionGeneration' },
    { target: 'state', key: '_lastCompactionSummary' },
    { target: 'state', key: '_compactionRolloverCount' },
  ]) {
    const messages = clone(SOURCE);
    const state = {};
    const target = fixture.target === 'messages' ? messages : state;
    Object.defineProperty(target, fixture.key, {
      value: fixture.key === '_lastCompactionSummary' ? 'stable' : 0,
      writable: true,
      configurable: false,
    });
    let durableCalls = 0;
    const result = await runCompactionTransaction({
      messages,
      state,
      reason: 'manual',
      compactionService: { async prepare() { return prepared(); } },
      transcript: {
        async getCompactionSourceToken() { return { version: 1, exists: false, device: null, inode: null, size: 0 }; },
        async captureCompactionSource({ snapshotLive }) { return { durableSourceToken: await this.getCompactionSourceToken(), snapshot: snapshotLive() }; },
        async commitCompactionCheckpoint() { durableCalls += 1; },
      },
    });
    assert.equal(result.code, 'COMPACTION_TARGET_IMMUTABLE', `${fixture.target}.${fixture.key}`);
    assert.equal(durableCalls, 0, `${fixture.target}.${fixture.key}`);
    assert.deepEqual(messages, SOURCE);
  }
});

test('abort while precompact hook waits prevents preparation and passes the signal', async () => {
  const messages = clone(SOURCE);
  const before = clone(messages);
  const controller = new AbortController();
  const entered = deferred();
  const gate = deferred();
  let prepareCalls = 0;
  let hookSignal = null;
  const pending = runCompactionTransaction({
    messages,
    reason: 'manual',
    durability: 'ephemeral',
    signal: controller.signal,
    sessionMemory: { async precompact(payload) {
      hookSignal = payload.signal;
      entered.resolve();
      await gate.promise;
    } },
    compactionService: { async prepare() { prepareCalls += 1; return prepared(); } },
  });
  await entered.promise;
  controller.abort();
  gate.resolve();
  const result = await pending;

  assert.equal(hookSignal, controller.signal);
  assert.equal(prepareCalls, 0);
  assert.equal(result.code, 'COMPACTION_CANCELLED');
  assert.equal(result.historyUnchanged, true);
  assert.deepEqual(messages, before);
});

test('postcommit trace observer failure is reported without changing completed outcome', async () => {
  const reports = [];
  const originalReport = errorSink.report;
  errorSink.report = (...args) => reports.push(args);
  try {
    const result = await runCompactionTransaction({
      messages: clone(SOURCE),
      reason: 'manual',
      durability: 'ephemeral',
      trace: {},
      compactionService: { async prepare(_source, options) {
        assert.ok(options.signal == null);
        return prepared();
      } },
    });
    assert.equal(result.status, 'completed');
    assert.ok(reports.some(([component]) => component === 'compaction-transaction:trace'));
  } finally {
    errorSink.report = originalReport;
  }
});

test('a failed persistence releases the reservation for a retry', async () => {
  const messages = clone(SOURCE);
  const first = await runCompactionTransaction({
    messages,
    reason: 'manual',
    compactionService: { async prepare() { return prepared(); } },
    transcript: {
      async getCompactionSourceToken() { return { version: 1, exists: false, device: null, inode: null, size: 0 }; },
      async captureCompactionSource({ snapshotLive }) { return { durableSourceToken: await this.getCompactionSourceToken(), snapshot: snapshotLive() }; },
      async commitCompactionCheckpoint() { throw new Error('disk full'); },
    },
  });
  assert.equal(first.code, 'COMPACTION_PERSISTENCE_FAILED');

  const rows = [];
  const retry = await runCompactionTransaction({
    messages,
    reason: 'manual',
    compactionService: { async prepare() { return prepared(); } },
    transcript: durableTranscript(rows),
  });
  assert.equal(retry.status, 'completed');
  assert.equal(rows.length, 1);
});

test('durable generation CAS rejects a second CodingTranscript instance from the same source', async (t) => {
  const sessionsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memda-compaction-cas-'));
  t.after(() => fs.rm(sessionsDir, { recursive: true, force: true }));
  const firstMessages = clone(SOURCE);
  const secondMessages = clone(SOURCE);
  const firstTranscript = new CodingTranscript({ sessionId: 'same-session', replay: new WorkspaceReplay({ sessionsDir }) });
  const secondTranscript = new CodingTranscript({ sessionId: 'same-session', replay: new WorkspaceReplay({ sessionsDir }) });
  await firstTranscript.ensureSession();
  secondTranscript._sessions.add('same-session');
  let prepareCalls = 0;
  const prepareSameSource = async () => {
    prepareCalls += 1;
    return prepared();
  };

  const [first, second] = await Promise.all([
    runCompactionTransaction({
      messages: firstMessages,
      reason: 'manual',
      sessionId: 'same-session',
      compactionService: { prepare: prepareSameSource },
      transcript: firstTranscript,
    }),
    runCompactionTransaction({
      messages: secondMessages,
      reason: 'manual',
      sessionId: 'same-session',
      compactionService: { prepare: prepareSameSource },
      transcript: secondTranscript,
    }),
  ]);

  assert.deepEqual([first.status, second.status].sort(), ['completed', 'failed']);
  assert.ok(prepareCalls >= 1 && prepareCalls <= 2,
    'writer-gate contention may reject the stale transaction before preparation');
  const state = await firstTranscript.replay.rebuildState('same-session');
  const completed = state.parts.filter((part) => part.partType === 'compaction' && part.data.status === 'completed');
  assert.equal(completed.length, 1);
});

test('a later compaction succeeds after an ordinary durable append', async (t) => {
  const sessionsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memda-compaction-next-'));
  t.after(() => fs.rm(sessionsDir, { recursive: true, force: true }));
  const transcript = new CodingTranscript({ sessionId: 'later-session', replay: new WorkspaceReplay({ sessionsDir }) });
  await transcript.ensureSession();
  const messages = clone(SOURCE);
  const first = await runCompactionTransaction({
    messages,
    reason: 'manual',
    sessionId: 'later-session',
    compactionService: { async prepare() { return prepared(); } },
    transcript,
  });
  assert.equal(first.status, 'completed');

  await transcript.appendUserMessage('durable follow-up');
  messages.push({ role: 'user', content: 'durable follow-up' });
  const nextCandidate = [
    { role: 'user', content: '[Compaction] newer context' },
    { role: 'assistant', content: 'Compaction summary:\nnewer condensed' },
    { role: 'user', content: 'durable follow-up' },
  ];
  const second = await runCompactionTransaction({
    messages,
    reason: 'token_pressure',
    sessionId: 'later-session',
    compactionService: { async prepare() { return prepared(nextCandidate); } },
    transcript,
  });

  assert.equal(second.status, 'completed');
  const state = await transcript.replay.rebuildState('later-session');
  assert.equal(state.parts.filter((part) => part.partType === 'compaction').length, 2);
});

test('ordinary durable append during preparation invalidates the captured transcript source token', async (t) => {
  const sessionsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memda-compaction-append-race-'));
  t.after(() => fs.rm(sessionsDir, { recursive: true, force: true }));
  const transcript = new CodingTranscript({ sessionId: 'append-race', replay: new WorkspaceReplay({ sessionsDir }) });
  await transcript.ensureSession();
  const entered = deferred();
  const prepareGate = deferred();
  const messages = clone(SOURCE);
  const pending = runCompactionTransaction({
    messages,
    reason: 'manual',
    sessionId: 'append-race',
    compactionService: { async prepare() { entered.resolve(); return prepareGate.promise; } },
    transcript,
  });
  await entered.promise;
  await transcript.appendAssistantMessage('ordinary append wins');
  prepareGate.resolve(prepared());
  const result = await pending;

  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'COMPACTION_SOURCE_CHANGED');
  const state = await transcript.replay.rebuildState('append-race');
  assert.equal(state.messages.at(-1).text, 'ordinary append wins');
  assert.equal(state.parts.filter((part) => part.partType === 'compaction').length, 0);
});

test('source capture drains its own in-flight append and snapshots the updated live history', async (t) => {
  const sessionsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memda-compaction-capture-race-'));
  t.after(() => fs.rm(sessionsDir, { recursive: true, force: true }));
  const replay = new WorkspaceReplay({ sessionsDir });
  const transcript = new CodingTranscript({ sessionId: 'capture-race', replay });
  await transcript.ensureSession();
  const messages = clone(SOURCE);
  const appendEntered = deferred();
  const releaseAppend = deferred();
  const originalAppendRecord = replay._appendRecord.bind(replay);
  replay._appendRecord = async (...args) => {
    appendEntered.resolve();
    await releaseAppend.promise;
    const appended = await originalAppendRecord(...args);
    messages.push({ role: 'user', content: 'append reflected in live history' });
    return appended;
  };
  const ordinaryAppend = transcript.appendUserMessage('append reflected in live history');
  await appendEntered.promise;

  let preparedSource = null;
  const pending = runCompactionTransaction({
    messages,
    reason: 'manual',
    sessionId: 'capture-race',
    transcript,
    compactionService: { async prepare(source) {
      preparedSource = source;
      return prepared([
        { role: 'user', content: '[Compaction] includes append' },
        { role: 'assistant', content: 'Compaction summary:\nincludes append' },
        { role: 'user', content: 'append reflected in live history' },
      ]);
    } },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(preparedSource, null, 'capture waits behind the ordinary append lock');
  releaseAppend.resolve();
  await ordinaryAppend;
  const result = await pending;

  assert.equal(result.status, 'completed');
  assert.ok(preparedSource.some((message) => message.content === 'append reflected in live history'));
  assert.equal(messages.at(-1).content, 'append reflected in live history');
});

test('durable-only append holding the shared lock makes source capture fail closed', async (t) => {
  const sessionsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memda-compaction-durable-only-race-'));
  t.after(() => fs.rm(sessionsDir, { recursive: true, force: true }));
  const transactionReplay = new WorkspaceReplay({ sessionsDir });
  const appendReplay = new WorkspaceReplay({ sessionsDir });
  const transcript = new CodingTranscript({ sessionId: 'durable-only-race', replay: transactionReplay });
  const appendTranscript = new CodingTranscript({ sessionId: 'durable-only-race', replay: appendReplay });
  await transcript.ensureSession();
  appendTranscript._sessions.add('durable-only-race');
  const appendEntered = deferred();
  const releaseAppend = deferred();
  const originalAppendRecord = appendReplay._appendRecord.bind(appendReplay);
  appendReplay._appendRecord = async (...args) => {
    appendEntered.resolve();
    await releaseAppend.promise;
    return originalAppendRecord(...args);
  };
  const ordinaryAppend = appendTranscript.appendUserMessage('durable-only external append');
  await appendEntered.promise;

  const messages = clone(SOURCE);
  let prepareCalls = 0;
  const pending = runCompactionTransaction({
    messages,
    reason: 'manual',
    sessionId: 'durable-only-race',
    transcript,
    compactionService: { async prepare() { prepareCalls += 1; return prepared(); } },
  });
  releaseAppend.resolve();
  await ordinaryAppend;
  const result = await pending;

  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'COMPACTION_SOURCE_CHANGED');
  assert.equal(prepareCalls, 0);
  assert.deepEqual(messages, SOURCE);
  const state = await transactionReplay.rebuildState('durable-only-race');
  assert.equal(state.messages.at(-1).text, 'durable-only external append');
  assert.equal(state.parts.filter((part) => part.partType === 'compaction').length, 0);
});
