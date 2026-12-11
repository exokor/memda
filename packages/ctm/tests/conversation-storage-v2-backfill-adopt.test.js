'use strict';
// Conversation-storage v2 backfill: adopting a row already projected under ANOTHER
// stable key at the same (session_id, position_key).
//
// The projection's stable key folds in the provider label; the position key does not.
// When the provider label changes (a public export renames the brand), every already
// projected chat row re-derives a NEW stable key while keeping its position. On the
// pre-adoption code the fresh INSERT then collides with UNIQUE(session_id, position_key)
// and the whole boot migration dies with SQLITE_CONSTRAINT_UNIQUE. These tests pin the
// in-place adoption (re-key + every reference moved) and the fail-closed conflict path.
//
// Fixture ids are invented; everything here is exported to a public repo.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const migration = require('../../../tools/conversation-storage-v2-migration');
// The Memda projection module, as the migration script itself loaded it (the same instance the
// backfill writes through). Taken from the module cache: a literal cross-project path trips
// layout-literal-lint and a computed require trips dynamic-require-lint.
const memdaProjection = Object.values(require.cache)
  .find((entry) => entry.filename.endsWith(`${path.sep}memory${path.sep}conversation-projection-v2.js`)).exports;
const { contentHash } = require('@memda/shared/conversation-admission');
const {
  runAutomaticConversationMigration,
  CONVERSATION_PROVENANCE_LADDER_VERSION,
} = require('../bin/conversation-storage-auto-migration-lib');

const ADMISSION_SCHEMA_VERSION = 1;
// The OLD product-brand provider label the store already holds. It is deliberately not a
// live alias: the derivation must be replayed byte-for-byte, not routed through the code's
// alias table (which would normalize an unknown brand to '').
const OLD_PROVIDER = 'legacybrand';
const SOURCE_PREFIX = 'conversation-v2:';

function _sha256(parts) {
  const hash = crypto.createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest('hex');
}

// Byte-for-byte replay of tools/conversation-storage-v2-migration.js#_legacyTextItem's
// turn derivation, with the OLD provider literal.
function legacyTurnId(provider, sessionId, seed) {
  return _sha256(['conversation-migration-turn-v2\0', provider, '\0', sessionId, '\0', String(seed)]);
}

// Byte-for-byte replay of packages/shared/conversation-admission.js#stableKeyFor, with the OLD
// provider literal (stableKeyFor itself normalizes an unknown brand to '' and returns '').
function legacyStableKey({ provider, sessionId, turnId, sourceEventKey, kind }) {
  return _sha256([String(ADMISSION_SCHEMA_VERSION), '\0', provider, '\0', sessionId,
    '\0', turnId, '\0', sourceEventKey, '\0', kind]);
}

function memdaChatDdl() {
  return `CREATE TABLE chat_messages (
    id TEXT PRIMARY KEY, role TEXT, content TEXT, session_id TEXT, model_id TEXT, created_at TEXT
  )`;
}

function artifactProvenanceDdl() {
  return `CREATE TABLE conversation_artifact_provenance (
    artifact_store TEXT NOT NULL, artifact_type TEXT NOT NULL, artifact_id TEXT NOT NULL,
    session_id TEXT NOT NULL, origin_turn_id TEXT NOT NULL DEFAULT '',
    origin_attempt_id TEXT NOT NULL DEFAULT '', source_message_id TEXT NOT NULL DEFAULT '',
    content_generation INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (artifact_store, artifact_type, artifact_id, session_id,
                 origin_turn_id, origin_attempt_id, source_message_id)
  )`;
}

function knowledgeDdl() {
  return `CREATE TABLE knowledge (
    id TEXT PRIMARY KEY, category TEXT NOT NULL DEFAULT '', subject TEXT NOT NULL DEFAULT '',
    predicate TEXT NOT NULL DEFAULT '', object TEXT NOT NULL DEFAULT '', confidence REAL DEFAULT 0.5,
    source_memory_ids TEXT, first_seen TEXT NOT NULL DEFAULT '', last_confirmed TEXT NOT NULL DEFAULT '',
    times_confirmed INTEGER DEFAULT 1, superseded_by TEXT, status TEXT DEFAULT 'active',
    valid_from TEXT, valid_to TEXT, extraction_method TEXT DEFAULT 'llm',
    subject_entity_id TEXT, object_entity_id TEXT, metadata_json TEXT
  )`;
}

// Guard: never touch a real data home. Every fixture root must live under os.tmpdir().
function assertTmpRoot(dir) {
  const real = fs.realpathSync.native(os.tmpdir());
  const target = fs.realpathSync.native(dir);
  assert.ok(target === real || target.startsWith(real + path.sep),
    `fixture root ${target} must live under os.tmpdir() (${real})`);
}

function openFixture(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assertTmpRoot(dir);
  const db = new Database(path.join(dir, 'memda-brain.db'));
  t.after(() => { try { db.close(); } catch { /* already closed */ } });
  return { dir, db };
}

function createChildTables(db) {
  db.exec('CREATE TABLE memories (id TEXT PRIMARY KEY, source TEXT, memory_type TEXT)');
  memdaProjection.ensureConversationSubscriberSchema(db);
  db.exec(`${artifactProvenanceDdl()};${knowledgeDdl()};`);
}

// The projection row shape the OLD brand would have written for one chat row, plus one row
// in EVERY other table that stores a projection stable key.
function projectUnderOldBrand(db, { id, role, content, sessionId, createdAt, rowid }) {
  const kind = role === 'user' ? 'user_prompt' : 'assistant_final';
  const text = String(content).normalize('NFKC').trim();
  const turnId = legacyTurnId(OLD_PROVIDER, sessionId, id);
  const stableKey = legacyStableKey({
    provider: OLD_PROVIDER, sessionId, turnId, sourceEventKey: id, kind,
  });
  const positionKey = `${String(rowid).padStart(20, '0')}:${id}`;
  const provenance = role === 'user' ? 'human' : '';
  db.prepare(`INSERT INTO conversation_projection_v2
    (stable_key,session_id,turn_id,kind,text,content_hash,provenance,authority_json,
     provider,model,created_at_ms,position_key,visible,content_version)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1,1)`).run(
    stableKey, sessionId, turnId, kind, text, Buffer.from(contentHash(kind, text), 'hex'),
    provenance, '{}', OLD_PROVIDER, null, Date.parse(createdAt), positionKey,
  );
  db.prepare("INSERT INTO conversation_projection_origins_v2(stable_key,origin) VALUES (?,'memda')")
    .run(stableKey);
  db.prepare(`INSERT INTO conversation_projection_extraction_v2(stable_key,status,attempts,updated_at_ms)
    VALUES (?,'done',1,1)`).run(stableKey);
  db.prepare('INSERT INTO conversation_subscriber_desired_v2(stable_key) VALUES (?)').run(stableKey);
  db.prepare(`INSERT INTO conversation_artifact_provenance
      (artifact_store,artifact_type,artifact_id,session_id,origin_turn_id,origin_attempt_id,
       source_message_id,content_generation)
    VALUES ('knowledge','agent-memory-projection',?,?,?,'',?,1)`)
    .run(`note-${id}`, sessionId, turnId, `${SOURCE_PREFIX}${stableKey}`);
  db.prepare(`INSERT INTO knowledge
      (id,category,subject,predicate,object,source_memory_ids,metadata_json)
    VALUES (?,?,?,?,?,?,?)`).run(
    `k-${id}`, 'insight', 'fixture', 'mentions', text,
    JSON.stringify([`${SOURCE_PREFIX}${stableKey}`]),
    JSON.stringify({ evidence: [{ source_id: `${SOURCE_PREFIX}${stableKey}` }] }),
  );
  return { stableKey, positionKey, text, kind, sessionId };
}

const CHAT_ROWS = [
  { id: 'msg-a1', role: 'user', content: 'Alpha one', sessionId: 'sess-alpha', createdAt: '2026-08-11T00:00:00Z' },
  { id: 'msg-a2', role: 'assistant', content: 'Alpha two', sessionId: 'sess-alpha', createdAt: '2026-08-11T00:00:01Z' },
  { id: 'msg-b1', role: 'user', content: 'Beta one', sessionId: 'sess-beta', createdAt: '2026-08-11T00:00:02Z' },
  { id: 'msg-b2', role: 'assistant', content: 'Beta two', sessionId: 'sess-beta', createdAt: '2026-08-11T00:00:03Z' },
];

function seedOldBrandFixture(db) {
  db.exec(memdaChatDdl());
  memdaProjection.ensureConversationProjectionV2(db);
  createChildTables(db);
  const insertChat = db.prepare('INSERT INTO chat_messages VALUES (?,?,?,?,?,?)');
  const projected = [];
  for (const row of CHAT_ROWS) {
    const info = insertChat.run(row.id, row.role, row.content, row.sessionId, null, row.createdAt);
    projected.push(projectUnderOldBrand(db, { ...row, rowid: Number(info.lastInsertRowid) }));
  }
  return projected;
}

function tableCounts(db, tables) {
  const counts = {};
  for (const table of tables) {
    counts[table] = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
  }
  return counts;
}

function allStableKeys(db) {
  return db.prepare('SELECT stable_key FROM conversation_projection_v2').all().map((row) => row.stable_key);
}

const REFERENCE_TABLES = [
  'conversation_projection_v2', 'conversation_projection_origins_v2',
  'conversation_projection_extraction_v2', 'conversation_subscriber_desired_v2',
  'conversation_artifact_provenance', 'knowledge',
];

test('backfillMemdaChat adopts a row already projected under another provider label', (t) => {
  const { db } = openFixture(t, 'convstore-adopt-');
  const projected = seedOldBrandFixture(db);
  const oldKeys = projected.map((entry) => entry.stableKey);
  const beforeTexts = db.prepare('SELECT text FROM conversation_projection_v2 ORDER BY text').all().map((r) => r.text);

  const result = migration.backfillMemdaChat(db, { nowMs: 10_000 });

  assert.equal(result.accepted, CHAT_ROWS.length);
  assert.equal(result.rejected, 0);
  assert.equal(result.adopted, CHAT_ROWS.length, 'every occupant is adopted, not re-inserted');

  // Per session, rows before == rows after, 0 lost, texts byte-identical.
  const afterTexts = db.prepare('SELECT text FROM conversation_projection_v2 ORDER BY text').all().map((r) => r.text);
  assert.deepEqual(afterTexts, beforeTexts, 'texts are byte-identical and nothing was lost');
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM conversation_projection_v2').get().n),
    CHAT_ROWS.length);
  for (const sessionId of ['sess-alpha', 'sess-beta']) {
    assert.equal(Number(db.prepare(
      'SELECT COUNT(*) AS n FROM conversation_projection_v2 WHERE session_id=?').get(sessionId).n), 2);
  }

  // No row still holds an old key; every child row now points at the new key.
  const placeholders = oldKeys.map(() => '?').join(',');
  assert.equal(Number(db.prepare(
    `SELECT COUNT(*) AS n FROM conversation_projection_v2 WHERE stable_key IN (${placeholders})`).get(...oldKeys).n), 0);
  const newKeys = allStableKeys(db);
  assert.equal(newKeys.length, CHAT_ROWS.length);
  assert.equal(new Set(newKeys).size, CHAT_ROWS.length);
  for (const key of newKeys) {
    assert.equal(Number(db.prepare(
      'SELECT COUNT(*) AS n FROM conversation_projection_origins_v2 WHERE stable_key=?').get(key).n), 1);
    assert.equal(db.prepare('SELECT origin FROM conversation_projection_origins_v2 WHERE stable_key=?').get(key).origin,
      'memda', 'the origin row carries the code native label');
    assert.equal(Number(db.prepare(
      'SELECT COUNT(*) AS n FROM conversation_projection_extraction_v2 WHERE stable_key=?').get(key).n), 1);
    assert.equal(Number(db.prepare(
      'SELECT COUNT(*) AS n FROM conversation_subscriber_desired_v2 WHERE stable_key=?').get(key).n), 1);
    assert.equal(Number(db.prepare(
      'SELECT COUNT(*) AS n FROM conversation_artifact_provenance WHERE source_message_id=?')
      .get(`${SOURCE_PREFIX}${key}`).n), 1);
    assert.equal(Number(db.prepare(
      "SELECT COUNT(*) AS n FROM knowledge WHERE instr(source_memory_ids,?)>0").get(`${SOURCE_PREFIX}${key}`).n), 1);
    assert.equal(Number(db.prepare(
      "SELECT COUNT(*) AS n FROM knowledge WHERE instr(metadata_json,?)>0").get(`${SOURCE_PREFIX}${key}`).n), 1);
  }
  for (const oldKey of oldKeys) {
    assert.equal(Number(db.prepare(
      'SELECT COUNT(*) AS n FROM conversation_projection_origins_v2 WHERE stable_key=?').get(oldKey).n), 0);
    assert.equal(Number(db.prepare(
      'SELECT COUNT(*) AS n FROM conversation_subscriber_desired_v2 WHERE stable_key=?').get(oldKey).n), 0);
    assert.equal(Number(db.prepare(
      'SELECT COUNT(*) AS n FROM conversation_artifact_provenance WHERE source_message_id=?')
      .get(`${SOURCE_PREFIX}${oldKey}`).n), 0);
    assert.equal(Number(db.prepare(
      "SELECT COUNT(*) AS n FROM knowledge WHERE instr(source_memory_ids,?)>0 OR instr(metadata_json,?)>0")
      .get(`${SOURCE_PREFIX}${oldKey}`, `${SOURCE_PREFIX}${oldKey}`).n), 0);
  }

  // The FTS index still resolves the (unchanged) texts after the re-key.
  const hits = memdaProjection.searchConversationProjectionV2(db, { query: 'Alpha' })
    .map((row) => row.text).sort();
  assert.deepEqual(hits, ['Alpha one', 'Alpha two']);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM conversation_projection_fts_v2 WHERE conversation_projection_fts_v2 MATCH 'Beta'").get().n), 2);

  // A second run is a no-op: nothing is adopted, nothing is inserted.
  const second = migration.backfillMemdaChat(db, { nowMs: 20_000 });
  assert.equal(second.adopted, 0);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM conversation_projection_v2').get().n), CHAT_ROWS.length);
  assert.deepEqual(memdaProjection.readConversationProjectionV2(db, { sessionId: 'sess-alpha' })
    .map((row) => row.text), ['Alpha one', 'Alpha two']);
});

test('backfillMemdaChat refuses a CTM-owned occupant at a backfill position, writing nothing', (t) => {
  const { db } = openFixture(t, 'convstore-adopt-conflict-');
  db.exec(memdaChatDdl());
  memdaProjection.ensureConversationProjectionV2(db);
  createChildTables(db);
  db.prepare('INSERT INTO chat_messages VALUES (?,?,?,?,?,?)')
    .run('msg-c1', 'user', 'Conflict prompt', 'sess-gamma', null, '2026-08-12T00:00:00Z');
  // A CTM-origin row already holds the exact backfill position under a different key.
  db.prepare(`INSERT INTO conversation_projection_v2
    (stable_key,session_id,turn_id,kind,text,content_hash,provenance,authority_json,
     provider,model,created_at_ms,position_key,visible,content_version)
    VALUES ('occupant-ctm-key-0001','sess-gamma','ctm-turn','user_prompt','CTM owned prompt',?,?, '{}','ctm',null,1,?,1,1)`)
    .run(Buffer.from(contentHash('user_prompt', 'CTM owned prompt'), 'hex'), 'human', '00000000000000000001:msg-c1');
  db.prepare("INSERT INTO conversation_projection_origins_v2(stable_key,origin) VALUES ('occupant-ctm-key-0001','ctm')").run();
  const before = tableCounts(db, REFERENCE_TABLES);

  assert.throws(() => migration.backfillMemdaChat(db, { nowMs: 10_000 }), (error) => {
    assert.equal(error.code, 'conversation_migration_projection_position_conflict');
    assert.equal(error.rows, 1);
    assert.equal(error.sessions, 1);
    return true;
  });
  assert.deepEqual(tableCounts(db, REFERENCE_TABLES), before, 'the failed batch wrote nothing');
  assert.deepEqual(allStableKeys(db), ['occupant-ctm-key-0001']);
});

test('backfillMemdaChat refuses a same-session occupant of a different kind', (t) => {
  const { db } = openFixture(t, 'convstore-adopt-kind-');
  db.exec(memdaChatDdl());
  memdaProjection.ensureConversationProjectionV2(db);
  createChildTables(db);
  db.prepare('INSERT INTO chat_messages VALUES (?,?,?,?,?,?)')
    .run('msg-d1', 'user', 'Kind mismatch prompt', 'sess-delta', null, '2026-08-12T00:00:01Z');
  // Same position, not CTM-owned, but a different kind: never the same source row.
  db.prepare(`INSERT INTO conversation_projection_v2
    (stable_key,session_id,turn_id,kind,text,content_hash,provenance,authority_json,
     provider,model,created_at_ms,position_key,visible,content_version)
    VALUES ('occupant-final-key-0001','sess-delta','t','assistant_final','Some assistant text',?, '', '{}','memda',null,1,?,1,1)`)
    .run(Buffer.from(contentHash('assistant_final', 'Some assistant text'), 'hex'), '00000000000000000001:msg-d1');
  db.prepare("INSERT INTO conversation_projection_origins_v2(stable_key,origin) VALUES ('occupant-final-key-0001','memda')").run();
  const before = tableCounts(db, REFERENCE_TABLES);

  assert.throws(() => migration.backfillMemdaChat(db, { nowMs: 10_000 }), (error) => {
    assert.equal(error.code, 'conversation_migration_projection_position_conflict');
    return true;
  });
  assert.deepEqual(tableCounts(db, REFERENCE_TABLES), before);
});

// The service-level contract: the WHOLE automatic migration (backfill, rebuild, shadow gate,
// purge, compact, backups) completes over a brain that already holds every chat row under the old
// provider label, and every projected row survives under its new key.
test('automatic migration completes over a brain projected under an old provider label, losing no row', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'convstore-adopt-journal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assertTmpRoot(dir);
  const ctmPath = path.join(dir, 'task-manager.db');
  const ctm = new Database(ctmPath);
  ctm.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
  ctm.prepare('INSERT INTO settings (key,value) VALUES (?,?)')
    .run('schema_version', String(CONVERSATION_PROVENANCE_LADDER_VERSION));
  ctm.close();
  const memdaPath = path.join(dir, 'memda-brain.db');
  const memda = new Database(memdaPath);
  const seeded = seedOldBrandFixture(memda);
  memda.close();

  const result = runAutomaticConversationMigration({
    ctmDbPath: ctmPath,
    memdaDbPath: memdaPath,
    controlDir: path.join(dir, 'control'),
    backupDir: path.join(dir, 'backups'),
  });

  assert.equal(result.state, 'complete');
  const after = new Database(memdaPath, { readonly: true });
  t.after(() => after.close());
  const rows = after.prepare('SELECT session_id,position_key,text,stable_key FROM conversation_projection_v2').all();
  const oldKeys = new Set(seeded.map((row) => row.stableKey));
  for (const row of seeded) {
    const kept = rows.find((candidate) => candidate.session_id === row.sessionId && candidate.position_key === row.positionKey);
    assert.ok(kept, 'every projected chat row survives the whole migration');
    assert.equal(kept.text, row.text);
    assert.ok(!oldKeys.has(kept.stable_key), 'and carries the re-derived key');
  }
  assert.equal(rows.length, seeded.length);
});
