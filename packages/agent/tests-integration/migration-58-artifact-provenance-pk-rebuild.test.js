'use strict';

// Migration 58 moved the one-time destructive
// PK-arity rebuild of conversation_artifact_provenance (3-col PK -> 7-col PK) out of
// ensurePromptPurgeSchema (which must stay additive-only to run safely as a runner
// `ensures` entry on every boot) into MIGRATIONS[58] — a real, numbered, rerunSafe:false
// migration. This proves the rebuild still runs correctly as migration 58's body, is
// idempotent on a second call, and preserves rows.
//
// tests/migration-rerun-safety.test.js separately proves 58 is skipped on a forced
// (invariant-recovery) re-run.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let brain;

test.before(() => {
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  brain = require('../brain.js');
});

test.after(() => {
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
});

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Rebuild conversation_artifact_provenance into the OLD 3-col-PK shape (as it existed
// before the 7-col PK evolved), preserving whatever rows are already there.
function forceLegacyThreeColPk(db) {
  db.exec(`
    ALTER TABLE conversation_artifact_provenance RENAME TO conversation_artifact_provenance_modern;
    CREATE TABLE conversation_artifact_provenance (
      artifact_store TEXT NOT NULL, artifact_type TEXT NOT NULL, artifact_id TEXT NOT NULL,
      session_id TEXT NOT NULL, origin_turn_id TEXT NOT NULL DEFAULT '',
      origin_attempt_id TEXT NOT NULL DEFAULT '', source_message_id TEXT NOT NULL DEFAULT '',
      content_generation INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (artifact_store, artifact_type, artifact_id)
    );
    INSERT INTO conversation_artifact_provenance
      SELECT * FROM conversation_artifact_provenance_modern;
    DROP TABLE conversation_artifact_provenance_modern;
  `);
}

function pkColumns(db) {
  return db.prepare('PRAGMA table_info(conversation_artifact_provenance)').all()
    .filter((row) => Number(row.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((row) => row.name);
}

test('migration 58 rebuilds a 3-col-PK conversation_artifact_provenance to 7-col PK, preserving rows', () => {
  const dir = tmpDir('memda-migration58-');
  const dbPath = path.join(dir, 'brain.db');
  try {
    brain.initDb(dbPath); // fresh install already lands on the 7-col PK shape (baseline+ensures)
    const db = brain.getDb();
    assert.deepEqual(pkColumns(db), [
      'artifact_store', 'artifact_type', 'artifact_id', 'session_id',
      'origin_turn_id', 'origin_attempt_id', 'source_message_id',
    ], 'fixture sanity: fresh install already has the 7-col PK');

    forceLegacyThreeColPk(db);
    assert.deepEqual(pkColumns(db), ['artifact_store', 'artifact_type', 'artifact_id'], 'fixture forced back to the legacy 3-col PK');

    db.prepare(`INSERT INTO conversation_artifact_provenance
      (artifact_store, artifact_type, artifact_id, session_id, origin_turn_id, content_generation)
      VALUES ('memories', 'memories', 'mem-1', 'sess-1', 'turn-1', 1)`).run();
    db.prepare(`INSERT INTO conversation_artifact_provenance
      (artifact_store, artifact_type, artifact_id, session_id, origin_attempt_id, content_generation)
      VALUES ('knowledge', 'knowledge', 'know-1', 'sess-1', 'attempt-1', 1)`).run();
    const before = db.prepare('SELECT COUNT(*) c FROM conversation_artifact_provenance').get().c;
    assert.equal(before, 2);

    brain.__testing.__wp3RunMigration58ForTest(db); // migration 58's body

    assert.deepEqual(pkColumns(db), [
      'artifact_store', 'artifact_type', 'artifact_id', 'session_id',
      'origin_turn_id', 'origin_attempt_id', 'source_message_id',
    ], 'migration 58 must rebuild the PK to the 7-col shape');
    const after = db.prepare('SELECT COUNT(*) c FROM conversation_artifact_provenance').get().c;
    assert.equal(after, before, 'row count must be preserved by the rebuild');
    const rows = db.prepare('SELECT artifact_id, session_id, origin_turn_id, origin_attempt_id FROM conversation_artifact_provenance ORDER BY artifact_id').all();
    assert.deepEqual(rows, [
      { artifact_id: 'know-1', session_id: 'sess-1', origin_turn_id: '', origin_attempt_id: 'attempt-1' },
      { artifact_id: 'mem-1', session_id: 'sess-1', origin_turn_id: 'turn-1', origin_attempt_id: '' },
    ], 'row content must survive the rebuild byte-for-byte on the surviving columns');

    // Idempotent: a second call is a no-op (PK-arity probe finds 7 columns already).
    brain.__testing.__wp3RunMigration58ForTest(db);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM conversation_artifact_provenance').get().c, before, 'second call must not change row count');
  } finally {
    try { brain.closeDb(true); } catch { /* expected: best-effort teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
