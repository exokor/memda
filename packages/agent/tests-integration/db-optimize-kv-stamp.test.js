'use strict';

// scripts/db-optimize/migrate.js's
// optimizeBrain() already shape-sniffs each phase (needsOptimization()'s
// has()/declaredVecType()/`SELECT ... LIMIT 1` probes), so a second CLI run was
// already correctness-safe — but every repeat run re-scanned sqlite_master + a
// `memories` table probe to confirm that. This adds a kv stamp
// (db_optimize_fts_shape=v2) so a repeat run can skip straight past those phases
// (and their internal DROP-and-rebuild steps) once the shape is known-good. Proves:
// a second optimizeBrain() call issues no DROP TABLE/DROP TRIGGER against the
// embedding/FTS objects, and the stamp lands in the brain kv_store shape.
//
// Isolated temp DB with a real sqlite-vec table — never the live brain.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const brain = require('../brain');
const embeddings = require('../embeddings');
const migrate = require('../scripts/db-optimize/migrate');

let dir;
let vecReady;

function makeFloatVec(seed) {
  const v = Array.from({ length: 768 }, (_, i) => Math.sin((i + seed) * 0.1));
  const n = Math.hypot(...v);
  return JSON.stringify(v.map((x) => x / n));
}

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-optimize-stamp-'));
  try { brain.closeDb(true); } catch { /* expected: no prior handle */ }
  brain.initDb(path.join(dir, 'brain.db'));
  brain.setKv('embedding:active_model', 'nomic-embed-text');
  vecReady = embeddings.createEmbeddingTables();
  const db = brain.getDb();

  // Pre-int8 upgrader shape: float32 vec table + standard (content-duplicating) FTS.
  db.exec('DROP TABLE IF EXISTS embedding_vec_ollama');
  db.exec('CREATE VIRTUAL TABLE embedding_vec_ollama USING vec0(embedding float[768])');
  db.exec(`CREATE VIRTUAL TABLE memories_fts USING fts5(content, source, participants, source_channel, tokenize='porter unicode61')`);
  db.exec(`CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts(rowid, content, source, participants, source_channel)
    VALUES (NEW.rowid, NEW.content, NEW.source, COALESCE(NEW.participants,''), COALESCE(NEW.source_channel,'')); END`);

  const insMem = db.prepare("INSERT INTO memories (id, source, memory_type, content, content_raw, timestamp) VALUES (?, 'test', 'note', ?, ?, datetime('now'))");
  const insMap = db.prepare("INSERT INTO embedding_map (entity_id, entity_type, model, created_at) VALUES (?, 'memory', 'nomic-embed-text', datetime('now'))");
  const insVec = db.prepare('INSERT INTO embedding_vec_ollama(rowid, embedding) VALUES (?, vec_f32(?))');
  const tx = db.transaction(() => {
    for (let i = 0; i < 10; i++) {
      const id = `m${i}`;
      const content = `searchable memory number ${i}`;
      insMem.run(id, content, i % 2 === 0 ? content : null);
      const info = insMap.run(id);
      insVec.run(BigInt(info.lastInsertRowid), makeFloatVec(i));
    }
  });
  tx();
});

after(() => {
  try { brain.closeDb(true); } catch { /* expected: best-effort teardown */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort teardown */ }
});

test('second optimizeBrain() call is a no-op fast path: kv stamp lands, no DROP on the repeat run', { skip: !vecReady && 'sqlite-vec unavailable' }, () => {
  const db = brain.getDb();
  assert.equal(migrate.needsOptimization(db), true, 'fixture sanity: pre-int8 shape needs optimization');
  assert.equal(migrate._getOptimizeStamp(db), null, 'fixture sanity: no stamp yet');

  migrate.optimizeBrain(db, { vacuum: false, dropLostAndFound: false, log: () => {} });

  assert.equal(migrate.declaredVecType(db, 'embedding_vec_ollama'), 'int8', 'first run must rebuild to int8');
  assert.equal(migrate.needsOptimization(db), false, 'first run must reach the target shape');
  assert.equal(migrate._getOptimizeStamp(db), 'v2', 'first run must stamp the kv marker');

  const dropsSeen = [];
  const originalExec = Database.prototype.exec;
  Database.prototype.exec = function (sql) {
    if (/DROP\s+(TABLE|TRIGGER)/i.test(sql)) dropsSeen.push(sql);
    return originalExec.call(this, sql);
  };
  try {
    migrate.optimizeBrain(db, { vacuum: false, dropLostAndFound: false, log: () => {} });
  } finally {
    Database.prototype.exec = originalExec;
  }

  assert.deepEqual(dropsSeen, [], `expected zero DROP statements on the second, already-optimized run; saw: ${JSON.stringify(dropsSeen)}`);
  assert.equal(migrate.declaredVecType(db, 'embedding_vec_ollama'), 'int8', 'shape unchanged by the second run');
});
