'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const transcriptStore = require('../lib/transcript-store');
const timelineSummary = require('../lib/session-timeline-summary');

const ROOT = path.join(__dirname, '..');
const SERVER_SOURCE = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(ROOT, 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") + '\n' + fs.readFileSync(path.join(ROOT, 'lib', 'memda-history-serve.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/").replace(/require\('\.\.\/public\//g, "require('./public/");
const DB_SOURCE = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(ROOT, 'db.js')));
const DB_OWNER_WORKER_SOURCE = require('./helpers/source-slice').readLogicalSource('packages/ctm/workers/db-owner-worker.js');
const SESSION_FILE_RESOLVER_SOURCE = fs.readFileSync(
  path.join(ROOT, 'lib', 'session-file-resolver.js'),
  'utf8',
);
// The claimedOwner UNION ALL query moved out of
// session-file-resolver.js and into lib/codex-thread-ownership.js (classifyCodexThreadOwner),
// which the resolver now calls instead of hand-rolling the SQL. The single-index-plan
// assertion still applies to the resolver's OWN queries; the UNION ALL assertion now
// targets the module that owns the query.
const CODEX_THREAD_OWNERSHIP_SOURCE = fs.readFileSync(
  path.join(ROOT, 'lib', 'codex-thread-ownership.js'),
  'utf8',
);
// The Codex
// restore linker's orchestration now lives in lib/codex-restore-linker.js -- server.js keeps only a
// thin forwarding wrapper. The "never scans rollout files on main" pins below therefore read the
// module that OWNS the behaviour, not the wrapper that no longer contains it.
const CODEX_RESTORE_LINKER_SOURCE = fs.readFileSync(
  path.join(ROOT, 'lib', 'codex-restore-linker.js'),
  'utf8',
);
// The 'subscribe-stream' group moved out of server.js's switch into
// lib/ws/lifecycle.js (handleSubscribeStream), 'unsubscribe-stream' into
// lib/ws/terminal-attach.js (handleUnsubscribeStream) -- both still call
// _ensureCodexThreadLinkOffThread(msg.sessionId, ...), just no longer in server.js.
const WS_LIFECYCLE_SOURCE = fs.readFileSync(path.join(ROOT, 'lib', 'ws', 'lifecycle.js'), 'utf8');
const WS_TERMINAL_ATTACH_SOURCE = fs.readFileSync(path.join(ROOT, 'lib', 'ws', 'terminal-attach.js'), 'utf8');

function functionSource(source, name, nextName) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist`);
  const explicitEnd = nextName ? source.indexOf(`function ${nextName}(`, start + 1) : -1;
  const plainEnd = source.indexOf('\nfunction ', start + 1);
  const asyncEnd = source.indexOf('\nasync function ', start + 1);
  const candidates = [explicitEnd, plainEnd, asyncEnd].filter((value) => value > start);
  const end = candidates.length ? Math.min(...candidates) : -1;
  return source.slice(start, end === -1 ? start + 8000 : end);
}

test('startup transcript migration skips the unbounded FTS backfill', () => {
  assert.match(DB_SOURCE, /ensureTranscriptTables\(getDb\(\),\s*\{\s*skipFtsBackfill:\s*true\s*\}\)/);
});

test('privacy purge republishes v2 row cursors after deletion', () => {
  const declaration = DB_OWNER_WORKER_SOURCE.match(/const ROW_CURSOR_PUBLISHING_OPS\s*=\s*new Set\(\[[\s\S]*?\]\)/u);
  assert.ok(declaration, 'the row-cursor publishing operation set must exist');
  assert.match(declaration[0], /'purgeCtmPromptFamily'/);
});

test('Codex metadata boot repair uses indexed first-row lookups without message aggregates', () => {
  // The candidate SELECT lives in its own helper, so pin both bodies.
  const repair = functionSource(DB_SOURCE, '_derivedRepairCandidateRows')
    + functionSource(
      DB_SOURCE,
      'repairCodexSessionMetadataFromConversations',
      '_newerTimestamp',
    );
  assert.doesNotMatch(repair, /COUNT\(\*\)/i);
  assert.doesNotMatch(repair, /ctm_session_id\s*=\s*c\.id\s+OR\s+ctm_session_id\s*=\s*a\.agent_session_id/i);
  assert.match(repair, /conversation_text_items_v2/);
  assert.match(repair, /ORDER BY p\.position_key\s+LIMIT 1/g);
  assert.match(repair, /COALESCE\(a\.user_msg_count, 0\) AS conversation_user_msg_count/);
});

test('transcript FTS catch-up advances through bounded id ranges', () => {
  assert.equal(typeof transcriptStore.backfillTranscriptEventsFtsBatch, 'function');
  const db = new Database(':memory:');
  try {
    transcriptStore.ensureTranscriptTables(db, { skipFtsBackfill: true });
    const insert = db.prepare(`
      INSERT INTO transcript_events(
        ctm_session_id, agent_session_id, provider, jsonl_path, seq, role,
        timestamp, content, event_hash
      ) VALUES (?, ?, 'claude', '/tmp/test.jsonl', ?, 'user', '', ?, ?)
    `);
    for (let i = 1; i <= 12; i++) insert.run('ctm-fts', 'agent-fts', i, `message ${i}`, `hash-${i}`);
    db.prepare('INSERT INTO transcript_events_fts(rowid, content) VALUES (?, ?)').run(1, 'message 1');

    const first = transcriptStore.backfillTranscriptEventsFtsBatch(db, { afterId: 0, idSpan: 5 });
    assert.deepEqual(
      { nextId: first.nextId, targetMaxId: first.targetMaxId, done: first.done },
      { nextId: 5, targetMaxId: 12, done: false },
    );
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transcript_events_fts').get().n, 5);

    // Simulate a process restart: the in-memory caller cursor returns to zero.
    // The next batch must start after the already-indexed prefix, not rescan it.
    const restarted = transcriptStore.backfillTranscriptEventsFtsBatch(db, { afterId: 0, idSpan: 5 });
    assert.equal(restarted.nextId, 10);
    assert.equal(restarted.done, false);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transcript_events_fts').get().n, 10);

    const second = transcriptStore.backfillTranscriptEventsFtsBatch(db, { afterId: restarted.nextId, idSpan: 20 });
    assert.equal(second.done, true);
    assert.equal(second.nextId, 12);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transcript_events_fts').get().n, 12);
  } finally {
    db.close();
  }
});

// ---------- FTS backfill: bounded write-lock holds ----------
//
// The backfill swept the whole idSpan in ONE transaction, holding the cross-process SQLite write
// lock time on the primary was significant in the minutes after a restart.
// Read-pool requests time out behind that lock, and on timeout their callers fall back to reading
// on the MAIN thread — the multi-second post-restart freezes. The sweep is now chunked, one
// transaction (= one lock acquire/release) per chunk, with the chunk width adapting to the
// measured hold and a time budget bounding the whole call.

function seedTranscriptEvents(db, n) {
  transcriptStore.ensureTranscriptTables(db, { skipFtsBackfill: true });
  const insert = db.prepare(`
    INSERT INTO transcript_events(
      ctm_session_id, agent_session_id, provider, jsonl_path, seq, role,
      timestamp, content, event_hash
    ) VALUES (?, ?, 'claude', '/tmp/test.jsonl', ?, 'user', '', ?, ?)
  `);
  for (let i = 1; i <= n; i++) insert.run('ctm-fts', 'agent-fts', i, `message ${i}`, `hash-${i}`);
}

// Count how many times a transaction is actually INVOKED. Each invocation is one BEGIN/COMMIT,
// which in production is one write-lock acquire/release — the thing we are trying to keep short.
function spyTransactionInvocations(db) {
  const orig = db.transaction.bind(db);
  const spy = { invocations: 0 };
  db.transaction = (fn) => {
    const txn = orig(fn);
    return (...args) => { spy.invocations += 1; return txn(...args); };
  };
  return spy;
}

test('FTS backfill sweeps in many short transactions rather than one long write-lock hold', (t) => {
  // The call budget is clamped to IMPORT_SLICE_HARD_MAX_MS (50 ms) whatever ftsBudgetMs
  // asks for, so on a loaded host the 8 chunks outlast it and the sweep stops early
  // (done:false, chunks < 8). Freeze Date so the budget clock never advances here.
  t.mock.timers.enable({ apis: ['Date'] });
  const db = new Database(':memory:');
  try {
    seedTranscriptEvents(db, 400);
    const spy = spyTransactionInvocations(db);

    const res = transcriptStore.backfillTranscriptEventsFtsBatch(db, {
      afterId: 0,
      idSpan: 400,
      ftsChunkIds: 50,     // 400 ids / 50 = 8 chunks
      ftsBudgetMs: 60_000, // clamped to 50 ms by boundedImportSliceBudget — see the frozen Date above
      // Root cause of the observed flake (failed once under host load 30-70,
      // passed on rerun): ftsMaxHoldMs defaults to 50ms, and _adaptFtsChunkIds
      // halves dynChunk whenever a chunk's REAL Date.now()-measured hold
      // exceeds that threshold. A loaded host can push a single 50-row
      // INSERT+UPDATE transaction past 50ms of real wall-clock time, which
      // shrinks dynChunk mid-sweep and produces MORE than 8 chunks — flipping
      // the `res.chunks === 8` assertion below without any bug in the code
      // under test. ftsMaxHoldMs: 0 explicitly disables that real-clock-driven
      // adaptation (see _adaptFtsChunkIds's `if (!(maxHoldMs > 0)) return
      // dynChunk;` guard), making the chunk width — and therefore chunk count
      // — deterministic regardless of how slow the host is.
      ftsMaxHoldMs: 0,
    });

    assert.equal(res.done, true, 'the whole span is swept');
    assert.equal(res.nextId, 400);
    assert.equal(res.chunks, 8, 'the span is split into bounded chunks');
    assert.ok(spy.invocations >= 8, 'each chunk is its OWN transaction — not one lock hold for the span');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transcript_events_fts').get().n, 400);
  } finally {
    db.close();
  }
});

test('FTS backfill chunking is byte-for-byte equivalent to sweeping the span in one transaction', () => {
  // The safety property. Chunking may not change WHAT gets indexed — only how long the lock is held.
  const chunked = new Database(':memory:');
  const oneShot = new Database(':memory:');
  try {
    seedTranscriptEvents(chunked, 250);
    seedTranscriptEvents(oneShot, 250);

    // Sweep the chunked DB in small pieces; drain to completion the way the scheduler does.
    let guard = 0;
    let cursor = 0;
    for (;;) {
      const r = transcriptStore.backfillTranscriptEventsFtsBatch(chunked, {
        afterId: cursor, idSpan: 250, ftsChunkIds: 25, ftsBudgetMs: 0, // budget 0 = one chunk per call
      });
      cursor = r.nextId;
      if (r.done || ++guard > 100) break;
    }
    // Sweep the other in a single transaction (the old behavior).
    transcriptStore.backfillTranscriptEventsFtsBatch(oneShot, {
      afterId: 0, idSpan: 250, ftsChunkIds: 100_000, ftsBudgetMs: 60_000,
    });

    const rows = (d) => d.prepare('SELECT rowid, content FROM transcript_events_fts ORDER BY rowid').all();
    assert.equal(rows(chunked).length, 250, 'sanity: everything got indexed');
    assert.deepEqual(rows(chunked), rows(oneShot), 'chunked and one-shot sweeps index identical content');
  } finally {
    chunked.close();
    oneShot.close();
  }
});

test('FTS backfill stops on its time budget at a chunk boundary and resumes from the committed cursor', () => {
  const db = new Database(':memory:');
  try {
    seedTranscriptEvents(db, 200);

    // ftsBudgetMs: 0 => stop after the first chunk. done:false tells the scheduler to come back.
    const first = transcriptStore.backfillTranscriptEventsFtsBatch(db, {
      afterId: 0, idSpan: 200, ftsChunkIds: 25, ftsBudgetMs: 0,
    });
    assert.equal(first.done, false, 'a budget-truncated call is not done');
    assert.equal(first.partial, true, 'and says so');
    assert.equal(first.nextId, 25, 'it stopped on a chunk boundary');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transcript_events_fts').get().n, 25);

    // The cursor is DURABLE: a caller that lost its in-memory cursor (a restart) must not rescan.
    const durable = db.prepare('SELECT next_id FROM transcript_fts_backfill_state WHERE singleton = 1').get().next_id;
    assert.equal(durable, 25, 'the chunk committed its cursor with its inserts');

    const resumed = transcriptStore.backfillTranscriptEventsFtsBatch(db, {
      afterId: 0, idSpan: 200, ftsChunkIds: 25, ftsBudgetMs: 0,
    });
    assert.equal(resumed.nextId, 50, 'resume picks up after the durable cursor, not from zero');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transcript_events_fts').get().n, 50);
  } finally {
    db.close();
  }
});

test('FTS chunk width adapts to the measured lock hold', () => {
  // Deterministic unit test of the control loop — an in-memory transaction is far too fast to
  // exercise the slow-hold branch through the DB.
  const { _adaptFtsChunkIds, FTS_MIN_CHUNK_IDS } = transcriptStore;
  const CEIL = 500;

  // Overran the hold target -> halve.
  assert.equal(_adaptFtsChunkIds(500, 120, 50, CEIL), 250, 'a slow hold halves the next chunk');
  assert.equal(_adaptFtsChunkIds(250, 120, 50, CEIL), 125);

  // Never below the floor: fragmenting further cannot shorten a hold that is already one row.
  assert.equal(_adaptFtsChunkIds(FTS_MIN_CHUNK_IDS, 5000, 50, CEIL), FTS_MIN_CHUNK_IDS, 'clamped at the floor');

  // Comfortably under target -> grow back, but never past the ceiling.
  assert.equal(_adaptFtsChunkIds(100, 1, 50, CEIL), 200, 'a cheap hold grows the next chunk');
  assert.equal(_adaptFtsChunkIds(400, 1, 50, CEIL), CEIL, 'growth is capped at the configured chunk size');
  assert.equal(_adaptFtsChunkIds(CEIL, 1, 50, CEIL), CEIL, 'already at the ceiling: unchanged');

  // In the hysteresis band (over half the target but not over it): hold steady, don't oscillate.
  assert.equal(_adaptFtsChunkIds(200, 40, 50, CEIL), 200, 'near the target the width is left alone');

  // Adaptation disabled.
  assert.equal(_adaptFtsChunkIds(500, 9999, 0, CEIL), 500, 'maxHoldMs=0 disables adaptation');
});

test('transcript FTS catch-up uses fair low-priority admission and a convergent cadence', () => {
  const scheduler = functionSource(SERVER_SOURCE, '_scheduleTranscriptFtsBackfill', '_runBootSequence');
  assert.match(scheduler, /priority:\s*'low'/);
  assert.match(scheduler, /_TRANSCRIPT_FTS_BACKFILL_INTERVAL_MS/);
  assert.doesNotMatch(scheduler, /workerStatus\.workerActive|workerStatus\.workerPending|pendingClientRequests/);
  assert.match(SERVER_SOURCE, /CTM_TRANSCRIPT_FTS_BACKFILL_INTERVAL_MS/);
  assert.match(SERVER_SOURCE, /CTM_TRANSCRIPT_FTS_BACKFILL_START_DELAY_MS/);
});

test('row cursor snapshots count only admitted conversation-v2 items', () => {
  const rowCursorRegistry = require('../lib/row-cursor-registry');
  const { ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
  const db = new Database(':memory:');
  try {
    ensureConversationStoreV2(db);
    const insertItem = db.prepare(`
      INSERT INTO conversation_text_items_v2
        (stable_key,session_id,turn_id,kind,text,content_hash,provider,created_at_ms)
      VALUES (?,?,?,?,?,X'01','memda',?)
    `);
    const insertPlacement = db.prepare(`
      INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key)
      VALUES ('mixed-roles',?,?)
    `);
    insertItem.run('u','mixed-roles','turn','user_prompt','prompt',1);
    insertItem.run('a','mixed-roles','turn','assistant_final','answer',2);
    insertPlacement.run('u','0001');
    insertPlacement.run('a','0002');
    const snapshot = rowCursorRegistry.loadSnapshots(db, { sourceIds: ['mixed-roles'] })
      .get('mixed-roles');
    assert.equal(snapshot.rowCount, 2);
    assert.equal(snapshot.semanticRowCount, 2);
    assert.equal(snapshot.userPromptCount, 1);
  } finally {
    db.close();
    rowCursorRegistry.clear();
  }
});

test('standup timeline summary is built from bounded row windows', () => {
  assert.equal(typeof timelineSummary.buildStandupTimelineSummary, 'function');
  const rowCursorRegistry = require('../lib/row-cursor-registry');
  rowCursorRegistry.clear();
  const { ensureConversationStoreV2, commitConversationBatchV2 } = require('../lib/conversation-store-v2');
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);
      CREATE TABLE agent_sessions (
        agent_session_id TEXT PRIMARY KEY,
        ctm_session_id TEXT,
        modified_at TEXT,
        updated_at TEXT,
        created_at TEXT
      );
    `);
    db.prepare('INSERT INTO ctm_sessions(id) VALUES (?)').run('ctm-summary');
    db.prepare('INSERT INTO agent_sessions(agent_session_id, ctm_session_id) VALUES (?, ?)')
      .run('agent-summary', 'ctm-summary');
    // Conversation-view: v23 dropped session_message_rows and db.js refuses
    // its DDL -- getMessagesRecent (lib/session-messages-page.js) only ever reads v2 now, so
    // this "bounded row windows" fixture moved from the legacy table to v2 items/placements.
    ensureConversationStoreV2(db);
    const items = [];
    for (let i = 0; i < 300; i++) {
      items.push({
        stableKey: `row-${i}`,
        sessionId: 'agent-summary',
        turnId: `row-${i}`,
        kind: i % 2 === 0 ? 'user_prompt' : 'assistant_final',
        provenance: i % 2 === 0 ? 'human' : '',
        text: `turn ${i}`,
        provider: 'claude',
        model: null,
        createdAtMs: 1_700_000_000_000 + i * 1000,
        positionKey: `pos-${String(i).padStart(6, '0')}`,
      });
    }
    commitConversationBatchV2(db, {
      items,
      cursor: {
        sourceId: 'claude:agent-summary', provider: 'claude', sourceFingerprint: 'fp-agent-summary',
        byteOffset: items.length, sourceSize: items.length, parserVersion: 2,
      },
      nowMs: 1_700_000_400_000,
    });

    const summaryDb = {
      prepare(sql) {
        assert.doesNotMatch(String(sql), /COUNT\(\*\)|MAX\(/i, 'published registry metadata avoids aggregate scans');
        return db.prepare(sql);
      },
    };
    const summary = timelineSummary.buildStandupTimelineSummary(summaryDb, {
      sessionId: 'ctm-summary',
      canonicalSessionId: 'ctm-summary',
      sourceIds: ['agent-summary'],
      turnCount: 300,
      recentLimit: 64,
    });
    assert.equal(summary.ctmSessionId, 'ctm-summary');
    assert.equal(summary.agentSessionId, 'agent-summary');
    assert.equal(summary.turnCount, 300);
    assert.equal(summary.lastPrompt, 'turn 298');
    assert.equal(summary.progress.summary, 'turn 299');
  } finally {
    db.close();
    rowCursorRegistry.clear();
  }
});

test('standup restore uses the worker summary instead of full message arrays', () => {
  const source = functionSource(SERVER_SOURCE, '_timelineSummaryForStandup', '_cachedTimelineSummaryForStandup');
  assert.match(source, /getSessionTimelineSummary/);
  assert.match(source, /semanticRowCount/);
  assert.doesNotMatch(source, /_loadConversationTimelineProjection/);
});

test('heartbeat status projection performs no synchronous filesystem probes', () => {
  // Status-truth: the polling _codexRolloutActive/_claudeSubagentTranscriptActive readers are gone; the
  // heartbeat only consumes the worker-published _heartbeatTokenFileInfo and feeds growth into the ledger.
  const refresh = functionSource(SERVER_SOURCE, '_refreshHeartbeatTokenFileInfo', '_latestContextTruthBatchOffThread');
  assert.doesNotMatch(refresh, /statSync|readdirSync|readFileSync/);
  assert.match(refresh, /_heartbeatTokenFileInfo/);
  assert.match(refresh, /_observeHeartbeatTranscriptGrowth/);
  const tokenPath = functionSource(SERVER_SOURCE, '_heartbeatTokenPath', '_heartbeatTokenMemoKey');
  const discovery = functionSource(
    SERVER_SOURCE,
    '_discoverHeartbeatCodexTokenPaths',
    '_refreshHeartbeatTokenFileInfo',
  );
  assert.match(tokenPath, /_codexRolloutPathCache\?\.path/);
  assert.match(discovery, /resolveHeartbeatTokenPaths/);
  assert.doesNotMatch(discovery, /statSync|readdirSync|readFileSync/);
});

test('message hot paths resolve row sources from the published registry', () => {
  const owner = functionSource(SERVER_SOURCE, '_resolveOwnerCtmSessionId', '_transcriptFallbackMaxRows');
  const canonical = functionSource(SERVER_SOURCE, '_resolveCanonicalRowSources', '_canonicalRowPrimarySource');
  const candidates = functionSource(SERVER_SOURCE, '_messageCacheAgentCandidatesForSession', '_fetchSessionMessagesArrayOffThread');
  const direct = functionSource(SERVER_SOURCE, '_loadDirectSessionConversationMessages', '_loadMessagesFromCacheDetailed');
  for (const source of [owner, canonical, candidates, direct]) {
    assert.match(source, /rowCursorRegistry/);
    assert.doesNotMatch(source, /resolveSessionId|getSessionIdentity|getSessionConversationSourceIds/);
  }
});

test('timeline projection stats and parses files on the read pool', () => {
  const projection = functionSource(SERVER_SOURCE, '_loadConversationTimelineProjection', '_finalizeConversationTimelineProjection');
  assert.doesNotMatch(projection, /fs\.statSync|fs\.readFileSync/);
  assert.match(projection, /await _mainTranscriptReads\.statPaths\(filePaths\)/);
  assert.match(projection, /_catchUpTranscriptStoreForSession/);
  assert.doesNotMatch(projection, /parseSessionFiles\(/);
});

test('conversation and prompt endpoints never discover or stat transcript files on main', () => {
  const messages = functionSource(SERVER_SOURCE, 'apiSessionMessages', '_promptVersionHash');
  const prompts = functionSource(SERVER_SOURCE, '_computePromptMessagesFromFreshestSource', 'apiSessionPrompts');
  assert.match(messages, /_buildSessionMessagesPageResponseFromRowsOffThread/);
  assert.doesNotMatch(messages, /_resolveAllSessionFiles(?:OffThread)?\(|fs\.statSync/);
  assert.doesNotMatch(prompts, /_resolveAllSessionFiles\(/);
});

test('off-thread session identity lookups preserve single-index query plans', () => {
  assert.doesNotMatch(
    SESSION_FILE_RESOLVER_SOURCE,
    /WHERE\s+(?:ctm_session_id|id)\s*=\s*\?\s+OR\s+agent_session_id\s*=\s*\?/i,
  );
  assert.doesNotMatch(
    CODEX_THREAD_OWNERSHIP_SOURCE,
    /WHERE\s+(?:ctm_session_id|id)\s*=\s*\?\s+OR\s+agent_session_id\s*=\s*\?/i,
  );
  assert.match(CODEX_THREAD_OWNERSHIP_SOURCE, /UNION ALL/);
});

test('message reads fail closed when the canonical off-thread reader is unavailable', () => {
  const messages = functionSource(SERVER_SOURCE, 'apiSessionMessages', '_promptVersionHash');
  assert.match(messages, /reason: 'canonical_reader_unavailable'/);
  assert.match(messages, /Protocol\.pendingConversationEnvelope/);
  assert.doesNotMatch(messages, /parseSessionFiles\(|fs\.readFileSync|fs\.statSync/);
});

function ensureCodexFixture({ resolve, apply } = {}) {
  const live = { id: 'ctm', _providerId: 'codex', _claudeSessionId: 'agent', _providerResumeId: '', cmd: 'codex', cwd: '/work' };
  const deps = {
    getSession: () => live, sessions: new Map([['ctm', live]]), _getReadPoolClient: () => ({}),
    dbModule: { getDbPath: () => '/db' }, serverConfig: { HOME: '/home' }, MEMDA_SESSIONS_DIR: '/memda',
    memdaTranscript: { MEMDA_PROJECT_ENTRY: 'memda' }, console: { warn() {} },
    _runReadPoolOp: async (op, payload) => { assert.equal(op, 'resolveSessionFiles'); return resolve(payload); },
  };
  deps._mainTranscriptReads = require('../lib/main-transcript-reads').createMainTranscriptReads({
    getSession: deps.getSession, applyCodexLink: (...args) => apply(...args),
  });
  // The orchestration under test is the REAL module, adapted onto this fixture's deps. The
  // selected-target classification stays private to the module and is not re-declared here.
  const { createCodexRestoreLinker } = require('../lib/codex-restore-linker');
  const run = createCodexRestoreLinker({
    getReadPoolClient: () => deps._getReadPoolClient(),
    getSession: (id) => deps.getSession(id),
    getStartupTask: () => null, getLiveSessionIds: () => [...deps.sessions.keys()],
    runReadPoolOp: (op, payload, options) => deps._runReadPoolOp(op, payload, options),
    getMainTranscriptReads: () => deps._mainTranscriptReads,
    getDbPath: () => deps.dbModule.getDbPath(),
    upsertSession: (...args) => deps.dbModule.upsertSession(...args),
    getHomeDir: () => deps.serverConfig.HOME,
    memdaSessionsDir: deps.MEMDA_SESSIONS_DIR,
    memdaProjectEntry: deps.memdaTranscript.MEMDA_PROJECT_ENTRY,
    getResolveTimeoutMs: () => Math.max(5_000, Number(deps.serverConfig.CTM_SESSION_FILE_RESOLVE_TIMEOUT_MS) || 30_000),
    existingAgentOwner: () => null, shouldReclaimStandaloneAgentOwner: () => false,
    recordIdentityMismatch: () => {}, runOwnerMutation: (name, operation) => operation(),
    persistStartupTaskResume: () => {}, getSessionStream: () => null, threadTitle: () => '',
    logger: deps.console,
  }).ensure;
  return { live, run };
}

test('restore and stream subscription never scan Codex rollout files on main', async () => {
  const offThread = CODEX_RESTORE_LINKER_SOURCE;
  const restore = functionSource(SERVER_SOURCE, 'restoreNext');

  assert.match(offThread, /await runReadPoolOp\('resolveSessionFiles'/);
  assert.doesNotMatch(offThread, /findCodexThreadForCtmSession|_codexRolloutInfo\(/);
  // The selected pair travels as an argument; it is never read back from the
  // detached startup-pointer write, and an already-linked exact pair still skips the resolver.
  assert.match(restore, /await _ensureCodexThreadLinkOffThread\(t\.session_id, 'restore-codex',\s*\{ selectedIdentity: restoreTask\._codexRestoreTarget \|\| null \}\)/);
  assert.match(restore, /restoreTask = \{ \.\.\.restoreTask, _codexRestoreTarget: \{\s*agentSessionId: choice\.agentSessionId, resumeSessionId: choice\.resumeSessionId,\s*\} \}/);
  assert.match(restore, /if \(restoreAgentType !== 'codex' \|\| restoreChoiceLinked\) \{/);
  assert.match(WS_LIFECYCLE_SOURCE, /await _deps\._ensureCodexThreadLinkOffThread\(msg\.sessionId, 'stream-subscribe'\)/);
  assert.match(WS_TERMINAL_ATTACH_SOURCE, /await _deps\._ensureCodexThreadLinkOffThread\(msg\.sessionId, 'stream-unsubscribe'\)/);
  let release, signal;
  const held = new Promise((yes) => { release = yes; });
  const requested = new Promise((yes) => { signal = yes; });
  let lookups = 0, links = 0;
  const fixture = ensureCodexFixture({ resolve: async () => {
    lookups += 1; signal(); await held;
    return { recoveredCodex: { agentSessionId: 'agent', providerResumeId: '', rolloutPath: '/rollout', thread: { id: 'agent' } } };
  }, apply: (id, session) => { links += 1; session._agentMappingPromise = Promise.resolve(); return true; } });
  const pending = fixture.run('ctm', 'restore-codex');
  await requested;
  assert.equal(links, 0, 'no link before prepared worker result');
  assert.equal(typeof fixture.live._agentMappingPromise.then, 'function');
  release();
  assert.equal((await pending).status, 'linked');
  assert.equal(lookups, 1, 'live hydration uses the original resolver, not a second source lookup');
  assert.equal(links, 1);
});

test('Codex restore defers on resolver failure and retries before spawning a PTY', async () => {
  const offThread = CODEX_RESTORE_LINKER_SOURCE;
  const restore = functionSource(SERVER_SOURCE, 'restoreNext');
  const deferredStart = functionSource(
    SERVER_SOURCE,
    '_startDeferredRestoreSessionNow',
    '_remainingDeferredRestoreCount',
  );

  assert.match(offThread, /status:\s*'unavailable'/);
  assert.match(offThread, /status:\s*'not_found'/);
  assert.match(restore, /codexLink\?\.status\s*===\s*'unavailable'/);
  assert.match(restore, /_codexLinkDeferred:\s*true/);
  assert.match(deferredStart, /task\._codexLinkDeferred/);
  assert.match(deferredStart, /await _ensureCodexThreadLinkOffThread/);
  // The deferred retry re-uses the retained pair, so it re-prepares the SAME threads
  // instead of falling back to discovery.
  assert.match(deferredStart, /await _ensureCodexThreadLinkOffThread\(task\.session_id, 'deferred-restore-codex',\s*\{ selectedIdentity: task\._codexRestoreTarget \|\| null \}\)/);
  assert.ok(
    deferredStart.indexOf('await _ensureCodexThreadLinkOffThread')
      < deferredStart.indexOf('handleCreate(null'),
    'deferred restore must resolve the durable Codex thread before handleCreate',
  );
  let links = 0;
  const fixture = ensureCodexFixture({ resolve: async () => { throw new Error('worker unavailable'); },
    apply: () => { links += 1; return true; } });
  assert.equal((await fixture.run('ctm', 'restore-codex')).status, 'unavailable');
  assert.equal(links, 0, 'worker failure never acknowledges a link or runs an inline resolver');
});

test('session-file read-pool degradation never falls back to the synchronous resolver', async () => {
  const resolver = functionSource(
    SERVER_SOURCE,
    '_resolveAllSessionFilesOffThread',
    '_resolveAllSessionFiles',
  );
  assert.match(resolver, /if \(!_getReadPoolClient\(\)\)\s*\{\s*if \(requireAvailable\) throw unavailable\(\);\s*return \[\];\s*\}/);
  assert.doesNotMatch(resolver, /return _resolveAllSessionFiles\(/);
  const text = require('./helpers/source-slice').extractFunctionSource(SERVER_SOURCE, '_resolveAllSessionFilesOffThread').text;
  const run = new Function('_getReadPoolClient', '_resolveAllSessionFiles', `${text}\nreturn _resolveAllSessionFilesOffThread;`)(
    () => null, () => { assert.fail('unavailable worker must never run the inline resolver'); },
  );
  assert.deepEqual(await run('ctm', ''), [], 'optional presentation keeps its empty/cached fallback');
  await assert.rejects(run('ctm', '', { requireAvailable: true }), { code: 'READ_POOL_UNAVAILABLE', statusCode: 503 });
});

test('restore progress broadcasts are sparse, sliced, and memoized', () => {
  const restoreBroadcast = functionSource(
    SERVER_SOURCE,
    '_broadcastRestoreSessionList',
    'broadcastSessionList',
  );
  assert.match(SERVER_SOURCE,
    /CTM_RESTORE_SESSION_LIST_BROADCAST_MS[\s\S]{0,80}2000,\s*250,\s*10000/);
  assert.match(restoreBroadcast, /buildSlicedPayloads/);
  assert.match(restoreBroadcast, /_lightweightSessionPayloadMemoized/);
  assert.match(restoreBroadcast, /_restoreSessionListBuildInFlight/);
  assert.match(restoreBroadcast, /\.catch\(/);
  assert.match(restoreBroadcast, /\.finally\(/);
  assert.doesNotMatch(restoreBroadcast, /arr\.map\(s => _sessionPayload/);
});

test('Memda restart history clamps each serialized page and reports payload size', () => {
  const sendHistory = functionSource(SERVER_SOURCE, '_sendMemdaSessionHistory');
  assert.match(sendHistory, /Math\.min\(MEMDA_HISTORY_SERIALIZE_MAX_MESSAGES/);
  assert.match(sendHistory, /serializedChars/);
});

test('transcript append resumes from the indexed last sequence without scanning turn history', () => {
  const transcriptSource = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(ROOT, 'lib', 'transcript-store.js')));
  const ingest = functionSource(transcriptSource, '_ingestJsonlFile', '_publishRowCursorSnapshots');
  assert.match(ingest, /ORDER BY seq DESC\s+LIMIT 1/);
  assert.doesNotMatch(ingest, /MAX\(turn_ordinal\)/);
});

test('hot ingest cursor publication uses incremental indexed facts, never full snapshot aggregates', () => {
  const transcriptSource = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(ROOT, 'lib', 'transcript-store.js')));
  const publish = fs.readFileSync(
    path.join(ROOT, 'lib', 'transcript-v2-cursor-publication.js'),
    'utf8',
  );
  const wrapper = functionSource(transcriptSource, 'ingestJsonlFile', 'ftsSearchTranscriptEvents');
  assert.doesNotMatch(publish, /loadSnapshots|session_message_rows|SUM\(CASE WHEN role/);
  assert.match(publish, /rowCursorDelta/);
  assert.doesNotMatch(publish, /COUNT\(\*\)|SUM\(/);
  assert.match(publish, /idx_transcript_events_ctm_id/);
  assert.doesNotMatch(wrapper, /_publishRowCursorSnapshots/);
});

test('transcript ingest defaults keep each write-lock transaction small', () => {
  const transcriptSource = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(ROOT, 'lib', 'transcript-store.js')));
  const ingest = functionSource(transcriptSource, '_ingestJsonlFile', '_publishRowCursorSnapshots');
  assert.match(ingest, /CTM_TRANSCRIPT_INGEST_CHUNK \|\| 50/);
  assert.match(ingest, /CTM_TRANSCRIPT_INGEST_MAX_CHUNK_BYTES \?\? 32 \* 1024/);
  assert.match(ingest, /dynChunk > 5/);
});

// ---------- An adopted Claude PTY is a live usage-ledger root ----------
// After a CTM restart a Claude session that survives by PTY adoption carried only
// `_claudeSessionId`, so it was absent from the usage ledger's live roots and its transcript
// was reached only by the rotating known-file sweep.

test('an adopted Claude session derives its project dir from the session cwd', () => {
  // Run the adoption literal itself (server/parts/53-restore-task.js), so the assertion is about
  // the object the JIT builds, not about the text merely containing a field name.
  const restoreSource = fs.readFileSync(path.join(ROOT, 'server', 'parts', '53-restore-task.js'), 'utf8');
  const literal = /\.\.\.\((agentType === 'claude' && adoptedThreadId) \? (\{[^}]*_claudeProjectDir[^}]*\}) : \{\}\)/.exec(restoreSource);
  assert.ok(literal, 'the adoption literal must set _claudeProjectDir for a Claude thread');
  const buildSession = new Function(
    'agentType', 'adoptedThreadId', 'restoreCwd', 'claudeProjectDirForCwd',
    `return (${literal[1]}) ? Object.assign({}, ${literal[2]}) : {};`,
  );
  const { claudeProjectDirForCwd } = require('../lib/resume-cwd');
  const cwd = '/tmp/example-proj';
  const threadId = 'made-up-adopted-claude-thread';
  const seen = [];
  const session = buildSession('claude', threadId, cwd, (value) => { seen.push(value); return claudeProjectDirForCwd(value); });
  assert.equal(session._claudeSessionId, threadId, 'the adopted thread id is carried as before');
  assert.deepEqual(seen, [cwd], 'the project dir is derived from the session cwd');
  assert.equal(session._claudeProjectDir, claudeProjectDirForCwd(cwd), "equal to the helper's output for that cwd");
  // The Claude encoder turns every non-alphanumeric into '-'; /tmp/example-proj has no JSONL
  // parent, so no realpath rewrite applies. This is the independent check that the ONE shared
  // encoder was used rather than a look-alike.
  assert.equal(path.basename(session._claudeProjectDir), cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  // A Codex thread, a thread-less Claude session, and an unknown cwd gain no project dir.
  assert.deepEqual(buildSession('codex', threadId, cwd, claudeProjectDirForCwd), {});
  assert.deepEqual(buildSession('claude', null, cwd, claudeProjectDirForCwd), {});
  const noCwd = buildSession('claude', threadId, '', claudeProjectDirForCwd);
  assert.equal(noCwd._claudeProjectDir, null, 'an unknown cwd never invents a project dir');
});

test("a Claude session's hook transcript path is a heartbeat token candidate", () => {
  // The composed server view is the splitter's S.-stripped spelling, so the function's one free
  // variable is the bare `_heartbeatTokenFileInfo` map (tools/logical-source/parts/01-collect-header.js).
  const tokenPathSource = require('./helpers/source-slice').extractFunctionSource(SERVER_SOURCE, '_heartbeatTokenPath').text;
  const run = new Function('_heartbeatTokenFileInfo', `${tokenPathSource}\nreturn _heartbeatTokenPath;`)(new Map());
  const hookPath = '/tmp/example-proj/made-up-transcript.jsonl';
  // The hook-reported path (lib/telemetry-receiver.js) is the ONLY candidate an adopted Claude
  // PTY carries, so it must resolve on its own.
  assert.equal(run({ _claudeHookTranscriptPath: hookPath }, 'claude'), hookPath);
  // Existing candidates keep their priority; the hook path is added LAST.
  assert.equal(run({ _tokenJsonlPath: '/a.jsonl', _claudeHookTranscriptPath: hookPath }, 'claude'), '/a.jsonl');
  assert.equal(run({ jsonlPath: '/b.jsonl', _claudeHookTranscriptPath: hookPath }, 'claude'), '/b.jsonl');
  // Codex (and any other agent) is unaffected: the Claude hook path is never a Codex candidate.
  assert.equal(run({ _tokenJsonlPath: '/a.jsonl', _claudeHookTranscriptPath: hookPath }, 'codex'), '/a.jsonl');
  assert.equal(run({ _claudeHookTranscriptPath: hookPath }, 'codex'), '');
  assert.equal(run({ _claudeHookTranscriptPath: hookPath }, 'memda'), '');
});
