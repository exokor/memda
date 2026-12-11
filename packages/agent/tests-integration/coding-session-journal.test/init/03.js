'use strict';
const S = require('../state');
const pjournalInput = require('../parts/01-journal-input');
const test = require('node:test');
const assert = require('node:assert/strict');



test('terminal journal returns while the shared writer selected after a turn change is still held', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { runAgentLoop } = require('../../../coding-orchestrator');
  const journalModule = require('../../../coding/session-journal');
  const owners = require('../../../lib/brain-owner-worker-client');
  const previousOwner = owners.getSharedBrainOwnerClient();
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-shared-after-turn-')));
  let releaseModel, modelEntered, releasePersist, persistEntered;
  const modelGate = new Promise((resolve) => { releaseModel = resolve; });
  const modelStarted = new Promise((resolve) => { modelEntered = resolve; });
  const persistGate = new Promise((resolve) => { releasePersist = resolve; });
  const persistStarted = new Promise((resolve) => { persistEntered = resolve; });
  const operations = [];
  const persisted = [];
  let persistCompleted = false;
  let run = null;
  const realStart = journalModule.startRunJournal;
  t.mock.method(journalModule, 'startRunJournal', function (...args) {
    const operation = Reflect.apply(realStart, this, args);
    operations.push(operation);
    return operation;
  });
  // No shared owner at run start: only the model turn may change the singleton.
  owners.setSharedBrainOwnerClient(null);
  try {
    run = runAgentLoop('Complete this ownership-transition fixture.', {
      enableMcpTools: false, mcpClient: null, cwd, repoKey: cwd, chatSessionId: 'shared-after-turn-chat', runId: 'shared-after-turn-run',
      runSessionId: 'shared-after-turn-transcript', model: 'fake-1', maxTurns: 2,
      provider: {
        type: 'fake',
        async chat() {
          modelEntered();
          await modelGate;
          return {
            content: 'Transition fixture done.', toolCalls: [], stopReason: 'end_turn',
            usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake',
          };
        },
      },
      persistTranscript: false, actionMemoryAuditWrites: false,
      snapshotService: { captureBefore: async () => null },
      projectMemoryClient: { getProjectJournalMemories: async () => [] },
      journalBackstopDir: path.join(cwd, 'retry'),
    });
    await modelStarted;
    owners.setSharedBrainOwnerClient({
      persistCodingJournal(entry) {
        persisted.push(entry);
        persistEntered();
        return persistGate.then(() => { persistCompleted = true; return { id: 'shared-journal' }; });
      },
      getProjectJournalMemories: async () => [],
      markMemoriesRecalled: async () => ({ updated: 0 }),
    });
    releaseModel();
    await persistStarted;
    const result = await run;
    assert.equal(result.success, true);
    assert.equal(persistCompleted, false, 'the shared route must not gate the caller on its persist');
    assert.equal(persisted.length, 1, 'exactly one shared persist was reached');
    assert.equal(persisted[0].source_id, 'coding-journal:shared-after-turn-chat:shared-after-turn-run');
    assert.equal(operations.length, 1, 'the caller schedules exactly one terminal journal operation');
    assert.equal(operations[0].defaultAwaitTerminalJournal, false, 'the operation records the shared route default');
  } finally {
    // Release the held owner reply first, then join the outer run and the real
    // captured operation completion before restoring the singleton and temp dir.
    releaseModel();
    releasePersist?.({ id: 'shared-journal' });
    await Promise.allSettled([run, ...operations.map((operation) => operation.completion)]);
    owners.setSharedBrainOwnerClient(previousOwner);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('explicit awaitTerminalJournal overrides the selected route default in both directions', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { runAgentLoop } = require('../../../coding-orchestrator');
  const journalModule = require('../../../coding/session-journal');
  const owners = require('../../../lib/brain-owner-worker-client');
  const nativeWriter = require('../../../lib/coding-journal-writer-child-client');
  const previousOwner = owners.getSharedBrainOwnerClient();
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-explicit-await-')));
  const operations = [];
  const realStart = journalModule.startRunJournal;
  t.mock.method(journalModule, 'startRunJournal', function (...args) {
    const operation = Reflect.apply(realStart, this, args);
    operations.push(operation);
    return operation;
  });
  let releaseShared, sharedEntered, releaseNative, nativeEntered;
  const sharedGate = new Promise((resolve) => { releaseShared = resolve; });
  const sharedStarted = new Promise((resolve) => { sharedEntered = resolve; });
  const nativeGate = new Promise((resolve) => { releaseNative = resolve; });
  const nativeStarted = new Promise((resolve) => { nativeEntered = resolve; });
  const nativeEntries = [];
  let nativeCompleted = false;
  t.mock.method(nativeWriter, 'writeJournalEntryInChild', (entry) => {
    nativeEntries.push(entry);
    nativeEntered();
    return nativeGate.then(() => { nativeCompleted = true; return { id: 'explicit-native' }; });
  });
  const provider = {
    type: 'fake',
    async chat() {
      return {
        content: 'Explicit override fixture complete.', toolCalls: [], stopReason: 'end_turn',
        usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake',
      };
    },
  };
  const base = {
    cwd, repoKey: cwd, provider, model: 'fake-1', maxTurns: 2,
    persistTranscript: false, actionMemoryAuditWrites: false,
    snapshotService: { captureBefore: async () => null },
    projectMemoryClient: { getProjectJournalMemories: async () => [] },
    journalBackstopDir: path.join(cwd, 'retry'),
  };
  let sharedRun = null;
  let sharedSettled = null;
  let standaloneRun = null;
  try {
    owners.setSharedBrainOwnerClient({
      persistCodingJournal() { sharedEntered(); return sharedGate.then(() => ({ id: 'explicit-shared' })); },
      getProjectJournalMemories: async () => [],
      markMemoriesRecalled: async () => ({ updated: 0 }),
    });
    sharedRun = runAgentLoop('Join the shared writer even though it does not gate by default.', {
      ...base, chatSessionId: 'explicit-true-chat', runId: 'explicit-true-run',
      runSessionId: 'explicit-true-transcript', awaitTerminalJournal: true, enableMcpTools: false, mcpClient: null,
    });
    sharedRun.then((value) => { sharedSettled = { value }; }, (error) => { sharedSettled = { error }; });
    await sharedStarted;
    assert.equal(sharedSettled, null, 'explicit true must keep joining a route that does not gate by default');
    releaseShared();
    assert.equal((await sharedRun).success, true);

    owners.setSharedBrainOwnerClient(null);
    standaloneRun = runAgentLoop('Return before the standalone writer finishes when the caller opts out.', {
      ...base, chatSessionId: 'explicit-false-chat', runId: 'explicit-false-run',
      runSessionId: 'explicit-false-transcript', awaitTerminalJournal: false,
      journalDbPath: path.join(cwd, 'brain.db'), enableMcpTools: false, mcpClient: null,
    });
    assert.equal((await standaloneRun).success, true);
    await nativeStarted;
    assert.equal(nativeCompleted, false, 'explicit false must return while the standalone writer is still pending');
    assert.equal(nativeEntries.length, 1, 'the standalone writer is still reached exactly once');
    assert.equal(nativeEntries[0].source_id, 'coding-journal:explicit-false-chat:explicit-false-run');
    releaseNative();
    assert.deepEqual(
      operations.map((operation) => operation.defaultAwaitTerminalJournal),
      [false, true],
      'the shared route defaults to non-gating and the standalone writer to gating',
    );
  } finally {
    // Release both held writers first, then join the outer runs and the real
    // captured operation completions before restoring the singleton and temp dir.
    releaseShared();
    releaseNative();
    await Promise.allSettled([
      sharedRun, standaloneRun,
      ...operations.map((operation) => operation.completion),
    ]);
    owners.setSharedBrainOwnerClient(previousOwner);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('journal dispatcher routes production writes through the brain-owner worker and permits explicit inline test fakes', async () => {
  assert.equal(typeof S.createJournalWriteDispatcher, 'function');
  assert.equal(typeof S.createInlineJournalDispatcher, 'function');
  const calls = [];
  const workerClient = {
    persistCodingJournal(payload) { calls.push(['entry', payload]); return Promise.resolve({ id: 'entry-1' }); },
    insertMemory(payload) { calls.push(['segment', payload]); return Promise.resolve({ id: 'segment-1' }); },
  };
  const dispatcher = S.createJournalWriteDispatcher({ client: workerClient });
  await dispatcher.dispatchEntry(S.buildJournalEntry(pjournalInput.journalInput({ timestamp: '2026-07-16T00:00:00.000Z' })));
  await dispatcher.dispatchSegment(S.buildJournalSegment({
    runId: 'run-1', sessionId: 'session-1', repoKey: '/repo', compactionId: 'compact-1', summary: 'summary',
  }));
  assert.deepEqual(calls.map(([kind]) => kind), ['entry', 'segment']);

  const inlineRows = [];
  const inline = S.createInlineJournalDispatcher({
    listMemories() { return inlineRows; },
    updateMemoryMetadata() {},
    insertMemory(memory) { inlineRows.push(memory); return { id: `row-${inlineRows.length}` }; },
  });
  await inline.dispatchEntry(S.buildJournalEntry(pjournalInput.journalInput({ timestamp: '2026-07-16T00:00:00.000Z' })));
  assert.equal(inlineRows.length, 1);
});

test('agent boot starts and shares the brain-owner worker before serving coding requests', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(S.__dirname, '..', 'agent.js'), 'utf8');
  const createAt = source.indexOf('const brainOwnerWorkerClient = createBrainOwnerWorkerClient');
  const startAt = source.indexOf('await brainOwnerWorkerClient.start()');
  const shareAt = source.indexOf('setSharedBrainOwnerClient(brainOwnerWorkerClient)');
  const serverAt = source.indexOf('httpServer = startServer()');
  assert.ok(createAt >= 0 && startAt > createAt, 'boot must construct and await the owner worker');
  assert.ok(shareAt > startAt, 'boot must share only a ready owner-worker client');
  assert.ok(serverAt > shareAt, 'HTTP/coding serving must start after the shared owner worker is ready');
});

test('brain-owner worker accepts and persists the coding journal operation', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createBrainOwnerWorkerClient } = require('../../../lib/brain-owner-worker-client');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-owner-'));
  const dbPath = path.join(tempDir, 'brain.db');
  const client = createBrainOwnerWorkerClient({ dbPath, logger: { log() {}, warn() {}, error() {} } });
  try {
    const dispatcher = S.createJournalWriteDispatcher({ client });
    const result = await dispatcher.dispatchEntry(S.buildJournalEntry(pjournalInput.journalInput({ timestamp: '2026-07-16T00:00:00.000Z' })));
    assert.ok(result?.id);
    const duplicate = await dispatcher.dispatchEntry(S.buildJournalEntry(pjournalInput.journalInput({ timestamp: '2026-07-16T00:00:01.000Z' })));
    assert.equal(duplicate, null);
  } finally {
    await client.close();
    const Database = require('better-sqlite3');
    const db = new Database(dbPath, { readonly: true });
    try {
      assert.equal(db.prepare("SELECT count(*) AS c FROM memories WHERE memory_type = 'coding_journal'").get().c, 1);
    } finally {
      db.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
});

test('stop-hook recovery can start an isolated writer child when CTM role is inherited', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-ctm-hook-'));
  const transcriptPath = path.join(tempDir, 'run.jsonl');
  fs.writeFileSync(transcriptPath, [
    { type: 'session_meta', sessionId: 'run-ctm-hook', chatSessionId: 'chat-ctm-hook', cwd: '/repo' },
    { type: 'user', message: { content: [{ type: 'text', text: 'Recover this stopped run' }] } },
  ].map((record) => JSON.stringify(record)).join('\n') + '\n');
  const previousCtmRole = process.env.CTM_PROCESS_ROLE;
  process.env.CTM_PROCESS_ROLE = 'ctm-server';
  try {
    const result = await S.recoverTerminalJournalFromTranscript({ transcriptPath }, {
      dbPath: path.join(tempDir, 'brain.db'),
      backstopDir: path.join(tempDir, 'retry'),
      logger: { log() {}, warn() {}, error() {} },
      allowedTranscriptRoots: [tempDir],
    });
    assert.equal(result.recovered, true);
    assert.equal(result.sourceId, 'coding-journal:chat-ctm-hook:run-ctm-hook');
  } finally {
    if (previousCtmRole == null) delete process.env.CTM_PROCESS_ROLE;
    else process.env.CTM_PROCESS_ROLE = previousCtmRole;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('one-shot journal writer child uses an allowlisted SQLite-only environment', () => {
  const {
    buildJournalWriterEnv,
  } = require('../../../lib/coding-journal-writer-child-client');
  const env = buildJournalWriterEnv('/tmp/fixture-journal/brain.db', {
    HOME: '/tmp/fixture-home',
    PATH: '/fixture/bin',
    CTM_PROCESS_ROLE: 'ctm-server',
    MEMDA_DB_BACKEND: 'shadow-pg',
    MEMDA_DB_PG_URL: 'postgresql://fixture.invalid/brain',
    FIXTURE_SECRET: 'must-not-cross-ipc-boundary',
  });
  assert.equal(env.HOME, '/tmp/fixture-home');
  assert.equal(env.PATH, '/fixture/bin');
  assert.equal(env.MEMDA_DATA_DIR, '/tmp/fixture-journal');
  assert.equal(env.MEMDA_DB_BACKEND, 'sqlite');
  assert.equal(env.MEMDA_DB_SHADOW_SAMPLE, '0');
  assert.equal(env.CTM_PROCESS_ROLE, undefined);
  assert.equal(env.MEMDA_DB_PG_URL, undefined);
  assert.equal(env.FIXTURE_SECRET, undefined);
});

test('one-shot journal writer child is killed on a bounded timeout', async () => {
  const { EventEmitter } = require('node:events');
  const {
    writeJournalEntryInChild,
  } = require('../../../lib/coding-journal-writer-child-client');
  const child = new EventEmitter();
  child.connected = true;
  child.send = () => {};
  let killedWith = null;
  child.kill = (signal) => {
    killedWith = signal;
    child.emit('exit', null, signal);
    // C7: the writer finalizes only on the returned child's own close, so this
    // stub emits both — a stub that stops at exit leaves the operation pending.
    child.emit('close', null, signal);
  };
  await assert.rejects(() => writeJournalEntryInChild({ source_id: 'fixture-entry' }, {
    dbPath: '/tmp/fixture-journal/brain.db',
    /* timing-keep: one-sided; the stub child never replies, so only the writer's own deadline can settle the call */
    timeoutMs: 10,
    forkImpl: () => child,
  }), /timed out/);
  assert.equal(killedWith, 'SIGKILL');
});

S.journalWriterTurnBarrier = () => new Promise(resolve => setImmediate(resolve));
S.journalWriterReply = { type: 'coding-journal-result', ok: true, result: { id: 'first' } };

test('one-shot journal writer stays pending through reply and exit; close preserves the first result', async () => {
  await pjournalInput.withControlledJournalWriter({}, async ({ child, pending, observed }) => {
    const unrelated = () => {};
    child.on('message', unrelated);
    const initialListeners = child.listenerCount('message');
    child.emit('message', { type: 'writer-progress' });
    child.emit('message', S.journalWriterReply);
    await S.journalWriterTurnBarrier();
    assert.equal(observed.settled, false, 'reply alone is not native closure');
    assert.equal(child.listenerCount('message'), initialListeners, 'ownership listeners remain until close');
    child.emit('message', { ...S.journalWriterReply, result: { id: 'duplicate' } });
    child.emit('message', { type: 'coding-journal-result', ok: false, error: 'late refusal' });
    child.emit('exit', 0, null);
    await S.journalWriterTurnBarrier();
    assert.equal(observed.settled, false, 'exit alone does not close stdio');
    child.emit('close', 0, null);
    assert.deepEqual(await pending, { id: 'first' });
    assert.deepEqual(child.listeners('message'), [unrelated], 'only this operation removes its own message listener');
    assert.equal(child.listenerCount('error'), 0);
    assert.equal(child.listenerCount('exit'), 1, 'the fixture observer is retained');
    assert.equal(child.listenerCount('close'), 1, 'the fixture observer is retained');
  });
});

test('one-shot journal writer preserves typed refusal and rejects unhealthy or unknown close', async () => {
  await pjournalInput.withControlledJournalWriter({}, async ({ child, pending, observed }) => {
    child.emit('message', { type: 'coding-journal-result', ok: false, error: 'schema refused', code: 'BRAIN_SCHEMA_GENERATION_MISMATCH' });
    await S.journalWriterTurnBarrier();
    assert.equal(observed.settled, false, 'typed refusal still owns the live child');
    child.emit('error', new Error('secondary transport failure'));
    child.emit('exit', 1, null);
    child.emit('close', 1, null);
    await assert.rejects(pending, { code: 'BRAIN_SCHEMA_GENERATION_MISMATCH', message: 'schema refused' });
  });
  for (const [code, signal] of [[3, null], [null, 'SIGKILL'], [null, null], [0, undefined], [0, '']]) {
    await pjournalInput.withControlledJournalWriter({}, async ({ child, pending }) => {
      child.emit('message', S.journalWriterReply);
      child.emit('exit', code, signal);
      child.emit('close', code, signal);
      await assert.rejects(pending, { code: 'MEMDA_JOURNAL_WRITER_EXIT' },
        'success requires exactly code0/signalnull, not a falsy unknown status');
    });
  }
  for (const [code, signal, suffix] of [[9, null, 'code 9'], [null, 'SIGKILL', 'signal SIGKILL']]) {
    await pjournalInput.withControlledJournalWriter({}, async ({ child, pending }) => {
      child.emit('exit', code, signal);
      child.emit('close', code, signal);
      await assert.rejects(pending, { message: 'One-shot journal writer exited before replying (' + suffix + ')' });
    });
  }
});

test('one-shot journal deadline requests termination but joins close and removes its timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const clockSet = global.setTimeout, clockClear = global.clearTimeout;
  const created = [], cleared = [];
  t.mock.method(global, 'setTimeout', (...args) => {
    const handle = clockSet(...args); created.push(handle); return handle;
  });
  t.mock.method(global, 'clearTimeout', handle => {
    cleared.push(handle); return clockClear(handle);
  });
  await pjournalInput.withControlledJournalWriter({}, async ({ child, kills, pending, observed }) => {
    t.mock.timers.tick(10000);
    await S.journalWriterTurnBarrier();
    assert.deepEqual(kills, ['SIGKILL']);
    assert.equal(observed.settled, false, 'deadline is not closure');
    child.emit('exit', null, 'SIGKILL');
    t.mock.timers.tick(10000);
    await S.journalWriterTurnBarrier();
    assert.equal(observed.settled, false);
    assert.deepEqual(kills, ['SIGKILL'], 'no second signal after observed exit');
    child.emit('close', null, 'SIGKILL');
    await assert.rejects(pending, { code: 'MEMDA_JOURNAL_WRITER_TIMEOUT' });
    t.mock.timers.tick(60000);
    assert.deepEqual(kills, ['SIGKILL'], 'closed ownership has no live deadline');
  });
  await pjournalInput.withControlledJournalWriter({}, async ({ child, kills, pending }) => {
    const ownedTimer = created.at(-1);
    assert.notEqual(ownedTimer, undefined);
    child.emit('message', S.journalWriterReply);
    t.mock.timers.tick(9999);
    assert.equal(cleared.filter(handle => handle === ownedTimer).length, 0);
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
    assert.equal(cleared.filter(handle => handle === ownedTimer).length, 1,
      'close clears this exact still-pending deadline, not another timer');
    assert.deepEqual(await pending, { id: 'first' });
    t.mock.timers.tick(1);
    assert.deepEqual(kills, []);
  });
});

test('one-shot journal transport failures and unsuccessful kill retain the first failure until close', async () => {
  for (const first of [new Error('fixture send failure'), undefined, null, false, 0]) {
    await pjournalInput.withControlledJournalWriter({ send() { throw first; } }, async ({ child, kills, pending, observed }) => {
      await S.journalWriterTurnBarrier();
      assert.equal(observed.settled, false, 'send failure must still join close');
      assert.deepEqual(kills, ['SIGKILL']);
      child.emit('message', S.journalWriterReply);
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
      await assert.rejects(pending, error => Object.is(error, first));
    });
  }
  for (const kind of ['ordinary', 'false', 'throw', 'reentrant']) {
    const first = new Error('first process failure: ' + kind);
    await pjournalInput.withControlledJournalWriter({
      kill(child) {
        if (kind === 'throw') throw new Error('secondary kill failure');
        if (kind === 'reentrant') child.emit('error', new Error('reentrant kill error'));
        return kind !== 'false' && kind !== 'reentrant';
      },
    }, async ({ child, kills, pending, observed }) => {
      child.emit('message', S.journalWriterReply);
      child.emit('error', first);
      await S.journalWriterTurnBarrier();
      assert.equal(observed.settled, false, 'process error/kill return is not closure');
      assert.deepEqual(kills, ['SIGKILL'], 'reentrant termination occurs exactly once');
      child.emit('exit', 1, null);
      child.emit('error', new Error('after-exit error'));
      assert.deepEqual(kills, ['SIGKILL']);
      child.emit('close', 1, null);
      await assert.rejects(pending, error => error === first);
    });
  }
  await pjournalInput.withControlledJournalWriter({ send: () => false }, async ({ child, kills, pending, observed }) => {
    child.emit('message', S.journalWriterReply);
    await S.journalWriterTurnBarrier();
    assert.equal(observed.settled, false);
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
    assert.deepEqual(await pending, { id: 'first' });
    assert.deepEqual(kills, [], 'backpressure is not a failure');
  });
});

test('one-shot journal validation and falsy synchronous fork refusal preserve their original values', async () => {
  const { writeJournalEntryInChild } = require('../../../lib/coding-journal-writer-child-client');
  let forks = 0;
  const forkImpl = () => { forks += 1; throw new Error('must not fork'); };
  await assert.rejects(writeJournalEntryInChild({}, { dbPath: '', forkImpl }), /bounded dbPath/);
  const circular = {}; circular.self = circular;
  await assert.rejects(writeJournalEntryInChild(circular, { dbPath: '/tmp/fixture/brain.db', forkImpl }), /JSON serializable/);
  assert.equal(forks, 0);
  for (const first of [new Error('fork refused'), undefined, null, false, 0]) {
    await assert.rejects(writeJournalEntryInChild({}, {
      dbPath: '/tmp/fixture/brain.db', forkImpl() { throw first; },
    }), error => Object.is(error, first));
  }
});

S.heldJournalHelperSource = [
  "'use strict';",
  'let started = false, held = false, release = false;',
  'function finish() { if (held && release && process.connected) process.disconnect(); }',
  "process.on('message', message => {",
  "  if (message?.type === 'release') { release = true; finish(); return; }",
  "  if (message?.type !== 'persist-coding-journal' || started) return;",
  '  started = true;',
  "  process.send({ type: 'coding-journal-result', ok: true, result: { id: 'held-native' } }, error => {",
  '    if (error) { process.exitCode = 1; process.disconnect(); return; }',
  "    process.send({ type: 'writer-held' }, error => {",
  '      if (error) { process.exitCode = 1; process.disconnect(); return; }',
  '      held = true; finish();',
  '    });',
  '  });',
  '});',
].join('\n');

test('one-shot journal API remains pending while its real helper is held and joins natural native close', async () => {
  await pjournalInput.withNativeJournalWriter(S.heldJournalHelperSource, async ({ pending, close, heldPromise, release }) => {
    let settled = false;
    pending.then(() => { settled = true; }, () => { settled = true; });
    const held = await heldPromise;
    assert.equal(held.reply?.ok, true);
    assert.equal(held.held.type, 'writer-held');
    await S.journalWriterTurnBarrier();
    assert.equal(settled, false, 'real helper reply while IPC is held is not completion');
    await release();
    assert.deepEqual(await pending, { id: 'held-native' });
    assert.deepEqual(await close(), { code: 0, signal: null });
  });
});

test('one-shot real schema refusal preserves native1/null and never creates its database', async () => {
  const fs = require('node:fs');
  await pjournalInput.withNativeJournalWriter(null, async ({ pending, close, dbPath }) => {
    await assert.rejects(pending, { code: 'BRAIN_SCHEMA_GENERATION_MISMATCH' });
    assert.deepEqual(await close(), { code: 1, signal: null });
    assert.throws(() => fs.lstatSync(dbPath), { code: 'ENOENT' });
  });
});

test('awaited stop-hook recovery writes sanitized retry markers for child timeout and crash', async () => {
  const { EventEmitter } = require('node:events');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-child-backstop-'));
  const transcriptPath = path.join(root, 'run.jsonl');
  const secret = 'fixture-stop-hook-aws-secret';
  const inlineCookie = 'fixture-stop-hook-inline-cookie';
  const inlineSetCookie = 'fixture-stop-hook-inline-set-cookie';
  const quotedCookie = 'fixture-stop-hook-quoted-cookie';
  const secondCookie = 'fixture-stop-hook-second-cookie';
  fs.writeFileSync(transcriptPath, [
    { type: 'session_meta', sessionId: 'child-run', chatSessionId: 'child-chat', cwd: '/repo' },
    { type: 'user', message: { content: [{ type: 'text', text: `Resume with AWS_SECRET_ACCESS_KEY=${secret} after curl -H 'Cookie: sid=${inlineCookie}' -H "Set-Cookie: sid=${inlineSetCookie}; HttpOnly" -H 'Cookie: sid="${quotedCookie}"; theme=${secondCookie}' failed` }] } },
  ].map((record) => JSON.stringify(record)).join('\n') + '\n');

  const makeChild = (mode) => {
    const child = new EventEmitter();
    child.connected = true;
    child.send = () => {
      // C7: exit alone is not a closure — the writer finalizes on the returned
      // child's own close, so a stub must emit both to be a real stand-in.
      if (mode === 'crash') {
        setImmediate(() => {
          child.emit('exit', 9, null);
          child.emit('close', 9, null);
        });
      }
    };
    child.kill = (signal) => {
      setImmediate(() => {
        child.emit('exit', null, signal);
        child.emit('close', null, signal);
      });
      return true;
    };
    return child;
  };

  try {
    for (const mode of ['timeout', 'crash']) {
      const markerDir = path.join(root, `markers-${mode}`);
      await assert.rejects(() => S.recoverTerminalJournalFromTranscript({ transcriptPath }, {
        dbPath: path.join(root, `${mode}.db`),
        /* timing-keep: one-sided; the stub child answers nothing, so only this deadline ends the timeout arm (the crash arm exits on its own) */
        timeoutMs: 10,
        forkImpl: () => makeChild(mode),
        backstopDir: markerDir,
        allowedTranscriptRoots: [root],
      }), mode === 'timeout' ? /timed out/ : /exited before replying/);
      const markers = fs.readdirSync(markerDir).filter((name) => name.endsWith('.json'));
      assert.equal(markers.length, 1, `${mode} must leave one retry marker`);
      const markerPath = path.join(markerDir, markers[0]);
      const markerText = fs.readFileSync(markerPath, 'utf8');
      assert.equal(fs.statSync(markerPath).mode & 0o777, 0o600);
      assert.doesNotMatch(markerText, new RegExp(secret));
      assert.doesNotMatch(markerText, new RegExp(inlineCookie));
      assert.doesNotMatch(markerText, new RegExp(inlineSetCookie));
      assert.doesNotMatch(markerText, new RegExp(quotedCookie));
      assert.doesNotMatch(markerText, new RegExp(secondCookie));
      assert.equal(JSON.parse(markerText).entry.memory_type, 'coding_journal');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildJournalSegment uses replay-safe per-compaction identity and retains evicted decisions', () => {
  const segment = S.buildJournalSegment({
    runId: 'run-1',
    sessionId: 'session-1',
    repoKey: '/repo',
    compactionId: 'compact-7',
    summary: 'Implemented the parser state machine.',
    decisionContent: ['Decision: retain strict token ordering because callers depend on it.'],
  });

  assert.equal(segment.source_id, 'coding-journal-segment:session-1:run-1:compact-7');
  assert.equal(segment.memory_type, 'coding_journal_segment');
  assert.match(segment.content, /parser state machine/);
  assert.match(segment.content, /strict token ordering/);
  const metadata = JSON.parse(segment.metadata);
  assert.deepEqual(metadata.decisionContent, ['Decision: retain strict token ordering because callers depend on it.']);
});

test('compaction keeps its transcript write and schedules one durable journal segment', async () => {
  const { CompactionService } = require('../../../coding/compaction-service');
  const { runCompactionTransaction } = require('../../../coding/compaction-transaction');
  const inserted = [];
  const transcriptParts = [];
  const brain = { insertMemory(memory) { inserted.push(memory); return { id: 'segment-1' }; } };
  const service = new CompactionService({ contextWindow: 1000, keepRecentUserTurns: 1 });
  const messages = [
    { role: 'user', content: 'Implement the parser.' },
    { role: 'assistant', content: 'Decision: retain strict ordering because callers rely on it.' },
    { role: 'user', content: 'Continue and verify.' },
    { role: 'assistant', content: 'I will run the focused test.' },
  ];

  const result = await runCompactionTransaction({
    messages,
    compactionService: service,
    sessionId: 'session-1',
    cwd: '/repo',
    reason: 'manual',
    transcript: {
      async getCompactionSourceToken() { return { version: 1, exists: false, device: null, inode: null, size: 0 }; },
      async captureCompactionSource({ snapshotLive }) { return { durableSourceToken: await this.getCompactionSourceToken(), snapshot: snapshotLive() }; },
      async commitCompactionCheckpoint(checkpoint) {
        if (!checkpoint.validateLive()) return { committed: false, code: 'COMPACTION_SOURCE_CHANGED' };
        transcriptParts.push(checkpoint.row);
        checkpoint.applyLive();
        return { committed: true };
      },
    },
    journal: {
      brain,
      dispatcher: S.createInlineJournalDispatcher(brain),
      runId: 'run-1',
      sessionId: 'chat-session-1',
      repoKey: '/repo',
    },
    prepareOptions: { tailTokenBudget: 1, keepRecentUserTurns: 1 },
  });
  assert.equal(result.compacted, true);
  assert.equal(transcriptParts.length, 1);
  assert.equal(inserted.length, 0, 'segment write must be deferred');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].memory_type, 'coding_journal_segment');
  assert.equal(inserted[0].source_id, 'coding-journal-segment:chat-session-1:run-1:' + result.metadata.compactionId);
  assert.equal(JSON.parse(inserted[0].metadata).internalSessionId, 'session-1');
  assert.match(inserted[0].content, /strict ordering/);
});

test('consecutive runs retain successful edit targets for an already-dirty file in results and journals', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const world = S.cloneWorld({ files: { 'tracked.txt': 'v0\n' } });
  const cwd = fs.realpathSync(world.dir);
  const previousEmbeddedBrain = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  const { runAgentLoop } = require('../../../coding-orchestrator');
  const makeProvider = (content) => {
    let calls = 0;
    return {
      type: 'fake',
      capabilities: { tools: true },
      async *chatStream() {
        calls += 1;
        if (calls === 1) {
          yield { type: 'tool_call', data: { id: `write-${content}`, name: 'write_file', input: { file_path: 'tracked.txt', content } } };
          yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
          return;
        }
        yield { type: 'text_delta', data: { text: 'Done.' } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
      },
    };
  };
  try {
    const brain = pjournalInput.harnessBrain();
    const common = {
      cwd,
      chatSessionId: 'dirty-chat',
      brain,
      journalDispatcher: S.createInlineJournalDispatcher(brain),
      model: 'fake-1',
      maxTurns: 2,
      persistTranscript: false,
      reviewThread: false,
      permissionTimeoutMs: 0,
      headlessPolicy: 'allow',
      snapshotService: { captureBefore: async () => null },
    };
    const first = await runAgentLoop('Write version one', { ...common, runId: 'dirty-run-1', provider: makeProvider('v1\n'), enableMcpTools: false, mcpClient: null });
    await new Promise((resolve) => setImmediate(resolve));
    const second = await runAgentLoop('Write version two', { ...common, runId: 'dirty-run-2', provider: makeProvider('v2\n'), enableMcpTools: false, mcpClient: null });
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(first.changedFiles, ['tracked.txt']);
    assert.deepEqual(second.changedFiles, ['tracked.txt'], 'successful edit target must survive the second dirty baseline');
    const secondJournal = brain.rows.find((row) => row.source_id === 'coding-journal:dirty-chat:dirty-run-2');
    assert.ok(secondJournal);
    assert.deepEqual(JSON.parse(secondJournal.metadata).changedFiles, ['tracked.txt']);
  } finally {
    if (previousEmbeddedBrain == null) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousEmbeddedBrain;
    world.cleanup();
  }
});

test('runAgentLoop durably flushes exactly one journal for successful and aborted terminal runs', async () => {
  const { runAgentLoop } = require('../../../coding-orchestrator');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-run-')));
  try {
    const doneBrain = pjournalInput.harnessBrain();
    const provider = {
      type: 'fake',
      async chat() {
        return {
          content: 'Done.', toolCalls: [], stopReason: 'end_turn',
          usage: { input: 7, output: 3 }, model: 'fake-1', provider: 'fake',
        };
      },
    };
    const done = await runAgentLoop('Inspect the parser', {
      enableMcpTools: false, mcpClient: null, cwd, chatSessionId: 'journal-session', runId: 'done-run', brain: doneBrain,
      journalDispatcher: S.createInlineJournalDispatcher(doneBrain),
      provider, model: 'fake-1', maxTurns: 2, persistTranscript: false,
      snapshotService: { captureBefore: async () => null },
    });
    assert.equal(done.success, true);
    assert.equal(doneBrain.rows.length, 1, 'terminal write must be durable before return');
    assert.equal(doneBrain.rows[0].source_id, 'coding-journal:journal-session:done-run');
    assert.equal(JSON.parse(doneBrain.rows[0].metadata).terminalStatus, 'done');

    const abortBrain = pjournalInput.harnessBrain();
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() => runAgentLoop('Continue the parser', {
      enableMcpTools: false, mcpClient: null, cwd, chatSessionId: 'journal-session', runId: 'abort-run', brain: abortBrain,
      journalDispatcher: S.createInlineJournalDispatcher(abortBrain),
      provider, model: 'fake-1', maxTurns: 2, persistTranscript: false,
      snapshotService: { captureBefore: async () => null }, signal: controller.signal,
    }), /Cancelled/);
    assert.equal(abortBrain.rows.length, 1, 'abort journal must be durable before rejection returns');
    assert.equal(JSON.parse(abortBrain.rows[0].metadata).terminalStatus, 'abort');

    const stoppedBrain = pjournalInput.harnessBrain();
    const stoppedProvider = {
      type: 'fake',
      async chat() {
        return {
          content: 'Still investigating.',
          toolCalls: [{ id: 'read-1', name: 'read_file', input: { path: 'missing.txt' } }],
          stopReason: 'tool_use', usage: { input: 5, output: 2 }, model: 'fake-1', provider: 'fake',
        };
      },
    };
    const stopped = await runAgentLoop('Investigate until the turn cap', {
      enableMcpTools: false, mcpClient: null, cwd, chatSessionId: 'journal-session', runId: 'stopped-run', brain: stoppedBrain,
      journalDispatcher: S.createInlineJournalDispatcher(stoppedBrain),
      provider: stoppedProvider, model: 'fake-1', maxTurns: 1, persistTranscript: false,
      snapshotService: { captureBefore: async () => null },
    });
    assert.equal(stopped.status, 'stopped_early');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stoppedBrain.rows.length, 1);
    assert.equal(JSON.parse(stoppedBrain.rows[0].metadata).terminalStatus, 'stopped_early');

    const errorBrain = pjournalInput.harnessBrain();
    let errorCalls = 0;
    const errorProvider = {
      type: 'fake',
      async chat() { errorCalls += 1; throw new Error('provider exploded'); },
    };
    const failed = await runAgentLoop('Trigger a provider failure', {
      enableMcpTools: false, mcpClient: null, cwd, chatSessionId: 'journal-session', runId: 'error-run', brain: errorBrain,
      journalDispatcher: S.createInlineJournalDispatcher(errorBrain),
      provider: errorProvider, model: 'fake-1', maxTurns: 1, persistTranscript: false,
      // This case owns terminal-journal durability, not retry/backoff behavior.
      // Exhaust both supported outer retry budgets before the first failure so
      // the typed provider error reaches the same terminal-journal path once.
      headless: true, stepRetryMax: 0, runRetryMax: 0,
      snapshotService: { captureBefore: async () => null },
    });
    assert.equal(failed.status, 'error');
    assert.equal(errorCalls, 1, 'the journal fixture must not spend retry budget');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(errorBrain.rows.length, 1);
    assert.equal(JSON.parse(errorBrain.rows[0].metadata).terminalStatus, 'error');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('real run transcript followed by the stop hook leaves exactly one journal source id', async () => {
  const previousEmbeddedBrain = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  const { runAgentLoop } = require('../../../coding-orchestrator');
  const { CodingTranscript } = require('../../../coding/transcript-writer');
  const { WorkspaceReplay } = require('../../../coding/workspace-replay');
  const { handleStop } = require('../../../hooks/session-memory');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-real-transcript-'));
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(tempDir, 'repo-')));
  const sessionsDir = path.join(tempDir, 'sessions');
  const brain = pjournalInput.harnessBrain();
  const dispatcher = S.createInlineJournalDispatcher(brain);
  const transcript = new CodingTranscript({
    sessionId: 'transcript-seed',
    replay: new WorkspaceReplay({ sessionsDir }),
    cwd,
    chatSessionId: 'chat-e2e',
  });
  const provider = {
    type: 'fake',
    async chat() {
      return {
        content: 'Done.', toolCalls: [], stopReason: 'end_turn',
        usage: { input: 4, output: 2 }, model: 'fake-1', provider: 'fake',
      };
    },
  };
  try {
    const result = await runAgentLoop('Inspect the persisted transcript', {
      enableMcpTools: false, mcpClient: null, cwd,
      chatSessionId: 'chat-e2e',
      runId: 'wrapper-run-e2e',
      brain,
      journalDispatcher: dispatcher,
      transcript,
      provider,
      model: 'fake-1',
      maxTurns: 2,
      snapshotService: { captureBefore: async () => null },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(brain.rows.length, 1);
    const transcriptPath = path.join(sessionsDir, `${result.sessionId}.jsonl`);
    assert.equal(fs.existsSync(transcriptPath), true);
    await handleStop({
      transcript_path: transcriptPath,
      session_id: result.sessionId,
      cwd,
    }, {
      harness: 'memda',
      journalDispatcher: dispatcher,
      backstopDir: path.join(tempDir, 'retry'),
      allowedTranscriptRoots: [sessionsDir],
    });
    assert.equal(brain.rows.length, 1, 'normal writer and stop-hook replay must share one idempotency key');
    assert.equal(brain.rows[0].source_id, 'coding-journal:chat-e2e:wrapper-run-e2e');
  } finally {
    if (previousEmbeddedBrain == null) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousEmbeddedBrain;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('stop-hook kill/restart backstop reconstructs one idempotent abort journal from JSONL', async () => {
  assert.equal(typeof S.recoverTerminalJournalFromTranscript, 'function');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { handleStop } = require('../../../hooks/session-memory');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-stop-hook-'));
  const transcriptPath = path.join(tempDir, 'killed-run.jsonl');
  const rows = [];
  const brain = {
    listMemories() { return rows; },
    updateMemoryMetadata() {},
    insertMemory(memory) {
      if (rows.some((row) => row.source_id === memory.source_id)) return null;
      rows.push({ id: `row-${rows.length + 1}`, ...memory });
      return { id: rows.at(-1).id };
    },
  };
  const dispatcher = S.createInlineJournalDispatcher(brain);
  const records = [
    { type: 'session_meta', sessionId: 'internal-run-7', chatSessionId: 'chat-session-9', cwd: '/repo', timestamp: '2026-07-16T01:00:00.000Z' },
    { type: 'user', sessionId: 'internal-run-7', message: { content: [{ type: 'text', text: 'Fix the killed parser run' }] }, timestamp: '2026-07-16T01:00:01.000Z' },
    { type: 'memda_part', sessionId: 'internal-run-7', partType: 'tool_call', data: { name: 'run_shell', input: { command: 'node --test parser.test.js' } }, timestamp: '2026-07-16T01:00:02.000Z' },
  ];
  fs.writeFileSync(transcriptPath, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  try {
    const hookData = { transcript_path: transcriptPath, session_id: 'internal-run-7', cwd: '/repo' };
    const first = await handleStop(hookData, {
      harness: 'memda', journalDispatcher: dispatcher,
      backstopDir: path.join(tempDir, 'retry'), allowedTranscriptRoots: [tempDir],
    });
    const replayAfterRestart = await handleStop(hookData, {
      harness: 'memda', journalDispatcher: dispatcher,
      backstopDir: path.join(tempDir, 'retry'), allowedTranscriptRoots: [tempDir],
    });
    // The per-N-messages ingest throttle (skip_interval) is gone with the transcript ingest; the Memda
    // stop hook now only recovers the journal, and the replay after a restart must be idempotent.
    assert.equal(first.action, 'journal_recovery');
    assert.equal(replayAfterRestart.action, 'journal_recovery');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].source_id, 'coding-journal:chat-session-9:internal-run-7');
    const metadata = JSON.parse(rows[0].metadata);
    assert.equal(metadata.terminalStatus, 'abort');
    assert.deepEqual(metadata.commands, ['node --test parser.test.js']);
    assert.equal(metadata.request, 'Fix the killed parser run');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('stop-hook reconstruction preserves an already-terminal JSONL outcome', () => {
  const base = [
    { type: 'session_meta', sessionId: 'run-1', chatSessionId: 'chat-1', cwd: '/repo' },
    { type: 'user', message: { content: [{ type: 'text', text: 'Finish the parser' }] } },
  ];
  assert.equal(S.reconstructJournalInputFromTranscript([
    ...base,
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Implemented and verified.' }] } },
  ]).terminalStatus, 'done');
  assert.equal(S.reconstructJournalInputFromTranscript([
    ...base,
    { type: 'memda_part', partType: 'runtime_event', data: { type: 'run.stopped_early', reason: 'deadline' } },
  ]).terminalStatus, 'stopped_early');
  assert.equal(S.reconstructJournalInputFromTranscript([
    ...base,
    { type: 'memda_part', partType: 'error', data: { message: 'provider failed' } },
  ]).terminalStatus, 'error');
});

test('stop-hook reconstruction uses the latest per-turn marker and excludes prior-turn evidence', () => {
  const input = S.reconstructJournalInputFromTranscript([
    { type: 'session_meta', sessionId: 'stable-transcript', chatSessionId: 'stable-chat', cwd: '/repo' },
    { type: 'memda_part', partType: 'coding_journal_run', data: { runId: 'turn-1', sessionId: 'stable-chat', request: 'First request' }, timestamp: '2026-07-16T01:00:00.000Z' },
    { type: 'memda_part', partType: 'tool_call', data: { name: 'run_shell', input: { command: 'node --test old.test.js' } }, timestamp: '2026-07-16T01:00:01.000Z' },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'First done' }] }, timestamp: '2026-07-16T01:00:02.000Z' },
    { type: 'memda_part', partType: 'coding_journal_run', data: { runId: 'turn-2', sessionId: 'stable-chat', request: 'Second request' }, timestamp: '2026-07-16T02:00:00.000Z' },
    { type: 'memda_part', partType: 'tool_call', data: { name: 'run_shell', input: { command: 'node --test new.test.js' } }, timestamp: '2026-07-16T02:00:01.000Z' },
  ]);

  assert.equal(input.runId, 'turn-2');
  assert.equal(input.sessionId, 'stable-chat');
  assert.equal(input.request, 'Second request');
  assert.deepEqual(input.commands, ['node --test new.test.js']);
  assert.equal(input.terminalStatus, 'abort');
});

test('transcript recovery reads a bounded head and tail for oversized JSONL', () => {
  assert.equal(typeof S.readRecoveryTranscriptRecords, 'function');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-bounded-read-'));
  const transcriptPath = path.join(tempDir, 'oversized.jsonl');
  const meta = JSON.stringify({ type: 'session_meta', sessionId: 'run-bounded', chatSessionId: 'chat-bounded' }) + '\n';
  const filler = JSON.stringify({ type: 'memda_part', partType: 'diagnostic', data: { message: 'x'.repeat(4096) } }) + '\n';
  const tail = JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'Recover the tail request' }] } }) + '\n';
  fs.writeFileSync(transcriptPath, meta + filler.repeat(600) + tail);
  try {
    const result = S.readRecoveryTranscriptRecords(transcriptPath, { allowedTranscriptRoots: [tempDir] });
    assert.ok(result.bytesRead <= 2 * 1024 * 1024);
    assert.equal(result.truncated, true);
    assert.ok(result.records.some((record) => record.type === 'session_meta'));
    assert.ok(result.records.some((record) => pjournalInput.transcriptTextForTest(record).includes('Recover the tail request')));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});