'use strict';
const S = require('../state');
const pjournalInput = require('../parts/01-journal-input');
const test = require('node:test');
const assert = require('node:assert/strict');



test('standalone terminal retry markers replay to exactly one journal row and are idempotent', async () => {
  assert.equal(typeof S.replayJournalRetryMarkers, 'function');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-replay-'));
  const markerDir = path.join(root, 'markers');
  const failed = Object.assign(new Error('standalone owner unavailable'), { code: 'MEMDA_BRAIN_OWNER_WORKER_EXITED' });
  try {
    await new Promise((resolve) => {
      S.scheduleRunJournal(pjournalInput.journalInput({ runId: 'standalone-run' }), {
        dispatcher: { dispatchEntry() { return Promise.reject(failed); } },
        backstopDir: markerDir,
        onError: () => resolve(),
      });
    });
    assert.equal(fs.readdirSync(markerDir).filter((name) => name.endsWith('.json')).length, 1);

    const rows = [];
    const brain = {
      listMemories({ source, memoryType, subject } = {}) {
        return rows.filter((row) => (!source || row.source === source)
          && (!memoryType || row.memory_type === memoryType)
          && (!subject || row.subject === subject));
      },
      updateMemoryMetadata() {},
      insertMemory(memory) {
        if (rows.some((row) => row.source === memory.source && row.source_id === memory.source_id)) return null;
        rows.push({ id: `row-${rows.length + 1}`, ...memory });
        return { id: rows.at(-1).id };
      },
    };
    const dispatcher = S.createInlineJournalDispatcher(brain);
    const first = await S.replayJournalRetryMarkers({ backstopDir: markerDir, dispatcher });
    const replay = await S.replayJournalRetryMarkers({ backstopDir: markerDir, dispatcher });

    assert.equal(first.replayed, 1);
    assert.equal(replay.replayed, 0);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].source_id, 'coding-journal:session-1:standalone-run');
    assert.deepEqual(fs.readdirSync(markerDir), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('retry consumer is bounded, single-flight, and exponentially backs off failed backlog', async () => {
  assert.equal(typeof S.createJournalRetryConsumer, 'function');
  const timers = [];
  const timerApi = {
    setTimeout(fn, delay) {
      const timer = { fn, delay, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      const index = timers.indexOf(timer);
      if (index >= 0) timers.splice(index, 1);
    },
  };
  let calls = 0;
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const replay = async (options) => {
    calls += 1;
    assert.equal(options.limit, 17);
    if (calls === 1) await firstGate;
    return { found: 20, replayed: 0, failed: 1, skipped: 0, remaining: 20 };
  };
  const consumer = S.createJournalRetryConsumer({
    replay,
    limit: 17,
    minBackoffMs: 100,
    maxBackoffMs: 1000,
    idleIntervalMs: 5000,
    timerApi,
    logger: { warn() {} },
  });

  const first = consumer.runOnce();
  const overlapping = consumer.runOnce();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1, 'overlapping triggers must share one replay');
  releaseFirst();
  await Promise.all([first, overlapping]);
  assert.equal(timers.at(-1).delay, 100);

  timers.pop().fn();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.equal(timers.at(-1).delay, 200, 'consecutive failures must back off exponentially');
  await consumer.stop();
});

test('retry consumer stop detaches from a stuck replay when its configured timeout fires', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const consumer = S.createJournalRetryConsumer({
    replay: () => new Promise(() => {}),
    stopTimeoutMs: 15,
    logger: { warn() {} },
  });
  void consumer.runOnce();
  await new Promise((resolve) => setImmediate(resolve));

  let settled = false;
  const stopping = consumer.stop().then((result) => { settled = true; return result; });
  t.mock.timers.tick(14);
  await Promise.resolve();
  assert.equal(settled, false, 'shutdown must wait until its configured timeout');
  t.mock.timers.tick(1);
  const result = await stopping;
  assert.equal(result.timedOut, true);
  assert.equal(consumer.status().stopped, true);
});

test('daemon retry consumer drains a native retry marker without any session lifecycle hook', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-daemon-retry-'));
  const markerDir = path.join(root, 'retry');
  const failed = Object.assign(new Error('native CTM writer unavailable'), {
    code: 'MEMDA_BRAIN_OWNER_WORKER_EXITED',
  });
  try {
    await S.scheduleRunJournal(pjournalInput.journalInput({ runId: 'native-ctm-run' }), {
      dispatcher: { dispatchEntry() { return Promise.reject(failed); } },
      backstopDir: markerDir,
    });
    assert.equal(fs.readdirSync(markerDir).filter((name) => name.endsWith('.json')).length, 1);

    const rows = [];
    const dispatcher = S.createInlineJournalDispatcher({
      listMemories() { return rows; },
      updateMemoryMetadata() {},
      insertMemory(memory) {
        if (rows.some((row) => row.source_id === memory.source_id)) return null;
        const row = { id: `row-${rows.length + 1}`, ...memory };
        rows.push(row);
        return { id: row.id };
      },
    });
    const consumer = S.createJournalRetryConsumer({
      dispatcher,
      backstopDir: markerDir,
      idleIntervalMs: 60_000,
      logger: { warn() {} },
    });
    const replay = await consumer.runOnce();
    await consumer.stop();

    assert.equal(replay.replayed, 1);
    assert.equal(rows[0].source_id, 'coding-journal:session-1:native-ctm-run');
    assert.deepEqual(fs.readdirSync(markerDir), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stop recovery persists the current terminal journal before scheduling retry backlog', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-current-first-'));
  const markerDir = path.join(root, 'retry');
  const transcriptPath = path.join(root, 'current.jsonl');
  fs.mkdirSync(markerDir, { recursive: true });
  const stale = S.buildJournalEntry(pjournalInput.journalInput({ runId: 'stale-run', sessionId: 'stale-session' }));
  fs.writeFileSync(path.join(markerDir, '000-stale.json'), JSON.stringify({
    version: 1,
    retryable: true,
    kind: 'entry',
    createdAt: '2026-07-16T00:00:00.000Z',
    error: { code: 'FIXTURE', message: 'fixture backlog' },
    entry: stale,
  }));
  fs.writeFileSync(transcriptPath, [
    { type: 'session_meta', sessionId: 'current-run', chatSessionId: 'current-chat', cwd: '/repo' },
    { type: 'user', message: { content: [{ type: 'text', text: 'Persist current work first' }] } },
  ].map((record) => JSON.stringify(record)).join('\n') + '\n');

  const calls = [];
  let releaseBacklog;
  const backlogGate = new Promise((resolve) => { releaseBacklog = resolve; });
  let markBacklogStarted;
  const backlogStarted = new Promise((resolve) => { markBacklogStarted = resolve; });
  const dispatcher = {
    async dispatchEntry(entry) {
      calls.push(entry.source_id);
      if (entry.source_id === stale.source_id) {
        markBacklogStarted();
        await backlogGate;
      }
      return { id: entry.source_id };
    },
  };
  try {
    const pending = S.recoverTerminalJournalFromTranscript({ transcriptPath }, {
      dispatcher,
      backstopDir: markerDir,
      allowedTranscriptRoots: [root],
    });
    // The backlog gate is still CLOSED here: if the current journal's durability
    // waited for the retry backlog, this await would hang to the file timeout
    // (a fail). A wall-clock race guard was load-sensitive and proved nothing more.
    const result = await pending;
    releaseBacklog();

    assert.equal(calls[0], 'coding-journal:current-chat:current-run');
    assert.equal(result.sourceId, 'coding-journal:current-chat:current-run');
    assert.equal(result.journalReplay.scheduled, true);
    await backlogStarted; // hangs to the file timeout if the backlog is never scheduled
    assert.equal(calls[1], stale.source_id);
  } finally {
    releaseBacklog?.();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('daemon starts the native journal retry consumer only after the brain owner and stops it before owner close', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(S.__dirname, '..', 'agent.js'), 'utf8');
  const ownerReady = source.indexOf('setSharedBrainOwnerClient(brainOwnerWorkerClient)');
  const consumerCreate = source.indexOf('createJournalRetryConsumer', ownerReady);
  const consumerStart = source.indexOf('journalRetryConsumer.start()', consumerCreate);
  const consumerStop = source.indexOf('journalRetryConsumer.stop()', consumerStart);
  const ownerClose = source.indexOf('brainOwnerWorkerClient.close({ timeoutMs: 1500 })', consumerStop);

  assert.ok(ownerReady >= 0);
  assert.ok(consumerCreate > ownerReady, 'consumer must use the prestarted daemon owner');
  assert.ok(consumerStart > consumerCreate, 'native daemon lifecycle must start retry polling');
  assert.ok(consumerStop > consumerStart, 'shutdown must stop retry polling');
  assert.ok(ownerClose > consumerStop, 'retry consumer must stop before its owner closes');
});

test('standalone consecutive turns write distinct journals and replaying one turn stays idempotent', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const Database = require('better-sqlite3');
  const { runAgentLoop } = require('../../../coding-orchestrator');
  const { setSharedBrainOwnerClient } = require('../../../lib/brain-owner-worker-client');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-standalone-journal-'));
  const dbPath = path.join(root, 'brain.db');
  const provider = {
    type: 'fake',
    async chat() {
      return {
        content: 'Standalone work completed.', toolCalls: [], stopReason: 'end_turn',
        usage: { input: 4, output: 2 }, model: 'fake-1', provider: 'fake',
      };
    },
  };
  setSharedBrainOwnerClient(null);
  try {
    const options = {
      cwd: root,
      chatSessionId: 'standalone-chat',
      runSessionId: 'standalone-transcript',
      provider,
      model: 'fake-1',
      maxTurns: 2,
      persistTranscript: false,
      actionMemoryAuditWrites: false,
      snapshotService: { captureBefore: async () => null },
      journalDbPath: dbPath,
      journalBackstopDir: path.join(root, 'retry'),
    };
    await runAgentLoop('Complete the first standalone journal fixture', {
      ...options, runId: 'standalone-terminal-run-1', enableMcpTools: false, mcpClient: null,
    });
    await runAgentLoop('Complete the first standalone journal fixture', {
      ...options, runId: 'standalone-terminal-run-1', enableMcpTools: false, mcpClient: null,
    });
    await runAgentLoop('Complete the second standalone journal fixture', {
      ...options, runId: 'standalone-terminal-run-2', enableMcpTools: false, mcpClient: null,
    });

    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const rows = db.prepare("SELECT source_id FROM memories WHERE memory_type = 'coding_journal' ORDER BY source_id").all();
      assert.deepEqual(rows, [
        { source_id: 'coding-journal:standalone-chat:standalone-terminal-run-1' },
        { source_id: 'coding-journal:standalone-chat:standalone-terminal-run-2' },
      ]);
    } finally {
      db.close();
    }
  } finally {
    setSharedBrainOwnerClient(null);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('daemon-backed runAgentLoop does not gate the interactive reply on journal durability', async () => {
  const { runAgentLoop } = require('../../../coding-orchestrator');
  const {
    getSharedBrainOwnerClient,
    setSharedBrainOwnerClient,
  } = require('../../../lib/brain-owner-worker-client');
  const previous = getSharedBrainOwnerClient();
  let releaseJournal;
  let journalStarted = false;
  const durable = new Promise((resolve) => { releaseJournal = resolve; });
  setSharedBrainOwnerClient({
    persistCodingJournal() {
      journalStarted = true;
      return durable;
    },
    getProjectJournalMemories() { return Promise.resolve([]); },
    markMemoriesRecalled() { return Promise.resolve({ updated: 0 }); },
  });
  const provider = {
    type: 'fake',
    async chat() {
      return {
        content: 'The daemon turn is complete.', toolCalls: [], stopReason: 'end_turn',
        usage: { input: 2, output: 2 }, model: 'fake-1', provider: 'fake',
      };
    },
  };
  try {
    const result = await runAgentLoop('Complete without waiting for SQLite', {
      enableMcpTools: false, mcpClient: null, cwd: process.cwd(),
      runId: 'daemon-turn-1',
      runSessionId: 'daemon-session',
      chatSessionId: 'daemon-chat',
      provider,
      model: 'fake-1',
      maxTurns: 2,
      persistTranscript: false,
      actionMemoryAuditWrites: false,
      snapshotService: { captureBefore: async () => null },
    });
    assert.equal(result.success, true);
    // Give the off-thread collector its enqueue turn. Its unresolved durability
    // promise must not have delayed the completed model response above.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(journalStarted, true);
  } finally {
    releaseJournal?.({ id: 'daemon-journal' });
    await new Promise((resolve) => setImmediate(resolve));
    setSharedBrainOwnerClient(previous);
  }
});

test('awaited runAgentLoop joins the real terminal journal dispatch instead of a caller wall deadline', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { runAgentLoop } = require('../../../coding-orchestrator');
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-join-')));
  // Fake setTimeout only: the old caller raced the journal against a wall-clock
  // flush timer, so advancing this clock is how the test reaches (and passes)
  // the abandoned-deadline branch without sleeping. setImmediate stays real.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const invocations = [];
  let releaseDispatch;
  const heldDispatch = new Promise((resolve) => { releaseDispatch = resolve; });
  let markDispatchStarted;
  const dispatchStarted = new Promise((resolve) => { markDispatchStarted = resolve; });
  let markDispatchFinished;
  const dispatchFinished = new Promise((resolve) => { markDispatchFinished = resolve; });
  let dispatchReached = false;
  let run = null;
  let settled = null;
  try {
    run = runAgentLoop('Inspect the repository and answer without tools.', {
      enableMcpTools: false, mcpClient: null, cwd,
      chatSessionId: 'join-chat',
      runId: 'join-run',
      runSessionId: 'join-transcript',
      provider: {
        type: 'fake',
        async chat() {
          return {
            content: 'Join fixture complete.', toolCalls: [], stopReason: 'end_turn',
            usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake',
          };
        },
      },
      model: 'fake-1',
      maxTurns: 2,
      persistTranscript: false,
      actionMemoryAuditWrites: false,
      snapshotService: { captureBefore: async () => null },
      projectMemoryClient: { getProjectJournalMemories: async () => [] },
      journalBackstopDir: path.join(cwd, 'retry'),
      awaitTerminalJournal: true,
      journalDispatcher: {
        async dispatchEntry(...args) {
          invocations.push(args);
          dispatchReached = true;
          markDispatchStarted();
          await heldDispatch;
          markDispatchFinished();
          return { id: 'held-journal' };
        },
      },
    });
    run.then((value) => { settled = { ok: true, value }; }, (error) => { settled = { ok: false, error }; });

    await dispatchStarted; // explicit signal: the terminal journal dispatch was really reached
    // Past this test's own old 12 s caller deadline; the 15 s override belonged
    // only to the old standalone consecutive-turn fixture.
    t.mock.timers.tick(20_000);
    await new Promise((resolve) => setImmediate(resolve)); // one macrotask turn, microtasks drained
    assert.equal(settled, null, 'the caller must still be awaiting the held journal dispatch, never a wall-clock deadline');

    releaseDispatch();
    await dispatchFinished;
    await run;
    assert.equal(settled?.ok, true);
    assert.equal(settled.value.success, true);
    assert.equal(invocations.length, 1, 'the terminal journal dispatch must run exactly once');
    assert.equal(invocations[0].length, 1, 'the custom dispatcher stays one-argument');
    assert.equal(invocations[0][0].source_id, 'coding-journal:join-chat:join-run');
  } finally {
    // Release first, then join the outer run and -- only when the dispatch was
    // really reached -- its journal entry, before the fake clock and temp dir go
    // away. The body's own assertion is the primary failure; allSettled here only
    // performs the join and never masks it.
    releaseDispatch();
    await Promise.allSettled(dispatchReached ? [run, dispatchFinished] : [run]);
    t.mock.timers.reset();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('explicit awaitTerminalJournal:false returns while an injected journal dispatch is still pending', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { runAgentLoop } = require('../../../coding-orchestrator');
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-nongating-')));
  const invocations = [];
  let releaseDispatch;
  const heldDispatch = new Promise((resolve) => { releaseDispatch = resolve; });
  let markDispatchStarted;
  const dispatchStarted = new Promise((resolve) => { markDispatchStarted = resolve; });
  let markDispatchFinished;
  const dispatchFinished = new Promise((resolve) => { markDispatchFinished = resolve; });
  let dispatchReached = false;
  let dispatchCompleted = false;
  let run = null;
  try {
    const provider = {
      type: 'fake',
      async chat() {
        return {
          content: 'Non-gating fixture complete.', toolCalls: [], stopReason: 'end_turn',
          usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake',
        };
      },
    };
    // The dispatch gate is still CLOSED here: if the caller gated on journal
    // completion this await would hang to the file timeout (a fail). A wall-clock
    // race guard would be load-sensitive and prove nothing more.
    run = runAgentLoop('Complete without gating on the journal.', {
      enableMcpTools: false, mcpClient: null, cwd,
      chatSessionId: 'non-gating-chat',
      runId: 'non-gating-run',
      runSessionId: 'non-gating-transcript',
      provider,
      model: 'fake-1',
      maxTurns: 2,
      persistTranscript: false,
      actionMemoryAuditWrites: false,
      snapshotService: { captureBefore: async () => null },
      projectMemoryClient: { getProjectJournalMemories: async () => [] },
      journalBackstopDir: path.join(cwd, 'retry'),
      awaitTerminalJournal: false,
      journalDispatcher: {
        async dispatchEntry(...args) {
          invocations.push(args);
          dispatchReached = true;
          markDispatchStarted();
          await heldDispatch;
          markDispatchFinished();
          dispatchCompleted = true;
          return { id: 'held-journal' };
        },
      },
    });
    const result = await run;

    assert.equal(result.success, true);
    assert.equal(dispatchCompleted, false, 'the caller returned while the injected journal dispatch was still pending');
    await dispatchStarted; // the journal is still scheduled and runs after the caller returned
    assert.equal(invocations.length, 1);
    assert.equal(invocations[0].length, 1, 'the custom dispatcher stays one-argument');
  } finally {
    // The deferred journal dispatch must not outlive cleanup: release it, join the
    // outer run and the reached entry, then drop the temp dir.
    releaseDispatch();
    await Promise.allSettled(dispatchReached ? [run, dispatchFinished] : [run]);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('an aborted awaited run reports abort only after the held journal dispatch resolves', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { runAgentLoop } = require('../../../coding-orchestrator');
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-abort-')));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const invocations = [];
  let releaseDispatch;
  const heldDispatch = new Promise((resolve) => { releaseDispatch = resolve; });
  let markDispatchStarted;
  const dispatchStarted = new Promise((resolve) => { markDispatchStarted = resolve; });
  let markDispatchFinished;
  const dispatchFinished = new Promise((resolve) => { markDispatchFinished = resolve; });
  let dispatchReached = false;
  let run = null;
  const controller = new AbortController();
  let providerCalls = 0;
  let settled = null;
  try {
    run = runAgentLoop('Cancel this run before it completes.', {
      enableMcpTools: false, mcpClient: null, cwd,
      chatSessionId: 'abort-chat',
      runId: 'abort-run',
      runSessionId: 'abort-transcript',
      provider: {
        type: 'fake',
        async chat() {
          providerCalls += 1;
          // The real external cancellation (coding/loop/create-run.js
          // withExternalAbort -> cancellationError) rejects before the provider
          // is ever reached, so no error may be manufactured here.
          assert.fail('an aborted run must never reach the provider');
        },
      },
      model: 'fake-1',
      maxTurns: 2,
      signal: controller.signal,
      persistTranscript: false,
      actionMemoryAuditWrites: false,
      snapshotService: { captureBefore: async () => null },
      projectMemoryClient: { getProjectJournalMemories: async () => [] },
      journalBackstopDir: path.join(cwd, 'retry'),
      awaitTerminalJournal: true,
      journalDispatcher: {
        async dispatchEntry(...args) {
          invocations.push(args);
          dispatchReached = true;
          markDispatchStarted();
          await heldDispatch;
          markDispatchFinished();
          return { id: 'held-journal' };
        },
      },
    });
    run.then((value) => { settled = { ok: true, value }; }, (error) => { settled = { ok: false, error }; });

    controller.abort();
    await dispatchStarted;
    t.mock.timers.tick(20_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, null, 'the cancellation must not reach the caller before the held journal dispatch resolves');

    releaseDispatch();
    await dispatchFinished;
    await assert.rejects(run, { code: 'MEMDA_CANCELLED', message: 'Cancelled' });
    assert.equal(providerCalls, 0, 'the cancellation must reject before the provider is called');
    assert.equal(invocations.length, 1);
    const metadata = JSON.parse(invocations[0][0].metadata);
    assert.equal(metadata.terminalStatus, 'abort');
  } finally {
    // Release first, then join the outer run and the reached journal entry before
    // the fake clock and temp dir go away. The rejection is already observed by
    // assert.rejects in the body, so this allSettled only performs the join.
    releaseDispatch();
    await Promise.allSettled(dispatchReached ? [run, dispatchFinished] : [run]);
    t.mock.timers.reset();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('terminal journal joins the selected native dispatcher when its shared owner changes during a turn', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { runAgentLoop } = require('../../../coding-orchestrator');
  const journalModule = require('../../../coding/session-journal');
  const nativeWriter = require('../../../lib/coding-journal-writer-child-client');
  const owners = require('../../../lib/brain-owner-worker-client');
  const previousOwner = owners.getSharedBrainOwnerClient();
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-selection-')));
  let releaseModel, modelEntered, releaseNative, nativeEntered;
  const modelGate = new Promise(resolve => { releaseModel = resolve; });
  const modelStarted = new Promise(resolve => { modelEntered = resolve; });
  const nativeGate = new Promise(resolve => { releaseNative = resolve; });
  const nativeStarted = new Promise(resolve => { nativeEntered = resolve; });
  const completions = [];
  const nativeEntries = [];
  let run = null;
  let settled = null;
  const oldSchedule = journalModule.scheduleRunJournal;
  t.mock.method(journalModule, 'scheduleRunJournal', function (...args) {
    const completion = Reflect.apply(oldSchedule, this, args);
    completions.push(completion);
    return completion;
  });
  // The caller uses the operation API. This observer preserves its
  // exact object/policy and captures its real completion solely for cleanup.
  if (typeof journalModule.startRunJournal === 'function') {
    const oldStart = journalModule.startRunJournal;
    t.mock.method(journalModule, 'startRunJournal', function (...args) {
      const operation = Reflect.apply(oldStart, this, args);
      completions.push(operation.completion);
      return operation;
    });
  }
  t.mock.method(nativeWriter, 'writeJournalEntryInChild', entry => {
    nativeEntries.push(entry);
    nativeEntered();
    return nativeGate;
  });
  owners.setSharedBrainOwnerClient({
    persistCodingJournal() { assert.fail('the retired shared owner must not receive the terminal write'); },
    getProjectJournalMemories: async () => [],
    markMemoriesRecalled: async () => ({ updated: 0 }),
  });
  try {
    run = runAgentLoop('Complete this held ownership-selection fixture.', {
      enableMcpTools: false, mcpClient: null, cwd, repoKey: cwd, chatSessionId: 'selection-chat', runId: 'selection-run',
      runSessionId: 'selection-transcript', model: 'fake-1', maxTurns: 2,
      provider: { type: 'fake', async chat() {
        modelEntered();
        await modelGate;
        return { content: 'Selection fixture done.', toolCalls: [], stopReason: 'end_turn',
          usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' };
      } },
      persistTranscript: false, actionMemoryAuditWrites: false,
      snapshotService: { captureBefore: async () => null },
      projectMemoryClient: { getProjectJournalMemories: async () => [] },
      journalDbPath: path.join(cwd, 'brain.db'),
      journalBackstopDir: path.join(cwd, 'retry'),
    });
    run.then(value => { settled = { value }; }, error => { settled = { error }; });
    await modelStarted;
    owners.setSharedBrainOwnerClient(null);
    releaseModel();
    await nativeStarted;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(nativeEntries.length, 1);
    assert.equal(nativeEntries[0].source_id, 'coding-journal:selection-chat:selection-run');
    assert.equal(settled, null, 'the caller must join the native dispatcher actually selected after the model turn');
    releaseNative({ id: 'selection-journal' });
    const result = await run;
    assert.equal(result.success, true);
  } finally {
    releaseModel();
    releaseNative({ id: 'selection-journal' });
    await Promise.allSettled([run, ...completions]);
    owners.setSharedBrainOwnerClient(previousOwner);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('journal dispatcher selection picks one route with its own default and does no eager work', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { selectJournalDispatcher } = require('../../../coding/journal-dispatcher');
  const owners = require('../../../lib/brain-owner-worker-client');
  const nativeWriter = require('../../../lib/coding-journal-writer-child-client');
  const liveDataGuard = require('../../../lib/live-data-role-guard');
  const { buildJournalEntry, createJournalWriteDispatcher, defaultBrainDbPath } = require('../../../coding/session-journal');
  const helpers = { createJournalWriteDispatcher, defaultBrainDbPath };
  const realLookup = owners.getSharedBrainOwnerClient;
  const previousOwner = realLookup();
  const realResolve = liveDataGuard.resolveServedBrainDbPath;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-selector-home-'));
  // No instance-id.json here: no daemon is serving this live-data dir.
  const unservedLiveData = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-selector-live-'));
  const env = { ...process.env, HOME: home };
  delete env.MEMDA_DATA_DIR;
  delete env.MEMDA_JOURNAL_RETRY_DIR;
  env.MEMDA_LIVE_DATA_DIR = unservedLiveData;
  let lookups = 0;
  let resolutions = 0;
  let nativeCalls = 0;
  t.mock.method(owners, 'getSharedBrainOwnerClient', function () {
    lookups += 1;
    return Reflect.apply(realLookup, owners, []);
  });
  t.mock.method(liveDataGuard, 'resolveServedBrainDbPath', function (...args) {
    resolutions += 1;
    return Reflect.apply(realResolve, liveDataGuard, args);
  });
  t.mock.method(nativeWriter, 'writeJournalEntryInChild', function () {
    nativeCalls += 1;
    return Promise.resolve({ id: 'stub-native' });
  });
  const custom = { dispatchEntry() { return Promise.resolve({ id: 'custom-entry' }); } };
  try {
    lookups = 0;
    const customSelection = selectJournalDispatcher({ dispatcher: custom }, helpers);
    assert.equal(customSelection.dispatcher, custom, 'a truthy custom dispatcher is selected as the same object');
    assert.equal(customSelection.defaultAwaitTerminalJournal, true);
    assert.equal(Object.isFrozen(customSelection), true, 'the selection record is frozen');
    assert.equal(Object.isFrozen(custom), false, 'a caller-supplied dispatcher is never frozen');
    assert.equal(lookups, 0, 'the custom route performs no shared-owner lookup');

    owners.setSharedBrainOwnerClient({
      persistCodingJournal: () => Promise.resolve({ id: 'shared-entry' }),
      getProjectJournalMemories: async () => [],
      markMemoriesRecalled: async () => ({ updated: 0 }),
    });
    lookups = 0;
    const sharedSelection = selectJournalDispatcher({}, helpers);
    assert.equal(sharedSelection.defaultAwaitTerminalJournal, false, 'the daemon-owned route does not gate the caller');
    assert.equal(lookups, 1, 'the shared route performs exactly one shared-owner lookup');
    assert.equal(typeof sharedSelection.dispatcher.dispatchEntry, 'function');

    owners.setSharedBrainOwnerClient(null);
    lookups = 0;
    const standaloneSelection = selectJournalDispatcher({ env }, helpers);
    assert.equal(standaloneSelection.defaultAwaitTerminalJournal, true, 'the standalone writer is joined by default');
    assert.equal(lookups, 1, 'the standalone route performs exactly one shared-owner lookup');
    assert.equal(nativeCalls, 0, 'selection itself starts no native writer');
    assert.equal(resolutions, 0, 'selection itself resolves no brain DB path');

    // The standalone selection is the real dispatcher over the real lazy client:
    // its persistence callback is reachable only through a dispatch, and with no
    // served brain it returns the existing skip result instead of a child write.
    const outcome = await standaloneSelection.dispatcher
      .dispatchEntry(buildJournalEntry(pjournalInput.journalInput({ runId: 'selector-skip' })));
    assert.equal(outcome?.ok, true);
    assert.equal(outcome?.skipped, true);
    assert.equal(outcome?.reason, 'no_served_brain');
    assert.equal(resolutions, 1, 'the served DB path is resolved lazily, at persist time');
    assert.equal(nativeCalls, 0, 'a missing served brain must never start the one-shot child');
    assert.equal(
      fs.existsSync(path.join(home, '.memda', 'data', 'memda-brain.db')),
      false,
      'selection and the skipped write create no phantom brain',
    );
  } finally {
    owners.setSharedBrainOwnerClient(previousOwner);
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(unservedLiveData, { recursive: true, force: true });
  }
});

test('startRunJournal exposes the real deferred completion while scheduleRunJournal stays an awaitable Promise', async () => {
  const operationApi = require('../../../coding/session-journal');
  const entries = [];
  const dispatcher = {
    dispatchEntry(...args) {
      entries.push(args);
      return Promise.resolve({ id: 'journal-entry' });
    },
  };
  const operation = operationApi.startRunJournal(pjournalInput.journalInput({ runId: 'operation-api' }), { dispatcher });
  assert.equal(Object.isFrozen(operation), true, 'the operation record is immutable');
  assert.equal(operation.defaultAwaitTerminalJournal, true);
  assert.equal(operation.completion instanceof Promise, true, 'the operation carries the actual dispatch Promise');
  assert.equal(
    Object.hasOwn(operation.completion, 'defaultAwaitTerminalJournal'),
    false,
    'no metadata is attached to the dispatch Promise',
  );
  assert.equal(entries.length, 0, 'preparation and dispatch stay deferred off the scheduling stack');
  assert.throws(() => { operation.defaultAwaitTerminalJournal = false; }, TypeError);

  const legacy = operationApi.scheduleRunJournal(pjournalInput.journalInput({ runId: 'legacy-api' }), { dispatcher });
  assert.equal(legacy instanceof Promise, true, 'the legacy caller still receives the dispatch Promise itself');
  assert.equal(entries.length, 0, 'the legacy wrapper defers its dispatch too');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(entries.length, 2, 'each entry point dispatches exactly once');
  assert.equal(entries[0].length, 1, 'the dispatcher stays one-argument');
  assert.deepEqual(entries.map(([entry]) => entry.source_id), [
    'coding-journal:session-1:operation-api',
    'coding-journal:session-1:legacy-api',
  ]);
  const [operationResult, legacyResult] = await Promise.all([operation.completion, legacy]);
  assert.equal(operationResult.ok, true);
  assert.equal(operationResult.kind, 'entry');
  assert.equal(operationResult.retryable, false);
  assert.equal(operationResult.result?.id, 'journal-entry');
  assert.deepEqual(legacyResult, operationResult, 'the legacy wrapper resolves with the operation completion result');
});

test('both journal entry points read an explicit dispatcher option exactly once', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const journalModule = require('../../../coding/session-journal');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-single-read-'));
  // The pre-extraction caller read an accessor dispatcher exactly once
  // (`options.dispatcher || defaultJournalDispatcher(options)`), so a caller may
  // legitimately hand both entry points a counted getter. Reading it twice would
  // double-invoke that caller's getter (and could observe two different objects).
  const reads = { start: 0, legacy: 0 };
  const dispatches = [];
  const countedOptions = (counter) => {
    const custom = {
      dispatchEntry(...args) {
        dispatches.push({ counter, self: this, args });
        return Promise.resolve({ id: `${counter}-entry` });
      },
    };
    const options = { backstopDir: path.join(cwd, 'retry') };
    Object.defineProperty(options, 'dispatcher', {
      enumerable: true,
      get() {
        reads[counter] += 1;
        return custom;
      },
    });
    return { options, custom };
  };
  const startCase = countedOptions('start');
  const legacyCase = countedOptions('legacy');
  let operation = null;
  let legacyCompletion = null;
  try {
    operation = journalModule.startRunJournal(pjournalInput.journalInput({ runId: 'single-read-start' }), startCase.options);
    legacyCompletion = journalModule.scheduleRunJournal(pjournalInput.journalInput({ runId: 'single-read-legacy' }), legacyCase.options);
    const [startResult, legacyResult] = await Promise.all([operation.completion, legacyCompletion]);
    assert.deepEqual(reads, { start: 1, legacy: 1 }, 'each entry point reads the explicit dispatcher once');
    assert.equal(dispatches.length, 2, 'each entry point dispatches exactly once');
    assert.equal(dispatches[0].self, startCase.custom, 'the operation dispatched the getter-returned object');
    assert.equal(dispatches[1].self, legacyCase.custom, 'the legacy wrapper dispatched the getter-returned object');
    assert.deepEqual(dispatches.map(({ args }) => args.length), [1, 1], 'the custom dispatcher stays one-argument');
    assert.equal(operation.defaultAwaitTerminalJournal, true, 'the custom route keeps its gating default');
    assert.equal(legacyCompletion instanceof Promise, true, 'the legacy wrapper still returns the dispatch Promise');
    assert.equal(startResult.ok, true);
    assert.equal(startResult.kind, 'entry');
    assert.equal(startResult.result?.id, 'start-entry');
    assert.equal(legacyResult.ok, true);
    assert.equal(legacyResult.kind, 'entry');
    assert.equal(legacyResult.result?.id, 'legacy-entry');
  } finally {
    await Promise.allSettled([operation?.completion, legacyCompletion]);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('a held terminal journal operation stays bound to the owner selected at scheduling time', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const journalModule = require('../../../coding/session-journal');
  const owners = require('../../../lib/brain-owner-worker-client');
  const nativeWriter = require('../../../lib/coding-journal-writer-child-client');
  const previousOwner = owners.getSharedBrainOwnerClient();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-singleton-drift-'));
  let releaseHold, markDispatchBegan;
  const hold = new Promise((resolve) => { releaseHold = resolve; });
  const dispatchBegan = new Promise((resolve) => { markDispatchBegan = resolve; });
  // Every route records its own label and returns the SAME held promise, so a
  // wrong route -- including the native writer -- reaches the assertions below
  // instead of leaving the readiness signal unset.
  const calls = [];
  const owner = (label) => ({
    persistCodingJournal(...args) {
      calls.push({ label, args });
      markDispatchBegan();
      return hold;
    },
  });
  t.mock.method(nativeWriter, 'writeJournalEntryInChild', (...args) => {
    calls.push({ label: 'native', args });
    markDispatchBegan();
    return hold;
  });
  let operation = null;
  let settled = null;
  try {
    owners.setSharedBrainOwnerClient(owner('A'));
    operation = journalModule.startRunJournal(pjournalInput.journalInput({ runId: 'singleton-drift-run' }), {
      backstopDir: path.join(cwd, 'retry'),
    });
    operation.completion.then(
      (value) => { settled = { ok: true, value }; },
      (error) => { settled = { ok: false, error }; },
    );
    // Owner A is chosen synchronously; only the deferred persistence is pending.
    assert.equal(operation.defaultAwaitTerminalJournal, false, 'the daemon-owned route does not gate the caller');
    // Drift the real singleton before that deferred persistence runs.
    owners.setSharedBrainOwnerClient(owner('B'));
    owners.setSharedBrainOwnerClient(null);
    owners.setSharedBrainOwnerClient(owner('C'));
    await dispatchBegan;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 1, 'one operation dispatches exactly once');
    assert.equal(calls[0].label, 'A', 'a later singleton change must not reselect the dispatcher');
    assert.equal(calls[0].args[0]?.source_id, 'coding-journal:session-1:singleton-drift-run');
    // The dispatcher API stays one-argument; the existing factory adapts it to
    // the owner client with its unchanged bestEffort option.
    assert.deepEqual(calls[0].args[1], { bestEffort: true }, 'the factory adapter contract is unchanged');
    assert.equal(settled, null, 'the held persist keeps the operation completion pending');
    // Drift the singleton once more while the persist is still held.
    owners.setSharedBrainOwnerClient(owner('B'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 1, 'no second dispatch after a later singleton change');
    assert.equal(operation.defaultAwaitTerminalJournal, false, 'the operation default is never re-derived');
    assert.equal(settled, null, 'the completion stays bound to the one held persist');
    releaseHold({ id: 'singleton-drift-journal' });
    const result = await operation.completion;
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'entry');
    assert.equal(result.result?.id, 'singleton-drift-journal');
    assert.equal(settled?.ok, true);
  } finally {
    releaseHold({ id: 'singleton-drift-journal' });
    await Promise.allSettled([operation?.completion]);
    owners.setSharedBrainOwnerClient(previousOwner);
    t.mock.restoreAll();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});