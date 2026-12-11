'use strict';

// createTables() used to call the FULL
// ensureMemorySourceUniqueIndex() (dedupeMemorySourceRows() + CREATE UNIQUE INDEX) on
// EVERY boot, not just migration 32's one-time upgrade — a full-table scan + potential
// DELETEs run unconditionally at boot forever. This proves:
//   (1) a normal second boot on an already-migrated DB issues NO DELETE against
//       memories/memory_index/embedding_map/memories_fts (sql trace on
//       Database.prototype.prepare), and the row count is unchanged.
//   (2) migration 32's body (still the full dedupe-then-index function, exported as
//       brain.ensureMemorySourceUniqueIndex) still dedupes real duplicate rows on a
//       legacy fixture where the unique index doesn't exist yet.
// Never touches ~/.memda/data or ports 3456/3457 — isolated temp dirs only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

let brain;
let dataDirForBackups;

test.before(() => {
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  dataDirForBackups = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-source-idx-datadir-'));
  process.env.MEMDA_DATA_DIR = dataDirForBackups;
  brain = require('../brain.js');
});

test.after(() => {
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  delete process.env.MEMDA_DATA_DIR;
  try { fs.rmSync(dataDirForBackups, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
});

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function insertMemory(db, id, source, sourceId) {
  db.prepare(`
    INSERT INTO memories (id, source, source_id, memory_type, content, timestamp)
    VALUES (?, ?, ?, 'note', 'c', datetime('now'))
  `).run(id, source, sourceId);
}

test('a normal second boot performs zero DELETEs against memory tables and leaves row counts unchanged', () => {
  const dir = tmpDir('memda-source-idx-boot-');
  const dbPath = path.join(dir, 'brain.db');
  try {
    brain.initDb(dbPath); // fresh install -> baseline()+stamp, index already present
    const idx = brain.getDb().prepare(
      "SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_memories_source_unique'"
    ).get();
    assert.ok(idx, 'fresh install must have the unique index (parity with the old full-replay path)');

    // Seed realistic post-boot data: several memory rows with non-null source_id —
    // exactly the shape dedupeMemorySourceRows() scans for — but no true duplicates
    // (the unique index already forbids that going forward).
    insertMemory(brain.getDb(), 'm1', 'memda-jsonl', 's1');
    insertMemory(brain.getDb(), 'm2', 'memda-jsonl', 's2');
    insertMemory(brain.getDb(), 'm3', 'memda-coding', 's3');
    const before = brain.getDb().prepare('SELECT COUNT(*) c FROM memories').get().c;
    assert.equal(before, 3);

    brain.closeDb(true);

    const deletesSeen = [];
    const dedupeScansSeen = [];
    const originalPrepare = Database.prototype.prepare;
    Database.prototype.prepare = function (sql, ...rest) {
      if (/DELETE\s+FROM\s+["`]?(memories|memory_index|embedding_map|memories_fts)\b/i.test(sql)) {
        deletesSeen.push(sql);
      }
      // dedupeMemorySourceRows()'s distinctive full-table duplicate-detection scan
      // (GROUP BY source, source_id / MIN(rowid)) — this must never run on a normal
      // boot either, not just its conditional DELETE tail.
      if (/GROUP BY\s+source,\s*source_id/i.test(sql) || /MIN\(rowid\)/i.test(sql)) {
        dedupeScansSeen.push(sql);
      }
      return originalPrepare.call(this, sql, ...rest);
    };
    try {
      brain.initDb(dbPath); // second boot on the same, already-migrated DB
    } finally {
      Database.prototype.prepare = originalPrepare;
    }

    assert.deepEqual(deletesSeen, [], `expected zero DELETEs against memory tables on a normal reboot; saw: ${JSON.stringify(deletesSeen)}`);
    assert.deepEqual(dedupeScansSeen, [], `expected the dedupe full-table scan to never run on a normal reboot; saw: ${JSON.stringify(dedupeScansSeen)}`);
    const after = brain.getDb().prepare('SELECT COUNT(*) c FROM memories').get().c;
    assert.equal(after, before, 'row count must be unchanged by the second boot');
  } finally {
    try { brain.closeDb(true); } catch { /* expected: best-effort teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('migration 32 body (ensureMemorySourceUniqueIndex) still dedupes real duplicate rows on a legacy fixture', () => {
  const dir = tmpDir('memda-source-idx-legacy-');
  const dbPath = path.join(dir, 'brain.db');
  try {
    brain.initDb(dbPath); // get the full modern schema
    const db = brain.getDb();
    // Simulate the pre-migration-32 state: the unique index doesn't exist yet, so
    // real (source, source_id) duplicates are constructible directly (a legacy DB
    // that accumulated dup rows before the index — and before the dedupe — ever ran).
    db.exec('DROP INDEX idx_memories_source_unique');
    insertMemory(db, 'd1', 'memda-jsonl', 'dup-1');
    insertMemory(db, 'd2', 'memda-jsonl', 'dup-1'); // true duplicate: same (source, source_id)
    insertMemory(db, 'd3', 'memda-jsonl', 'unique-1');

    const before = db.prepare('SELECT COUNT(*) c FROM memories').get().c;
    assert.equal(before, 3);

    brain.ensureMemorySourceUniqueIndex(db); // migration 32's body, exported for tests

    const after = db.prepare('SELECT COUNT(*) c FROM memories').get().c;
    assert.equal(after, 2, 'dedupe must remove exactly one of the two duplicate rows');
    const remainingDup = db.prepare(
      "SELECT COUNT(*) c FROM memories WHERE source='memda-jsonl' AND source_id='dup-1'"
    ).get().c;
    assert.equal(remainingDup, 1, 'exactly one survivor of the duplicate group remains');

    const idx = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_memories_source_unique'"
    ).get();
    assert.ok(idx, 'the unique index must be (re)created after dedupe');
  } finally {
    try { brain.closeDb(true); } catch { /* expected: best-effort teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
