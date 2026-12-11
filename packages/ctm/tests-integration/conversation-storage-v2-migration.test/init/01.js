'use strict';
const S = require('../state');
const oldGeneration = require('../parts/01-old-generation');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const TRANSCRIPT_BYTE_BACKFILL_RANGES_DDL = `
  CREATE TABLE IF NOT EXISTS transcript_byte_backfill_ranges (
    jsonl_path TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    ctm_session_id TEXT NOT NULL,
    agent_session_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    start_offset INTEGER NOT NULL,
    end_offset INTEGER NOT NULL,
    next_offset INTEGER NOT NULL,
    partial_line TEXT NOT NULL DEFAULT '',
    reset_reason TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    last_error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_transcript_byte_backfill_pending
    ON transcript_byte_backfill_ranges(status, updated_at, ctm_session_id);
`;









S.migration = require('../../../../../tools/conversation-storage-v2-migration');
S.ctmStore = require('../../../lib/conversation-store-v2');
S.memdaProjection = require('@memda/agent/memory/conversation-projection-v2');

test('pre-ladder S2 backfill admits a new session on native v43 generation DDL and leaves global version43', t => {
  const f = oldGeneration.oldGenerationFixture(t);
  f.db.exec(`CREATE TABLE session_message_rows (
    id INTEGER PRIMARY KEY,ctm_session_id TEXT,role TEXT,text TEXT,timestamp TEXT,meta TEXT,
    source_path TEXT,message_index INTEGER,message_uuid TEXT,order_key TEXT
  );`);
  f.db.prepare('INSERT INTO session_message_rows VALUES (?,?,?,?,?,?,?,?,?,?)').run(
    1, 'pre-ladder-s2', 'user', 'Accepted pre-ladder S2 prompt.', '2026-10-11T00:00:00Z',
    JSON.stringify({ provider: 'claude', kind: 'user_prompt' }), '/tmp/pre-ladder-s2.jsonl', 0, 's2-user', '0001');
  let result;
  assert.doesNotThrow(() => {
    try { result = S.migration.backfillCtmLegacy(f.db, { nowMs: 3000 }); }
    catch (error) {
      f.assertPreserved();
      console.error(error.stack);
      throw error;
    }
  });
  assert.equal(result.accepted, 1);
  assert.equal(result.rejected, 0);
  assert.equal(result.ambiguous, 0);
  assert.deepEqual(S.ctmStore.readConversationItemsV2(f.db, { sessionId: 'pre-ladder-s2' }).map(row => row.text), ['Accepted pre-ladder S2 prompt.']);
  f.assertPreserved();
  const beforeReplay = f.db.prepare('SELECT * FROM conversation_session_generation_v2 ORDER BY session_id').all();
  S.migration.backfillCtmLegacy(f.db, { nowMs: 3500 });
  assert.deepEqual(f.db.prepare('SELECT * FROM conversation_session_generation_v2 ORDER BY session_id').all(), beforeReplay);
  f.assertPreserved();
  const lifetimes = oldGeneration.assertEventualLifetimes(f.db, 'pre-ladder-s2');
  S.migration.backfillCtmLegacy(f.db, { nowMs: 4000 });
  assert.deepEqual(f.db.prepare('SELECT session_id,generation,history_lifetime_id FROM conversation_session_generation_v2 ORDER BY session_id').all(), lifetimes);
  f.assertPreserved('44');
});

test('pre-ladder blob backfill admits a new session on native v43 generation DDL and leaves global version43', t => {
  const f = oldGeneration.oldGenerationFixture(t);
  f.db.exec(`CREATE TABLE session_conversations (
    ctm_session_id TEXT PRIMARY KEY,messages TEXT NOT NULL,model_provider TEXT,model_id TEXT
  );`);
  f.db.prepare('INSERT INTO session_conversations VALUES (?,?,?,?)').run('pre-ladder-blob',
    JSON.stringify([{ role: 'user', text: 'Accepted pre-ladder blob prompt.', timestamp: '2026-10-11T00:00:00Z' }]),
    'anthropic', 'claude-sonnet');
  let result;
  assert.doesNotThrow(() => {
    try { result = S.migration.backfillCtmLegacyConversationBlobs(f.db, { nowMs: 3000 }); }
    catch (error) {
      f.assertPreserved();
      console.error(error.stack);
      throw error;
    }
  });
  assert.equal(result.accepted, 1);
  assert.equal(result.rejected, 0);
  assert.equal(result.ambiguous, 0);
  assert.deepEqual(S.ctmStore.readConversationItemsV2(f.db, { sessionId: 'pre-ladder-blob' }).map(row => row.text), ['Accepted pre-ladder blob prompt.']);
  f.assertPreserved();
  const beforeReplay = f.db.prepare('SELECT * FROM conversation_session_generation_v2 ORDER BY session_id').all();
  S.migration.backfillCtmLegacyConversationBlobs(f.db, { nowMs: 3500 });
  assert.deepEqual(f.db.prepare('SELECT * FROM conversation_session_generation_v2 ORDER BY session_id').all(), beforeReplay);
  f.assertPreserved();
  const lifetimes = oldGeneration.assertEventualLifetimes(f.db, 'pre-ladder-blob');
  S.migration.backfillCtmLegacyConversationBlobs(f.db, { nowMs: 4000 });
  assert.deepEqual(f.db.prepare('SELECT session_id,generation,history_lifetime_id FROM conversation_session_generation_v2 ORDER BY session_id').all(), lifetimes);
  f.assertPreserved('44');
});

test('offline schema upgrade failure after ID generation rolls back old schema and admits no new row or cursor', t => {
  const f = oldGeneration.oldGenerationFixture(t);
  f.db.exec(`CREATE TABLE session_conversations (
    ctm_session_id TEXT PRIMARY KEY,messages TEXT NOT NULL,model_provider TEXT,model_id TEXT
  );`);
  f.db.prepare('INSERT INTO session_conversations VALUES (?,?,?,?)').run('upgrade-failed-new-session',
    JSON.stringify([{ role: 'user', text: 'Must not be admitted yet.', timestamp: '2026-10-11T00:00:00Z' }]),
    'anthropic', 'claude-sonnet');
  const prepare = f.db.prepare.bind(f.db);
  let observedId;
  t.mock.method(f.db, 'prepare', sql => {
    const statement = prepare(sql);
    if (/SELECT 1/.test(sql) && /history_lifetime_id\s*=\s*''/.test(sql)) {
      t.mock.method(statement, 'get', () => {
        observedId = prepare('SELECT history_lifetime_id FROM conversation_session_generation_v2 WHERE session_id=?').get('pre-ladder-canonical').history_lifetime_id;
        assert.match(observedId, /^[0-9a-f]{32}$/);
        throw new Error('injected offline upgrade post-backfill failure');
      });
    }
    return statement;
  });
  assert.throws(() => S.migration.backfillCtmLegacyConversationBlobs(f.db, { nowMs: 3000 }), /offline upgrade post-backfill failure/);
  t.mock.restoreAll();
  assert.match(observedId, /^[0-9a-f]{32}$/);
  assert.equal(f.db.prepare('PRAGMA table_info(conversation_session_generation_v2)').all().some(row => row.name === 'history_lifetime_id'), false);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM conversation_text_items_v2 WHERE session_id=?').get('upgrade-failed-new-session').n, 0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM conversation_projection_outbox_v2 WHERE session_id=?').get('upgrade-failed-new-session').n, 0);
  assert.equal(S.ctmStore.getConversationCursorV2(f.db, { sourceId: 'migration:session_conversations:v2', provider: 'host' }), null);
  f.assertPreserved();
});

test('offline batches with a present lifetime column leave transitional empty IDs for ladder44', t => {
  const { prepareHistoryLifetimeForOfflineWrite } = require('../../../lib/migrations/v44-conversation-history-lifetime');
  const missing = new Database(':memory:');
  try {
    prepareHistoryLifetimeForOfflineWrite(missing);
    assert.equal(missing.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table'").get().n, 0, 'the shape wrapper leaves a missing table to existing fresh-schema paths');
  } finally { missing.close(); }
  const f = oldGeneration.oldGenerationFixture(t);
  const { migrateToV44 } = require('../../../lib/migrations/v44-conversation-history-lifetime');
  migrateToV44({ getDb: () => f.db, setSchemaVersion: version => f.db.prepare("UPDATE settings SET value=? WHERE key='schema_version'").run(String(version)) });
  f.db.prepare("UPDATE settings SET value='43' WHERE key='schema_version'").run();
  f.db.prepare("UPDATE conversation_session_generation_v2 SET history_lifetime_id='' WHERE session_id=?").run('pre-ladder-canonical');
  const beforeChanges = f.db.prepare('SELECT total_changes() AS n').get().n;
  assert.equal(S.migration.backfillCtmLegacy(f.db).accepted, 0);
  assert.equal(S.migration.backfillCtmLegacyConversationBlobs(f.db).accepted, 0);
  assert.equal(f.db.prepare('SELECT total_changes() AS n').get().n, beforeChanges);
  assert.equal(f.db.prepare('SELECT history_lifetime_id FROM conversation_session_generation_v2 WHERE session_id=?').get('pre-ladder-canonical').history_lifetime_id, '');
  f.assertPreserved();
});

test('staged migration backfills admitted text, purges prohibited derivatives, and creates a clean epoch', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-v2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const ctm = new Database(path.join(dir, 'ctm.db'));
  t.after(() => { try { ctm.close(); } catch {} });
  ctm.exec(`
    CREATE TABLE session_message_rows (
      id INTEGER PRIMARY KEY,ctm_session_id TEXT,role TEXT,text TEXT,timestamp TEXT,meta TEXT,
      source_path TEXT,message_index INTEGER,message_uuid TEXT,order_key TEXT
    );
    CREATE VIRTUAL TABLE session_message_rows_fts USING fts5(text);
    INSERT INTO session_message_rows_fts(rowid,text) VALUES (99,'ORPHANED_FTS_CANARY');
    CREATE TABLE conversation_sources (source_id TEXT PRIMARY KEY);
    CREATE TABLE conversation_source_manifest (
      source_id TEXT NOT NULL,source_event_key TEXT NOT NULL,content_hash TEXT NOT NULL,
      PRIMARY KEY(source_id,source_event_key)
    );
    INSERT INTO conversation_sources VALUES ('legacy-source');
    INSERT INTO conversation_source_manifest VALUES ('legacy-source','tool-call-id','TOOL_HASH_CANARY');
    CREATE TABLE ctm_runtime_events (id INTEGER PRIMARY KEY,event_type TEXT,payload_json TEXT);
    CREATE TABLE ctm_runtime_input_envelopes (id INTEGER PRIMARY KEY,payload TEXT);
    CREATE TABLE ctm_runtime_approvals (
      id INTEGER PRIMARY KEY,source_event_id TEXT,prompt TEXT,decision TEXT,created_at TEXT
    );
    CREATE INDEX idx_ctm_runtime_approvals_source_event
      ON ctm_runtime_approvals(source_event_id);
  `);
  const insertLegacy = ctm.prepare('INSERT INTO session_message_rows VALUES (?,?,?,?,?,?,?,?,?,?)');
  insertLegacy.run(1,'s1','user','Visible prompt','2026-08-11T00:00:00Z','{}','/tmp/.claude/session.jsonl',0,'u1','0001');
  insertLegacy.run(2,'s1','assistant','Visible final','2026-08-11T00:00:01Z','{"kind":"assistant_final"}','/tmp/.claude/session.jsonl',1,'a1','0002');
  insertLegacy.run(3,'s1','assistant','TOOL_INPUT_CANARY','2026-08-11T00:00:02Z','{"kind":"tool_result"}','/tmp/.claude/session.jsonl',2,'t1','0003');
  ctm.prepare("INSERT INTO ctm_runtime_events VALUES (1,'agent_ui_event',?)").run('{"tool":"RUNTIME_TOOL_CANARY"}');
  ctm.prepare('INSERT INTO ctm_runtime_input_envelopes VALUES (1,?)').run('REASONING_CANARY');

  const ctmBackfill = S.migration.backfillCtmLegacy(ctm, { nowMs: 10_000 });
  assert.deepEqual({ ...ctmBackfill, scannedBytes: undefined }, {
    scanned: 3, accepted: 2, rejected: 1, ambiguous: 0, scannedBytes: undefined,
    nextId: 3, done: true,
  });
  assert.ok(ctmBackfill.scannedBytes > 0);
  assert.deepEqual(S.ctmStore.readConversationItemsV2(ctm, { sessionId: 's1' }).map((item) => item.text), ['Visible prompt','Visible final']);
  S.migration.purgeCtmLegacy(ctm);
  assert.equal(S.migration.scanDatabaseForCanaries(ctm, ['TOOL_INPUT_CANARY','RUNTIME_TOOL_CANARY','REASONING_CANARY']).length, 0);
  assert.equal(ctm.prepare('PRAGMA table_info(ctm_runtime_events)').all().some((row) => row.name === 'payload_json'), false);
  assert.equal(ctm.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_ctm_runtime_approvals_source_event'").get(), undefined);
  assert.equal(ctm.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_message_rows_fts'").get(), undefined);
  assert.equal(ctm.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_message_rows'").get(), undefined);
  assert.equal(ctm.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_message_rows_generations'").get(), undefined);
  assert.equal(ctm.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_retained_history_guard_v2'").get(), undefined);
  assert.equal(ctm.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_source_manifest'").get(), undefined);

  const memda = new Database(path.join(dir, 'memda.db'));
  t.after(() => { try { memda.close(); } catch {} });
  memda.exec(`
    CREATE TABLE chat_messages (id TEXT PRIMARY KEY,role TEXT,content TEXT,session_id TEXT,model_id TEXT,created_at TEXT,attachments TEXT);
    CREATE TABLE chat_message_parts (id TEXT PRIMARY KEY,part_type TEXT,tool_name TEXT,status TEXT,title TEXT,summary TEXT,content TEXT,data_json TEXT,model_projection TEXT);
    CREATE TABLE runtime_events (id TEXT PRIMARY KEY,message_id TEXT,tool_name TEXT,summary TEXT,payload_json TEXT);
    CREATE TABLE memories (id TEXT PRIMARY KEY,source TEXT,memory_type TEXT);
    CREATE TABLE memory_index (id TEXT PRIMARY KEY,memory_id TEXT);
    CREATE TABLE conversation_events (
      id TEXT PRIMARY KEY,session_id TEXT,event_type TEXT,payload_json TEXT
    );
    CREATE TABLE coding_events (
      id TEXT PRIMARY KEY,session_id TEXT,event_type TEXT,payload TEXT,timestamp TEXT
    );
    CREATE TABLE eval_diagnostics (
      id TEXT PRIMARY KEY,session_id TEXT,benchmark_id TEXT,failing_dimension TEXT,
      score REAL,tool_sequence TEXT,root_cause TEXT,created_at TEXT
    );
  `);
  memda.prepare('INSERT INTO chat_messages VALUES (?,?,?,?,?,?,?)').run('u1','user','Memda prompt','ws1',null,'2026-08-11T00:00:00Z','ATTACHMENT_CANARY');
  memda.prepare('INSERT INTO chat_messages VALUES (?,?,?,?,?,?,?)').run('a1','assistant','Memda final','ws1','model','2026-08-11T00:00:01Z',null);
  memda.prepare('INSERT INTO chat_message_parts VALUES (?,?,?,?,?,?,?,?,?)').run('p1','tool_result','WEATHER_TOOL_CANARY','done','weather','result',null,'{"result":"WEATHER_RESULT_CANARY"}',null);
  memda.prepare('INSERT INTO runtime_events VALUES (?,?,?,?,?)').run('r1','TOOL_CALL_ID_CANARY','WEATHER_TOOL_CANARY','summary','{"result":"WEATHER_RESULT_CANARY"}');
  memda.prepare('INSERT INTO memories VALUES (?,?,?)').run('m1','claude-code-jsonl','coding_session_tool_call');
  memda.prepare('INSERT INTO memories VALUES (?,?,?)').run('m2','manual','curated_note');
  memda.prepare('INSERT INTO memory_index VALUES (?,?)').run('mi1','m1');
  memda.prepare('INSERT INTO memory_index VALUES (?,?)').run('mi2','m2');
  memda.prepare('INSERT INTO conversation_events VALUES (?,?,?,?)').run(
    'ce1','ws1','session_reverted',
    '{"revert_event_id":"revert-1","affected_turn_ids":["turn-1"],"tool":"EVENT_TOOL_CANARY"}',
  );
  memda.prepare('INSERT INTO coding_events VALUES (?,?,?,?,?)').run(
    'coding-1','ws1','tool.call','{"tool":"CODING_EVENT_TOOL_CANARY"}','2026-08-11T00:00:00Z',
  );
  memda.prepare('INSERT INTO eval_diagnostics VALUES (?,?,?,?,?,?,?,?)').run(
    'diag-1','ws1','bench-1','tool_efficiency',0.1,'["EVAL_TOOL_SEQUENCE_CANARY"]','doom_loop','2026-08-11T00:00:00Z',
  );

  assert.equal(S.migration.backfillMemdaChat(memda, { nowMs: 10_000 }).accepted, 2);
  assert.deepEqual(S.memdaProjection.readConversationProjectionV2(memda, { sessionId: 'ws1' }).map((item) => item.text), ['Memda prompt','Memda final']);
  assert.equal(S.migration.rebuildMemdaFromCtm(ctm, memda, { nowMs: 20_000 }).ok, true);
  assert.deepEqual(S.memdaProjection.readConversationProjectionV2(memda, { sessionId: 's1' }).map((item) => item.text), ['Visible prompt','Visible final']);
  assert.deepEqual(S.memdaProjection.readConversationProjectionV2(memda, { sessionId: 'ws1' }).map((item) => item.text), ['Memda prompt','Memda final']);
  assert.equal(memda.prepare('SELECT COUNT(*) AS n FROM memories WHERE id=?').get('m2').n, 1);
  S.migration.purgeMemdaLegacy(memda);
  const canaries = ['ATTACHMENT_CANARY','WEATHER_TOOL_CANARY','WEATHER_RESULT_CANARY',
    'TOOL_CALL_ID_CANARY','EVENT_TOOL_CANARY','CODING_EVENT_TOOL_CANARY','EVAL_TOOL_SEQUENCE_CANARY'];
  assert.equal(S.migration.scanDatabaseForCanaries(memda, canaries).length, 0);
  // chat_messages.attachments is one of the 8 memda baseline columns,
  // so the purge sanitizes it to its empty value (NULL) and KEEPS the column.
  assert.equal(memda.prepare('PRAGMA table_info(chat_messages)').all().some((row) => row.name === 'attachments'), true);
  assert.equal(memda.prepare("SELECT attachments FROM chat_messages WHERE id='u1'").get().attachments, null);
  assert.equal(memda.prepare('SELECT COUNT(*) AS n FROM memories WHERE id=?').get('m2').n, 1);
  const eventColumns = memda.prepare('PRAGMA table_info(conversation_events)').all()
    .map((row) => row.name);
  // conversation_events.payload_json likewise survives, emptied only
  // after _convertMemdaConversationEventPayload has extracted the typed columns.
  assert.equal(eventColumns.includes('payload_json'), true);
  assert.equal(memda.prepare("SELECT payload_json FROM conversation_events WHERE id='ce1'").get().payload_json, '{}');
  assert.equal(memda.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='coding_events'").get().n, 0);
  assert.equal(memda.prepare('PRAGMA table_info(eval_diagnostics)').all()
    .some((row) => row.name === 'tool_sequence'), false);
  assert.equal(memda.prepare('SELECT revert_event_id FROM conversation_events WHERE id=?').get('ce1')
    .revert_event_id, 'revert-1');

  // `allowPostBootControlRows` is a CTM-control-table exemption and must
  // never reach the memda branch -- there its ONLY effect is to stop verifying that
  // purgeMemdaLegacy's runtime_events delete actually happened, in the very function whose
  // output a re-run's purge checkpoint trusts.
  assert.equal(S.migration.verifyDatabase(memda, { kind: 'memda', canaries }).ok, true);
  memda.prepare('INSERT INTO runtime_events (id) VALUES (?)').run('r2');
  const memdaVerify = S.migration.verifyDatabase(memda, { kind: 'memda', canaries });
  assert.equal(memdaVerify.ok, false, 'a surviving runtime_events row must still fail memda purge verification');
  assert.ok(memdaVerify.prohibitedRows.some((row) => row.table === 'runtime_events' && row.count === 1),
    `runtime_events must be reported: ${JSON.stringify(memdaVerify.prohibitedRows)}`);
  memda.prepare('DELETE FROM runtime_events').run();
  assert.equal(S.migration.verifyDatabase(memda, { kind: 'memda', canaries }).ok, true);

  const cleanPath = path.join(dir, 'memda.clean.db');
  S.migration.createCleanDatabaseCopy(memda, cleanPath, { kind: 'memda', canaries });
  const clean = new Database(cleanPath, { readonly: true });
  try {
    assert.deepEqual(clean.pragma('integrity_check'), [{ integrity_check: 'ok' }]);
    assert.equal(S.migration.scanDatabaseForCanaries(clean, canaries).length, 0);
  } finally { clean.close(); }
});

// The 8 memda baseline columns are Memda's own
// frozen createTables() DDL (packages/agent/brain/schema.js), so this fixture runs that
// module rather than a copied DDL -- a copy would hide the next divergence. The
// two DI collaborators createTables() also asks for (task-ledger tables, the
// memories source index) touch no conversation-domain table, so they stay no-ops.
S.createMemdaSchemaModule = require('@memda/agent/brain/schema');

test('a fresh Memda brain inspects clean and the purge sanitizes the 8 baseline columns instead of dropping them', (t) => {
  const { MEMDA_BASELINE_EMPTY_COLUMNS } = require('@memda/shared/conversation-storage-v2-contract');
  const db = oldGeneration.freshMemdaBrainDb(t);

  // the 8 baseline columns exist on a fresh brain and are allowed while empty.
  const clean = S.migration.inspectDatabaseAbsence(db, { kind: 'memda' });
  assert.equal(clean.ok, true, `fresh memda brain must inspect clean: ${JSON.stringify(clean.violations)}`);
  assert.deepEqual(clean.prohibitedColumns, []);

  // a non-empty value is exactly one prohibited_rows violation, keyed by
  // `<table>.<column>`; the purge empties the value and keeps the column.
  db.prepare(`INSERT INTO chat_messages (id, role, content, created_at, attachments)
    VALUES ('ac1b','user','hello','2026-10-24T00:00:00Z','LEAK')`).run();
  const dirty = S.migration.inspectDatabaseAbsence(db, { kind: 'memda' });
  assert.equal(dirty.ok, false);
  assert.deepEqual(dirty.prohibitedColumns, [], 'the 8 must not be presence violations any more');
  assert.deepEqual(dirty.violations, [
    { code: 'prohibited_rows', objectId: 'chat_messages.attachments', count: 1 },
  ]);

  const purge = S.migration.purgeMemdaLegacy(db);
  assert.equal(purge.baseline_empty_sanitized['chat_messages.attachments'], 1);
  assert.equal(S.migration.inspectDatabaseAbsence(db, { kind: 'memda' }).ok, true);
  assert.equal(db.prepare("SELECT attachments FROM chat_messages WHERE id='ac1b'").get().attachments, null);
  assert.ok(oldGeneration.memdaColumns(db, 'chat_messages').includes('attachments'), 'the column itself must survive');

  // all 8 survive the purge ...
  for (const id of Object.keys(MEMDA_BASELINE_EMPTY_COLUMNS)) {
    const separator = id.indexOf('.');
    const table = id.slice(0, separator);
    const column = id.slice(separator + 1);
    assert.ok(oldGeneration.memdaColumns(db, table).includes(column), `${id} must survive purgeMemdaLegacy`);
  }
  // ... while a never-created prohibited column is still presence-flagged and still dropped.
  db.exec('ALTER TABLE skill_executions ADD COLUMN tool_calls TEXT');
  const presence = S.migration.inspectDatabaseAbsence(db, { kind: 'memda' });
  assert.equal(presence.ok, false);
  assert.deepEqual(presence.violations, [
    { code: 'prohibited_columns', objectId: 'skill_executions.tool_calls', count: 1 },
  ]);
  S.migration.purgeMemdaLegacy(db);
  assert.equal(oldGeneration.memdaColumns(db, 'skill_executions').includes('tool_calls'), false,
    'the never-created prohibited columns must still be dropped');
  assert.equal(S.migration.inspectDatabaseAbsence(db, { kind: 'memda' }).ok, true);
  for (const id of Object.keys(MEMDA_BASELINE_EMPTY_COLUMNS)) {
    const separator = id.indexOf('.');
    assert.ok(oldGeneration.memdaColumns(db, id.slice(0, separator)).includes(id.slice(separator + 1)),
      `${id} must still survive a second purge`);
  }

  // Memda's run-attempt write still lands after the purge. This is the exact
  // INSERT statement shape from packages/agent/brain/conversation.js:313-318 (the snapshot,
  // messages_json literal '[]') plus :334-338 (the attempt row) -- the memda brain
  // singleton is not required here because this CTM test must not own Memda's
  // process-wide db/environment singletons (and packages/agent/brain.js is being edited by
  // in the same changeset).
  const sessionId = 'ac1d-session';
  const turnId = 'ac1d-turn';
  const attemptId = 'ac1d-attempt';
  db.prepare(`INSERT INTO conversation_sessions
    (id, title, fork_mode, created_at, updated_at, context_generation, content_generation, purge_fenced)
    VALUES (?,?,?,?,?,?,?,?)`)
    .run(sessionId, 'ac1d', 'none', '2026-10-24T00:00:00Z', '2026-10-24T00:00:00Z', 1, 1, 0);
  db.prepare(`INSERT INTO conversation_turns (id, session_id, turn_seq, prompt, created_at)
    VALUES (?,?,?,?,?)`).run(turnId, sessionId, 1, 'ac1d prompt', '2026-10-24T00:00:00Z');
  assert.doesNotThrow(() => {
    db.prepare(`INSERT INTO conversation_context_snapshots
      (id, session_id, turn_id, attempt_id, messages_json, token_count, context_window, context_window_source, context_generation,
       head_uuid, active_path_leaf_count, token_source, model_registry_id)
      VALUES (?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(attemptId, sessionId, turnId, attemptId, null, 1000, 'reported', 1, null, null, null, null);
    db.prepare(`INSERT INTO conversation_attempts
      (id, session_id, turn_id, attempt_no, status, provider, model_id, response, context_snapshot_id,
       completed_at, source_message_id, created_at, origin_attempt_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(attemptId, sessionId, turnId, 1, 'running', null, null, null, attemptId, null, null, '2026-10-24T00:00:00Z', null);
  }, 'conversation_context_snapshots.messages_json must survive the purge (observed failure)');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_context_snapshots').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_attempts').get().n, 1);
  assert.equal(db.prepare('SELECT messages_json FROM conversation_context_snapshots').get().messages_json, '[]');
});

test('retirement purge drops orphaned FTS sync triggers and S2 idempotently', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-orphaned-fts-trigger-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Database(path.join(dir, 'ctm.db'));
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE session_message_rows (
      id INTEGER PRIMARY KEY,
      ctm_session_id TEXT NOT NULL,
      message_index INTEGER NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      timestamp TEXT,
      meta TEXT,
      source_path TEXT DEFAULT '',
      source_provider TEXT DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'conversation',
      content_overflow INTEGER NOT NULL DEFAULT 0
    );
    CREATE VIRTUAL TABLE session_message_rows_fts USING fts5(text);
    CREATE TRIGGER session_message_rows_ai AFTER INSERT ON session_message_rows BEGIN
      INSERT INTO session_message_rows_fts(rowid,text) VALUES (new.id,new.text);
    END;
    CREATE TRIGGER session_message_rows_ad AFTER DELETE ON session_message_rows BEGIN
      INSERT INTO session_message_rows_fts(session_message_rows_fts,rowid,text)
      VALUES ('delete',old.id,old.text);
    END;
    CREATE TRIGGER session_message_rows_au AFTER UPDATE OF text ON session_message_rows BEGIN
      INSERT INTO session_message_rows_fts(session_message_rows_fts,rowid,text)
      VALUES ('delete',old.id,old.text);
      INSERT INTO session_message_rows_fts(rowid,text) VALUES (new.id,new.text);
    END;
    INSERT INTO session_message_rows
      (id,ctm_session_id,message_index,role,text,meta,source_provider,kind,content_overflow)
    VALUES
      (1,'visible',0,'user','Visible prompt','{}','memda','conversation',0),
      (2,'unsafe',0,'assistant','Unsafe tool payload','{}','memda','tool_result',0);
    DROP TABLE session_message_rows_fts;
  `);

  const first = S.migration.purgeCtmLegacy(db, { retainSafeHistoryRows: true });
  assert.deepEqual(first.retired_history_fts_triggers, {
    target: 'session_message_rows_fts', dropped: 3,
  });
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master
    WHERE name LIKE 'session_message_rows%'`).get().n, 0);
  assert.equal(S.migration.verifyDatabase(db, {
    kind: 'ctm', allowRetainedCtmHistoryRows: false,
  }).ok, true);

  const second = S.migration.purgeCtmLegacy(db, { retainSafeHistoryRows: true });
  assert.deepEqual(second.retired_history_fts_triggers, {
    target: 'session_message_rows_fts', dropped: 0,
  });
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master
    WHERE name LIKE 'session_message_rows%'`).get().n, 0);
});

// The byte-backfill gap ledger DDL, copied
// verbatim from lib/transcript-store.js (the table's owner). One row = one gap a
// tail-first cursor reset skipped; nothing re-reads those bytes.


test('purgeCtmLegacy retains the transcript_byte_backfill_ranges gap ledger', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE session_message_rows (
      id INTEGER PRIMARY KEY,ctm_session_id TEXT,role TEXT,text TEXT,timestamp TEXT,meta TEXT
    );
    INSERT INTO session_message_rows
      VALUES (1,'s1','user','Visible prompt','2026-08-11T00:00:00Z','{}');
    ${TRANSCRIPT_BYTE_BACKFILL_RANGES_DDL}
  `);
  oldGeneration.insertByteBackfillGapRow(db);

  S.migration.purgeCtmLegacy(db);

  assert.notEqual(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='transcript_byte_backfill_ranges'").get(),
    undefined,
    'the byte-backfill gap ledger must survive a migration purge (it is not legacy content)',
  );
  const row = db.prepare('SELECT * FROM transcript_byte_backfill_ranges').get();
  assert.equal(row.jsonl_path, '/tmp/.claude/session.jsonl');
  assert.equal(row.start_offset, 100);
  assert.equal(row.end_offset, 4096);
  assert.equal(row.reset_reason, 'tail_first_reset');
  assert.equal(row.status, 'pending');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transcript_byte_backfill_ranges').get().n, 1);
});

test('strict inspectDatabaseAbsence does not report the ranges table as legacy', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(TRANSCRIPT_BYTE_BACKFILL_RANGES_DDL);
  oldGeneration.insertByteBackfillGapRow(db);

  // Strict: no allowEmptyLegacyTables, so an existing legacy table would be
  // prohibited even with no rows. The ranges table is post-boot control state,
  // so it must not surface under any rule.
  const inspected = S.migration.inspectDatabaseAbsence(db, { kind: 'ctm' });
  const violationsForTable = inspected.violations.filter(
    (violation) => violation.objectId === 'transcript_byte_backfill_ranges',
  );
  assert.deepEqual(violationsForTable, [],
    `ranges table must not be a violation: ${JSON.stringify(inspected.violations)}`);
  assert.equal(inspected.ok, true,
    `an otherwise-clean DB holding only the ranges table must inspect clean: ${JSON.stringify(inspected)}`);
});

test('completed-marker inspection rejects every empty retired S2 companion schema', () => {
  const db = new Database(':memory:');
  try {
    const { CTM_RETIRED_HISTORY_TABLES } = require('@memda/shared/conversation-storage-v2-contract');
    for (const table of CTM_RETIRED_HISTORY_TABLES) {
      db.exec(`CREATE TABLE "${table}" (id INTEGER)`);
      const inspected = S.migration.inspectDatabaseAbsence(db, {
        kind: 'ctm',
        allowEmptyLegacyTables: true,
        allowPostBootControlRows: true,
      });
      assert.equal(inspected.ok, false, table);
      assert.ok(inspected.violations.some((violation) => (
        violation.code === 'prohibited_schema' && violation.objectId === table
      )), table);
      db.exec(`DROP TABLE "${table}"`);
    }
  } finally {
    db.close();
  }
});

test('legacy provider aliases and supported third-party agents survive backfill', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-providers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Database(path.join(dir, 'ctm.db'));
  t.after(() => db.close());
  db.exec(`CREATE TABLE session_message_rows (
    id INTEGER PRIMARY KEY,ctm_session_id TEXT,role TEXT,text TEXT,timestamp TEXT,meta TEXT,
    source_path TEXT,message_index INTEGER,message_uuid TEXT,order_key TEXT
  )`);
  const insert = db.prepare('INSERT INTO session_message_rows VALUES (?,?,?,?,?,?,?,?,?,?)');
  const providers = [
    ['anthropic', 'claude'],
    ['google', 'gemini'],
    ['cursor', 'cursor'],
    ['aider', 'aider'],
  ];
  let id = 0;
  for (const [legacyProvider] of providers) {
    id += 1;
    insert.run(id, legacyProvider, 'user', `${legacyProvider} prompt`, '2026-08-12T00:00:00Z',
      JSON.stringify({ provider: legacyProvider, kind: 'user_prompt' }), '/tmp/session.jsonl',
      0, `${legacyProvider}-user`, `${id}:0`);
    id += 1;
    insert.run(id, legacyProvider, 'assistant', `${legacyProvider} final`, '2026-08-12T00:00:01Z',
      JSON.stringify({ provider: legacyProvider, kind: 'assistant_final' }), '/tmp/session.jsonl',
      1, `${legacyProvider}-assistant`, `${id}:1`);
  }

  const result = S.migration.backfillCtmLegacy(db, { nowMs: 10_000 });
  assert.equal(result.accepted, providers.length * 2);
  for (const [legacyProvider, canonicalProvider] of providers) {
    const items = S.ctmStore.readConversationItemsV2(db, { sessionId: legacyProvider });
    assert.deepEqual(items.map((item) => item.provider), [canonicalProvider, canonicalProvider]);
    assert.deepEqual(items.map((item) => item.text), [
      `${legacyProvider} prompt`, `${legacyProvider} final`,
    ]);
  }
});

test('canonical retained rows use their authoritative row provider during backfill', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-canonical-row-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Database(path.join(dir, 'ctm.db'));
  t.after(() => db.close());
  db.exec(`CREATE TABLE session_message_rows (
    id INTEGER PRIMARY KEY,ctm_session_id TEXT,role TEXT,text TEXT,timestamp TEXT,meta TEXT,
    source_path TEXT,source_provider TEXT,message_index INTEGER,message_uuid TEXT,order_key TEXT,
    kind TEXT NOT NULL DEFAULT 'conversation',content_overflow INTEGER NOT NULL DEFAULT 0
  )`);
  const insert = db.prepare(`INSERT INTO session_message_rows
    (id,ctm_session_id,role,text,timestamp,meta,source_path,source_provider,
     message_index,message_uuid,order_key,kind,content_overflow)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  insert.run(1, 'canonical-retained', 'user', 'Canonical prompt', '2026-08-15T20:00:00Z',
    '{}', '', 'memda', 0, 'canonical-user', '0001', 'conversation', 0);
  insert.run(2, 'canonical-retained', 'assistant', 'Canonical final', '2026-08-15T20:00:01Z',
    '{}', '', 'memda', 1, 'canonical-assistant', '0002', 'conversation', 0);
  insert.run(3, 'unknown-provider', 'user', 'Needs explicit provider review', '2026-08-15T20:00:02Z',
    '{}', '', 'future-provider', 0, 'unknown-provider-user', '0001', 'conversation', 0);

  const recovery = [];
  const result = S.migration.backfillCtmLegacy(db, {
    nowMs: 10_000,
    onRecoveryArtifact(event) { recovery.push(event); },
  });

  assert.deepEqual({
    accepted: result.accepted,
    rejected: result.rejected,
    ambiguous: result.ambiguous,
  }, { accepted: 2, rejected: 0, ambiguous: 1 });
  assert.deepEqual(S.ctmStore.readConversationItemsV2(db, { sessionId: 'canonical-retained' })
    .map((item) => ({ kind: item.kind, provider: item.provider, text: item.text })), [
    { kind: 'user_prompt', provider: 'memda', text: 'Canonical prompt' },
    { kind: 'assistant_final', provider: 'memda', text: 'Canonical final' },
  ]);
  assert.equal(recovery.length, 1);
  assert.equal(recovery[0].reason, 'unknown_legacy_provider');
  assert.equal(recovery[0].sessionId, 'unknown-provider');
});

test('pre-row npx conversation blobs migrate through provider admission in bounded batches', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-blob-v2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Database(path.join(dir, 'ctm.db'));
  t.after(() => db.close());
  db.exec(`CREATE TABLE session_conversations (
    ctm_session_id TEXT PRIMARY KEY,
    messages TEXT NOT NULL,
    model_provider TEXT,
    model_id TEXT
  )`);
  db.prepare('INSERT INTO session_conversations VALUES (?,?,?,?)').run(
    'legacy-npx',
    JSON.stringify([
      { role: 'user', text: 'Keep old prompt', timestamp: '2026-08-12T00:00:00Z' },
      { role: 'assistant', text: 'Keep old final', timestamp: '2026-08-12T00:00:01Z' },
      { role: 'user', content: [{ type: 'tool_result', content: 'BLOB_TOOL_CANARY' }] },
    ]),
    'anthropic',
    'claude-sonnet',
  );
  const recovery = [];
  const first = S.migration.backfillCtmLegacyConversationBlobs(db, {
    limit: 2,
    byteLimit: 64 * 1024,
    nowMs: 10_000,
    onRecoveryArtifact(event) { recovery.push(event); },
  });
  assert.equal(first.done, false);
  assert.equal(first.accepted, 2);
  const second = S.migration.backfillCtmLegacyConversationBlobs(db, {
    afterSessionId: first.nextSessionId,
    afterMessageIndex: first.nextMessageIndex,
    afterOffset: first.nextOffset,
    limit: 2,
    byteLimit: 64 * 1024,
    nowMs: 10_001,
    onRecoveryArtifact(event) { recovery.push(event); },
  });
  assert.equal(second.done, true);
  assert.equal(second.accepted, 0);
  assert.equal(second.rejected, 1);
  assert.match(JSON.stringify(recovery), /BLOB_TOOL_CANARY/);
  assert.deepEqual(S.ctmStore.readConversationItemsV2(db, { sessionId: 'legacy-npx' })
    .map((item) => item.text), ['Keep old prompt', 'Keep old final']);
  assert.equal(S.migration.shadowDatabase(db, { kind: 'ctm', canaries: ['BLOB_TOOL_CANARY'] }).ok, true);
  S.migration.purgeCtmLegacy(db);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_conversations'").get(), undefined);
  assert.equal(S.migration.scanDatabaseForCanaries(db, ['BLOB_TOOL_CANARY']).length, 0);
});

test('rejected S2 provenance cannot suppress an eligible blob message at the same index', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE session_conversations (
        ctm_session_id TEXT PRIMARY KEY,messages TEXT,model_provider TEXT,model_id TEXT
      );
      CREATE TABLE session_message_rows (
        id INTEGER PRIMARY KEY,ctm_session_id TEXT,role TEXT,text TEXT,timestamp TEXT,
        meta TEXT,message_index INTEGER,message_uuid TEXT,order_key TEXT
      );
    `);
    const text = 'Eligible final survives the ambiguous S2 twin';
    db.prepare('INSERT INTO session_conversations VALUES (?,?,?,?)').run(
      'blob-s2-conflict',
      JSON.stringify([{
        role: 'assistant',
        text,
        uuid: 'blob-final',
        timestamp: '2026-09-13T00:00:00Z',
      }]),
      'anthropic',
      'claude-sonnet',
    );
    db.prepare('INSERT INTO session_message_rows VALUES (?,?,?,?,?,?,?,?,?)').run(
      1,
      'blob-s2-conflict',
      'assistant',
      text,
      '2026-09-13T00:00:00Z',
      '{}',
      0,
      'ambiguous-s2-final',
      '0001',
    );

    const blob = S.migration.backfillCtmLegacyConversationBlobs(db);
    assert.equal(blob.accepted, 1);
    const s2 = S.migration.backfillCtmLegacy(db);
    assert.equal(s2.accepted, 0);
    assert.equal(s2.ambiguous, 1);
    assert.deepEqual(db.prepare(`
      SELECT kind,text
        FROM conversation_text_items_v2
       WHERE session_id='blob-s2-conflict'
    `).all(), [{ kind: 'assistant_final', text }]);
  } finally {
    db.close();
  }
});

test('legacy assistant rows without final-response provenance are kept out of v2 and reported for recovery', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-ambiguous-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Database(path.join(dir, 'ctm.db'));
  t.after(() => db.close());
  db.exec(`CREATE TABLE session_message_rows (
    id INTEGER PRIMARY KEY,ctm_session_id TEXT,role TEXT,text TEXT,timestamp TEXT,meta TEXT,
    source_path TEXT,message_index INTEGER,message_uuid TEXT,order_key TEXT
  )`);
  const insert = db.prepare('INSERT INTO session_message_rows VALUES (?,?,?,?,?,?,?,?,?,?)');
  insert.run(1, 's1', 'user', 'Run the command', '2026-08-12T00:00:00Z', '{}',
    '/tmp/.claude/session.jsonl', 0, 'u1', '0001');
  insert.run(2, 's1', 'assistant', 'Command completed. PRIVATE_TOOL_STDOUT',
    '2026-08-12T00:00:01Z', '{}', '/tmp/.claude/session.jsonl', 1, 'a1', '0002');

  const recovery = [];
  const result = S.migration.backfillCtmLegacy(db, {
    nowMs: 10_000,
    onRecoveryArtifact(event) { recovery.push(event); },
  });
  assert.equal(result.accepted, 1);
  assert.equal(result.rejected, 0);
  assert.equal(result.ambiguous, 1);
  assert.deepEqual(S.ctmStore.readConversationItemsV2(db, { sessionId: 's1' })
    .map((item) => item.text), ['Run the command']);
  assert.equal(recovery.length, 1);
  assert.equal(recovery[0].reason, 'ambiguous_assistant_provenance');
  assert.equal(recovery[0].text, 'Command completed. PRIVATE_TOOL_STDOUT');
  assert.equal(JSON.stringify(result).includes('PRIVATE_TOOL_STDOUT'), false,
    'payload-bearing recovery data must not enter migration reports');
});

test('migration CLI persists phase evidence and refuses an ungated purge', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-cli-v2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'ctm.db');
  const reportPath = path.join(dir, 'migration-report.json');
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE session_message_rows (
    id INTEGER PRIMARY KEY,ctm_session_id TEXT,role TEXT,text TEXT,timestamp TEXT,meta TEXT,
    source_path TEXT,message_index INTEGER,message_uuid TEXT,order_key TEXT
  )`);
  db.prepare('INSERT INTO session_message_rows VALUES (?,?,?,?,?,?,?,?,?,?)').run(
    1, 's1', 'user', 'Visible prompt', '2026-08-11T00:00:00Z', '{}',
    '/tmp/.claude/session.jsonl', 0, 'u1', '0001',
  );
  db.prepare('INSERT INTO session_message_rows VALUES (?,?,?,?,?,?,?,?,?,?)').run(
    2, 's1', 'assistant', 'CLI_TOOL_CANARY', '2026-08-11T00:00:01Z', '{"kind":"tool_result"}',
    '/tmp/.claude/session.jsonl', 1, 't1', '0002',
  );
  db.close();

  const writes = [];
  const originalWrite = process.stdout.write;
  process.stdout.write = (chunk) => { writes.push(String(chunk)); return true; };
  try {
    S.migration.runCli([`--ctm-db=${dbPath}`, '--phase=inventory', `--report=${reportPath}`]);
    S.migration.runCli([`--ctm-db=${dbPath}`, '--phase=backfill', `--report=${reportPath}`]);
    S.migration.runCli([`--ctm-db=${dbPath}`, '--phase=shadow', `--report=${reportPath}`, '--canary=CLI_TOOL_CANARY']);
  } finally {
    process.stdout.write = originalWrite;
  }
  const state = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(state.phases.inventory.status, 'complete');
  assert.equal(state.phases.backfill.status, 'complete');
  assert.equal(state.phases.shadow.status, 'complete');
  assert.equal(state.phases.shadow.result.ok, true);
  assert.match(state.next.confirmDestructiveToken, /^PURGE_CONVERSATION_V2:/);
  assert.throws(() => S.migration.runCli([
    `--ctm-db=${dbPath}`, '--phase=purge', `--report=${reportPath}`,
    `--confirm-destructive=${state.next.confirmDestructiveToken}`,
  ]), /legacy rollback backup/i);

  const rollbackPath = path.join(dir, 'legacy-rollback.db');
  process.stdout.write = () => true;
  try {
    S.migration.runCli([
      `--ctm-db=${dbPath}`, '--phase=purge', `--report=${reportPath}`,
      '--canary=CLI_TOOL_CANARY', `--legacy-rollback-backup=${rollbackPath}`,
      `--confirm-destructive=${state.next.confirmDestructiveToken}`,
    ]);
    const purged = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(purged.purgeStarted, true);
    assert.equal(purged.phases.purge.status, 'complete');
    assert.equal(fs.existsSync(rollbackPath), true);
    S.migration.runCli([
      `--ctm-db=${dbPath}`, '--phase=compact', `--report=${reportPath}`,
      '--canary=CLI_TOOL_CANARY',
      `--confirm-destructive=${purged.next.confirmDestructiveToken}`,
    ]);
    const cleanBackup = path.join(dir, 'clean-backup.db');
    S.migration.runCli([
      `--ctm-db=${dbPath}`, '--phase=clean-backup', `--report=${reportPath}`,
      '--canary=CLI_TOOL_CANARY', `--out=${cleanBackup}`,
    ]);
    assert.equal(S.migration.scanFileForCanaries(cleanBackup, ['CLI_TOOL_CANARY']).length, 0);
  } finally {
    process.stdout.write = originalWrite;
  }
});

test('backfill clamps oversized batch limits without declaring partial work complete', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-batch-v2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Database(path.join(dir, 'ctm.db'));
  t.after(() => db.close());
  db.exec(`CREATE TABLE session_message_rows (
    id INTEGER PRIMARY KEY,ctm_session_id TEXT,role TEXT,text TEXT,timestamp TEXT,meta TEXT,
    source_path TEXT,message_index INTEGER,message_uuid TEXT,order_key TEXT
  )`);
  const insert = db.prepare('INSERT INTO session_message_rows VALUES (?,?,?,?,?,?,?,?,?,?)');
  const seed = db.transaction(() => {
    for (let id = 1; id <= 5_001; id += 1) {
      insert.run(
        id, 's1', 'user', `Prompt ${id}`, '2026-08-11T00:00:00Z', '{}',
        '/tmp/.claude/session.jsonl', id - 1, `u${id}`, String(id).padStart(20, '0'),
      );
    }
  });
  seed();

  const result = S.migration.backfillCtmLegacy(db, { limit: 999_999, nowMs: 10_000 });
  assert.equal(result.scanned, 5_000);
  assert.equal(result.accepted, 5_000);
  assert.equal(result.nextId, 5_000);
  assert.equal(result.done, false);
});

test('legacy backfill is governed by encoded bytes as well as row count', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-byte-batch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Database(path.join(dir, 'ctm.db'));
  t.after(() => db.close());
  db.exec(`CREATE TABLE session_message_rows (
    id INTEGER PRIMARY KEY,ctm_session_id TEXT,role TEXT,text TEXT,timestamp TEXT,meta TEXT,
    source_path TEXT,message_index INTEGER,message_uuid TEXT,order_key TEXT
  )`);
  const insert = db.prepare('INSERT INTO session_message_rows VALUES (?,?,?,?,?,?,?,?,?,?)');
  const text = 'x'.repeat(300 * 1024);
  for (let id = 1; id <= 5; id += 1) {
    insert.run(id, 's1', 'user', `${id}${text}`, '2026-08-12T00:00:00Z', '{}',
      '/tmp/.claude/session.jsonl', id - 1, `u${id}`, String(id).padStart(20, '0'));
  }

  const result = S.migration.backfillCtmLegacy(db, {
    limit: 5_000,
    byteLimit: 512 * 1024,
    nowMs: 10_000,
  });
  assert.equal(result.scanned, 1);
  assert.equal(result.accepted, 1);
  assert.ok(result.scannedBytes <= 512 * 1024);
  assert.equal(result.nextId, 1);
  assert.equal(result.done, false);
});

test('Memda legacy backfill is governed by encoded bytes as well as row count', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-memda-bytes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Database(path.join(dir, 'memda.db'));
  t.after(() => db.close());
  db.exec(`CREATE TABLE chat_messages (
    id TEXT PRIMARY KEY,role TEXT,content TEXT,session_id TEXT,model_id TEXT,created_at TEXT
  )`);
  const insert = db.prepare('INSERT INTO chat_messages VALUES (?,?,?,?,?,?)');
  const text = 'x'.repeat(300 * 1024);
  for (let id = 1; id <= 5; id += 1) {
    insert.run(`m${id}`, 'user', `${id}${text}`, 's1', null, '2026-08-12T00:00:00Z');
  }

  const result = S.migration.backfillMemdaChat(db, {
    limit: 5_000,
    byteLimit: 512 * 1024,
    nowMs: 10_000,
  });
  assert.equal(result.scanned, 1);
  assert.equal(result.accepted, 1);
  assert.ok(result.scannedBytes <= 512 * 1024);
  assert.equal(result.nextRowid, 1);
  assert.equal(result.done, false);
});

test('shadow and Memda rebuild use bounded keyset batches', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-keyset-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ctm = new Database(path.join(dir, 'ctm.db'));
  const memda = new Database(path.join(dir, 'memda.db'));
  t.after(() => { try { ctm.close(); } catch {} try { memda.close(); } catch {} });
  ctm.exec(`CREATE TABLE session_message_rows (
    id INTEGER PRIMARY KEY,ctm_session_id TEXT,role TEXT,text TEXT,timestamp TEXT,meta TEXT,
    source_path TEXT,message_index INTEGER,message_uuid TEXT,order_key TEXT
  )`);
  const insert = ctm.prepare('INSERT INTO session_message_rows VALUES (?,?,?,?,?,?,?,?,?,?)');
  for (let id = 1; id <= 5; id += 1) {
    insert.run(id, 's1', id % 2 ? 'user' : 'assistant', `message ${id}`,
      '2026-08-12T00:00:00Z', id % 2 ? '{}' : '{"kind":"assistant_final"}',
      '/tmp/.claude/session.jsonl', id - 1, `m${id}`, String(id).padStart(20, '0'));
  }
  S.migration.backfillCtmLegacy(ctm, { limit: 10 });
  S.memdaProjection.ensureConversationProjectionV2(memda);

  const preparedSql = [];
  const guardedCtm = new Proxy(ctm, {
    get(target, property) {
      if (property === 'prepare') return (sql) => {
        preparedSql.push(String(sql));
        if (/FROM\s+session_message_rows[\s\S]+ORDER BY id(?![\s\S]+LIMIT)/i.test(String(sql))) {
          throw new Error('unbounded legacy shadow query');
        }
        if (/FROM\s+conversation_text_items_v2[\s\S]+ORDER BY[\s\S]+(?![\s\S]+LIMIT)/i.test(String(sql))
          && !/LIMIT/i.test(String(sql))) throw new Error('unbounded CTM rebuild query');
        return target.prepare(sql);
      };
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  assert.doesNotThrow(() => S.migration.inventoryDatabase(guardedCtm));
  assert.equal(S.migration.shadowDatabase(guardedCtm, { kind: 'ctm' }).ok, true);
  const batches = [];
  const rebuilt = S.migration.rebuildMemdaFromCtm(guardedCtm, memda, {
    batchLimit: 2,
    onBatch(batch) { batches.push(batch); },
  });
  assert.equal(rebuilt.ok, true);
  assert.deepEqual(batches.map((batch) => batch.count), [2, 2, 1]);
  assert.ok(preparedSql.some((sql) => /stable_key>\?[^]*LIMIT \?/i.test(sql)));
});

test('Memda rebuild preserves a native projection when its position collides with CTM', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-native-collision-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ctm = new Database(path.join(dir, 'ctm.db'));
  const memda = new Database(path.join(dir, 'memda.db'));
  t.after(() => { try { ctm.close(); } catch {} try { memda.close(); } catch {} });
  S.ctmStore.ensureConversationStoreV2(ctm);
  S.ctmStore.commitConversationBatchV2(ctm, { items: [{
    stableKey: 'ctm-key', sessionId: 'same-session', turnId: 'ctm-turn', kind: 'user_prompt',
    provenance: 'human',
    text: 'CTM prompt', provider: 'openai', createdAtMs: 1, positionKey: '0001',
  }], cursor: {
    sourceId: 'test', provider: 'openai', sourceFingerprint: 'x',
    byteOffset: 1, sourceSize: 1, parserVersion: 2,
  } });
  S.memdaProjection.ensureConversationProjectionV2(memda);
  S.memdaProjection.commitConversationProjectionV2(memda, [{
    stableKey: 'native-key', sessionId: 'same-session', turnId: 'native-turn', kind: 'assistant_final',
    text: 'Native Memda response', provider: 'memda', createdAtMs: 1, positionKey: '0001',
  }]);
  memda.prepare(`INSERT INTO conversation_projection_origins_v2(stable_key,origin)
    VALUES ('native-key','memda')`).run();

  const result = S.migration.rebuildMemdaFromCtm(ctm, memda, { batchLimit: 1 });
  assert.equal(result.ok, true);
  assert.equal(result.preservedNativeCount, 1);
  assert.deepEqual(memda.prepare(`SELECT stable_key,origin FROM conversation_projection_origins_v2
    ORDER BY stable_key`).all(), [
    { stable_key: 'ctm-key', origin: 'ctm' },
    { stable_key: 'native-key', origin: 'memda' },
  ]);
  const rows = memda.prepare(`SELECT stable_key,position_key FROM conversation_projection_v2
    ORDER BY stable_key`).all();
  assert.equal(new Set(rows.map((row) => row.position_key)).size, 2);
});