'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
const { readConversationProjectionDiagnostics } = require('../lib/conversation-projection-diagnostics');

function fixture() {
  const db = new Database(':memory:');
  ensureConversationStoreV2(db);
  return db;
}

test('projection doctor reports aggregate drift without content or identifiers', () => {
  const db = fixture();
  db.pragma('foreign_keys = OFF');
  db.prepare(`INSERT INTO conversation_item_placement_v2
    (session_id,stable_key,position_key,visible)
    VALUES ('session-secret','row-secret','position-secret',1)`).run();
  db.exec(`CREATE TABLE conversation_session_cutover_v2 (session_id TEXT, state TEXT);
    INSERT INTO conversation_session_cutover_v2 VALUES ('session-secret','failed')`);
  const result = readConversationProjectionDiagnostics(db);
  assert.equal(result.degraded, true);
  assert.equal(result.checks.orphanPlacement, 1);
  assert.equal(result.checks.failedCutover, 1);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
  db.close();
});

test('projection doctor is healthy for an intact v2 store', () => {
  const db = fixture();
  db.prepare(`INSERT INTO conversation_text_items_v2
    (stable_key,session_id,turn_id,kind,text,content_hash,provider,created_at_ms)
    VALUES ('row','session','turn','user_prompt','hello',X'01','memda',1)`).run();
  db.prepare(`INSERT INTO conversation_item_placement_v2
    (session_id,stable_key,position_key,visible) VALUES ('session','row','a',1)`).run();
  const result = readConversationProjectionDiagnostics(db);
  assert.equal(result.degraded, false);
  assert.deepEqual(result.checks, {
    orphanPlacement: 0,
    invalidDurableKind: 0,
    duplicateVisiblePosition: 0,
    failedCutover: 0,
  });
  db.close();
});
