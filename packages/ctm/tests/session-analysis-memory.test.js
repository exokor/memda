'use strict';
// @test-inputs: ../server.js ../server/

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { familySpellings } = require('@memda/shared/brand-family');
// The layout table (tools/lib-repo-layout.js). This tree renames its project directories in the oss
// export -- `packages/ctm/` -> `packages/ctm/`, `packages/agent/` -> `packages/agent/` -- so a test
// that curries one takes the directory from the table instead of spelling it (repo-root-join-lint
// and layout-literal-lint both require it; readLogicalSource normalizes an absolute entry back to
// the repository-relative path the manifest index is keyed by).
const { projectDirs } = require('../../../tools/lib-repo-layout');
const CTM_DIR = projectDirs().ctm;
// The agent tree is resolved by PROBE (packages/shared/repo-root.js), never as
// `<projectDirs()['memda']>` joined onto a hand-counted `__dirname/../..`: the
// table returns `packages/agent` in the export, and the two levels above this file are already
// `packages/ctm/tests` -> `packages`, so the join produced `packages/packages/agent/brain/schema.js`
// -- a doubled segment that does not exist. The probe answers an absolute path that
// is right in both layouts.
const { resolveAgentDir } = require('@memda/shared/repo-root.js');
const AGENT_DIR = resolveAgentDir(__dirname);

const {
  analysisFingerprint,
  buildOutcomeAwareAnalysisInput,
  collectActiveSessionIds,
  createRecentlyIdleAnalysisScheduler,
  decideRecentlyIdleAnalysisAdmission,
  decodeCodingJournalOutcomeRows,
  loadCodingJournalOutcomes,
  loadCodingJournalOutcomesInBatches,
  quiesceRecentlyIdleAnalysisScheduler,
  registerRecentlyIdleAnalysisScheduler,
  selectRecentlyIdleSessions,
  stopRecentlyIdleAnalysisScheduler,
} = require('../lib/session-analysis-memory');

function createFakeSchedulerClock(startAt = 10_000) {
  let now = startAt;
  let nextId = 1;
  const timeouts = new Map();
  return {
    now: () => now,
    setNow(value) { now = value; },
    setTimeout(fn, delay) {
      const handle = { id: nextId++, unref() {} };
      timeouts.set(handle.id, { fn, delay, handle });
      return handle;
    },
    clearTimeout(handle) {
      timeouts.delete(handle?.id);
    },
    pending() {
      return [...timeouts.values()].map(({ delay }) => delay);
    },
    async fireNext() {
      const entry = timeouts.values().next().value;
      assert.ok(entry, 'expected a scheduled retry');
      timeouts.delete(entry.handle.id);
      entry.fn();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test('analysis admission reports every denial reason and admits a quiet host', () => {
  const base = {
    now: 10_000,
    quietWindowMs: 2_000,
    analysisRunning: false,
    restoreStorm: false,
    loadPressure: { pauseBatch: false, shedding: false, hostPressure: 0.2 },
    lastUserInteractiveInputAt: 0,
  };
  for (const [reason, overrides] of [
    ['analysis-running', { analysisRunning: true }],
    ['restore-storm', { restoreStorm: true }],
    ['batch-paused', { loadPressure: { pauseBatch: true, shedding: false, hostPressure: 0.2 } }],
    ['host-pressure', { loadPressure: { pauseBatch: false, shedding: true, hostPressure: 0.8 } }],
    ['host-pressure', { loadPressure: { pauseBatch: false, shedding: false, hostPressure: 0.7 } }],
    ['active-input', { lastUserInteractiveInputAt: 8_001 }],
  ]) {
    assert.deepEqual(decideRecentlyIdleAnalysisAdmission({ ...base, ...overrides }), {
      allowed: false,
      reason,
    });
  }
  assert.deepEqual(decideRecentlyIdleAnalysisAdmission(base), { allowed: true, reason: 'ready' });
});

test('analysis admission quiet-window boundary is exclusive at exactly two seconds', () => {
  const common = { now: 10_000, quietWindowMs: 2_000 };
  assert.deepEqual(decideRecentlyIdleAnalysisAdmission({
    ...common,
    lastUserInteractiveInputAt: 8_001,
  }), { allowed: false, reason: 'active-input' });
  assert.deepEqual(decideRecentlyIdleAnalysisAdmission({
    ...common,
    lastUserInteractiveInputAt: 8_000,
  }), { allowed: true, reason: 'ready' });
});

test('analysis fingerprint changes for every recall-relevant journal mutation', () => {
  const session = { modifiedAt: '2026-07-16T10:00:00.000Z' };
  const journal = {
    id: 'journal-1', source_id: 'source-1', timestamp: '2026-07-16T10:05:00.000Z',
    content: 'fixed parser race', metadata: JSON.stringify({ terminalStatus: 'done' }),
    status: 'active', archived_at: null, consolidated_at: null,
  };
  const original = analysisFingerprint(session, journal);
  assert.equal(analysisFingerprint(session, { ...journal }), original, 'unchanged journal is stable');
  for (const [label, patch] of [
    ['content', { content: 'parser race still blocked' }],
    ['metadata', { metadata: JSON.stringify({ terminalStatus: 'stopped_early' }) }],
    ['malformed metadata', { metadata: '{changed-but-malformed' }],
    ['status', { status: 'superseded' }],
    ['supersession', { metadata: JSON.stringify({ terminalStatus: 'done', superseded_by: 'journal-2' }) }],
    ['archive', { archived_at: '2026-07-16T11:00:00.000Z' }],
    ['consolidation', { consolidated_at: '2026-07-16T12:00:00.000Z' }],
  ]) {
    assert.notEqual(analysisFingerprint(session, { ...journal, ...patch }), original, label);
  }
  assert.notEqual(analysisFingerprint(session, null), original, 'row becoming ineligible invalidates analysis');
});

test('coding-session analysis input describes journal outcome instead of first-message intent alone', () => {
  const input = buildOutcomeAwareAnalysisInput({
    sessionId: 'session-1', project: '/repo', gitBranch: 'main',
    firstMessage: 'Implement the parser', modifiedAt: '2026-07-16T10:00:00Z', userMsgCount: 8,
  }, {
    source_id: 'coding-journal:session-1:run-1', timestamp: '2026-07-16T10:05:00Z',
    metadata: JSON.stringify({
      terminalStatus: 'stopped_early', request: 'Implement the parser',
      changedFiles: ['parser.js'], testEvidence: [{ pass: false, command: 'node --test parser.test.js' }],
      blockers: ['fixture still fails'], nextSteps: ['repair EOF handling'], commits: [],
    }),
  });
  assert.match(input, /Outcome: stopped_early/);
  assert.match(input, /Changed files: parser\.js/);
  assert.match(input, /fixture still fails/);
  assert.match(input, /repair EOF handling/);
  assert.match(input, /node --test parser\.test\.js/);
});

test('bounded outcome input preserves every field label and is byte-identical for normal values', () => {
  const session = {
    sessionId: 'session-bounded', project: '/repo', gitBranch: 'feature/bounds',
    firstMessage: 'Implement bounded prompts', modifiedAt: '2026-07-16T10:00:00Z', userMsgCount: 12,
  };
  const normalJournal = {
    metadata: {
      terminalStatus: 'done', request: 'Implement bounded prompts',
      changedFiles: ['lib/a.js'], testEvidence: [{ pass: true, command: 'node --test a.test.js' }],
      commits: ['abc123'], blockers: ['none'], nextSteps: ['ship'],
    },
  };
  const budgets = {
    outcome: 256, request: 1024, changedFiles: 512, testEvidence: 512,
    commits: 512, blockers: 512, nextSteps: 512,
  };
  assert.equal(
    buildOutcomeAwareAnalysisInput(session, normalJournal, { fieldBudgets: budgets }),
    buildOutcomeAwareAnalysisInput(session, normalJournal),
    'normal-sized prompt bytes must remain unchanged',
  );

  const hostile = '🧪'.repeat(100_000);
  const bounded = buildOutcomeAwareAnalysisInput(session, {
    metadata: {
      terminalStatus: hostile, request: hostile,
      changedFiles: [hostile], testEvidence: [hostile], commits: [hostile],
      blockers: [hostile], nextSteps: [hostile],
    },
  }, { fieldBudgets: budgets });
  for (const label of [
    'Branch:', 'First message:', 'Messages:', 'Modified:', 'Outcome:', 'Request:',
    'Changed files:', 'Tests:', 'Commits:', 'Blockers:', 'Next steps:',
  ]) {
    assert.match(bounded, new RegExp(`^${label}`, 'm'), `${label} remains present`);
  }
  assert.ok(Buffer.byteLength(bounded) < 6 * 1024, 'independent field bounds cap the whole prompt');
});

test('recently-idle selection is bounded and idempotent against the analysis fingerprint', () => {
  const now = Date.parse('2026-07-16T12:00:00Z');
  const sessions = [
    { sessionId: 'freshly-idle', modifiedAt: '2026-07-16T11:57:00Z', analysisFingerprint: 'v2' },
    { sessionId: 'still-active', modifiedAt: '2026-07-16T11:59:30Z', analysisFingerprint: 'v1' },
    { sessionId: 'already-analyzed', modifiedAt: '2026-07-16T11:55:00Z', analysisFingerprint: 'same' },
    { sessionId: 'too-old', modifiedAt: '2026-07-01T11:00:00Z', analysisFingerprint: 'old' },
  ];
  const selected = selectRecentlyIdleSessions(sessions, {
    now, idleAfterMs: 2 * 60_000, maxAgeMs: 7 * 24 * 60 * 60_000, limit: 10,
    analyzedFingerprints: new Map([['already-analyzed', 'same']]),
  });
  assert.deepEqual(selected.map((session) => session.sessionId), ['freshly-idle']);
});

test('recently-idle selection excludes provider-native live aliases independent of transcript age', () => {
  const now = Date.parse('2026-07-16T12:00:00Z');
  const activeSessionIds = collectActiveSessionIds([
    { id: 'ctm-live', agentSessionId: 'agent-live', ptyProcess: { pid: 42 }, status: 'idle' },
    { id: 'ctm-claude', _claudeSessionId: 'claude-agent-live', ptyProcess: { pid: 43 }, status: 'idle' },
    { id: 'ctm-codex', _providerResumeId: 'codex-thread-live', ptyProcess: { pid: 44 }, status: 'idle' },
    { id: 'ctm-parked', agentSessionId: 'agent-parked', ptyProcess: null, status: 'idle' },
  ]);
  const selected = selectRecentlyIdleSessions([
    { sessionId: 'agent-live', modifiedAt: '2026-07-16T11:00:00Z', analysisFingerprint: 'live-v1' },
    { sessionId: 'claude-agent-live', modifiedAt: '2026-07-16T11:00:00Z', analysisFingerprint: 'claude-v1' },
    { sessionId: 'codex-thread-live', modifiedAt: '2026-07-16T11:00:00Z', analysisFingerprint: 'codex-v1' },
    { sessionId: 'agent-parked', modifiedAt: '2026-07-16T11:00:00Z', analysisFingerprint: 'parked-v1' },
  ], {
    now,
    activeSessionIds,
    idleAfterMs: 2 * 60_000,
    analyzedFingerprints: new Map(),
  });
  assert.deepEqual(selected.map((session) => session.sessionId), ['agent-parked']);
});

test('boot registration starts idle analysis once and honors the disable gate', () => {
  let starts = 0;
  const scheduler = { start() { starts += 1; return { id: starts }; } };
  assert.equal(registerRecentlyIdleAnalysisScheduler(scheduler, { CTM_DISABLE_IDLE_SESSION_ANALYSIS: '1' }), null);
  const first = registerRecentlyIdleAnalysisScheduler(scheduler, {});
  const second = registerRecentlyIdleAnalysisScheduler(scheduler, {});
  assert.deepEqual(first, { id: 1 });
  assert.deepEqual(second, { id: 1 });
  assert.equal(starts, 1);
});

test('recently-idle scheduler auto-runs, skips load, and coalesces overlapping ticks', async () => {
  let underLoad = true;
  let runs = 0;
  let release;
  const scheduler = createRecentlyIdleAnalysisScheduler({
    isUnderLoad: () => underLoad,
    run: () => {
      runs += 1;
      return new Promise((resolve) => { release = resolve; });
    },
  });
  assert.deepEqual(await scheduler.tick(), { ran: false, reason: 'under_load' });
  underLoad = false;
  const first = scheduler.tick();
  assert.deepEqual(await scheduler.tick(), { ran: false, reason: 'already_running' });
  release();
  assert.deepEqual(await first, { ran: true });
  assert.equal(runs, 1);
});

test('recently-idle scheduler never runs while admission is denied', async () => {
  let runs = 0;
  let decision = { allowed: false, reason: 'restore-storm' };
  const scheduler = createRecentlyIdleAnalysisScheduler({
    getAdmission: () => decision,
    run: async () => { runs += 1; },
  });

  assert.deepEqual(await scheduler.tick(), { ran: false, reason: 'restore-storm' });
  assert.equal(runs, 0);
  decision = { allowed: true, reason: 'ready' };
  assert.deepEqual(await scheduler.tick(), { ran: true });
  assert.equal(runs, 1);
});

test('recently-idle scheduler fails closed for malformed admission decisions', async () => {
  for (const decision of [undefined, null, false, {}, { allowed: 0 }, { allowed: 'false' }]) {
    let runs = 0;
    const scheduler = createRecentlyIdleAnalysisScheduler({
      getAdmission: () => decision,
      run: async () => { runs += 1; },
    });

    assert.deepEqual(await scheduler.tick(), { ran: false, reason: 'invalid-admission' });
    assert.equal(runs, 0, `malformed decision ${JSON.stringify(decision)} must fail closed`);
  }
});

test('recently-idle scheduler never runs when admission throws or rejects', async () => {
  for (const getAdmission of [
    () => { throw new Error('admission threw'); },
    async () => { throw new Error('admission rejected'); },
  ]) {
    let runs = 0;
    const scheduler = createRecentlyIdleAnalysisScheduler({
      getAdmission,
      run: async () => { runs += 1; },
    });

    await assert.rejects(scheduler.tick(), /admission (?:threw|rejected)/);
    assert.equal(runs, 0);
  }
});

test('active-input denial schedules one bounded jittered retry and coalesces it', async () => {
  const clock = createFakeSchedulerClock();
  const lastInputAt = clock.now();
  let runs = 0;
  const scheduler = createRecentlyIdleAnalysisScheduler({
    getAdmission: () => decideRecentlyIdleAnalysisAdmission({
      now: clock.now(),
      lastUserInteractiveInputAt: lastInputAt,
      quietWindowMs: 2_000,
    }),
    run: async () => { runs += 1; },
    retryMinMs: 400,
    retryMaxMs: 800,
    random: () => 0.5,
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  });

  assert.deepEqual(await scheduler.tick(), { ran: false, reason: 'active-input' });
  assert.deepEqual(clock.pending(), [600]);
  assert.deepEqual(await scheduler.tick(), { ran: false, reason: 'active-input' });
  assert.deepEqual(clock.pending(), [600], 'intermittent typing must keep only one retry pending');

  clock.setNow(12_000);
  await clock.fireNext();
  assert.equal(runs, 1);
  assert.deepEqual(clock.pending(), []);
});

test('non-input admission denials wait for normal cadence without a retry', async () => {
  for (const reason of ['analysis-running', 'restore-storm', 'batch-paused', 'host-pressure']) {
    const clock = createFakeSchedulerClock();
    const scheduler = createRecentlyIdleAnalysisScheduler({
      getAdmission: () => ({ allowed: false, reason }),
      run: async () => assert.fail('denied scheduler must not run'),
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
    });

    assert.deepEqual(await scheduler.tick(), { ran: false, reason });
    assert.deepEqual(clock.pending(), [], `${reason} must not schedule an eager retry`);
  }
});

test('stopping the scheduler clears its active-input retry', async () => {
  const clock = createFakeSchedulerClock();
  const scheduler = createRecentlyIdleAnalysisScheduler({
    getAdmission: () => ({ allowed: false, reason: 'active-input' }),
    run: async () => assert.fail('denied scheduler must not run'),
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  });

  await scheduler.tick();
  assert.equal(clock.pending().length, 1);
  await scheduler.stop();
  assert.deepEqual(clock.pending(), []);
  assert.deepEqual(await scheduler.tick(), { ran: false, reason: 'stopped' });
});

test('zero-valued timeout handles still coalesce and clear active-input retries', async () => {
  let scheduled = 0;
  const cleared = [];
  const scheduler = createRecentlyIdleAnalysisScheduler({
    getAdmission: () => ({ allowed: false, reason: 'active-input' }),
    run: async () => assert.fail('denied scheduler must not run'),
    setTimeoutFn: () => { scheduled += 1; return 0; },
    clearTimeoutFn: (handle) => cleared.push(handle),
  });

  await scheduler.tick();
  await scheduler.tick();
  assert.equal(scheduled, 1, 'handle 0 must still identify the pending retry');
  await scheduler.stop();
  assert.deepEqual(cleared, [0]);
});

test('zero-valued interval handles still make start idempotent and are cleared on stop', async () => {
  let scheduled = 0;
  const cleared = [];
  const scheduler = createRecentlyIdleAnalysisScheduler({
    run: async () => {},
    setIntervalFn: () => { scheduled += 1; return 0; },
    clearIntervalFn: (handle) => cleared.push(handle),
  });

  assert.equal(scheduler.start(), 0);
  assert.equal(scheduler.start(), 0);
  assert.equal(scheduled, 1, 'handle 0 must still identify the active interval');
  await scheduler.stop();
  assert.deepEqual(cleared, [0]);
});

test('scheduler interval and retry errors are reported through onError', async () => {
  const reported = [];
  let intervalCallback;
  const scheduler = createRecentlyIdleAnalysisScheduler({
    getAdmission: () => ({ allowed: true, reason: 'ready' }),
    run: async () => { throw new Error('analysis exploded'); },
    onError: (error) => reported.push(error.message),
    setIntervalFn: (callback) => {
      intervalCallback = callback;
      return { unref() {} };
    },
  });
  scheduler.start();
  intervalCallback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(reported, ['analysis exploded']);
});

test('idle scheduler stop prevents new work and waits for its in-flight tick', async () => {
  let release;
  let runs = 0;
  const scheduler = createRecentlyIdleAnalysisScheduler({
    isUnderLoad: () => false,
    run: () => {
      runs += 1;
      return new Promise((resolve) => { release = resolve; });
    },
  });
  registerRecentlyIdleAnalysisScheduler(scheduler, {});
  const activeTick = scheduler.tick();
  await new Promise((resolve) => setImmediate(resolve));
  const stopping = stopRecentlyIdleAnalysisScheduler(scheduler);
  assert.deepEqual(await scheduler.tick(), { ran: false, reason: 'stopped' });
  let stopped = false;
  stopping.then(() => { stopped = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, false, 'stop must remain pending while a tick is active');
  release();
  assert.deepEqual(await activeTick, { ran: true });
  assert.equal(await stopping, true);
  assert.equal(runs, 1);
});

test('scheduler shutdown helper is bounded and production awaits it before worker teardown', async () => {
  let release;
  const scheduler = createRecentlyIdleAnalysisScheduler({
    run: () => new Promise((resolve) => { release = resolve; }),
  });
  registerRecentlyIdleAnalysisScheduler(scheduler, {});
  const activeTick = scheduler.tick();
  await new Promise((resolve) => setImmediate(resolve));
  const result = await quiesceRecentlyIdleAnalysisScheduler(scheduler, { timeoutMs: 5 });
  assert.deepEqual(result, { quiesced: false, timedOut: true });
  assert.deepEqual(await scheduler.tick(), { ran: false, reason: 'stopped' });
  release();
  await activeTick;

  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  // The restart path's analysis
  // quiescence moved out of apiRestartCtm() (now the thin HTTP wrapper) into restartCtmInProcess(),
  // the in-process primitive it calls. The region starts at that declaration so it still covers the
  // whole restart path; apiRestartCtm() follows it in the composed source.
  for (const [startMarker, endMarker] of [
    ['function shutdown(', '// --- Crash Handlers ---'],
    ['function restartCtmInProcess(', 'function apiRestartMemda('],
  ]) {
    const start = source.indexOf(startMarker);
    const block = source.slice(start, source.indexOf(endMarker, start));
    assert.match(block, /quiesceRecentlyIdleAnalysisScheduler/);
    // shutdown() and
    // apiRestartCtm() no longer call _closeDbWorkers( inline -- it moved inside the shared
    // _closeDbForProcessExit( door (server.js, defined ahead of both). The ordering property
    // this asserts (analysis quiescence before DB-owner close) is unchanged; only the name of
    // the call that now closes the DB-owner workers moved.
    assert.ok(block.indexOf('await idleAnalysisShutdown') < block.indexOf("_closeDbForProcessExit("),
      `${startMarker} must await analysis quiescence before closing DB workers`);
  }
  const fatalStart = source.indexOf('function _fatalShutdown(');
  const fatalBlock = source.slice(fatalStart, source.indexOf('// Circuit breaker', fatalStart));
  assert.match(fatalBlock, /quiesceRecentlyIdleAnalysisScheduler/);
  assert.ok(fatalBlock.indexOf('.then(') < fatalBlock.indexOf('dbModule.closeDb('),
    'fatal shutdown must await bounded analysis quiescence before closing the DB');
});

test('journal outcome loader chunks session ids beyond SQLite bind limits', () => {
  const sessionIds = Array.from({ length: 1200 }, (_, index) => `session-${index}`);
  const batchSizes = [];
  class FakeDatabase {
    pragma() {}
    close() {}
    prepare() {
      return {
        all(...params) {
          // The statement binds the family SOURCE list ahead of the session-id batch (the
          // batch is no longer the whole bind vector). The batch is the params this fake can
          // recognise — the session ids it was handed — and the cap is asserted on that count, which
          // is exactly what the test name claims: the loader chunks SESSION IDS into batches of at
          // most 250. The fixed-size source list adds a constant 3 binds per statement, far inside
          // the real ceiling.
          const ids = params.filter((value) => String(value).startsWith('session-'));
          batchSizes.push(ids.length);
          return ids.map((id, index) => ({
            id: `journal-${id}`, source_id: `source-${id}`, subject: id,
            metadata: '{}', content: id, timestamp: `2026-07-16T00:00:${String(index).padStart(2, '0')}Z`,
          }));
        },
      };
    }
  }
  const outcomes = loadCodingJournalOutcomes(sessionIds, {
    dbPath: __filename,
    Database: FakeDatabase,
  });
  assert.equal(outcomes.size, sessionIds.length);
  assert.ok(batchSizes.length > 1);
  assert.ok(Math.max(...batchSizes) <= 250, `largest batch was ${Math.max(...batchSizes)}`);
});

test('journal outcome loader repeats the partial index predicate on real SQLite', () => {
  const Database = require('better-sqlite3');
  const schemaSource = fs.readFileSync(
    path.join(__dirname, '..', '..', 'agent', 'brain', 'schema.js'), 'utf8');
  const marker = 'CREATE INDEX IF NOT EXISTS idx_memories_session_summary';
  const start = schemaSource.indexOf(marker);
  assert.ok(start > -1, 'schema.js must declare idx_memories_session_summary');
  const end = schemaSource.indexOf('`', start);
  assert.ok(end > start, 'index DDL must terminate at the closing backtick');
  const indexDdl = schemaSource.slice(start, end);

  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE memories (
        id INTEGER PRIMARY KEY,
        source_id TEXT,
        subject TEXT,
        metadata TEXT,
        content TEXT,
        timestamp TEXT,
        archived_at TEXT,
        consolidated_at TEXT,
        extraction_status TEXT,
        source TEXT,
        memory_type TEXT
      )
    `);
    db.exec(indexDdl);
    const insert = db.prepare(`
      INSERT INTO memories
        (source_id, subject, metadata, content, timestamp, archived_at,
         consolidated_at, extraction_status, source, memory_type)
      VALUES (?, ?, ?, ?, ?, NULL, NULL, 'extracted', 'memda-coding', 'coding_journal')
    `);
    insert.run('journal-a-old', 'subj-a', '{}', 'a old', '2026-07-01T00:00:00Z');
    insert.run('journal-a-new', 'subj-a', '{}', 'a new', '2026-07-02T00:00:00Z');
    insert.run('journal-b-old', 'subj-b', '{}', 'b old', '2026-07-01T00:00:00Z');
    insert.run('journal-b-new', 'subj-b', '{}', 'b new', '2026-07-02T00:00:00Z');
    insert.run('journal-a-tool', 'subj-a', '{"provenance":"tool"}', 'a tool',
      '2026-07-03T00:00:00Z');
    insert.run('journal-b-superseded', 'subj-b', '{"superseded_by":"journal-b-new"}',
      'b superseded', '2026-07-03T00:00:00Z');

    const outcomes = loadCodingJournalOutcomes(['subj-a', 'subj-b'], { db });

    assert.deepEqual([...outcomes.keys()].sort(), ['subj-a', 'subj-b']);
    assert.equal(outcomes.get('subj-a').source_id, 'journal-a-new');
    assert.equal(outcomes.get('subj-b').source_id, 'journal-b-new');
  } finally {
    db.close();
  }
});

// A mixed store carries the peer
// family's spelling of `memories.source` beside this build's own, and the journal-outcome query reads
// only its own — the peer's rows are present but invisible (a visibility symptom).
//
// The fixture builds the PRODUCTION PARTIAL index, read straight out of packages/agent/brain/schema.js. The
// failure mode IS the partial predicate: a fixture that builds the simplified
// `CREATE INDEX ... ON memories(subject)` form (as
// tests-integration/session-analysis-read-pool-integration.test.js:65 does) would happily pass the
// widened query and prove nothing, so partiality is pinned with a `WHERE` assertion.
//
// The reader is GATED: `tolerantSpellings` returns `[name]` until CTM_BRAND_WINDOW is set, which is
// what makes the conversion a no-op in tools. Both halves are asserted — closed, then open.
test('journal outcome loader reads the peer family spelling of memories.source when the window is open', () => {
  const Database = require('better-sqlite3');
  const schemaSource = fs.readFileSync(
    path.join(AGENT_DIR, 'brain', 'schema.js'), 'utf8');
  const marker = 'CREATE INDEX IF NOT EXISTS idx_memories_session_summary';
  const start = schemaSource.indexOf(marker);
  assert.ok(start > -1, 'schema.js must declare idx_memories_session_summary');
  const indexDdl = schemaSource.slice(start, schemaSource.indexOf('`', start));
  assert.match(indexDdl, /WHERE/,
    'the fixture must build the production PARTIAL index — a non-partial stand-in cannot fail');

  // The peer spelling is DERIVED from the family reader, never a second literal.
  const peerSource = familySpellings('memda-coding').find((spelling) => spelling !== 'memda-coding');
  assert.ok(peerSource, 'the brand table must expose a second family spelling for memda-coding');

  const db = new Database(':memory:');
  const priorWindow = process.env.CTM_BRAND_WINDOW;
  try {
    db.exec(`
      CREATE TABLE memories (
        id INTEGER PRIMARY KEY,
        source_id TEXT,
        subject TEXT,
        metadata TEXT,
        content TEXT,
        timestamp TEXT,
        archived_at TEXT,
        consolidated_at TEXT,
        extraction_status TEXT,
        source TEXT,
        memory_type TEXT
      )
    `);
    db.exec(indexDdl);
    const insert = db.prepare(`
      INSERT INTO memories
        (source_id, subject, metadata, content, timestamp, archived_at,
         consolidated_at, extraction_status, source, memory_type)
      VALUES (?, ?, '{}', ?, ?, NULL, NULL, 'extracted', ?, 'coding_journal')
    `);
    insert.run('journal-own', 'subj-own', 'own', '2026-07-02T00:00:00Z', 'memda-coding');
    insert.run('journal-peer', 'subj-peer', 'peer', '2026-07-02T00:00:00Z', peerSource);
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM memories WHERE source = ?').get(peerSource).n, 1,
      'the peer-spelled row must be IN the store — this test is about visibility, not insertion');

    // Window CLOSED: the reader stays on this build's own spelling (the no-op half).
    delete process.env.CTM_BRAND_WINDOW;
    const closed = loadCodingJournalOutcomes(['subj-own', 'subj-peer'], { db });
    assert.deepEqual([...closed.keys()].sort(), ['subj-own']);

    // Window OPEN: the peer-spelled row must be visible (the missing row).
    process.env.CTM_BRAND_WINDOW = '1';
    const open = loadCodingJournalOutcomes(['subj-own', 'subj-peer'], { db });
    assert.deepEqual([...open.keys()].sort(), ['subj-own', 'subj-peer'],
      'a mixed store must not hide the peer family spelling of memories.source');
    assert.equal(open.get('subj-peer').source_id, 'journal-peer');
  } finally {
    if (priorWindow === undefined) delete process.env.CTM_BRAND_WINDOW;
    else process.env.CTM_BRAND_WINDOW = priorWindow;
    db.close();
  }
});

test('journal outcome caller batches preserve outcomes beyond the 5000-id boundary', async () => {
  const sessionIds = Array.from({ length: 5001 }, (_, index) => `session-${index}`);
  const batchSizes = [];
  const outcomes = await loadCodingJournalOutcomesInBatches(sessionIds, {
    async loadBatch(ids) {
      batchSizes.push(ids.length);
      return new Map(ids.map((id) => [id, { id: `journal-${id}`, subject: id }]));
    },
  });

  assert.deepEqual(batchSizes, [5000, 1]);
  assert.equal(outcomes.size, 5001);
  assert.equal(outcomes.get('session-5000').id, 'journal-session-5000');
});

test('journal outcome read failures are observable and return an empty map', () => {
  const failures = [];
  const outcomes = decodeCodingJournalOutcomeRows({ ok: false, error: 'worker timed out' }, {
    onFailure: (error) => failures.push(error),
  });
  assert.equal(outcomes.size, 0);
  assert.deepEqual(failures, ['worker timed out']);
});

test('production scheduler admission uses the v2 kill switch and server-side accepted input', () => {
  // _recordAcceptedInteractiveInputForAnalysis (the `_lastUserInteractiveInputAt = now` writer)
  // lives in lib/terminal-input-prepared.js; read the module with its seam prefix stripped and
  // appended, so the source pin below still reads the real acceptance write.
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
    + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-input-prepared.js'), 'utf8')
      .replace(/\b_deps\./g, '')
      .replace(/\nmodule\.exports = [\s\S]*$/, '');
  const schedulerStart = server.indexOf('const _recentlyIdleAnalysisScheduler');
  const schedulerEnd = server.indexOf('// --- WebSocket Server', schedulerStart);
  const schedulerBlock = server.slice(schedulerStart, schedulerEnd);

  assert.match(server, /CTM_ANALYSIS_ADMISSION_V2/);
  assert.match(schedulerBlock, /decideRecentlyIdleAnalysisAdmission/);
  assert.match(schedulerBlock, /analysisRunning/);
  assert.match(schedulerBlock, /_inRestoreStorm\(\)/);
  assert.match(schedulerBlock, /_loadPressure\.getStatus\(\)/);
  assert.match(schedulerBlock, /_lastUserInteractiveInputAt/);
  assert.match(server, /_lastUserInteractiveInputAt\s*=\s*now/,
    'typing gate must use the timestamp written after server-side input acceptance');
});

test('production session analysis obtains journal outcomes through the declared read-pool operation', () => {
  const server = require('./helpers/source-slice').readLogicalSource(path.join(CTM_DIR, 'server.js'));
  const start = server.indexOf('async function runAnalysisBackground(');
  const end = server.indexOf('const _recentlyIdleAnalysisScheduler', start);
  const analysisBlock = server.slice(start, end);
  assert.match(analysisBlock, /await _loadCodingJournalOutcomesOffThread/);
  assert.doesNotMatch(analysisBlock, /loadCodingJournalOutcomes\(/);
  const loaderStart = server.indexOf('async function _loadCodingJournalOutcomesOffThread(');
  const loaderBlock = server.slice(loaderStart, server.indexOf('async function runAnalysisBackground(', loaderStart));
  assert.match(loaderBlock, /loadCodingJournalOutcomesInBatches/);

  const registry = require('../lib/read-pool-op-registry').READ_POOL_OPS;
  assert.equal(registry.loadCodingJournalOutcomes?.class, 'batch');
  const worker = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'workers', 'read-pool-worker.js')));
  assert.match(worker, /case 'loadCodingJournalOutcomes'/);
  assert.match(worker, /loadCodingJournalOutcomes\(requested/);
});
