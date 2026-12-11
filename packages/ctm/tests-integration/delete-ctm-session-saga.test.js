'use strict';

// The CTM main-loop / DB-lock "once-for-all" fix —
// the deleteCtmSession hard case.
//
// Four groups:
//   A. PARITY (flag OFF) — real db.js, real schema, isolated temp DB. Asserts
//      the flag-off path deletes EXACTLY the same rows across every affected
//      table (core/firehose/telemetry) the single-transaction
//      code did — the #1 requirement per the task brief, since
//      deleteCtmSession deletes real user data.
//   B. SAGA (flag ON, happy path) — synthetic 3-file fixture, lib module
//      exercised directly (lib/delete-ctm-session-saga.js). Core identity is
//      gone immediately after the saga returns; firehose/telemetry rows are
//      cleaned by the saga's own best-effort steps (no reconciler needed).
//   C. CRASH-BETWEEN-DOMAINS — same synthetic fixture, but only the core step
//      runs (simulating a crash/failure before the firehose/telemetry
//      best-effort cleanup executes). Asserts the tombstone-orphan-reconciler
//      (lib/tombstone-orphan-reconciler.js) sweeps the orphaned rows to zero,
//      and that a second sweep is a no-op (idempotent).
//   D. NO OVER-DELETION — deleting session A never touches session B's rows,
//      in any domain, in either the saga or the reconciler path.
//
// Never a bare db.initDb() (project CLAUDE.md hard rule) — every fixture is
// an isolated temp dir, closed + removed in `after`.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const db = require('../db');
const { ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
const { inventoryMemdaHistoryCutoverV2 } = require('../lib/memda-history-cutover-v2');
const {
  runDeleteCtmSessionSaga,
  deleteCoreDomainRows,
  readAgentSourceIds,
} = require('../lib/delete-ctm-session-saga');
const { sweepTombstoneOrphans, sweepUntilConverged } = require('../lib/tombstone-orphan-reconciler');
const tempDb = require('../tests/helpers/temp-db');
const domainMigration = require('../lib/domain-split-migration');
const { ensureDelegatePrefMirrorSchema } = require('../lib/migrations/v48-delegate-pref-mirror');
// The launch-generation migration is v52 after the pinned-main reconciliation (main owns v51 for the
// native lead transport schema), so this fixture uses that module's schema-only ensure: it needs the
// generation TABLE on the flag-off base file, not a version stamp, a floor seed or the native step.
const { ensureCodingSessionLaunchGenerationSchema } = require('../lib/migrations/v52-coding-session-launch-generations');
// The prompt-origin journal + coverage DDL, applied schema-only to the flag-off
// base file (see the before() hook).
const { ensurePromptOriginSchema } = require('../lib/migrations/v62-prompt-origin');

// ---------------------------------------------------------------------------
// Group A helpers — real db.js schema
// ---------------------------------------------------------------------------

let parityDir;
let savedParitySplitFlag;

before(() => {
  parityDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-delete-saga-parity-'));
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  // The parity tests below describe the PRE-split single-file topology. The split is
  // default-ON, so that has to be pinned with the explicit kill switch — otherwise a fresh
  // DB enrolls and flips at initDb and the "same rows in the same file" premise is void.
  savedParitySplitFlag = process.env.CTM_DB_DOMAIN_SPLIT;
  process.env.CTM_DB_DOMAIN_SPLIT = '0';
  tempDb.cloneDb(parityDir, { name: "t.db", dbModule: db });
  for (const domain of ['core', 'telemetry']) { try { domainMigration.rollbackFlip(db.getDb(), domain); } catch {} }
  ensureDelegatePrefMirrorSchema({ getDb: () => db.getDb(), includeLaunchOwnerColumns: true });
  // The template was built with the split ON, so the launch-generation table was created in
  // the sibling core.db; a rollback-flipped base file needs that schema re-applied against it for the
  // flag-off path to be the real thing (same reason as the v48 ensure above). The generation
  // migration's own getDb is dbFor(), i.e. the base file once the split flag is off — and the
  // schema-only ensure is what this fixture needs: the table without a stamp, a floor seed or the
  // native transport step.
  ensureCodingSessionLaunchGenerationSchema({ getDb: () => db.getDb() });
  // The SAME reason again. The parity test below writes REAL prompt-origin journal
  // and coverage rows through lib/prompt-origin-store.js, and the flag-off delete path sweeps them off
  // this base file. The clone template was built with the split ON, so v62's two tables were created in
  // the sibling core.db; a rollback-flipped base file must have that schema re-applied or the writer (and
  // the sweep) fail with `no such table: ctm_prompt_origins`. Schema-only on purpose: `getDb()` is the
  // real base handle the flag-off path uses, and PROMPT_ORIGIN_DDL is CREATE ... IF NOT EXISTS, so there
  // is no bare initDb, no version stamp and no floor seed here.
  ensurePromptOriginSchema({ getDb: () => db.getDb() });
});

after(() => {
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  if (savedParitySplitFlag === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
  else process.env.CTM_DB_DOMAIN_SPLIT = savedParitySplitFlag;
  try { fs.rmSync(parityDir, { recursive: true, force: true }); } catch {}
});

// Every table deleteCtmSession touches, keyed by ctm_session_id
// (or agent-session-derived sourceIds where the original used sourceIds).
const PARITY_TABLES = [
  ['startup_tasks', 'ctm_session_id'],
  ['prompt_queues', 'ctm_session_id'],
  ['runtime_tasks', 'ctm_session_id'],
  ['session_messages', 'ctm_session_id'],
  ['transcript_events', 'ctm_session_id'],
  ['transcript_files', 'ctm_session_id'],
  ['session_analyses', 'ctm_session_id'],
  ['conversation_text_items_v2', 'session_id'],
  ['conversation_item_placement_v2', 'session_id'],
  ['conversation_session_generation_v2', 'session_id'],
  ['conversation_projection_outbox_v2', 'session_id'],
  ['conversation_session_cutover_v2', 'session_id'],
  ['conversation_import_stage_v2', 'session_id'],
];

function seedParitySession(d, ctmId, agentId) {
  d.prepare("INSERT INTO ctm_sessions (id, provider, created_at) VALUES (?,?,?)").run(ctmId, 'claude', new Date().toISOString());
  d.prepare(`
    INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, provider, created_at)
    VALUES (?,?,?,?,?)
  `).run(agentId, ctmId, `/tmp/${agentId}.jsonl`, 'claude', new Date().toISOString());
  d.prepare('INSERT INTO startup_tasks (ctm_session_id) VALUES (?)').run(ctmId);
  d.prepare('INSERT INTO prompt_queues (ctm_session_id) VALUES (?)').run(ctmId);
  d.prepare('INSERT INTO runtime_tasks (task_id, ctm_session_id, kind, started_at, updated_at) VALUES (?,?,?,?,?)')
    .run(`${ctmId}-task`, ctmId, 'tool', Date.now(), Date.now());
  d.prepare(`INSERT INTO delegate_pref_mirror
    (scope_key,agent,lane,model,route_id,identity_id,display,effort,updated_at,mirrored_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(`session:${ctmId}`, 'claude', 'native', 'session-model', '', '', '', '', null, 'now');
  d.prepare(`INSERT OR IGNORE INTO delegate_pref_mirror
    (scope_key,agent,lane,model,route_id,identity_id,display,effort,updated_at,mirrored_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run('default:claude', 'claude', 'native', 'default-model', '', '', '', '', null, 'now');
  d.prepare(`INSERT INTO session_subagent_pick_launch
    (ctm_session_id,agent,kind,model,source,origin,reason,route_id,launched_at,process_generation,harness,provider_thread_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(ctmId, 'claude', 'native', 'session-model', 'test', 'test', '', '', 'now', 1, 'claude-code', null);
  // The durable launch-generation counter is session-scoped control state with no FK
  // (an id is reserved before its ctm_sessions row exists), so only the explicit cleanup list
  // can retire it — the cascade never sees it.
  d.prepare(`INSERT INTO coding_session_launch_generations
    (ctm_session_id, generation, retired_through_generation, last_reserved_generation)
    VALUES (?,?,?,?)`).run(ctmId, 7, 0, 7);
  const insMsg = d.prepare('INSERT INTO session_messages (ctm_session_id, message_index, role, content) VALUES (?,?,?,?)');
  const insFts = d.prepare('INSERT INTO session_messages_fts(rowid, content) VALUES (?,?)');
  for (let i = 0; i < 2; i++) {
    const r = insMsg.run(ctmId, i, 'user', `msg ${ctmId} ${i}`);
    insFts.run(r.lastInsertRowid, `msg ${ctmId} ${i}`);
  }
  // transcript_events.ctm_session_id is matched against sourceIds (ctmId +
  // every agent_session_id) by the original code's cleanupBySource — insert
  // one row keyed each way to exercise both.
  const insEvt = d.prepare(`
    INSERT INTO transcript_events (ctm_session_id, agent_session_id, jsonl_path, seq, role, content, event_hash)
    VALUES (?,?,?,?,?,?,?)
  `);
  insEvt.run(ctmId, agentId, `/tmp/${agentId}.jsonl`, 0, 'user', 'hello', `${ctmId}-hash-0`);
  insEvt.run(agentId, agentId, `/tmp/${agentId}.jsonl`, 1, 'assistant', 'world', `${ctmId}-hash-1`);
  d.prepare('INSERT INTO transcript_files (jsonl_path, agent_session_id, ctm_session_id) VALUES (?,?,?)')
    .run(`/tmp/${agentId}.jsonl`, agentId, ctmId);
  db.upsertSessionAnalysis({ session_id: ctmId, title: `analysis ${ctmId}` });

  ensureConversationStoreV2(d);
  inventoryMemdaHistoryCutoverV2(d, {
    sessions: [{ sessionId: ctmId, sourceId: `memda:${ctmId}` }],
    nowMs: 1_000,
  });
  const stableKey = `v2-${ctmId}`;
  const hash = Buffer.alloc(32, ctmId.charCodeAt(0));
  d.prepare(`INSERT INTO conversation_text_items_v2(
    stable_key,session_id,turn_id,kind,text,content_hash,provider,created_at_ms
  ) VALUES (?,?,?,?,?,?,?,?)`).run(
    stableKey, ctmId, `turn-${ctmId}`, 'user_prompt', `v2 ${ctmId}`, hash, 'memda', 1_000,
  );
  d.prepare(`INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key)
    VALUES (?,?,?)`).run(ctmId, stableKey, '0001');
  d.prepare(`INSERT INTO conversation_session_generation_v2(
    session_id,generation,source_id,source_fingerprint,parser_version,updated_at_ms
  ) VALUES (?,?,?,?,?,?)`).run(ctmId, 2, `memda:${ctmId}`, 'fixture', 1, 1_000);
  d.prepare(`INSERT INTO conversation_projection_outbox_v2(
    stable_key,session_id,change_kind,content_hash,created_at_ms
  ) VALUES (?,?,?,?,?)`).run(stableKey, ctmId, 'new', hash, 1_000);
  d.prepare(`INSERT INTO conversation_import_stage_v2(
    session_id,import_generation,stable_key,turn_id,kind,text,content_hash,provider,created_at_ms,position_key
  ) VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
    ctmId, 1, `stage-${ctmId}`, `turn-${ctmId}`, 'user_prompt', `stage ${ctmId}`,
    hash, 'memda', 1_000, '0001',
  );
  d.prepare(`INSERT INTO conversation_ingest_cursor_v2(
    source_id,provider,source_fingerprint,byte_offset,source_size,parser_version,accepted_digest,updated_at_ms
  ) VALUES (?,?,?,?,?,?,?,?)`).run(`memda:${ctmId}`, 'memda', 'fixture', 1, 1, 1, hash, 1_000);
}

function countAll(d) {
  const out = {};
  for (const [table] of PARITY_TABLES) {
    out[table] = d.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c;
  }
  out.agent_sessions = d.prepare('SELECT COUNT(*) c FROM agent_sessions').get().c;
  out.ctm_sessions = d.prepare('SELECT COUNT(*) c FROM ctm_sessions').get().c;
  out.session_messages_fts = d.prepare('SELECT COUNT(*) c FROM session_messages_fts').get().c;
  out.session_analyses_fts = d.prepare('SELECT COUNT(*) c FROM session_analyses_fts').get().c;
  out.conversation_ingest_cursor_v2 = d.prepare('SELECT COUNT(*) c FROM conversation_ingest_cursor_v2').get().c;
  return out;
}

test('A. parity (flag OFF): deleteCtmSession deletes exactly the same rows the single-transaction path did', () => {
  assert.equal(process.env.CTM_DB_DOMAIN_SPLIT, '0', 'flag must be off for this test');
  const d = db.getDb();
  seedParitySession(d, 'PS1', 'PS1-agent');
  seedParitySession(d, 'PS2', 'PS2-agent');

  const before_ = countAll(d);
  assert.equal(before_.ctm_sessions, 2);
  assert.equal(before_.transcript_events, 4);

  db.deleteCtmSession('PS1');

  const after_ = countAll(d);
  // PS1 fully gone from every table.
  assert.equal(d.prepare("SELECT COUNT(*) c FROM ctm_sessions WHERE id='PS1'").get().c, 0);
  assert.equal(d.prepare("SELECT COUNT(*) c FROM agent_sessions WHERE ctm_session_id='PS1'").get().c, 0, 'cascade removed agent_sessions');
  for (const [table, col] of PARITY_TABLES) {
    assert.equal(
      d.prepare(`SELECT COUNT(*) c FROM ${table} WHERE ${col}='PS1'`).get().c, 0,
      `${table} still has PS1 rows`
    );
  }
  assert.equal(d.prepare("SELECT COUNT(*) c FROM transcript_events WHERE ctm_session_id='PS1-agent'").get().c, 0, 'agent-id-keyed transcript_events row removed too');
  assert.equal(d.prepare("SELECT COUNT(*) c FROM conversation_ingest_cursor_v2 WHERE source_id='memda:PS1'").get().c, 0, 'v2 source cursor removed too');
  assert.equal(d.prepare("SELECT COUNT(*) c FROM delegate_pref_mirror WHERE scope_key='session:PS1'").get().c, 0, 'retired session preference removed');
  assert.equal(d.prepare("SELECT COUNT(*) c FROM session_subagent_pick_launch WHERE ctm_session_id='PS1'").get().c, 0, 'retired launch owner removed');
  // The flag-off single-transaction path must retire the launch-generation row too
  // (it has no FK, so nothing else would ever delete it).
  assert.equal(d.prepare("SELECT COUNT(*) c FROM coding_session_launch_generations WHERE ctm_session_id='PS1'").get().c, 0, 'retired launch generation removed');
  assert.equal(d.prepare("SELECT generation FROM coding_session_launch_generations WHERE ctm_session_id='PS2'").get().generation, 7, 'the other session launch generation is preserved');
  assert.equal(d.prepare("SELECT COUNT(*) c FROM delegate_pref_mirror WHERE scope_key='default:claude'").get().c, 1, 'global default preference is preserved');

  // PS2 fully intact — exact row counts unchanged.
  assert.equal(after_.ctm_sessions, before_.ctm_sessions - 1);
  assert.equal(after_.session_messages, before_.session_messages - 2);
  assert.equal(after_.session_messages_fts, before_.session_messages_fts - 2, 'FTS shrank in lockstep');
  assert.equal(after_.transcript_events, before_.transcript_events - 2, 'both PS1-keyed transcript_events rows removed (ctm id + agent id)');
  assert.equal(after_.transcript_files, before_.transcript_files - 1);
  assert.equal(after_.session_analyses, before_.session_analyses - 1);
  assert.equal(after_.session_analyses_fts, before_.session_analyses_fts - 1);
  assert.equal(d.prepare("SELECT COUNT(*) c FROM session_analyses WHERE ctm_session_id='PS2'").get().c, 1, 'PS2 analysis intact');
  assert.ok(d.prepare("SELECT 1 FROM ctm_sessions WHERE id='PS2'").get(), 'PS2 ctm_sessions row present');
});

// The prompt-origin journal and
// its per-provider-lifetime coverage ledger are keyed by the session itself with NO FK, so only the
// explicit CORE_CLEANUP_TABLES sweep can retire them. Both delete paths run on the SAME real,
// tempDb.cloneDb-built core handle (never a bare initDb): the flag-off `deleteCtmSession` path and the
// saga's own core step. A retired session's rows must be gone while its sibling's survive.
test('A2. retiring a session sweeps its prompt-origin journal + coverage, in both delete paths', () => {
  assert.equal(process.env.CTM_DB_DOMAIN_SPLIT, '0', 'flag must be off for this test');
  const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
  const { recordPromptOrigin, recordPromptOriginCoverage } = require('../lib/prompt-origin-store');
  const d = db.getDb();
  const origins = (id) => d.prepare('SELECT COUNT(*) c FROM ctm_prompt_origins WHERE ctm_session_id=?').get(id).c;
  const coverage = (id) => d.prepare('SELECT COUNT(*) c FROM ctm_prompt_origin_coverage WHERE ctm_session_id=?').get(id).c;

  const seed = (id, agentId) => {
    d.prepare('INSERT INTO ctm_sessions (id, provider, created_at) VALUES (?,?,?)')
      .run(id, 'claude', new Date().toISOString());
    // The REAL writer, so the schema + revision rules this test depends on are the shipped ones.
    recordPromptOrigin(d, {
      origin_id: `origin-${id}`,
      ctm_session_id: id,
      provider_session_id: agentId,
      process_generation: 1,
      actor: 'owner',
      // A CLOSED-vocabulary pair: the CTM actor/source map allows owner -> owner_ui | owner_terminal |
      // owner_phone. The fixture's intent is an owner prompt from the CLI, which is `owner_terminal`;
      // 'cli' was never a legal source and only proved the writer's own validation.
      source: 'owner_terminal',
      text_sha256: sourceTextSha256(`prompt ${id}`),
      coverage_epoch: 'epoch-1',
    });
    recordPromptOriginCoverage(d, {
      ctm_session_id: id, provider_session_id: agentId, process_generation: 1,
      coverage_epoch: 'epoch-1', state: 'covered',
    });
    assert.equal(origins(id), 1);
    assert.equal(coverage(id), 1);
  };

  // ── path 1: the flag-off deleteCtmSession path ────────────────────────────────────────────────
  seed('PJ1', 'PJ1-agent');
  seed('PJ2', 'PJ2-agent');
  db.deleteCtmSession('PJ1');
  assert.equal(origins('PJ1'), 0, 'retired session origin journal removed (flag-off path)');
  assert.equal(coverage('PJ1'), 0, 'retired session coverage ledger removed (flag-off path)');
  assert.equal(origins('PJ2'), 1, 'sibling origin journal preserved');
  assert.equal(coverage('PJ2'), 1, 'sibling coverage ledger preserved');
  assert.equal(
    d.prepare('SELECT COUNT(*) c FROM ctm_prompt_origins WHERE origin_id=?').get('origin-PJ2').c, 1,
    'the sibling row is the same one, not a re-seed',
  );

  // ── path 2: the saga's own core-domain step on the same real handle ───────────────────────────
  seed('PJ3', 'PJ3-agent');
  seed('PJ4', 'PJ4-agent');
  deleteCoreDomainRows(d, 'PJ3', ['PJ3', 'PJ3-agent']);
  assert.equal(origins('PJ3'), 0, 'retired session origin journal removed (saga core step)');
  assert.equal(coverage('PJ3'), 0, 'retired session coverage ledger removed (saga core step)');
  assert.equal(origins('PJ4'), 1, 'sibling origin journal preserved (saga core step)');
  assert.equal(coverage('PJ4'), 1, 'sibling coverage ledger preserved (saga core step)');
});

// ---------------------------------------------------------------------------
// Groups B-D — synthetic 3-file fixture, lib modules exercised directly
// ---------------------------------------------------------------------------

function openFixtureHandle(dbPath) {
  const d = new Database(dbPath);
  d.pragma('journal_mode = WAL');
  d.pragma('foreign_keys = ON');
  return d;
}

function buildCoreSchema(d) {
  d.exec(`
    CREATE TABLE ctm_sessions (
      id TEXT PRIMARY KEY,
      title TEXT DEFAULT ''
    );
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY,
      ctm_session_id TEXT,
      jsonl_path TEXT DEFAULT '',
      FOREIGN KEY (ctm_session_id) REFERENCES ctm_sessions(id) ON DELETE CASCADE
    );
    CREATE TABLE startup_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT
    );
    CREATE TABLE prompt_queues (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT
    );
    CREATE TABLE runtime_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT
    );
    CREATE TABLE delegate_pref_mirror (
      scope_key TEXT PRIMARY KEY, agent TEXT NOT NULL, lane TEXT NOT NULL, model TEXT NOT NULL DEFAULT '',
      route_id TEXT NOT NULL DEFAULT '', identity_id TEXT NOT NULL DEFAULT '', display TEXT NOT NULL DEFAULT '',
      effort TEXT NOT NULL DEFAULT '', updated_at TEXT, mirrored_at TEXT NOT NULL
    );
    CREATE TABLE session_subagent_pick_launch (
      ctm_session_id TEXT PRIMARY KEY, agent TEXT NOT NULL, kind TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '', origin TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '', route_id TEXT NOT NULL DEFAULT '', launched_at TEXT NOT NULL,
      process_generation INTEGER, harness TEXT, provider_thread_id TEXT
    );
    -- durable launch-generation counter (CORE_CLEANUP_TABLES entry; no FK by design).
    CREATE TABLE coding_session_launch_generations (
      ctm_session_id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL CHECK(generation >= 0),
      retired_through_generation INTEGER NOT NULL DEFAULT 0 CHECK(retired_through_generation >= 0),
      last_reserved_generation INTEGER NOT NULL DEFAULT 0 CHECK(last_reserved_generation >= 0)
    );
    CREATE INDEX idx_agent_ctm ON agent_sessions(ctm_session_id);
  `);
}

function buildFirehoseSchema(d) {
  d.exec(`
    CREATE TABLE session_message_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT ''
    );
    CREATE VIRTUAL TABLE session_message_rows_fts USING fts5(text, content='session_message_rows', content_rowid='id');
    CREATE TRIGGER session_message_rows_ai AFTER INSERT ON session_message_rows BEGIN
      INSERT INTO session_message_rows_fts(rowid, text) VALUES (new.id, new.text);
    END;
    CREATE TRIGGER session_message_rows_ad AFTER DELETE ON session_message_rows BEGIN
      INSERT INTO session_message_rows_fts(session_message_rows_fts, rowid, text) VALUES('delete', old.id, old.text);
    END;

    CREATE TABLE session_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT ''
    );
    CREATE VIRTUAL TABLE session_messages_fts USING fts5(content, content='', contentless_delete=1);

    CREATE TABLE session_message_rows_generations (
      ctm_session_id TEXT PRIMARY KEY,
      generation INTEGER DEFAULT 0
    );
    CREATE TABLE memda_history_projection_manifests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT
    );
    CREATE TABLE transcript_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT NOT NULL,
      seq INTEGER DEFAULT 0,
      payload TEXT DEFAULT '{}'
    );
    CREATE TABLE transcript_row_backfill_cursors (
      ctm_session_id TEXT PRIMARY KEY,
      max_event_id INTEGER DEFAULT 0
    );
    CREATE TABLE transcript_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT NOT NULL,
      path TEXT DEFAULT ''
    );
    CREATE TABLE conversation_text_items_v2 (
      item_id INTEGER PRIMARY KEY AUTOINCREMENT,
      stable_key TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL,
      text TEXT NOT NULL
    );
    CREATE TABLE conversation_item_placement_v2 (
      session_id TEXT NOT NULL,
      stable_key TEXT NOT NULL,
      position_key TEXT NOT NULL,
      PRIMARY KEY(session_id,stable_key)
    );
    CREATE TABLE conversation_ingest_cursor_v2 (source_id TEXT PRIMARY KEY);
    CREATE TABLE conversation_session_generation_v2 (session_id TEXT PRIMARY KEY);
    CREATE TABLE conversation_projection_outbox_v2 (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT, stable_key TEXT, session_id TEXT
    );
    CREATE TABLE conversation_session_cutover_v2 (session_id TEXT PRIMARY KEY);
    CREATE TABLE conversation_import_stage_v2 (
      session_id TEXT NOT NULL, import_generation INTEGER NOT NULL, stable_key TEXT NOT NULL,
      PRIMARY KEY(session_id,import_generation,stable_key)
    );
    -- The delete log the saga must
    -- append to BEFORE deleting the session's outbox rows.
    CREATE TABLE conversation_projection_deletes_v2 (
      delete_id     INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id    TEXT NOT NULL,
      stable_key    TEXT,
      deleted_at_ms INTEGER NOT NULL,
      published_at_ms INTEGER
    );
  `);
}

function buildTelemetrySchema(d) {
  d.exec(`
    CREATE TABLE session_analyses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT NOT NULL,
      title TEXT DEFAULT ''
    );
    CREATE VIRTUAL TABLE session_analyses_fts USING fts5(title, content='', contentless_delete=1);
  `);
}

function seedFixtureSession({ core, firehose, telemetry }, ctmId, agentId) {
  core.prepare('INSERT INTO ctm_sessions (id, title) VALUES (?, ?)').run(ctmId, `title ${ctmId}`);
  core.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path) VALUES (?,?,?)')
    .run(agentId, ctmId, `/tmp/${agentId}.jsonl`);
  core.prepare('INSERT INTO startup_tasks (ctm_session_id) VALUES (?)').run(ctmId);
  core.prepare('INSERT INTO prompt_queues (ctm_session_id) VALUES (?)').run(ctmId);
  core.prepare('INSERT INTO runtime_tasks (ctm_session_id) VALUES (?)').run(ctmId);
  core.prepare(`INSERT INTO delegate_pref_mirror
    (scope_key,agent,lane,model,mirrored_at) VALUES (?,?,?,?,?)`).run(`session:${ctmId}`, 'claude', 'native', 'session-model', 'now');
  core.prepare(`INSERT OR IGNORE INTO delegate_pref_mirror
    (scope_key,agent,lane,model,mirrored_at) VALUES (?,?,?,?,?)`).run('default:claude', 'claude', 'native', 'default-model', 'now');
  core.prepare(`INSERT INTO session_subagent_pick_launch
    (ctm_session_id,agent,kind,model,launched_at,process_generation,harness,provider_thread_id)
    VALUES (?,?,?,?,?,?,?,?)`).run(ctmId, 'claude', 'native', 'session-model', 'now', 1, 'claude-code', null);
  core.prepare(`INSERT INTO coding_session_launch_generations
    (ctm_session_id, generation, retired_through_generation, last_reserved_generation)
    VALUES (?, 9, 0, 9)`).run(ctmId);

  const insRow = firehose.prepare('INSERT INTO session_message_rows (ctm_session_id, text) VALUES (?, ?)');
  insRow.run(ctmId, `row ${ctmId} a`);
  insRow.run(ctmId, `row ${ctmId} b`);
  const insMsg = firehose.prepare('INSERT INTO session_messages (ctm_session_id, content) VALUES (?, ?)');
  const insMsgFts = firehose.prepare('INSERT INTO session_messages_fts(rowid, content) VALUES (?, ?)');
  for (let i = 0; i < 2; i++) {
    const r = insMsg.run(ctmId, `msg ${ctmId} ${i}`);
    insMsgFts.run(r.lastInsertRowid, `msg ${ctmId} ${i}`);
  }
  firehose.prepare('INSERT INTO session_message_rows_generations (ctm_session_id, generation) VALUES (?, 1)').run(ctmId);
  firehose.prepare('INSERT INTO memda_history_projection_manifests (ctm_session_id) VALUES (?)').run(ctmId);
  // one row keyed by the ctm id, one by the agent id — matches how the
  // original code matches against sourceIds (ctmId + every agent_session_id).
  firehose.prepare('INSERT INTO transcript_events (ctm_session_id, seq) VALUES (?, 0)').run(ctmId);
  firehose.prepare('INSERT INTO transcript_events (ctm_session_id, seq) VALUES (?, 1)').run(agentId);
  firehose.prepare('INSERT INTO transcript_row_backfill_cursors (ctm_session_id, max_event_id) VALUES (?, 0)').run(ctmId);
  firehose.prepare('INSERT INTO transcript_files (ctm_session_id, path) VALUES (?, ?)').run(ctmId, `/tmp/${agentId}.jsonl`);
  firehose.prepare('INSERT INTO conversation_text_items_v2(stable_key,session_id,text) VALUES (?,?,?)')
    .run(`v2-${ctmId}`, ctmId, `v2 ${ctmId}`);
  firehose.prepare('INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key) VALUES (?,?,?)')
    .run(ctmId, `v2-${ctmId}`, '0001');
  firehose.prepare('INSERT INTO conversation_ingest_cursor_v2(source_id) VALUES (?)').run(`memda:${ctmId}`);
  firehose.prepare('INSERT INTO conversation_ingest_cursor_v2(source_id) VALUES (?)').run(`codex:${agentId}`);
  firehose.prepare('INSERT INTO conversation_session_generation_v2(session_id) VALUES (?)').run(ctmId);
  firehose.prepare('INSERT INTO conversation_projection_outbox_v2(stable_key,session_id) VALUES (?,?)')
    .run(`v2-${ctmId}`, ctmId);
  firehose.prepare('INSERT INTO conversation_session_cutover_v2(session_id) VALUES (?)').run(ctmId);
  firehose.prepare(`INSERT INTO conversation_import_stage_v2(session_id,import_generation,stable_key)
    VALUES (?,1,?)`).run(ctmId, `stage-${ctmId}`);

  const insAnalysis = telemetry.prepare('INSERT INTO session_analyses (ctm_session_id, title) VALUES (?, ?)');
  const insAnalysisFts = telemetry.prepare('INSERT INTO session_analyses_fts(rowid, title) VALUES (?, ?)');
  const r = insAnalysis.run(ctmId, `analysis ${ctmId}`);
  insAnalysisFts.run(r.lastInsertRowid, `analysis ${ctmId}`);
}

function makeSyntheticFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-delete-saga-fixture-'));
  const core = openFixtureHandle(path.join(dir, 'core.db'));
  const firehose = openFixtureHandle(path.join(dir, 'firehose.db'));
  const telemetry = openFixtureHandle(path.join(dir, 'telemetry.db'));
  buildCoreSchema(core);
  buildFirehoseSchema(firehose);
  buildTelemetrySchema(telemetry);
  seedFixtureSession({ core, firehose, telemetry }, 'S1', 'S1-agent');
  seedFixtureSession({ core, firehose, telemetry }, 'S2', 'S2-agent');
  return {
    dir,
    core, firehose, telemetry,
    close() {
      for (const h of [core, firehose, telemetry]) { try { h.close(); } catch {} }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    },
  };
}

function fixtureCounts(fx) {
  return {
    ctm_sessions: fx.core.prepare('SELECT COUNT(*) c FROM ctm_sessions').get().c,
    agent_sessions: fx.core.prepare('SELECT COUNT(*) c FROM agent_sessions').get().c,
    startup_tasks: fx.core.prepare('SELECT COUNT(*) c FROM startup_tasks').get().c,
    prompt_queues: fx.core.prepare('SELECT COUNT(*) c FROM prompt_queues').get().c,
    runtime_tasks: fx.core.prepare('SELECT COUNT(*) c FROM runtime_tasks').get().c,
    coding_session_launch_generations: fx.core.prepare('SELECT COUNT(*) c FROM coding_session_launch_generations').get().c,
    session_message_rows: fx.firehose.prepare('SELECT COUNT(*) c FROM session_message_rows').get().c,
    session_message_rows_fts: fx.firehose.prepare('SELECT COUNT(*) c FROM session_message_rows_fts').get().c,
    session_messages: fx.firehose.prepare('SELECT COUNT(*) c FROM session_messages').get().c,
    session_messages_fts: fx.firehose.prepare('SELECT COUNT(*) c FROM session_messages_fts').get().c,
    session_message_rows_generations: fx.firehose.prepare('SELECT COUNT(*) c FROM session_message_rows_generations').get().c,
    memda_history_projection_manifests: fx.firehose.prepare('SELECT COUNT(*) c FROM memda_history_projection_manifests').get().c,
    transcript_events: fx.firehose.prepare('SELECT COUNT(*) c FROM transcript_events').get().c,
    transcript_row_backfill_cursors: fx.firehose.prepare('SELECT COUNT(*) c FROM transcript_row_backfill_cursors').get().c,
    transcript_files: fx.firehose.prepare('SELECT COUNT(*) c FROM transcript_files').get().c,
    conversation_text_items_v2: fx.firehose.prepare('SELECT COUNT(*) c FROM conversation_text_items_v2').get().c,
    conversation_item_placement_v2: fx.firehose.prepare('SELECT COUNT(*) c FROM conversation_item_placement_v2').get().c,
    conversation_ingest_cursor_v2: fx.firehose.prepare('SELECT COUNT(*) c FROM conversation_ingest_cursor_v2').get().c,
    conversation_session_generation_v2: fx.firehose.prepare('SELECT COUNT(*) c FROM conversation_session_generation_v2').get().c,
    conversation_projection_outbox_v2: fx.firehose.prepare('SELECT COUNT(*) c FROM conversation_projection_outbox_v2').get().c,
    conversation_session_cutover_v2: fx.firehose.prepare('SELECT COUNT(*) c FROM conversation_session_cutover_v2').get().c,
    conversation_import_stage_v2: fx.firehose.prepare('SELECT COUNT(*) c FROM conversation_import_stage_v2').get().c,
    session_analyses: fx.telemetry.prepare('SELECT COUNT(*) c FROM session_analyses').get().c,
    session_analyses_fts: fx.telemetry.prepare('SELECT COUNT(*) c FROM session_analyses_fts').get().c,
  };
}

test('B. saga (flag ON happy path): core identity gone immediately; firehose/telemetry cleaned by the saga itself', () => {
  const fx = makeSyntheticFixture();
  try {
    const before_ = fixtureCounts(fx);
    assert.equal(before_.ctm_sessions, 2);
    assert.equal(before_.transcript_events, 4);

    const tombstoned = [];
    const jsonlPaths = runDeleteCtmSessionSaga({
      core: fx.core, firehose: fx.firehose, telemetry: fx.telemetry,
      ctmSessionId: 'S1',
      tombstone: (id, sourceIds) => tombstoned.push({ id, sourceIds }),
    });

    assert.deepEqual(jsonlPaths, ['/tmp/S1-agent.jsonl']);
    assert.equal(tombstoned.length, 1);
    assert.deepEqual(tombstoned[0].sourceIds.sort(), ['S1', 'S1-agent'].sort());

    // The saga's core-delete step also wrote a DURABLE tombstone row
    // (core.db, atomic with the ctm_sessions delete) — independent of the
    // in-memory `tombstone` callback above.
    const tombstoneRow = fx.core.prepare('SELECT source_ids, deleted_at FROM ctm_session_tombstones WHERE ctm_session_id = ?').get('S1');
    assert.ok(tombstoneRow, 'durable tombstone row written for S1');
    assert.deepEqual(JSON.parse(tombstoneRow.source_ids).sort(), ['S1', 'S1-agent'].sort());
    assert.ok(Number.isFinite(tombstoneRow.deleted_at) && tombstoneRow.deleted_at > 0);
    assert.equal(fx.core.prepare("SELECT COUNT(*) c FROM ctm_session_tombstones WHERE ctm_session_id='S2'").get().c, 0, 'S2 never tombstoned');

    // Core identity gone immediately.
    assert.equal(fx.core.prepare("SELECT COUNT(*) c FROM ctm_sessions WHERE id='S1'").get().c, 0);
    assert.equal(fx.core.prepare("SELECT COUNT(*) c FROM agent_sessions WHERE ctm_session_id='S1'").get().c, 0, 'cascade');
    assert.equal(fx.core.prepare("SELECT COUNT(*) c FROM delegate_pref_mirror WHERE scope_key='session:S1'").get().c, 0, 'retirement removes only the session-scoped mirror');
    assert.equal(fx.core.prepare("SELECT COUNT(*) c FROM session_subagent_pick_launch WHERE ctm_session_id='S1'").get().c, 0, 'retirement removes the launch lifetime owner');
    assert.equal(fx.core.prepare("SELECT COUNT(*) c FROM coding_session_launch_generations WHERE ctm_session_id='S1'").get().c, 0, 'retirement removes the launch generation counter');
    assert.equal(fx.core.prepare("SELECT COUNT(*) c FROM delegate_pref_mirror WHERE scope_key='default:claude'").get().c, 1, 'retirement preserves global defaults');
    assert.equal(fx.core.prepare("SELECT COUNT(*) c FROM delegate_pref_mirror WHERE scope_key='session:S2'").get().c, 1, 'retirement preserves the other session preference');
    assert.equal(fx.core.prepare("SELECT COUNT(*) c FROM session_subagent_pick_launch WHERE ctm_session_id='S2'").get().c, 1, 'retirement preserves the other launch owner');
    assert.equal(fx.core.prepare("SELECT generation FROM coding_session_launch_generations WHERE ctm_session_id='S2'").get().generation, 9, 'retirement preserves the other launch generation');

    const after_ = fixtureCounts(fx);
    assert.equal(after_.coding_session_launch_generations, before_.coding_session_launch_generations - 1);
    assert.equal(after_.session_message_rows, before_.session_message_rows - 2);
    assert.equal(after_.session_message_rows_fts, before_.session_message_rows_fts - 2, 'trigger-maintained FTS follows content delete');
    assert.equal(after_.session_messages, before_.session_messages - 2);
    assert.equal(after_.session_messages_fts, before_.session_messages_fts - 2);
    assert.equal(after_.transcript_events, before_.transcript_events - 2, 'both ctm-id and agent-id keyed rows removed');
    assert.equal(after_.transcript_files, before_.transcript_files - 1);
    for (const table of [
      'conversation_text_items_v2', 'conversation_item_placement_v2',
      'conversation_session_generation_v2',
      'conversation_projection_outbox_v2', 'conversation_session_cutover_v2',
      'conversation_import_stage_v2',
    ]) assert.equal(after_[table], before_[table] - 1, `${table} follows the deleted session`);
    assert.equal(after_.conversation_ingest_cursor_v2,
      before_.conversation_ingest_cursor_v2 - 2, 'all provider cursors for the owner and agent are deleted');
    assert.equal(after_.session_analyses, before_.session_analyses - 1);
    assert.equal(after_.session_analyses_fts, before_.session_analyses_fts - 1);

    // Fully intact everywhere.
    assert.equal(fx.core.prepare("SELECT COUNT(*) c FROM ctm_sessions WHERE id='S2'").get().c, 1);
    assert.equal(fx.firehose.prepare("SELECT COUNT(*) c FROM session_message_rows WHERE ctm_session_id='S2'").get().c, 2);
    assert.equal(fx.telemetry.prepare("SELECT COUNT(*) c FROM session_analyses WHERE ctm_session_id='S2'").get().c, 1);

    // Reconciler finds nothing left to do (idempotent even without ever running crash recovery).
    const sweep = sweepTombstoneOrphans({ core: fx.core, firehose: fx.firehose, telemetry: fx.telemetry });
    assert.equal(sweep.deleted, 0, 'no orphans: the saga already cleaned everything');
  } finally {
    fx.close();
  }
});

test('C. crash-between-domains: core commits, firehose/telemetry cleanup never runs -> reconciler sweeps to zero and is idempotent', () => {
  const fx = makeSyntheticFixture();
  try {
    // Simulate the crash: run ONLY the authoritative core step, skip the
    // saga's firehose/telemetry best-effort steps entirely.
    const { sourceIds } = readAgentSourceIds(fx.core, 'S1');
    assert.deepEqual(sourceIds.sort(), ['S1', 'S1-agent'].sort());
    const coreResult = deleteCoreDomainRows(fx.core, 'S1', sourceIds);
    assert.equal(coreResult.ctmSessionDeleted, true);

    // The core-delete step also durably tombstoned the id — atomic
    // with the delete above, in the same transaction.
    const tombstoneRow = fx.core.prepare('SELECT ctm_session_id, source_ids FROM ctm_session_tombstones WHERE ctm_session_id = ?').get('S1');
    assert.ok(tombstoneRow, 'deleteCoreDomainRows wrote a durable tombstone row');
    assert.deepEqual(JSON.parse(tombstoneRow.source_ids).sort(), sourceIds.sort());

    // Core identity is gone...
    assert.equal(fx.core.prepare("SELECT COUNT(*) c FROM ctm_sessions WHERE id='S1'").get().c, 0);
    assert.equal(fx.core.prepare("SELECT COUNT(*) c FROM coding_session_launch_generations WHERE ctm_session_id='S1'").get().c, 0,
      'the core step retires the launch generation counter (no FK, so nothing else would)');
    // ...but firehose/telemetry rows are still there — the gap.
    assert.equal(fx.firehose.prepare("SELECT COUNT(*) c FROM session_message_rows WHERE ctm_session_id='S1'").get().c, 2);
    assert.equal(fx.firehose.prepare("SELECT COUNT(*) c FROM transcript_events WHERE ctm_session_id IN ('S1','S1-agent')").get().c, 2);
    assert.equal(fx.telemetry.prepare("SELECT COUNT(*) c FROM session_analyses WHERE ctm_session_id='S1'").get().c, 1);

    // Reconciler sweeps the gap closed (loop to convergence, bounded). graceMs:0
    // bypasses the grace window (dedicated grace-window tests live in
    // tests/tombstone-orphan-reconciler.test.js) — this test is about the
    // structural-orphan + tombstone-presence sweep itself.
    const swept = sweepUntilConverged({ core: fx.core, firehose: fx.firehose, telemetry: fx.telemetry, batchSize: 10, graceMs: 0 });
    assert.ok(swept.deleted > 0, 'reconciler actually deleted orphaned rows');

    assert.equal(fx.firehose.prepare("SELECT COUNT(*) c FROM session_message_rows WHERE ctm_session_id='S1'").get().c, 0);
    assert.equal(fx.firehose.prepare("SELECT COUNT(*) c FROM session_message_rows_fts").get().c, 2, 'only S2 rows remain (trigger followed the sweep delete)');
    assert.equal(fx.firehose.prepare("SELECT COUNT(*) c FROM session_messages WHERE ctm_session_id='S1'").get().c, 0);
    assert.equal(fx.firehose.prepare("SELECT COUNT(*) c FROM session_messages_fts").get().c, 2, 'orphaned FTS rows swept too');
    assert.equal(fx.firehose.prepare("SELECT COUNT(*) c FROM transcript_events WHERE ctm_session_id IN ('S1','S1-agent')").get().c, 0);
    assert.equal(fx.firehose.prepare("SELECT COUNT(*) c FROM transcript_files WHERE ctm_session_id='S1'").get().c, 0);
    for (const table of [
      'conversation_text_items_v2', 'conversation_item_placement_v2',
      'conversation_session_generation_v2', 'conversation_projection_outbox_v2',
      'conversation_session_cutover_v2', 'conversation_import_stage_v2',
    ]) {
      assert.equal(
        fx.firehose.prepare(`SELECT COUNT(*) c FROM ${table} WHERE session_id='S1'`).get().c,
        0,
        `${table} orphan survived crash reconciliation`,
      );
    }
    assert.equal(fx.firehose.prepare("SELECT COUNT(*) c FROM conversation_ingest_cursor_v2 WHERE source_id='memda:S1'").get().c, 0);
    assert.equal(fx.firehose.prepare("SELECT COUNT(*) c FROM conversation_ingest_cursor_v2 WHERE source_id='codex:S1-agent'").get().c, 0);
    assert.equal(fx.telemetry.prepare("SELECT COUNT(*) c FROM session_analyses WHERE ctm_session_id='S1'").get().c, 0);
    assert.equal(fx.telemetry.prepare("SELECT COUNT(*) c FROM session_analyses_fts").get().c, 1, 'only S2 analysis FTS remains');

    // Untouched throughout.
    assert.equal(fx.core.prepare("SELECT COUNT(*) c FROM ctm_sessions WHERE id='S2'").get().c, 1);
    assert.equal(fx.firehose.prepare("SELECT COUNT(*) c FROM session_message_rows WHERE ctm_session_id='S2'").get().c, 2);
    assert.equal(fx.telemetry.prepare("SELECT COUNT(*) c FROM session_analyses WHERE ctm_session_id='S2'").get().c, 1);

    // Idempotent: a second sweep-to-convergence finds nothing more to delete.
    const second = sweepUntilConverged({ core: fx.core, firehose: fx.firehose, telemetry: fx.telemetry, batchSize: 10, graceMs: 0 });
    assert.equal(second.deleted, 0, 'second sweep is a true no-op');
  } finally {
    fx.close();
  }
});

test('D. no over-deletion: deleting S1 never touches S2 rows in any domain (saga + reconciler)', () => {
  const fx = makeSyntheticFixture();
  try {
    // Run the crash scenario again (core-only delete) then converge via the
    // reconciler, and assert the exact pre-delete row set is untouched byte
    // for byte (not just non-zero counts).
    const s2Before = {
      rows: fx.firehose.prepare("SELECT id, text FROM session_message_rows WHERE ctm_session_id='S2' ORDER BY id").all(),
      analyses: fx.telemetry.prepare("SELECT id, title FROM session_analyses WHERE ctm_session_id='S2' ORDER BY id").all(),
    };

    const { sourceIds } = readAgentSourceIds(fx.core, 'S1');
    deleteCoreDomainRows(fx.core, 'S1', sourceIds);
    sweepUntilConverged({ core: fx.core, firehose: fx.firehose, telemetry: fx.telemetry, batchSize: 10, graceMs: 0 });

    const s2After = {
      rows: fx.firehose.prepare("SELECT id, text FROM session_message_rows WHERE ctm_session_id='S2' ORDER BY id").all(),
      analyses: fx.telemetry.prepare("SELECT id, title FROM session_analyses WHERE ctm_session_id='S2' ORDER BY id").all(),
    };
    assert.deepEqual(s2After.rows, s2Before.rows, 'S2 session_message_rows byte-identical');
    assert.deepEqual(s2After.analyses, s2Before.analyses, 'S2 session_analyses byte-identical');
    assert.equal(fx.core.prepare("SELECT title FROM ctm_sessions WHERE id='S2'").get().title, 'title S2');

    // Was never tombstoned.
    assert.equal(fx.core.prepare("SELECT COUNT(*) c FROM ctm_session_tombstones WHERE ctm_session_id='S2'").get().c, 0);
  } finally {
    fx.close();
  }
});

// ---------------------------------------------------------------------------
// E. db.js wiring: getDomainDb() resolves per the split flag
// ---------------------------------------------------------------------------

test('E. db.js getDomainDb(): flag off returns the base handle for every domain; flag on stays base until flipped, then resolves to the sibling', () => {
  // This stage updates this test's flag-ON expectations:
  // original assertion here was that getDomainDb('core') resolved to a
  // distinct sibling handle the INSTANT the flag was on, with no migration
  // having run at all — i.e. an always-empty core.db. That was a known,
  // documented placeholder (the module's own doc: "no migration ships in
  // this stage"). The real migration (lib/domain-split-migration.js) makes
  // getDomainDb() FLIP-AWARE: pre-flip, all the real data still lives in the
  // base file, so getDomainDb('core') must keep resolving there until the
  // domain's verify->rename->flip completes — exactly what this test now
  // asserts, plus the post-flip case using the migration's own flipDomain().
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-delete-saga-domaindb-'));
  try {
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    // The split is default-ON, so the unsplit topology this phase describes has to be pinned
    // with the explicit kill switch (an unset var would enroll and flip a fresh DB at initDb).
    process.env.CTM_DB_DOMAIN_SPLIT = '0';
    tempDb.cloneDb(dir, { name: "t.db", dbModule: db });

    assert.equal(process.env.CTM_DB_DOMAIN_SPLIT, '0');
    assert.equal(db.getDomainDb('core'), db.getDb());
    assert.equal(db.getDomainDb('telemetry'), db.getDb());
    assert.equal(db.getDomainDb('firehose'), db.getDb());

    process.env.CTM_DB_DOMAIN_SPLIT = '1';
    try {
      // Pre-flip: no domain_routing_flip:* settings row exists yet, so every
      // domain must still resolve to the base handle — the real data (if
      // any) has not moved.
      assert.equal(db.getDomainDb('core'), db.getDb(), 'core stays on the base handle pre-flip');
      assert.equal(db.getDomainDb('telemetry'), db.getDb(), 'telemetry stays on the base handle pre-flip');
      assert.equal(db.getDomainDb('firehose'), db.getDb(), 'firehose always stays the base handle');

      // Flip core via the real migration engine (against the SAME base
      // handle db.js has open) — this is what actually earns a distinct
      // sibling handle from getDomainDb().
      const domainSplitMigration = require('../lib/domain-split-migration');
      const coreDb = new Database(path.join(dir, 'core.db'));
      try {
        domainSplitMigration.enrollOrFastForwardDomain(db.getDb(), coreDb, 'core');
      } finally {
        coreDb.close();
      }

      const core1 = db.getDomainDb('core');
      const core2 = db.getDomainDb('core');
      assert.equal(core1, core2, 'cached, not reopened every call');
      assert.notEqual(core1, db.getDb(), 'core is a distinct sibling file once flipped');
      assert.equal(db.getDomainDb('telemetry'), db.getDb(), 'telemetry untouched, still pre-flip -> base handle');
      assert.equal(db.getDomainDb('firehose'), db.getDb(), 'firehose always stays the base handle');
      assert.ok(fs.existsSync(path.join(dir, 'core.db')), 'core.db sibling file created on disk');
    } finally {
      delete process.env.CTM_DB_DOMAIN_SPLIT;
    }
  } finally {
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

// F. A saga delete appends to the
// projection delete log BEFORE the v2 deletes — exactly one row for the session,
// stable_key NULL (whole session), still unpublished so the feed will list it.
test('F. saga delete leaves exactly one unpublished whole-session delete-log row', () => {
  const fx = makeSyntheticFixture();
  try {
    assert.equal(
      fx.firehose.prepare('SELECT COUNT(*) c FROM conversation_projection_deletes_v2').get().c,
      0,
      'delete log starts empty',
    );

    runDeleteCtmSessionSaga({
      core: fx.core, firehose: fx.firehose, telemetry: fx.telemetry,
      ctmSessionId: 'S1',
      tombstone: () => {},
    });

    const rows = fx.firehose.prepare(
      'SELECT delete_id, session_id, stable_key, deleted_at_ms, published_at_ms FROM conversation_projection_deletes_v2 ORDER BY delete_id',
    ).all();
    assert.equal(rows.length, 1, 'exactly one delete-log row for the whole session');
    assert.equal(rows[0].session_id, 'S1');
    assert.equal(rows[0].stable_key, null, 'NULL stable_key = every row of the session');
    assert.equal(rows[0].published_at_ms, null, 'unpublished: the feed still has to deliver it');
    assert.ok(Number.isFinite(rows[0].deleted_at_ms) && rows[0].deleted_at_ms > 0);

    // The log row is written even though the outbox rows themselves are gone —
    // that is the whole point: the outbox cannot describe its own deletion.
    assert.equal(
      fx.firehose.prepare("SELECT COUNT(*) c FROM conversation_projection_outbox_v2 WHERE session_id='S1'").get().c,
      0,
    );
    // Is untouched.
    assert.equal(
      fx.firehose.prepare("SELECT COUNT(*) c FROM conversation_projection_deletes_v2 WHERE session_id='S2'").get().c,
      0,
    );
  } finally {
    fx.close();
  }
});
