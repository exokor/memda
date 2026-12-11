'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { ensureConversationKernelTables } = require('../lib/conversation-source-registry');
const {
  runMemdaSubmitOrderMigration,
  getMemdaSubmitOrderMigrationStatus,
} = require('../lib/migrations/v16-memda-submit-order');

function fixture() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE session_message_rows (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ctm_session_id TEXT NOT NULL, message_index INTEGER NOT NULL,
    role TEXT NOT NULL, text TEXT NOT NULL, timestamp TEXT NOT NULL DEFAULT '', meta TEXT NOT NULL DEFAULT '{}',
    source_id TEXT NOT NULL DEFAULT '', source_generation INTEGER NOT NULL DEFAULT 0,
    source_event_key TEXT NOT NULL DEFAULT '', semantic_message_key TEXT NOT NULL DEFAULT '',
    order_key TEXT NOT NULL DEFAULT '', source_path TEXT NOT NULL DEFAULT '', source_provider TEXT NOT NULL DEFAULT '',
    source_seq INTEGER NOT NULL DEFAULT 0, byte_start INTEGER NOT NULL DEFAULT 0, byte_end INTEGER NOT NULL DEFAULT 0,
    parent_uuid TEXT NOT NULL DEFAULT '', parser_version INTEGER NOT NULL DEFAULT 0,
    message_uuid TEXT NOT NULL DEFAULT '', event_hash TEXT NOT NULL DEFAULT '', content_overflow INTEGER NOT NULL DEFAULT 0,
    UNIQUE(ctm_session_id, message_index)
  );`);
  ensureConversationKernelTables(db);
  db.prepare(`INSERT INTO conversation_sources
    (source_id, provider, adapter_kind, canonical_session_id, logical_session_key, lineage_group, generation)
    VALUES ('memda:s1','memda','structured-projection','s1','s1','memda:s1',1)`).run();
  db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id,message_index,role,text,source_id,source_generation,source_event_key,
     semantic_message_key,order_key,message_uuid)
    VALUES ('s1',0,'user','newer','memda:s1',1,'live-submit:provider:p2','sem-p2','z-live','row-p2')`).run();
  db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id,message_index,role,text,source_id,source_generation,source_event_key,
     semantic_message_key,order_key,message_uuid)
    VALUES ('s1',1,'user','older','memda:s1',1,'ctm-jsonl:provider:p1','sem-p1','a-canonical','row-p1')`).run();
  const insertManifest = db.prepare(`INSERT INTO conversation_source_manifest
    (source_id,generation,source_event_key,semantic_message_key,row_uuid,provider_order_key,
     projection_authority,last_seen_generation,tombstone)
    VALUES ('memda:s1',1,?,?,?,?,?,1,?)`);
  insertManifest.run('live-submit:provider:p2','sem-p2','row-p2','z-live',0,0);
  insertManifest.run('ctm-jsonl:provider:p2','sem-p2','row-p2','b-canonical',1,0);
  db.prepare(`INSERT INTO conversation_projection_state
    (ctm_session_id,projection_epoch,ordering_epoch) VALUES ('s1',3,2)`).run();
  return db;
}

test('v16 exact repair adopts canonical provenance and order atomically', () => {
  const db = fixture();
  const result = runMemdaSubmitOrderMigration(db, { limit: 10 });
  assert.equal(result.complete, true);
  assert.equal(result.batchRepaired, 1);
  assert.deepEqual(db.prepare(`SELECT message_index,message_uuid,source_event_key,order_key
    FROM session_message_rows ORDER BY message_index`).all(), [
    { message_index: 0, message_uuid: 'row-p1', source_event_key: 'ctm-jsonl:provider:p1', order_key: 'a-canonical' },
    { message_index: 1, message_uuid: 'row-p2', source_event_key: 'ctm-jsonl:provider:p2', order_key: 'b-canonical' },
  ]);
  assert.deepEqual(db.prepare(`SELECT projection_epoch,ordering_epoch,state
    FROM conversation_projection_state WHERE ctm_session_id='s1'`).get(), {
    projection_epoch: 4,
    ordering_epoch: 3,
    state: 'catching_up',
  });
  assert.equal(db.prepare(`SELECT tombstone FROM conversation_source_manifest
    WHERE source_event_key='live-submit:provider:p2'`).get().tombstone, 1);
  assert.equal(runMemdaSubmitOrderMigration(db, { limit: 10 }).batchRepaired, undefined);
  db.close();
});

test('v16 never guesses when semantic identity is ambiguous', () => {
  const db = fixture();
  db.prepare(`UPDATE conversation_source_manifest SET row_uuid='different-row'
    WHERE source_event_key='ctm-jsonl:provider:p2'`).run();
  const result = runMemdaSubmitOrderMigration(db, { limit: 10 });
  assert.equal(result.complete, false);
  assert.equal(result.phase, 'degraded');
  assert.equal(result.ambiguous, 1);
  assert.equal(result.batchRepaired, 0);
  assert.equal(db.prepare(`SELECT source_event_key FROM session_message_rows
    WHERE message_uuid='row-p2'`).get().source_event_key, 'live-submit:provider:p2');
  assert.equal(getMemdaSubmitOrderMigrationStatus(db).complete, false);
  db.close();
});
