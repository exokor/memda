'use strict';

// embeddings.js's internal _dropTable used to
// LIKE-match `baseName || '%'` against sqlite_master and drop EVERY match. The
// legacy-migration cleanup call site (_migrateOldTable, invoked from
// createEmbeddingTables() when the OLD shared single-table layout `embedding_vec`
// still exists) passed baseName='embedding_vec' — a prefix of EVERY per-model vec
// table (`embedding_vec_<key>`), so dropping the old shared table also nuked every
// other model's vec table AND any unrelated table that happened to share the prefix
// (e.g. a decoy). Exercised here through the real public API
// (createEmbeddingTables()) against an isolated temp brain DB with a real sqlite-vec
// table — never a direct internal-function poke, never the live database.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const embeddings = require('../embeddings');

let dir;
let vecReady = false;
const LEGACY_TABLE = 'embedding_vec'; // pre-per-model shared single-table layout
const REAL_TABLE = 'embedding_vec_ollama'; // nomic-embed-text -> key 'ollama'
const DECOY_TABLE = 'embedding_vec_userdata'; // shares the 'embedding_vec' prefix

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-drop-table-exact-'));
  try { brain.closeDb(true); } catch { /* expected: no prior handle */ }
  brain.initDb(path.join(dir, 'droptable.db'));
  assert.ok(brain.getDbPath().startsWith(dir), `expected isolated DB, got ${brain.getDbPath()}`);
  brain.setKv('embedding:active_model', 'nomic-embed-text');

  if (!embeddings.ensureVecLoaded()) return; // vecReady stays false -> test skips
  const db = brain.getDb();
  // Seed the legacy shared single-table layout + a same-prefix decoy BEFORE the
  // per-model table exists, so createEmbeddingTables()'s _migrateOldTable() cleanup
  // runs against exactly the multi-table-same-prefix scenario this test protects.
  db.exec(`CREATE VIRTUAL TABLE "${LEGACY_TABLE}" USING vec0(embedding float[768])`);
  db.exec(`CREATE TABLE "${DECOY_TABLE}" (id INTEGER PRIMARY KEY, note TEXT)`);
  db.prepare(`INSERT INTO "${DECOY_TABLE}" (note) VALUES ('do not touch')`).run();

  vecReady = embeddings.createEmbeddingTables(); // creates embedding_map + embedding_vec_ollama, then migrates/drops the legacy table
});

after(() => {
  try { brain.closeDb(true); } catch { /* expected: best-effort teardown */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort teardown */ }
});

function tableExists(name) {
  return !!brain.getDb().prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?"
  ).get(name);
}

test(
  'createEmbeddingTables() legacy-table cleanup drops only the exact legacy table, never the new per-model table or a same-prefix decoy',
  { skip: !vecReady && 'sqlite-vec unavailable' },
  () => {
    assert.equal(tableExists(LEGACY_TABLE), false, 'the old shared single-table layout must be dropped (exact name)');
    assert.ok(tableExists(REAL_TABLE), 'the newly-created per-model vec table must survive the legacy-table cleanup');
    assert.ok(tableExists(DECOY_TABLE), 'a same-prefix decoy table must survive the legacy-table cleanup');
    assert.equal(
      brain.getDb().prepare(`SELECT note FROM "${DECOY_TABLE}"`).get()?.note,
      'do not touch',
      'decoy row content must be untouched',
    );
  },
);
