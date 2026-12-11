'use strict';

// deleteMemory makes knowledge follow its
// evidence, and dedupeMemorySourceRows shares the same delete path. Isolated temp brain DB.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const embeddings = require('../embeddings');
const { deleteMemoryRowsSync } = require('../brain/memory-delete');

let dir;
let vecReady = false;
const VEC_TABLE = 'embedding_vec_ollama';

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-delmem-know-'));
  try { brain.closeDb(true); } catch { /* expected: no brain open yet */ }
  brain.initDb(path.join(dir, 'brain.db'));
  assert.ok(brain.getDbPath().startsWith(dir), `expected isolated DB, got ${brain.getDbPath()}`);
  brain.setKv('embedding:active_model', 'nomic-embed-text');
  vecReady = embeddings.createEmbeddingTables();
});

after(() => {
  try { brain.closeDb(true); } catch { /* expected: already closed */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

const db = () => brain.getDb();
const cnt = (sql, ...a) => db().prepare(sql).get(...a).c;
function insMem(id, sourceId = null) {
  db().prepare(
    "INSERT INTO memories (id, source, memory_type, content, timestamp, source_id) VALUES (?, 'test', 'note', 'c', datetime('now'), ?)"
  ).run(id, sourceId);
}
function insKnow(id, sources, metadata = null) {
  db().prepare(
    `INSERT INTO knowledge (id, category, subject, predicate, object, source_memory_ids, first_seen, last_confirmed, metadata_json)
     VALUES (?, 'c', ?, 'p', 'o', ?, datetime('now'), datetime('now'), ?)`
  ).run(id, `s-${id}`, JSON.stringify(sources), metadata);
}
const sources = (id) => JSON.parse(db().prepare('SELECT source_memory_ids s FROM knowledge WHERE id=?').get(id).s);

test('sole-source knowledge is deleted with its vectors; multi-source keeps the row minus the id', { skip: !vecReady && 'sqlite-vec unavailable' }, async () => {
  db().exec(`DELETE FROM knowledge; DELETE FROM memories; DELETE FROM embedding_map; DELETE FROM "${VEC_TABLE}"`);
  insMem('m1'); insMem('m2');
  insKnow('k-sole', ['m1']);
  insKnow('k-multi', ['m1', 'm2']);
  insKnow('k-other', ['m2']);
  embeddings.storeEmbedding('k-sole', 'knowledge', new Array(768).fill(0.01));
  embeddings.storeEmbedding('k-multi', 'knowledge', new Array(768).fill(0.02));

  assert.equal(await brain.deleteMemory('m1'), 1);
  assert.equal(cnt('SELECT COUNT(*) c FROM knowledge WHERE id=?', 'k-sole'), 0, 'sole-source row deleted');
  assert.equal(cnt('SELECT COUNT(*) c FROM embedding_map WHERE entity_id=?', 'k-sole'), 0, 'its embedding_map row deleted');
  assert.equal(cnt(`SELECT COUNT(*) c FROM "${VEC_TABLE}"`), 1, 'its vector deleted, the other kept');
  assert.deepEqual(sources('k-multi'), ['m2'], 'id dropped, row kept');
  assert.deepEqual(sources('k-other'), ['m2'], 'unrelated row untouched');
});

test('knowledge with an evidence_purged marker survives with an empty array', async () => {
  db().exec('DELETE FROM knowledge; DELETE FROM memories');
  insMem('m3');
  insKnow('k-purged', ['m3'], JSON.stringify({ evidence_purged: 'legacy-ctm' }));
  await brain.deleteMemory('m3');
  assert.equal(cnt('SELECT COUNT(*) c FROM knowledge WHERE id=?', 'k-purged'), 1);
  assert.deepEqual(sources('k-purged'), []);
});

test('an id that is a substring of another cited id does not detach the other row', async () => {
  db().exec('DELETE FROM knowledge; DELETE FROM memories');
  insMem('m4');
  insKnow('k-long', ['m40']);
  await brain.deleteMemory('m4');
  assert.deepEqual(sources('k-long'), ['m40']);
});

test('a successor pointer to a deleted knowledge row does not block the delete (FK ON)', async () => {
  db().exec('DELETE FROM knowledge; DELETE FROM memories');
  insMem('m5');
  insKnow('k-new', ['m5']);
  insKnow('k-old', ['other']);
  db().prepare('UPDATE knowledge SET superseded_by=? WHERE id=?').run('k-new', 'k-old');
  await brain.deleteMemory('m5');
  assert.equal(cnt('SELECT COUNT(*) c FROM knowledge WHERE id=?', 'k-new'), 0);
  assert.equal(db().prepare('SELECT superseded_by s FROM knowledge WHERE id=?').get('k-old').s, null);
});

test('dedupeMemorySourceRows on a trigger-equipped brain keeps FTS intact and vec/map in step; knowledge follows', { skip: !vecReady && 'sqlite-vec unavailable' }, () => {
  db().exec(`DELETE FROM knowledge; DELETE FROM memories; DELETE FROM embedding_map; DELETE FROM "${VEC_TABLE}"`);
  db().exec('DROP TRIGGER IF EXISTS memories_fts_delete; DROP TRIGGER IF EXISTS memories_fts_insert; DROP TABLE IF EXISTS memories_fts');
  db().exec(`
    CREATE VIRTUAL TABLE memories_fts USING fts5(content, source, participants, source_channel, content='memories', content_rowid='rowid');
    CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, content, source, participants, source_channel)
      VALUES (NEW.rowid, NEW.content, NEW.source, COALESCE(NEW.participants,''), COALESCE(NEW.source_channel,''));
    END;
    CREATE TRIGGER memories_fts_delete AFTER DELETE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, content, source, participants, source_channel)
      VALUES('delete', OLD.rowid, OLD.content, OLD.source, COALESCE(OLD.participants,''), COALESCE(OLD.source_channel,''));
    END;
  `);
  db().exec('DROP INDEX IF EXISTS idx_memories_source_unique');
  insMem('d1', 'dup'); insMem('d2', 'dup'); insMem('u1', 'uniq');
  insKnow('k-dup', ['d2']);
  insKnow('k-keep', ['d1', 'u1']);
  for (const id of ['d1', 'd2', 'u1', 'k-dup']) embeddings.storeEmbedding(id, id === 'k-dup' ? 'knowledge' : 'memory', new Array(768).fill(0.01));

  brain.ensureMemorySourceUniqueIndex(db()); // dedupeMemorySourceRows + unique index (migration 32 body)
  assert.equal(cnt('SELECT COUNT(*) c FROM memories'), 2);
  assert.doesNotThrow(() => db().exec("INSERT INTO memories_fts(memories_fts, rank) VALUES('integrity-check', 1)"));
  assert.equal(cnt('SELECT COUNT(*) c FROM embedding_map'), cnt(`SELECT COUNT(*) c FROM "${VEC_TABLE}"`), 'embedding_map and vec rowids in step');
  assert.equal(cnt('SELECT COUNT(*) c FROM embedding_map WHERE entity_id IN (?,?)', 'd2', 'k-dup'), 0);
  assert.equal(cnt('SELECT COUNT(*) c FROM knowledge WHERE id=?', 'k-dup'), 0, 'sole-source knowledge of the duplicate deleted');
  assert.deepEqual(sources('k-keep'), ['d1', 'u1']);
});

test('multi-id sweep: a row citing two gone ids plus a live id keeps only the live id; a single-gone-id row is deleted', () => {
  db().exec('DELETE FROM knowledge; DELETE FROM memories');
  insMem('g1'); insMem('g2'); insMem('g3'); insMem('live');
  insKnow('k-two', ['g1', 'g2', 'live']);
  insKnow('k-one', ['g3']);
  insKnow('k-untouched', ['live']);
  const { deleted, knowledgeIds } = deleteMemoryRowsSync(db(), ['g1', 'g2', 'g3']);
  assert.equal(deleted, 3);
  assert.deepEqual(knowledgeIds, ['k-one']);
  assert.deepEqual(sources('k-two'), ['live']);
  assert.equal(cnt('SELECT COUNT(*) c FROM knowledge WHERE id=?', 'k-one'), 0);
  assert.deepEqual(sources('k-untouched'), ['live']);
});
