'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { ensureConversationStoreV2, commitConversationBatchV2 } = require('../lib/conversation-store-v2');
const { messagesToDurableItems } = require('../lib/conversation-provider-adapters');
const {
  RETIRED_TABLES,
  inspectSessionMessageRowsRetirement,
  migrateToV23,
} = require('../lib/migrations/v23-retire-session-message-rows');

function tableExists(db, table) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}

function fixture({ cover = true } = {}) {
  const db = new Database(':memory:');
  ensureConversationStoreV2(db);
  db.exec(`
    CREATE TABLE session_message_rows (
      id INTEGER PRIMARY KEY, ctm_session_id TEXT NOT NULL, message_index INTEGER NOT NULL,
      role TEXT NOT NULL, text TEXT NOT NULL, timestamp TEXT, meta TEXT,
      kind TEXT NOT NULL DEFAULT 'conversation',
      content_overflow INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE session_message_rows_generations (ctm_session_id TEXT PRIMARY KEY,generation INTEGER);
    CREATE TABLE session_message_row_cursors (ctm_session_id TEXT PRIMARY KEY,row_count INTEGER);
    CREATE TABLE session_message_exclusions (ctm_session_id TEXT,message_uuid TEXT);
    CREATE TABLE session_rows_dedup_state (singleton INTEGER PRIMARY KEY);
    CREATE TABLE memda_history_projection_manifests (ctm_session_id TEXT PRIMARY KEY);
    CREATE TABLE memda_projection_shrink_audit (ctm_session_id TEXT PRIMARY KEY);
    CREATE TABLE conversation_retained_history_guard_v2 (singleton INTEGER PRIMARY KEY,state TEXT);
    CREATE VIRTUAL TABLE session_message_rows_fts USING fts5(text);
    CREATE TABLE conversation_migration_state (
      provider TEXT PRIMARY KEY,phase TEXT NOT NULL,cursor TEXT NOT NULL DEFAULT '',
      compared_count INTEGER NOT NULL DEFAULT 0,accepted_count INTEGER NOT NULL DEFAULT 0,
      error_count INTEGER NOT NULL DEFAULT 0,last_error TEXT NOT NULL DEFAULT '',
      completed_at TEXT,updated_at TEXT
    );
  `);
  const insert = db.prepare('INSERT INTO session_message_rows(id,ctm_session_id,message_index,role,text,timestamp,meta,kind,content_overflow) VALUES (?,?,?,?,?,?,?,?,?)');
  insert.run(1,'s',0,'user','same prompt','2026-09-13T00:00:00Z','{}','conversation',0);
  insert.run(2,'s',1,' User ','same prompt','2026-09-13T00:00:01Z','{}','conversation',0);
  insert.run(3,'s',2,'assistant','final answer','2026-09-13T00:00:02Z','{}','conversation',0);
  insert.run(4,'s',3,'system','runtime diagnostic','2026-09-13T00:00:03Z','{}','runtime_diagnostic',0);
  if (cover) {
    const messages = [
      { role: 'user', text: 'same prompt', uuid: 'u1', timestamp: '2026-09-13T00:00:00Z' },
      { role: 'user', text: 'same prompt', uuid: 'u2', timestamp: '2026-09-13T00:00:01Z' },
      { role: 'assistant', text: 'final answer', uuid: 'a1', timestamp: '2026-09-13T00:00:02Z' },
    ];
    commitConversationBatchV2(db, {
      // Admission needs a provenance on user rows; a fixture message is
    // authored by the test, so an unstamped user row is the human's prompt.
    items: messagesToDurableItems(messages.map((message) => ({
      ...message,
      provenance: message.provenance || (message.role === 'user' ? 'human' : ''),
    })), {
        provider: 'memda', canonicalSessionId: 's', sourceId: 'memda:s',
      }),
      cursor: {
        sourceId: 'migration:test', provider: 'memda',
        sourceFingerprint: 'fixture', byteOffset: 4, sourceSize: 4, parserVersion: 1,
      },
      nowMs: 1,
    });
  }
  return db;
}

test('v23 drops the complete S2 family after multiplicity-safe v2 coverage', () => {
  const db = fixture();
  let version = 22;
  const before = inspectSessionMessageRowsRetirement(db);
  assert.deepEqual(before, { compared: 3, covered: 3, rejected: 1, missing: 0, missingSessions: [] });
  const audit = migrateToV23({ getDb: () => db, setSchemaVersion: (value) => { version = value; } });
  assert.deepEqual(audit, before);
  assert.equal(version, 23);
  for (const table of RETIRED_TABLES) assert.equal(tableExists(db, table), false, table);
  const state = db.prepare("SELECT phase,compared_count,accepted_count,error_count FROM conversation_migration_state WHERE provider='retire-session-message-rows-v23'").get();
  assert.deepEqual(state, { phase: 'complete', compared_count: 3, accepted_count: 3, error_count: 1 });
  db.close();
});

test('v23 fails closed and drops nothing when eligible multiplicity is missing from v2', () => {
  const db = fixture({ cover: false });
  let version = 22;
  assert.throws(
    () => migrateToV23({ getDb: () => db, setSchemaVersion: (value) => { version = value; } }),
    (error) => error.code === 'CTM_SESSION_MESSAGE_ROWS_NOT_MIGRATED'
      && error.audit.missing === 3,
  );
  assert.equal(version, 22);
  for (const table of RETIRED_TABLES) assert.equal(tableExists(db, table), true, table);
  db.close();
});

test('v23 multiplicity proof normalizes role spelling before comparing duplicate counts', () => {
  const db = fixture();
  const oneUser = db.prepare(`
    SELECT stable_key
      FROM conversation_text_items_v2
     WHERE session_id='s' AND kind='user_prompt'
     ORDER BY stable_key
     LIMIT 1
  `).get();
  db.prepare('DELETE FROM conversation_item_placement_v2 WHERE session_id=? AND stable_key=?')
    .run('s', oneUser.stable_key);
  const audit = inspectSessionMessageRowsRetirement(db);
  assert.equal(audit.compared, 3);
  assert.equal(audit.covered, 2);
  assert.equal(audit.missing, 1);
  assert.throws(
    () => migrateToV23({ getDb: () => db }),
    (error) => error.code === 'CTM_SESSION_MESSAGE_ROWS_NOT_MIGRATED'
      && error.audit.missing === 1,
  );
  assert.equal(tableExists(db, 'session_message_rows'), true);
  db.close();
});

test('v23 is idempotent when the offline migration already removed S2', () => {
  const db = new Database(':memory:');
  ensureConversationStoreV2(db);
  let version = 22;
  const audit = migrateToV23({ getDb: () => db, setSchemaVersion: (value) => { version = value; } });
  assert.deepEqual(audit, { compared: 0, covered: 0, rejected: 0, missing: 0, missingSessions: [] });
  assert.equal(version, 23);
  db.close();
});
