'use strict';

// Tests the schema v10 migration that drops the dormant scrollback_log table
// (scrollback is now per-session snapshot files). Two things must hold:
//   1. A fresh install never has the table, and the (now table-absence-guarded)
//      scrollback accessors no-op safely — critically prepareScrollbackForSession,
//      which runs on every session create/restore and must not throw on the missing
//      table (that would break session creation).
//   2. An existing install with a populated scrollback_log gets it DROPPED on
//      upgrade, idempotently, advancing schema_version to >= 10.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function freshDb(dataDir) {
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db')];
  return require('../db');
}

function tableExists(db, name) {
  return !!db.getDb().prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(name);
}

test('fresh install: no scrollback_log table; scrollback accessors are absence-safe', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sbdrop-fresh-'));
  const prev = process.env.CTM_DATA_DIR;
  let db = null;
  try {
    db = freshDb(dir);
    db.initDb(path.join(dir, 'task-manager.db'));
    assert.ok(db.getDbPath().startsWith(dir), 'isolated DB path');

    assert.equal(tableExists(db, 'scrollback_log'), false, 'fresh install never creates scrollback_log');
    assert.ok(db.getSchemaVersion() >= 10, `schema advanced to v10 (got ${db.getSchemaVersion()})`);

    // Absence-safe accessors (must not throw on the missing table).
    assert.equal(db.getNextScrollbackSeq('sess-x'), 0);
    assert.deepEqual(db.loadScrollback('sess-x'), []);
    assert.deepEqual(db.loadScrollbackTail('sess-x', { maxChunks: 10 }), []);
    assert.doesNotThrow(() => db.clearScrollback('sess-x'));
    assert.doesNotThrow(() => db.appendScrollbackBatch('sess-x', [{ seq: 0, data: 'hi' }]));

    // The CRITICAL create-path call — must not throw, returns a usable result.
    const prep = db.prepareScrollbackForSession('sess-x', {
      agentType: 'codex', agentSessionId: 'a1', cwd: dir, cmd: 'codex',
    }, { requireIdentity: true });
    assert.equal(typeof prep, 'object');
    assert.equal(prep.rowCountBefore, 0, 'no scrollback rows when the table is gone');
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (prev === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upgrade: a populated scrollback_log is dropped on re-init (idempotent)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sbdrop-upgrade-'));
  const prev = process.env.CTM_DATA_DIR;
  // CTM_DB_DOMAIN_SPLIT='0' (same pattern as tests/approval-rule-retirement-migration.test.js):
  // this test rewinds schema_version to 9 and re-runs the FULL ladder a second time to exercise
  // v10's idempotent DROP. A real install never rewinds schema_version, so v11's plain getDb()
  // (base handle) is always safe there — it only runs before v18's domain-split enroll/flip in a
  // real single-pass boot. Rewinding across an ALREADY-flipped fresh install (agent_sessions has
  // zero rows, so v18 flips it immediately) would make v11's ALTER TABLE agent_sessions target
  // the base file after it lost that table to core.db — a real gap, but orthogonal to what this
  // test is about (v10's scrollback_log drop), so keep this test single-file.
  const prevSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  process.env.CTM_DB_DOMAIN_SPLIT = '0';
  let db = null;
  const dbPath = path.join(dir, 'task-manager.db');
  try {
    db = freshDb(dir);
    db.initDb(dbPath);

    // Simulate an older install: recreate the table, populate it, and rewind the
    // schema_version so the migration runner will re-run v10 on next init.
    db.getDb().exec(`
      CREATE TABLE IF NOT EXISTS scrollback_log (
        ctm_session_id TEXT NOT NULL, chunk_seq INTEGER NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (ctm_session_id, chunk_seq)
      );
      INSERT OR REPLACE INTO scrollback_log VALUES ('s1', 0, 'old bytes'), ('s1', 1, 'more');
    `);
    db.getDb().prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES ('schema_version', '9', datetime('now')) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run();
    assert.equal(tableExists(db, 'scrollback_log'), true, 'table present pre-migration');

    // Re-init re-runs the migration runner → migrateToV10 drops the table.
    db.closeDb({ checkpointMode: 'NONE' });
    db = freshDb(dir);
    db.initDb(dbPath);

    assert.equal(tableExists(db, 'scrollback_log'), false, 'scrollback_log dropped by v10');
    assert.ok(db.getSchemaVersion() >= 10, `schema_version advanced (got ${db.getSchemaVersion()})`);

    // Idempotent: another re-init keeps it gone, no error.
    db.closeDb({ checkpointMode: 'NONE' });
    db = freshDb(dir);
    db.initDb(dbPath);
    assert.equal(tableExists(db, 'scrollback_log'), false, 'still gone after a second init');
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (prev === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev;
    if (prevSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT; else process.env.CTM_DB_DOMAIN_SPLIT = prevSplit;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
