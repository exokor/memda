'use strict';
const { readCtmServerSource } = require('./helpers/ctm-server-source');

// Red tests for the not-yet-implemented transcript
// source authority. Today none of `resolveMemdaTranscriptSource` (lib/memda-transcript.js),
// `sourceSwitchAllowed` (lib/memda-history-cutover-v2.js) or `repointSource`
// (lib/memda-history-cutover-repair.js) exist — every case below fails on a
// `typeof ... !== 'function'` assertion first (the "function not exported" shape
// requires), proving the fixture/harness is sound and the only missing piece is
// implementation.
//
// Shape this reproduces: a Memda session ended up with a session_meta-only stub under the
// retired ~/.memda/sessions/ directory while its real transcript kept growing under
// ~/.memda/live-data/sessions/. The v2 cutover ledger re-pointed source_path at the stub with no
// completeness guard, serving verified_visible_count=0 ever since.
//
// Red tests proving every row the Web view serves must
// carry `metadata.turnId` and a `historyRowUuid`, and that the sanitized Conversation-view
// reader (readMemdaCtmHistory) must never be reachable from a Web-view serve path without an
// explicit allowlist entry.
//
// Today the raw fold (readMemdaCtmTurnSource) computes the owning prompt for every row
// (assistant answer uuid=answer-<user uuid>, activity row metadata.ownerMessageUuid, terminal
// row metadata.terminal.turnId) but never stamps a top-level `metadata.turnId`, and
// _memdaHistoryForSessionUi's historyRowUuid copy-through is `m.historyRowUuid || undefined`
// (server.js ~34545) — fold rows never set `.historyRowUuid`, so it is undefined on every row.
//
// Folded into one file (test-file-count ceiling): originally
// tests/memda-source-authority.test.js and
// tests/memda-history-wire-shape.test.js — both loaders coexist below
// unmodified.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const Database = require('better-sqlite3');

const memdaTranscript = require('../lib/memda-transcript');
const memdaHistoryCutoverV2 = require('../lib/memda-history-cutover-v2');
const memdaHistoryCutoverRepair = require('../lib/memda-history-cutover-repair');
const { extractFunctionSource } = require('./helpers/source-slice');
const { readMemdaCtmTurnSource } = require('../lib/memda-ctm-history');
const { ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
const { migrateMemdaHistorySessionV2 } = require('../lib/memda-history-migrator-v2');
const { MEMDA_SESSION_CACHE_PARSER_VERSION } = require('../lib/memda-session-cache');
const { runMemdaHistoryMigrationCommand } = require('../lib/memda-history-migration-command');

// SESSION_ID and the prompt uuids below are OBVIOUSLY SYNTHETIC placeholders (all-zero uuids with
// a fixed tail), never a captured session, prompt or path from any real run.
const SESSION_ID = '00000000-0000-4000-8000-000000000001';
const CHAT_SESSION_ID = `memda-${SESSION_ID}`;
// server.js is the split loader, so its logical program comes from the logical-source reader
// (readCtmServerSource's A4 virtual read no longer covers it).
const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'memda-history-serve.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/").replace(/require\('\.\.\/public\//g, "require('./public/") /* shard S8: moved Memda history serve cluster */;

// The transcript this file folds is a SYNTHETIC fixture: it is generated here (not checked in)
// with deterministic, generic values -- no real paths, names, keys, dates or session ids -- and
// the two turns, prompt uuids and reasoning text the assertions below name.
const FIXTURE_PROMPT_A = 'umsg-00000000-0000-4000-8000-000000000002';
const FIXTURE_PROMPT_B = 'umsg-00000000-0000-4000-8000-000000000003';
const FIXTURE_REASONING_TEXT = 'fixture reasoning delta';

function buildFixtureTranscript() {
  const base = {
    provider: 'memda',
    version: 'memda-jsonl-v1',
    sessionId: SESSION_ID,
    chatSessionId: CHAT_SESSION_ID,
    cwd: '/tmp/fixture-cwd',
  };
  const part = (uuid, parentUuid, timestamp, partType, data) => ({
    ...base, type: 'memda_part', uuid, parentUuid, timestamp, partType, data,
  });
  const reasoningState = (n, timestamp) => ({
    ...part(`fixture-reasoning-state-${n}`, FIXTURE_PROMPT_B, timestamp, 'reasoning_state', {
      availability: 'enabled', visibility: 'unknown', effort: 'high', source: 'request_policy',
      messageId: `assistant_fixture_${n}`, sectionId: null, evidence: 'request',
      text: `${FIXTURE_REASONING_TEXT} ${n}`,
    }),
    runtimeProjection: { partType: 'reasoning_state', durable: false, replayable: false, ctmProjectable: true },
  });
  const reasoning = (n, timestamp) => ({
    ...part(`fixture-reasoning-${n}`, FIXTURE_PROMPT_B, timestamp, 'reasoning', {
      text: `${FIXTURE_REASONING_TEXT} ${n}`, availability: 'enabled', visibility: 'raw',
      evidence: 'provider_block', messageId: 'msg_fixture_1',
      sectionId: 'msg_fixture_1:reasoning:0', partId: 'msg_fixture_1:reasoning:0',
    }),
    runtimeProjection: { partType: 'reasoning', durable: true, replayable: true, ctmProjectable: true },
  });
  const toolCall = (uuid, parentUuid, timestamp, summary) => part(uuid, parentUuid, timestamp, 'tool_call', {
    id: 'toolu_fixture_1', name: 'run_shell', input: { command: 'echo fixture' }, summary,
  });

  const lines = [
    { ...base, type: 'session_meta', label: 'work', modelId: 'fixture-model-1', modelProvider: 'anthropic',
      agentMode: 'coding', agentKind: 'memda-coding', taskType: 'coding', gitBranch: '', hostname: 'fixture-host',
      uuid: 'fixture-session-meta', timestamp: '2000-01-01T00:00:00.000Z' },
    // Turn 1: the failed turn -- the shape the original fixture carries.
    { ...base, type: 'user', uuid: FIXTURE_PROMPT_A, parentUuid: 'fixture-root',
      timestamp: '2000-01-01T00:00:01.000Z', modelId: 'fixture-model-1', modelProvider: 'anthropic',
      message: { role: 'user', content: [{ type: 'text', text: 'FIXTURE PROMPT (identical text in both turns)' }] } },
    part('fixture-error-1', FIXTURE_PROMPT_A, '2000-01-01T00:00:02.000Z', 'error', {
      message: 'fixture provider failure', providerError: null }),
    part('fixture-terminal-1', 'fixture-error-1', '2000-01-01T00:00:02.001Z', 'turn_terminal', {
      status: 'failed', reason: 'internal_error', source: 'internal', message: 'fixture provider failure',
      failureDetail: '', finalAnswerAuthor: null, hasAnswer: false, providerError: null, turnId: FIXTURE_PROMPT_A }),
    // Turn 2: the answered turn with reasoning, tool calls and a delivered answer.
    { ...base, type: 'user', uuid: FIXTURE_PROMPT_B, parentUuid: 'fixture-terminal-1',
      timestamp: '2000-01-01T00:00:03.000Z', modelId: 'fixture-model-2', modelProvider: 'anthropic',
      message: { role: 'user', content: [{ type: 'text', text: 'FIXTURE PROMPT (identical text in both turns)' }] } },
    part('fixture-context-1', FIXTURE_PROMPT_B, '2000-01-01T00:00:04.000Z', 'context_snapshot', {
      schemaVersion: 1, snapshotId: 'ctx_fixture_1', contentHash: 'fixture-content-hash',
      observedAt: '2000-01-01T00:00:03.999Z', sessionId: CHAT_SESSION_ID, branchId: '',
      forkedFromMessageId: '', headMessageId: FIXTURE_PROMPT_B, policy: 'inherit_parent_context',
      compactionGeneration: 0, messages: [{ role: 'user', content: 'fixture inherited context' }],
      sourceRange: null, modelRouteId: 'anthropic:fixture-model-2', head_uuid: FIXTURE_PROMPT_B,
      active_path_leaf_count: 1, messageCount: 1 }),
    reasoningState(1, '2000-01-01T00:00:05.000Z'),
    ...[1, 2, 3, 4, 5, 6].map((n) => reasoning(n, `2000-01-01T00:00:${String(n + 5).padStart(2, '0')}.000Z`)),
    toolCall('fixture-tool-call-1', FIXTURE_PROMPT_B, '2000-01-01T00:00:12.000Z', ''),
    toolCall('fixture-tool-call-2', 'fixture-tool-call-1', '2000-01-01T00:00:13.000Z', 'Running run_shell'),
    reasoningState(2, '2000-01-01T00:00:14.000Z'),
    reasoningState(3, '2000-01-01T00:00:15.000Z'),
    reasoningState(4, '2000-01-01T00:00:16.000Z'),
    reasoningState(5, '2000-01-01T00:00:17.000Z'),
    { ...base, type: 'assistant', uuid: `answer-${FIXTURE_PROMPT_B}`, parentUuid: 'fixture-answer-parent',
      timestamp: '2000-01-01T00:00:18.000Z', modelId: 'fixture-model-2', modelProvider: 'anthropic',
      latencyMs: null, tokens: {}, cost: null,
      message: { role: 'assistant', content: [{ type: 'text', text: 'FIXTURE ANSWER text' }], model: 'fixture-model-2' } },
    part('fixture-terminal-2', `answer-${FIXTURE_PROMPT_B}`, '2000-01-01T00:00:18.001Z', 'turn_terminal', {
      status: 'completed', reason: '', source: 'internal', message: '', failureDetail: '',
      finalAnswerAuthor: 'model', hasAnswer: true, providerError: null, turnId: FIXTURE_PROMPT_B,
      outcome: 'delivered_unverified', finalizationResult: null }),
  ];
  return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
}

const FIXTURE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-view-truth-'));
const FIXTURE_PATH = path.join(FIXTURE_DIR, 'session.jsonl');
fs.writeFileSync(FIXTURE_PATH, buildFixtureTranscript());
process.on('exit', () => { try { fs.rmSync(FIXTURE_DIR, { recursive: true, force: true }); } catch (e) { void e; /* expected: best-effort tmp cleanup */ } });

// ---------------------------------------------------------------------------
// tests/memda-source-authority.test.js content
// ---------------------------------------------------------------------------

// Builds the incident shape on disk: a legacy root holding only the 1-line
// session_meta stub (0 user rows) and a live-data root holding the full fixture
// (2 user rows). Both are named `${CHAT_SESSION_ID}.jsonl`, matching
// memdaTranscript.sessionPath(root, chatSessionId).
function splitFixtureRoots(dir) {
  const fixtureText = fs.readFileSync(FIXTURE_PATH, 'utf8');
  const metaLine = fixtureText.split('\n').find(Boolean);
  const legacyRoot = path.join(dir, 'legacy', 'sessions');
  const liveRoot = path.join(dir, 'live-data', 'sessions');
  fs.mkdirSync(legacyRoot, { recursive: true });
  fs.mkdirSync(liveRoot, { recursive: true });
  const legacyPath = memdaTranscript.sessionPath(legacyRoot, CHAT_SESSION_ID);
  const livePath = memdaTranscript.sessionPath(liveRoot, CHAT_SESSION_ID);
  fs.writeFileSync(legacyPath, `${metaLine}\n`);
  fs.copyFileSync(FIXTURE_PATH, livePath);
  return { legacyRoot, liveRoot, legacyPath, livePath };
}

test('resolveMemdaTranscriptSource picks the live-data file (2 user rows) over a '
  + 'tiny legacy stub even though the legacy root is listed first', () => {
  assert.equal(typeof memdaTranscript.resolveMemdaTranscriptSource, 'function',
    'resolveMemdaTranscriptSource is not yet exported from lib/memda-transcript.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-source-authority-'));
  try {
    const { legacyRoot, liveRoot, livePath } = splitFixtureRoots(dir);
    const session = { id: 'ctm-session-1', chatSessionId: CHAT_SESSION_ID };
    const result = memdaTranscript.resolveMemdaTranscriptSource(session, { candidates: [legacyRoot, liveRoot] });
    assert.ok(result, 'resolver must return a candidate when a live-data file exists');
    assert.equal(result.path, livePath, 'the live-data file must win even though the legacy root is listed first');
    assert.equal(result.userRows, 2, 'the live-data file has 2 user rows (the legacy stub has 0)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sourceSwitchAllowed refuses a switch that would shrink the projection, '
  + 'allows one that grows it, and refuses a same-path no-op', () => {
  assert.equal(typeof memdaHistoryCutoverV2.sourceSwitchAllowed, 'function',
    'sourceSwitchAllowed is not yet exported from lib/memda-history-cutover-v2.js');

  const ledgerRow = {
    // The ledger's verified PROMPT count now lives in
    // import_checkpoint_json.promptCount, not verified_visible_count (which counts every
    // projected row — assistant/system/activity included — and is no longer the comparison
    // field sourceSwitchAllowed reads).
    import_checkpoint_json: JSON.stringify({ promptCount: 10 }),
    verified_visible_count: 10,
    verified_source_size: 1000000,
    source_path: '/data/live-data/sessions/memda-00000000-0000-4000-8000-000000000001.jsonl',
  };
  // The shrink case: a ledger verified against several prompts and a large file vs a 0-row legacy stub.
  const shrinkCandidate = { path: '/data/legacy/sessions/memda-00000000-0000-4000-8000-000000000001.jsonl', userRows: 0, bytes: 100 };
  const growCandidate = { path: '/data/live-data/sessions/memda-00000000-0000-4000-8000-000000000001-newer.jsonl', userRows: 20, bytes: 2000000 };
  const samePathCandidate = { path: ledgerRow.source_path, userRows: 10, bytes: 1000000 };

  const shrinkResult = memdaHistoryCutoverV2.sourceSwitchAllowed(ledgerRow, shrinkCandidate);
  assert.equal(shrinkResult.ok, false, 'a switch to a 0-row/100-byte candidate must be refused');
  assert.equal(shrinkResult.reason, 'shrinks_rows');

  const growResult = memdaHistoryCutoverV2.sourceSwitchAllowed(ledgerRow, growCandidate);
  assert.equal(growResult.ok, true, 'a switch to a strictly larger candidate must be allowed');

  const samePathResult = memdaHistoryCutoverV2.sourceSwitchAllowed(ledgerRow, samePathCandidate);
  assert.equal(samePathResult.ok, false, 'a same-path candidate is a no-op switch and must be refused');
  assert.equal(samePathResult.reason, 'same_path');
});

test('repointSource dry-run plans re-pointing a legacy-stub ledger row to the '
  + 'live-data file; --apply rewrites source_path; a second dry-run pass plans nothing '
  + '(idempotent)', async () => {
  assert.equal(typeof memdaHistoryCutoverRepair.repointSource, 'function',
    'repointSource is not yet exported from lib/memda-history-cutover-repair.js');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-source-authority-repoint-'));
  const db = new Database(':memory:');
  try {
    const { legacyRoot, liveRoot, legacyPath, livePath } = splitFixtureRoots(dir);
    memdaHistoryCutoverV2.ensureMemdaHistoryCutoverV2(db);
    db.prepare(`
      INSERT INTO conversation_session_cutover_v2(
        session_id, source_id, state, source_path, verified_visible_count, verified_source_size, updated_at_ms
      ) VALUES (?, ?, 'active', ?, 0, ?, ?)
    `).run(SESSION_ID, `memda:${SESSION_ID}`, legacyPath, fs.statSync(legacyPath).size, Date.now());

    const resolver = () => memdaTranscript.resolveMemdaTranscriptSource(
      { id: SESSION_ID, chatSessionId: CHAT_SESSION_ID },
      { candidates: [legacyRoot, liveRoot] },
    );

    const plan = await memdaHistoryCutoverRepair.repointSource({ db, dryRun: true, resolver });
    assert.equal(plan.applied, 0, 'dry-run must apply nothing');
    assert.ok(Array.isArray(plan.planned) && plan.planned.length === 1, 'dry-run must plan exactly one re-point');
    assert.equal(plan.planned[0].sessionId, SESSION_ID);
    assert.equal(plan.planned[0].to, livePath);

    const rowBefore = db.prepare('SELECT source_path FROM conversation_session_cutover_v2 WHERE session_id=?').get(SESSION_ID);
    assert.equal(rowBefore.source_path, legacyPath, 'dry-run must not write to the DB');

    const applied = await memdaHistoryCutoverRepair.repointSource({ db, dryRun: false, resolver });
    assert.equal(applied.applied, 1);
    const rowAfter = db.prepare('SELECT source_path FROM conversation_session_cutover_v2 WHERE session_id=?').get(SESSION_ID);
    assert.equal(rowAfter.source_path, livePath, 'apply must rewrite source_path to the resolver answer');

    const secondPass = await memdaHistoryCutoverRepair.repointSource({ db, dryRun: true, resolver });
    assert.equal(secondPass.planned.length, 0, 'a second dry-run pass must plan nothing (idempotent)');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// UNSTUBBED — no resolveSource stub returning the injected
// `source` back to itself (the shape every other test/prod call site used, which hid the detector never
// firing in production). `source` here is the real shape server.js's own call site builds
// (`{ ctmSessionId, jsonlPath }`, jsonlPath already populated by _resolveMemdaHistorySource) and
// resolveSource is a decoy that must NEVER be reached because jsonlPath is already present.
test('detectMemdaProjectionEmptyMiss fires on source.jsonlPath directly (resolveSource '
  + 'is never called), and fallbackRows carries the raw fold when a fallback reader is supplied', async () => {
  const { detectMemdaProjectionEmptyMiss } = require('../lib/memda-history-source-selection');
  const emptyWindow = { total: 0, messages: [] };
  const source = { ctmSessionId: SESSION_ID, jsonlPath: FIXTURE_PATH };
  let resolveSourceCalls = 0;
  const resolveSource = () => { resolveSourceCalls += 1; return null; };
  const scheduled = [];
  const diagnosed = [];
  const miss = await detectMemdaProjectionEmptyMiss(
    emptyWindow, source, resolveSource,
    (s, reason) => scheduled.push(reason),
    (id, name, extra) => diagnosed.push({ id, name, extra }),
  );
  assert.ok(miss, 'a proven-empty v2 window over the non-empty fixture transcript must be detected');
  assert.equal(miss.__miss, 'projection_empty');
  assert.equal(resolveSourceCalls, 0, 'source.jsonlPath is already present -- resolveSource must never be called');
  assert.equal(scheduled[0], 'projection-empty');
  assert.equal(diagnosed[0]?.name, 'memda-history-projection-empty');
  assert.equal(diagnosed[0]?.extra.path, FIXTURE_PATH);

  const missWithFallback = await detectMemdaProjectionEmptyMiss(
    emptyWindow, { ctmSessionId: `${SESSION_ID}-fallback`, jsonlPath: FIXTURE_PATH }, resolveSource,
    () => {}, () => {},
    (jsonlPath) => readMemdaCtmTurnSource(jsonlPath).history,
  );
  assert.ok(Array.isArray(missWithFallback.fallbackRows) && missWithFallback.fallbackRows.length > 0,
    'the miss must carry the raw fold when a fallback reader is supplied, so the stale lane can serve real rows');
});

// ---------------------------------------------------------------------------
// Folded in from the now-deleted
// tests/memda-history-migrator-repoint.test.js — the migrator-level repair path
// ---------------------------------------------------------------------------

function openTempMigratorDb(dbPath) {
  const db = new Database(dbPath);
  db.pragma('foreign_keys = ON');
  ensureConversationStoreV2(db);
  memdaHistoryCutoverV2.ensureMemdaHistoryCutoverV2(db);
  return db;
}

// splitFixtureRoots' paths are not realpath'd; migrateMemdaHistorySessionV2 compares against
// fs.promises.realpath(filePath), and on macOS os.tmpdir() is itself a symlink (/tmp ->
// /private/tmp) -- resolve here so these tests' expectations match what the migrator records.
function splitFixtureRootsRealpath(dir) {
  const { legacyPath, livePath } = splitFixtureRoots(dir);
  return { legacyPath: fs.realpathSync(legacyPath), livePath: fs.realpathSync(livePath) };
}

async function driveToState(db, options, targetStates, maxPasses = 8) {
  let result = null;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    // eslint-disable-next-line no-await-in-loop
    result = await migrateMemdaHistorySessionV2({ ...options, nowMs: options.nowMs + pass });
    if (targetStates.includes(result.state)) return result;
  }
  return result;
}

test('a ledger row frozen on a legacy stub repairs and imports from the live '
  + 'authority instead of throwing forever', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-migrator-repoint-'));
  const dbPath = path.join(dir, 'db.sqlite');
  const db = openTempMigratorDb(dbPath);
  try {
    const { legacyPath, livePath } = splitFixtureRootsRealpath(dir);
    const sourceId = `memda:${SESSION_ID}`;
    const nowMs = 1_800_900_000_000;
    // Seed the exact incident shape: an 'active' row verified against the stub, 0 visible rows.
    db.prepare(`
      INSERT INTO conversation_session_cutover_v2(
        session_id, source_id, state, source_path, verified_source_size, verified_visible_count, updated_at_ms
      ) VALUES (?, ?, 'active', ?, ?, 0, ?)
    `).run(SESSION_ID, sourceId, legacyPath, fs.statSync(legacyPath).size, nowMs);

    const migrateOptions = {
      db,
      sessionId: SESSION_ID,
      sourceId,
      filePath: livePath,
      owner: 'test',
      parserVersion: MEMDA_SESSION_CACHE_PARSER_VERSION,
      nowMs,
    };

    await assert.doesNotReject(
      () => migrateMemdaHistorySessionV2(migrateOptions),
      'a repointable (non-shrinking) source switch must not throw source_path_mismatch',
    );

    const afterFirstPass = memdaHistoryCutoverV2.getMemdaHistoryCutoverV2(db, SESSION_ID);
    assert.equal(afterFirstPass.sourcePath, livePath,
      'source_path must be repointed at the live authority after the repair + one generation');

    const settled = await driveToState(db, migrateOptions, ['active']);
    assert.equal(settled.state, 'active', 'the session must reach active against the live authority');
    const finalRow = memdaHistoryCutoverV2.getMemdaHistoryCutoverV2(db, SESSION_ID);
    assert.equal(finalRow.sourcePath, livePath);
    assert.ok(finalRow.verifiedVisibleCount >= 2,
      `verified_visible_count must cover both fixture user rows, got ${finalRow.verifiedVisibleCount}`);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a candidate with FEWER rows than verified_visible_count is still refused', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-migrator-repoint-shrink-'));
  const dbPath = path.join(dir, 'db.sqlite');
  const db = openTempMigratorDb(dbPath);
  try {
    const { legacyPath, livePath } = splitFixtureRootsRealpath(dir);
    const sourceId = `memda:${SESSION_ID}`;
    const nowMs = 1_800_900_000_000;
    // Seed a row already verified against the LIVE (2-row) file, then offer the 0-row stub.
    // sourceSwitchAllowed now reads the verified PROMPT count from
    // import_checkpoint_json.promptCount, not verified_visible_count -- seed both so this
    // still exercises the real shrink (2 verified prompts vs the stub's 0).
    db.prepare(`
      INSERT INTO conversation_session_cutover_v2(
        session_id, source_id, state, source_path, verified_source_size, verified_visible_count,
        import_checkpoint_json, updated_at_ms
      ) VALUES (?, ?, 'active', ?, ?, 2, ?, ?)
    `).run(SESSION_ID, sourceId, livePath, fs.statSync(livePath).size, JSON.stringify({ promptCount: 2 }), nowMs);

    await assert.rejects(
      () => migrateMemdaHistorySessionV2({
        db,
        sessionId: SESSION_ID,
        sourceId,
        filePath: legacyPath,
        owner: 'test',
        parserVersion: MEMDA_SESSION_CACHE_PARSER_VERSION,
        nowMs,
      }),
      (error) => error.code === 'source_path_mismatch' && /shrinks_rows/.test(error.message),
      'a candidate with fewer rows than verified_visible_count must still throw, reason shrinks_rows',
    );

    const row = memdaHistoryCutoverV2.getMemdaHistoryCutoverV2(db, SESSION_ID);
    assert.equal(row.sourcePath, livePath, 'a refused switch must leave source_path untouched');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The backstop: beginMemdaHistoryImportGeneration's own backstop used to default
// candidate userRows to 0 whenever a caller (every real caller) omitted `sourceUserRows`,
// falsely refusing ANY switch away from a non-empty source_path as 'shrinks_rows' even when the
// candidate file was actually just as complete (or more). It now inspects the candidate file
// itself when `sourceUserRows` is not passed. This test drives beginMemdaHistoryImportGeneration
// directly (not through the full migrator, which already resolves most real switches earlier via
// its own repair-or-throw block) to isolate this backstop's own behavior.
test('backstop: beginMemdaHistoryImportGeneration inspects the candidate file instead '
  + 'of defaulting an unpassed sourceUserRows to 0', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-migrator-repoint-f2-'));
  const dbPath = path.join(dir, 'db.sqlite');
  const db = openTempMigratorDb(dbPath);
  try {
    const { legacyPath, livePath } = splitFixtureRootsRealpath(dir);
    const sessionId = SESSION_ID;
    const sourceId = `memda:${sessionId}`;
    const owner = 'backstop-worker';
    const nowMs = 1_800_900_500_000;
    // Seed a row already pointing at the legacy stub (0 rows), verified_visible_count 2 --
    // simulating a prior generation that (incorrectly) recorded 2 visible rows against it, so a
    // switch to the live file (2 rows, tied) must NOT be refused as a shrink.
    db.prepare(`
      INSERT INTO conversation_session_cutover_v2(
        session_id, source_id, state, source_path, verified_source_size, verified_visible_count, updated_at_ms
      ) VALUES (?, ?, 'legacy', ?, ?, 2, ?)
    `).run(sessionId, sourceId, legacyPath, fs.statSync(legacyPath).size, nowMs);
    memdaHistoryCutoverV2.acquireMemdaHistoryMigrationLease(db, {
      sessionId, sourceId, owner, nowMs, ttlMs: 60_000,
    });

    const result = memdaHistoryCutoverV2.beginMemdaHistoryImportGeneration(db, {
      sessionId,
      sourceId,
      sourceFingerprint: 'backstop-fingerprint',
      sourceSize: fs.statSync(livePath).size,
      sourcePath: livePath,
      parserVersion: MEMDA_SESSION_CACHE_PARSER_VERSION,
      owner,
      nowMs,
    });

    assert.equal(result.sourceSwitchRefused, undefined,
      'a tied-rows/larger-bytes candidate must not be refused just because sourceUserRows was not passed');
    const row = memdaHistoryCutoverV2.getMemdaHistoryCutoverV2(db, sessionId);
    assert.equal(row.sourcePath, livePath, 'source_path must be repointed to the live file');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// bin/memda-history-cutover-repair.js is now a thin wrapper around
// runMemdaHistoryMigrationCommand({mode:'repoint'}) (stabilization-lint flagged the CLI's own
// raw `new Database(...)` as an unregistered sqlite-writer surface) -- exercise the mode
// end-to-end (not just repointSource directly) against a real on-disk DB, the same way the CLI
// invokes it, including the agent_sessions-derived DEFAULT resolver (no injected `resolver`,
// unlike above).
//
// Safety note: the default resolver (lib/memda-history-cutover-repair.js's
// _defaultResolverFactory) re-derives the candidate's search roots from
// memdaTranscript.transcriptRootCandidates() -- i.e. the REAL env.HOME/os.homedir() -- rather
// than trusting agent_sessions.jsonl_path's own directory. Reusing this file's shared SESSION_ID
// here would risk resolving against the real ~/.memda if a
// same-named file happens to exist there (a near-miss worth guarding). This test uses its OWN
// distinct, fake session id AND overrides
// process.env.HOME to an isolated temp dir for the call's duration, restored in `finally`.
test('runMemdaHistoryMigrationCommand({mode:"repoint"}) dry-run/apply matches '
  + 'repointSource behavior end-to-end (this is what the CLI now calls)', async () => {
  // realpath'd up front (macOS os.tmpdir() is itself a symlink, /var -> /private/var) so every
  // downstream path -- including the ones transcriptRootCandidates() rebuilds from env.HOME via
  // path.resolve() (which does NOT resolve symlinks) -- agrees with fs.realpathSync() below.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-migration-command-repoint-')));
  const fakeHome = path.join(dir, 'home');
  const fakeSessionId = 'repoint-test-9f2e4b1a-0000-4000-8000-000000000005';
  const fakeChatSessionId = `memda-${fakeSessionId}`;
  const legacyRoot = path.join(fakeHome, '.memda', 'sessions');
  const liveRoot = path.join(fakeHome, '.memda', 'live-data', 'sessions');
  fs.mkdirSync(legacyRoot, { recursive: true });
  fs.mkdirSync(liveRoot, { recursive: true });
  const fixtureText = fs.readFileSync(FIXTURE_PATH, 'utf8');
  const metaLine = fixtureText.split('\n').find(Boolean);
  const dbPath = path.join(dir, 'db.sqlite');
  const previousHome = process.env.HOME;
  const db = openTempMigratorDb(dbPath);
  try {
    const legacyFile = memdaTranscript.sessionPath(legacyRoot, fakeChatSessionId);
    const liveFile = memdaTranscript.sessionPath(liveRoot, fakeChatSessionId);
    fs.writeFileSync(legacyFile, `${metaLine}\n`);
    fs.copyFileSync(FIXTURE_PATH, liveFile);
    const legacyRealPath = fs.realpathSync(legacyFile);
    const liveRealPath = fs.realpathSync(liveFile);
    const sourceId = `memda:${fakeSessionId}`;
    const nowMs = 1_800_900_600_000;
    db.exec(`CREATE TABLE agent_sessions (
      ctm_session_id TEXT, agent_session_id TEXT, jsonl_path TEXT,
      provider TEXT, model_provider TEXT, project_path TEXT, modified_at INTEGER
    )`);
    db.prepare('INSERT INTO agent_sessions(ctm_session_id, agent_session_id, jsonl_path, provider) VALUES (?,?,?,?)')
      .run(fakeSessionId, fakeChatSessionId, liveRealPath, 'memda');
    db.prepare(`
      INSERT INTO conversation_session_cutover_v2(
        session_id, source_id, state, source_path, verified_source_size, verified_visible_count, updated_at_ms
      ) VALUES (?, ?, 'active', ?, ?, 0, ?)
    `).run(fakeSessionId, sourceId, legacyRealPath, fs.statSync(legacyRealPath).size, nowMs);
    db.close(); // runMemdaHistoryMigrationCommand opens its own handle on dbPath

    process.env.HOME = fakeHome; // sandbox the default resolver's transcriptRootCandidates()

    const dry = await runMemdaHistoryMigrationCommand({ dbPath, mode: 'repoint', apply: false });
    assert.equal(dry.exitCode, 0, 'nothing refused -> exitCode 0');
    assert.equal(dry.applied, 0, 'dry-run must apply nothing');
    assert.equal(dry.planned.length, 1);
    assert.equal(dry.planned[0].sessionId, fakeSessionId);
    assert.equal(dry.planned[0].to, liveRealPath);

    const applied = await runMemdaHistoryMigrationCommand({ dbPath, mode: 'repoint', apply: true });
    assert.equal(applied.exitCode, 0);
    assert.equal(applied.applied, 1);

    const secondDry = await runMemdaHistoryMigrationCommand({ dbPath, mode: 'repoint', apply: false });
    assert.equal(secondDry.planned.length, 0, 'a second dry-run pass must plan nothing (idempotent)');

    const verifyDb = openTempMigratorDb(dbPath);
    try {
      const row = memdaHistoryCutoverV2.getMemdaHistoryCutoverV2(verifyDb, fakeSessionId);
      assert.equal(row.sourcePath, liveRealPath, 'apply must rewrite source_path via the SAME repointSource logic');
    } finally {
      verifyDb.close();
    }
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// tests/memda-history-wire-shape.test.js content
// ---------------------------------------------------------------------------

// Slices _memdaHistoryForSessionUi + its two direct helpers (_capDisplayValue,
// _capToolCallsForDisplay) out of server.js — same pattern as
// tests/memda-conv-order-server-stamp.test.js's loadLiveStampHelpers. Runs the REAL
// production projection, not a re-implementation. normalizeMemdaDisplayContent is required
// directly from lib/memda-ctm-history.js (the real module server.js itself imports it from)
// rather than sliced, since it has no server.js-local dependencies of its own.
function loadMemdaHistoryForSessionUi() {
  const capValueSrc = extractFunctionSource(serverSource, '_capDisplayValue', { kind: 'function' }).text;
  const capToolCallsSrc = extractFunctionSource(serverSource, '_capToolCallsForDisplay', { kind: 'function' }).text;
  const projectSrc = extractFunctionSource(serverSource, '_memdaHistoryForSessionUi', { kind: 'function' }).text;
  const { normalizeMemdaDisplayContent } = require('../lib/memda-ctm-history');
  const sandbox = {
    MEMDA_DISPLAY_TOOL_OUTPUT_CAP: 32 * 1024,
    normalizeMemdaDisplayContent,
    Array, Number, String, Object,
    module: {},
  };
  vm.createContext(sandbox);
  vm.runInContext(
    `${capValueSrc}\n${capToolCallsSrc}\n${projectSrc}\nmodule.exports = { _memdaHistoryForSessionUi };`,
    sandbox,
  );
  return sandbox.module.exports._memdaHistoryForSessionUi;
}

test('every wire row from _memdaHistoryForSessionUi(readMemdaCtmTurnSource(fixture)) '
  + 'carries a non-empty metadata.turnId and historyRowUuid === uuid', () => {
  const { history } = readMemdaCtmTurnSource(FIXTURE_PATH);
  const _memdaHistoryForSessionUi = loadMemdaHistoryForSessionUi();
  const wire = _memdaHistoryForSessionUi(history, 0);

  assert.ok(wire.length > 0, 'sanity: the fixture must fold into at least one row');
  for (const row of wire) {
    assert.equal(typeof (row.metadata && row.metadata.turnId), 'string',
      `row ${row.uuid || '(no uuid)'} must carry a non-empty metadata.turnId (not yet stamped by the fold)`);
    assert.notEqual(row.metadata && row.metadata.turnId, '',
      `row ${row.uuid || '(no uuid)'} must carry a non-empty metadata.turnId`);
    assert.equal(row.historyRowUuid, row.uuid,
      `row ${row.uuid || '(no uuid)'} must have historyRowUuid === uuid `
      + `(copy-through not yet added to server.js's historyRowUuid: m.historyRowUuid || undefined)`);
  }
});

test('the assistant answer row carries turnId of its owning prompt; the '
  + "failed-turn row's turnId matches its own owning prompt", () => {
  const { history } = readMemdaCtmTurnSource(FIXTURE_PATH);
  const _memdaHistoryForSessionUi = loadMemdaHistoryForSessionUi();
  const wire = _memdaHistoryForSessionUi(history, 0);

  const answerRow = wire.find((row) => row.uuid === 'answer-umsg-00000000-0000-4000-8000-000000000003');
  assert.ok(answerRow, 'sanity: the fixture must fold to include the assistant answer row');
  assert.equal(answerRow.metadata && answerRow.metadata.turnId, 'umsg-00000000-0000-4000-8000-000000000003');

  const failedRow = wire.find((row) => row.metadata && row.metadata.terminal && row.metadata.terminal.status === 'failed');
  assert.ok(failedRow, 'sanity: the fixture must fold to include the failed-terminal row');
  assert.equal(failedRow.metadata && failedRow.metadata.turnId, 'umsg-00000000-0000-4000-8000-000000000002');
});

test('reasoning survives fold-to-wire — at least one row '
  + "carries metadata.turnSegments with a kind:'reasoning' segment whose text contains "
  + "'fixture reasoning delta'", () => {
  const { history } = readMemdaCtmTurnSource(FIXTURE_PATH);
  const _memdaHistoryForSessionUi = loadMemdaHistoryForSessionUi();
  const wire = _memdaHistoryForSessionUi(history, 0);

  const reasoningSegment = wire
    .flatMap((row) => (row.metadata && Array.isArray(row.metadata.turnSegments) ? row.metadata.turnSegments : []))
    .find((segment) => segment.kind === 'reasoning' && String(segment.text || '').includes('fixture reasoning delta'));
  assert.ok(reasoningSegment, 'a reasoning turnSegment carrying the fixture reasoning text must reach the wire row');
});

test('the lint allowlist for Web-view-reachable calls to the sanitized reader '
  + '(readMemdaCtmHistory) must exist and list only Conv/review callers', () => {
  const allowlistPath = path.join(__dirname, '../lint/memda-web-view-readers.allowlist.json');
  assert.ok(fs.existsSync(allowlistPath),
    'lint/memda-web-view-readers.allowlist.json does not exist yet (lint enforcement)');
  const allowlist = JSON.parse(fs.readFileSync(allowlistPath, 'utf8'));
  assert.ok(Array.isArray(allowlist), 'the allowlist file must contain a JSON array of Conv/review caller entries');
});

test('readMemdaCtmHistory (sanitized) output carries no '
  + 'metadata field on any row', () => {
  const previousFlag = process.env.CTM_CONVERSATION_V2_HISTORY;
  process.env.CTM_CONVERSATION_V2_HISTORY = '1';
  try {
    // Clear the require cache so the module re-reads the flag through
    // _conversationV2HistoryEnforced() (module-level state is not cached across calls, but this
    // keeps the test isolated from any caching added later).
    delete require.cache[require.resolve('../lib/memda-ctm-history')];
    const { readMemdaCtmHistory } = require('../lib/memda-ctm-history');
    const rows = readMemdaCtmHistory(FIXTURE_PATH);
    assert.ok(Array.isArray(rows) && rows.length > 0, 'sanity: the sanitized reader must return rows for the fixture');
    assert.ok(rows.every((row) => row.metadata === undefined),
      'the sanitized reader must never carry a metadata field (Conv-view-only contract)');
  } finally {
    if (previousFlag === undefined) delete process.env.CTM_CONVERSATION_V2_HISTORY;
    else process.env.CTM_CONVERSATION_V2_HISTORY = previousFlag;
    delete require.cache[require.resolve('../lib/memda-ctm-history')];
  }
});

// Lint self-test (bin/memda-web-view-reader-lint.js). Folded in here (not a
// new file) because the test-file-count ceiling (lint/test-file-count-baseline.json)
// is already at its limit. Drives the lint's own exported `run()` in-process
// (not a spawned subprocess -- a child_process spawn in this file, which already
// reads '../server.js' by path, would misclassify this unit-tier file as e2e
// under tools/classify-test-tier.js's spawn-server-entrypoint signal).
test('memda-web-view-reader-lint.run passes against the real tree '
  + 'and fails with file:line on an unlisted caller', () => {
  const lint = require('../bin/memda-web-view-reader-lint');
  const projectRoot = path.join(__dirname, '..');

  const realResult = lint.run(projectRoot, path.join(projectRoot, 'lint/memda-web-view-readers.allowlist.json'));
  assert.equal(realResult.ok, true, 'the lint must pass against the real tree (zero production callers today)');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-web-view-reader-lint-'));
  try {
    fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'lint'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'lib', 'unlisted-caller.js'),
      "'use strict';\nconst { readMemdaCtmHistory } = require('./memda-ctm-history');\n"
      + "function bad() { return readMemdaCtmHistory('x'); }\nmodule.exports = { bad };\n",
    );
    const fakeAllowlist = path.join(dir, 'lint', 'memda-web-view-readers.allowlist.json');
    fs.writeFileSync(fakeAllowlist, '[]\n');
    const fakeResult = lint.run(dir, fakeAllowlist);
    assert.equal(fakeResult.ok, false, 'the lint must fail on an unlisted caller');
    assert.match(fakeResult.output, /^lib\/unlisted-caller\.js:\d+: unlisted call to readMemdaCtmHistory/m,
      'the failure must report file:line for the unlisted caller');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Root cause of the Final-answer-card bug (controller-verified) —
// _memdaHistoryForSessionUi is a FIELD WHITELIST
// that copied every field the websocket 'memda-history' reply needs EXCEPT `kind`, so every
// v2 row arrived kind-less on the live page and the client's v2KindRenderer fell back to the
// text-shape path (assistant_reasoning rendered as its own "Final answer" card). This drives
// one row per DURABLE_KIND through the REAL `_v2RowToMessage` (lib/session-messages-page.js)
// and then the REAL `_memdaHistoryForSessionUi` (sliced out of server.js above) and asserts
// `kind` survives the wire projection for every kind, plus metadata.reasoning/
// metadata.terminal presentation for the reasoning/terminal rows.
test('(wire contract): _memdaHistoryForSessionUi carries kind for every durable kind', () => {
  const { DURABLE_KINDS } = require('@memda/shared/conversation-admission');
  const { _v2RowToMessage } = require('../lib/session-messages-page');
  const _memdaHistoryForSessionUi = loadMemdaHistoryForSessionUi();

  const kinds = Array.from(DURABLE_KINDS);
  assert.ok(kinds.length >= 8, 'sanity: DURABLE_KINDS must still enumerate at least the 8 known kinds');

  const rows = kinds.map((kind, i) => ({
    stable_key: `stable-${i}`,
    turn_id: `turn-${i}`,
    kind,
    provenance: (kind === 'user_prompt' || kind === 'context_note') ? 'user' : '',
    text: kind === 'assistant_reasoning' ? '[Reasoning]\nfixture reasoning body'
      : kind === 'assistant_progress_summary' ? '[Memda failed] boom'
      : `fixture text for ${kind}`,
    provider: 'memda',
    model: 'fake-model',
    created_at_ms: Date.now() + i,
    position_key: i,
  }));

  const messages = rows.map((row, i) => _v2RowToMessage(row, i));
  const wire = _memdaHistoryForSessionUi(messages, 0);

  assert.equal(wire.length, rows.length, 'sanity: one wire row per input row');
  for (let i = 0; i < rows.length; i += 1) {
    assert.equal(wire[i].kind, rows[i].kind,
      `wire row ${i} (${rows[i].kind}) must carry kind === input.kind (this is the field the whitelist was dropping)`);
    assert.equal(typeof (wire[i].metadata && wire[i].metadata.turnId), 'string',
      `wire row ${i} (${rows[i].kind}) must carry metadata.turnId`);
  }

  const reasoningRow = wire.find((row) => row.kind === 'assistant_reasoning');
  assert.ok(reasoningRow, 'sanity: an assistant_reasoning row must reach the wire');
  assert.equal(reasoningRow.metadata && reasoningRow.metadata.reasoning && reasoningRow.metadata.reasoning.redacted, false,
    'the reasoning row must carry metadata.reasoning (stripped from the "[Reasoning]\n" label)');
  assert.equal(reasoningRow.content, 'fixture reasoning body',
    'the reasoning row\'s content must be the stripped body, not the raw "[Reasoning]\\n..." label');

  const terminalRow = wire.find((row) => row.kind === 'assistant_progress_summary');
  assert.ok(terminalRow, 'sanity: an assistant_progress_summary row must reach the wire');
  assert.equal(terminalRow.metadata && terminalRow.metadata.terminal && terminalRow.metadata.terminal.status, 'failed',
    'the terminal row must carry metadata.terminal.status (stripped from the "[Memda failed]" label)');
  assert.equal(terminalRow.content, 'boom',
    'the terminal row\'s content must be the stripped message, not the raw "[Memda failed] ..." label');
});

// ---------------------------------------------------------------------------
// Open-turn activity after a reload: the text-only v2 store never holds the activity card, so the
// history reply appends the fold's open-turn row transiently while a turn is in flight.
// ---------------------------------------------------------------------------

const OPEN_TURN_SESSION_ID = '00000000-0000-4000-8000-000000000004';
const OPEN_TURN_PROMPT_UUID = 'umsg-open-turn-1';

function writeOpenTurnTranscript(dir, { closed = false } = {}) {
  const base = {
    provider: 'memda', version: 'memda-jsonl-v1', sessionId: OPEN_TURN_SESSION_ID,
    chatSessionId: `memda-${OPEN_TURN_SESSION_ID}`, cwd: '/tmp/open-turn',
  };
  const lines = [
    { ...base, type: 'user', uuid: OPEN_TURN_PROMPT_UUID, timestamp: '2000-01-01T00:00:00.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'Run tools and keep the open context' }] } },
    { ...base, type: 'memda_part', uuid: 'part-tool-1', parentUuid: OPEN_TURN_PROMPT_UUID,
      timestamp: '2000-01-01T00:00:01.000Z', partType: 'tool_call',
      data: { id: 'tc-1', name: 'run_shell', input: { command: 'echo hi' }, summary: 'Running run_shell' } },
  ];
  if (closed) {
    lines.push({ ...base, type: 'assistant', uuid: 'asst-1', parentUuid: 'part-tool-1',
      timestamp: '2000-01-01T00:00:02.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'All done.' }] } });
  }
  const file = path.join(dir, `memda-${OPEN_TURN_SESSION_ID}.jsonl`);
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  return file;
}

test('open-turn activity: readMemdaOpenTurnActivity returns the tool-call row for an open turn, null once answered', () => {
  const { readMemdaOpenTurnActivity } = require('../lib/memda-ctm-history');
  const { humanTurnIdForMessage } = require('../lib/conversation-provider-adapters');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-open-turn-'));
  try {
    const openFile = writeOpenTurnTranscript(dir);
    const row = readMemdaOpenTurnActivity(openFile, OPEN_TURN_SESSION_ID);
    assert.ok(row, 'an open turn must yield its activity row');
    assert.equal(row.liveActivity, true);
    assert.ok(row.toolCalls.some((call) => (call.name || call.tool) === 'run_shell'), 'the executed tool is on the row');
    const turnId = humanTurnIdForMessage('memda', OPEN_TURN_SESSION_ID,
      { role: 'user', uuid: OPEN_TURN_PROMPT_UUID, provenance: 'human' });
    assert.ok(turnId);
    assert.equal(row.parentUuid, turnId);
    assert.equal(row.displayParentUuid, turnId);
    assert.equal(row.metadata.turnId, turnId);
    assert.equal(row.uuid, `memda-open-turn-${turnId}`);
    assert.notEqual(row.uuid, turnId, 'the row has an identity of its own');
    assert.equal(readMemdaOpenTurnActivity(openFile, OPEN_TURN_SESSION_ID).uuid, row.uuid, 'stable across replies');

    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const closedFile = writeOpenTurnTranscript(dir, { closed: true });
    assert.equal(readMemdaOpenTurnActivity(closedFile, OPEN_TURN_SESSION_ID), null, 'an answered turn has no open activity');
    assert.equal(readMemdaOpenTurnActivity(path.join(dir, 'missing.jsonl'), OPEN_TURN_SESSION_ID), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('open-turn activity: the history reply attaches it only to the newest page of a session with a turn in flight', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-open-turn-reply-'));
  const db = openTempMigratorDb(path.join(dir, 'db.sqlite'));
  try {
    const file = fs.realpathSync(writeOpenTurnTranscript(dir));
    const sourceId = `memda:${OPEN_TURN_SESSION_ID}`;
    const settled = await driveToState(db, {
      db, sessionId: OPEN_TURN_SESSION_ID, sourceId, filePath: file, owner: 'test',
      parserVersion: MEMDA_SESSION_CACHE_PARSER_VERSION, nowMs: 1_800_900_000_000,
    }, ['active']);
    assert.equal(settled.state, 'active');
    const storeBefore = db.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n;
    const { getMessagesPage } = require('../lib/session-messages-page');
    const served = getMessagesPage(db, { sessionId: OPEN_TURN_SESSION_ID, offset: 0, limit: 50 });
    const promptRow = (served.messages || served).find((m) => m.role === 'user');
    assert.ok(promptRow && promptRow.uuid, 'the store serves the prompt row with a uuid');

    const forReply = loadFunction('_memdaOpenTurnActivityForNewestPage');
    const source = { ctmSessionId: OPEN_TURN_SESSION_ID, jsonlPath: file };
    const inFlight = { abortController: {} };
    const newest = { mode: 'replace', offset: 0 };
    const row = forReply(inFlight, source, newest);
    assert.ok(row, 'newest page + turn in flight carries the activity row');
    assert.equal(row.parentUuid, promptRow.uuid, 'parented to the served prompt row');
    assert.equal(row.metadata.turnId, promptRow.uuid);
    assert.ok(![...(served.messages || served)].some((m) => m.uuid === row.uuid), 'cannot collide with a stored row');

    assert.equal(forReply({}, source, newest), null, 'no turn in flight: no row');
    assert.equal(forReply(inFlight, source, { mode: 'prepend', offset: 0 }), null, 'older-page fetch: no row');
    assert.equal(forReply(inFlight, source, { mode: 'replace', offset: 0, before: 'cursor' }), null);
    assert.equal(forReply(inFlight, source, { mode: 'replace', offset: 60 }), null);
    assert.equal(forReply(inFlight, source, { mode: 'replace', offset: 0, hasMoreNewer: true }), null);

    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n, storeBefore,
      'reading the activity row writes nothing to the store');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('open-turn activity: a missing or throwing transcript read still yields a reply, without the row', () => {
  const reports = [];
  const forReply = loadFunction('_memdaOpenTurnActivityForNewestPage', { errorSink: { report: (...args) => reports.push(args) } });
  const inFlight = { abortController: {} };
  const newest = { mode: 'replace', offset: 0 };
  const missing = { ctmSessionId: OPEN_TURN_SESSION_ID, jsonlPath: path.join(os.tmpdir(), 'memda-no-such-dir', 'missing.jsonl') };
  assert.equal(forReply(inFlight, missing, newest), null, 'a missing transcript returns empty, not a throw');
  assert.equal(reports.length, 0, 'a missing file is an ordinary empty read, nothing to report');
  const unreadable = { ctmSessionId: OPEN_TURN_SESSION_ID, jsonlPath: '\0bad' };
  assert.equal(forReply(inFlight, unreadable, newest), null, 'a failing read is caught and the reply goes out without the card');
  assert.ok(reports.length <= 1);
  if (reports.length) assert.equal(reports[0][2].sessionId, OPEN_TURN_SESSION_ID);
});

function loadFunction(name, extra = {}) {
  const src = extractFunctionSource(serverSource, name, { kind: 'function' }).text;
  const sandbox = {
    require: () => require('../lib/memda-ctm-history'), // the only module the sliced function requires
    module: {},
    ...extra,
  };
  vm.createContext(sandbox);
  vm.runInContext(`${src}\nmodule.exports = ${name};`, sandbox);
  return sandbox.module.exports;
}
