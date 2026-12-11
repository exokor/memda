'use strict';

// Meta / abuse case.
//
// 200 concurrent read-only openers (the bundled-skill and MCP-stdio shape) hit
// one database WHILE the single owner migrates it v61 -> v62 inside the runner's
// write transaction. The readers open in the middle of that transaction (the
// migration step calls them from inside its own BEGIN IMMEDIATE), which is the
// exact interleaving a real production incident produced.
//
// Asserts: no reader migrates, no reader crashes, user_version is bumped exactly
// once, the backup dir holds exactly one pre-v62 file, and every reader reports
// ahead:false once the owner is done.
//
// Hermetic: temp dir + a synthetic runner ladder (v62 target). Never touches
// ~/.memda/live-data or the real brain.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createMigrationRunner, pragmaVersionStore } = require('@memda/shared/db-migration-runner');
const { brainOpenMode } = require('../lib/live-data-role-guard');

const READERS = 200;
const QUIET_LOG = { warn() {}, error() {}, log() {} };

const tmpDirs = [];
after(() => {
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  }
});

test('200 read-only openers never migrate while the owner takes v61 -> v62', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-open-mode-storm-'));
  tmpDirs.push(dir);
  const dbPath = path.join(dir, 'memda-brain.db');
  const backupDir = path.join(dir, 'backups');

  const owner = new Database(dbPath);
  owner.pragma('journal_mode = WAL');
  owner.exec('CREATE TABLE marker (id INTEGER PRIMARY KEY)');
  owner.pragma('user_version = 61');

  // Every reader role resolves to read-only before it ever opens a handle.
  const readerRoles = Array.from({ length: READERS }, (_, i) => (
    i % 2 === 0 ? `memda-bundled-skill:skill-${i}` : 'memda-mcp-stdio'
  ));
  for (const role of readerRoles) {
    assert.equal(brainOpenMode({ MEMDA_PROCESS_ROLE: role, MEMDA_BRAIN_OPEN: 'readonly' }), 'readonly');
  }

  // Declared before the runner: the migration step below closes over both.
  const readers = [];
  const duringVersions = [];

  const runner = createMigrationRunner({
    name: 'memda-brain-storm',
    migrations: {
      62: {
        label: 'storm-v62',
        ownTransaction: true,
        up: (d) => {
          d.exec('BEGIN IMMEDIATE');
          d.exec('CREATE TABLE v62 (id INTEGER PRIMARY KEY)');
          // The storm lands here: inside the owner's write transaction.
          for (const reader of readers) {
            duringVersions.push(reader.pragma('user_version', { simple: true }));
          }
          d.exec('COMMIT');
        },
      },
    },
    baseline: (d) => d.exec('CREATE TABLE marker (id INTEGER PRIMARY KEY)'),
    versionStore: pragmaVersionStore(),
    backup: { dir: backupDir, enabled: true, keep: 2 },
    log: QUIET_LOG,
  });

  const readerErrors = [];
  for (let i = 0; i < READERS; i++) {
    try {
      const r = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 100 });
      r.pragma('query_only = ON');
      readers.push(r);
    } catch (error) {
      readerErrors.push(String(error && error.message));
    }
  }
  assert.deepEqual(readerErrors, [], 'no read-only opener may fail to open');
  assert.equal(readers.length, READERS);

  try {
    // A reader physically cannot bump the version — prove it, don't assume it.
    assert.throws(() => readers[0].pragma('user_version = 62'), /readonly|read-only|attempt to write/i);

    const result = runner.apply(owner, { isFresh: false });
    assert.deepEqual(result.applied, [62]);
    assert.equal(duringVersions.length, READERS, 'every reader must have been polled mid-transaction');
    assert.deepEqual(
      [...new Set(duringVersions)],
      [61],
      'readers must still see v61 while the owner transaction is open',
    );

    assert.equal(owner.pragma('user_version', { simple: true }), 62);
    const backups = fs.readdirSync(backupDir).filter((f) => f.includes('-pre-v62-') && f.endsWith('.db'));
    assert.equal(backups.length, 1, `exactly one pre-v62 backup, got ${backups.join(', ')}`);

    for (const r of readers) {
      const s = runner.status(r);
      assert.equal(s.version, 62);
      assert.equal(s.ahead, false);
    }
  } finally {
    for (const r of readers) {
      try { r.close(); } catch { /* expected: best-effort teardown of a reader handle */ }
    }
    try { owner.close(); } catch { /* expected: best-effort teardown of the owner handle */ }
  }
});
