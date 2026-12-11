'use strict';

// Tests the composite (status, updated_at) index on approval_ai_refinement_rules.
//
// The self-adapt maintenance pass and the hot approval-detection path both run
// `WHERE status='active' ORDER BY updated_at DESC`. The table accumulates
// many failed-validation rules alongside a small active set,
// so without a status-leading index SQLite walked the updated_at index and
// fetched EVERY row to check status — a main-loop freeze on a cold cache.
// The composite index seeks straight to the active rows.
//
// Two things must hold:
//   1. A fresh install has the index.
//   2. An existing install MISSING the index (older schema — the original index
//      block only ran inside the table-creation guard) gets it on re-init, and
//      the active-rules query plan then uses it instead of scanning.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDb = require('../tests/helpers/temp-db');

const INDEX = 'idx_approval_ai_refinement_rules_status_updated';
const ACTIVE_QUERY =
  "SELECT * FROM approval_ai_refinement_rules WHERE status = 'active' ORDER BY updated_at DESC LIMIT 200";

function freshDb(dataDir) {
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db')];
  return require('../db');
}

function indexExists(db, name) {
  return !!db.dbFor('approval_ai_refinement_rules').prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name = ?").get(name);
}

test('fresh install: composite (status, updated_at) index exists', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-aai-idx-fresh-'));
  const prev = process.env.CTM_DATA_DIR;
  let db = null;
  try {
    db = freshDb(dir);
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    assert.ok(db.getDbPath().startsWith(dir), 'isolated DB path');
    assert.equal(indexExists(db, INDEX), true, 'composite index present on fresh install');
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (prev === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upgrade: a missing composite index is (re)created on re-init and the active query uses it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-aai-idx-upgrade-'));
  const prev = process.env.CTM_DATA_DIR;
  let db = null;
  const dbPath = path.join(dir, 'task-manager.db');
  try {
    db = freshDb(dir);
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });

    // Simulate an older install whose rules table predates the composite index.
    db.dbFor('approval_ai_refinement_rules').prepare(`DROP INDEX IF EXISTS ${INDEX}`).run();
    assert.equal(indexExists(db, INDEX), false, 'index removed to simulate old schema');

    // Re-init runs schema setup again → the IF NOT EXISTS create re-adds it.
    db.closeDb({ checkpointMode: 'NONE' });
    db = freshDb(dir);
    tempDb.restartClonedDb(db, dbPath);
    assert.equal(indexExists(db, INDEX), true, 'composite index recreated on re-init');

    // The active-rules query plan now seeks via the composite index (status=?),
    // not a full scan of the updated_at index + per-row status check.
    const plan = db.dbFor('approval_ai_refinement_rules').prepare('EXPLAIN QUERY PLAN ' + ACTIVE_QUERY).all()
      .map((r) => r.detail).join(' | ');
    assert.match(plan, new RegExp(INDEX), `plan uses the composite index (got: ${plan})`);
    assert.match(plan, /status=\?/, 'plan seeks on status equality');

    // Idempotent: another re-init keeps it, no error.
    db.closeDb({ checkpointMode: 'NONE' });
    db = freshDb(dir);
    tempDb.restartClonedDb(db, dbPath);
    assert.equal(indexExists(db, INDEX), true, 'still present after a second init');
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (prev === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
