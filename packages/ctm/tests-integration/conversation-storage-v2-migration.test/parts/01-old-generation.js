'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');



function oldGenerationFixture(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  S.ctmStore.ensureConversationStoreV2(db);
  S.ctmStore.commitConversationBatchV2(db, {
    items: [{ stableKey: 'pre-ladder-canonical-item', sessionId: 'pre-ladder-canonical',
      turnId: 'pre-ladder-canonical-turn', kind: 'user_prompt', provenance: 'human',
      text: 'Existing canonical text must survive.', provider: 'claude', model: null,
      createdAtMs: 1000, positionKey: '0001' }],
    cursor: { sourceId: 'claude:pre-ladder-canonical', provider: 'claude',
      sourceFingerprint: 'canonical-before-upgrade', byteOffset: 10, sourceSize: 10, parserVersion: 2 },
    nowMs: 2000,
  });
  db.exec(`ALTER TABLE conversation_session_generation_v2 DROP COLUMN history_lifetime_id;
    CREATE TABLE settings (key TEXT PRIMARY KEY,value TEXT,updated_at TEXT);
    INSERT INTO settings VALUES ('schema_version','43','fixture');`);
  assert.deepEqual(db.prepare('PRAGMA table_info(conversation_session_generation_v2)').all().map(row => row.name),
    ['session_id', 'generation', 'source_id', 'source_fingerprint', 'parser_version', 'updated_at_ms']);
  const generationBefore = db.prepare('SELECT * FROM conversation_session_generation_v2 WHERE session_id=?').get('pre-ladder-canonical');
  const contentBefore = S.ctmStore.readConversationItemsV2(db, { sessionId: 'pre-ladder-canonical' });
  const cursorBefore = S.ctmStore.getConversationCursorV2(db, { sourceId: 'claude:pre-ladder-canonical', provider: 'claude' });
  const outboxBefore = db.prepare('SELECT * FROM conversation_projection_outbox_v2 WHERE session_id=?').all('pre-ladder-canonical');
  return { db, assertPreserved(version = '43') {
    const { history_lifetime_id, ...generation } = db.prepare('SELECT * FROM conversation_session_generation_v2 WHERE session_id=?').get('pre-ladder-canonical');
    assert.deepEqual(generation, generationBefore);
    assert.deepEqual(S.ctmStore.readConversationItemsV2(db, { sessionId: 'pre-ladder-canonical' }), contentBefore);
    assert.deepEqual(S.ctmStore.getConversationCursorV2(db, { sourceId: 'claude:pre-ladder-canonical', provider: 'claude' }), cursorBefore);
    assert.deepEqual(db.prepare('SELECT * FROM conversation_projection_outbox_v2 WHERE session_id=?').all('pre-ladder-canonical'), outboxBefore);
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='schema_version'").get().value, version, 'only the actual ladder callback may globally stamp44');
  } };
}

function assertEventualLifetimes(db, sid) {
  const lifetimes = db.prepare('SELECT session_id,generation,history_lifetime_id FROM conversation_session_generation_v2 ORDER BY session_id').all();
  assert.equal(lifetimes.length, 2);
  for (const row of lifetimes) assert.match(row.history_lifetime_id, /^[0-9a-f]{32}$/);
  assert.equal(new Set(lifetimes.map(row => row.history_lifetime_id)).size, 2);
  assert.equal(lifetimes.find(row => row.session_id === sid).generation, 2);
  const { migrateToV44 } = require('../../../lib/migrations/v44-conversation-history-lifetime');
  const setSchemaVersion = version => db.prepare("UPDATE settings SET value=? WHERE key='schema_version'").run(String(version));
  migrateToV44({ getDb: () => db, setSchemaVersion });
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='schema_version'").get().value, '44');
  migrateToV44({ getDb: () => db, setSchemaVersion });
  assert.deepEqual(db.prepare('SELECT session_id,generation,history_lifetime_id FROM conversation_session_generation_v2 ORDER BY session_id').all(), lifetimes);
  return lifetimes;
}

function freshMemdaBrainDb(t) {
  const db = new Database(':memory:');
  t.after(() => { try { db.close(); } catch { /* expected: already closed by an assertion path */ } });
  const { createTables } = S.createMemdaSchemaModule({
    getDb: () => db,
    _columnExists: (d, table, column) => {
      try { d.prepare(`SELECT ${column} FROM ${table} LIMIT 0`).run(); return true; } catch { return false; }
    },
    createTaskLedgerTables: () => {},
    ensureMemorySourceUniqueIndexOnly: () => {},
  });
  createTables();
  return db;
}

function memdaColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
}

function insertByteBackfillGapRow(db) {
  db.prepare(`INSERT INTO transcript_byte_backfill_ranges
    (jsonl_path,source_id,ctm_session_id,agent_session_id,provider,
     start_offset,end_offset,next_offset,reset_reason,status)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
    '/tmp/.claude/session.jsonl', 'claude:s1', 's1', 'agent-1', 'claude',
    100, 4096, 100, 'tail_first_reset', 'pending',
  );
}
exports.oldGenerationFixture = oldGenerationFixture;
exports.assertEventualLifetimes = assertEventualLifetimes;
exports.freshMemdaBrainDb = freshMemdaBrainDb;
exports.memdaColumns = memdaColumns;
exports.insertByteBackfillGapRow = insertByteBackfillGapRow;
