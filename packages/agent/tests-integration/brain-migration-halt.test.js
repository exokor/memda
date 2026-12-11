'use strict';

// brain.js's migration ladder (runMigrations/
// ensureSchema) had ZERO test coverage of its own halt-on-failure and non-recovery
// paths before this file — only the SCHEMA_VERSION-vs-MIGRATIONS-keys source invariant
// (tests/model-registry-write-invariant.test.js) existed. This proves the runtime
// behavior those invariants assume:
//
//   (a) HALT: a migration step that throws stops the ladder — pragma user_version
//       stays at the last successful version, and initDb() propagates the failure.
//   (b) NON-RECOVERY: ensureSchema()'s "force re-run from the earliest broken
//       invariant" path, when the re-run genuinely cannot restore the invariant
//       (migration stubbed to a no-op), logs the "re-run did NOT recover" branch
//       and returns normally — it does not throw, so the process still boots.
//
// Never touches ~/.memda/data or ports 3456/3457 — every DB here is a fresh temp-dir file.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

let brain;
let _dataDirForBackups;

test.before(() => {
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  // The shared runner's pre-migration
  // backup is keyed off DATA_DIR, captured once at
  // require-time — not off the per-test dbPath. This file's NON-RECOVERY
  // test (and HALT, post-adaptation) both exercise a genuinely pending
  // migration, so without this override the backup would land in the
  // user's real ~/.memda/data/backups. Never touch ~/.memda/data.
  _dataDirForBackups = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-migration-halt-datadir-'));
  process.env.MEMDA_DATA_DIR = _dataDirForBackups;
  brain = require('../brain.js');
});

test.after(() => {
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  delete process.env.MEMDA_DATA_DIR;
  try { fs.rmSync(_dataDirForBackups, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
});

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readUserVersionDirect(dbPath) {
  const raw = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return raw.pragma('user_version', { simple: true });
  } finally {
    raw.close();
  }
}

test('HALT: a migration step that throws stops the ladder — pragma stays one behind, initDb() throws', () => {
  const dir = tmpDir('memda-migration-halt-');
  const dbPath = path.join(dir, 'brain.db');
  let threw = null;
  try {
    // A truly fresh initDb() now runs
    // baseline()+stamp (zero migration bodies), so injecting a failure at
    // v56 on a brand-new DB would never be reached. Establish a full v56 DB
    // first, then simulate an interrupted prior migration (rewind the
    // on-disk pragma to 55, as if a crash happened right after v55
    // committed) so v56 is genuinely pending on the next initDb() — this is
    // the only path (ensureSchema's forward-migration application) where
    // migration bodies still execute.
    brain.initDb(dbPath);
    brain.closeDb(true);
    const raw = new Database(dbPath);
    raw.pragma('user_version = 55');
    raw.close();

    brain.__testing.__setMigrationForTest(56, () => {
      throw new Error('injected v56 failure (guard test)');
    });

    try {
      brain.initDb(dbPath);
    } catch (e) {
      threw = e;
    }

    assert.ok(threw, 'initDb() must propagate a thrown migration failure');
    assert.match(threw.message, /injected v56 failure/, 'the original error must propagate, not be swallowed');

    // No live `db` handle survives a failed initDb (brain.js's catch closes+nulls it),
    // so verify the on-disk pragma directly: it must stay at v55 — the last version
    // that fully completed — and no later step ran.
    assert.equal(readUserVersionDirect(dbPath), 55, 'user_version must stay at the last successful version (55), not advance past the failed v56');
  } finally {
    brain.__testing.__resetMigrationsForTest();
    try { brain.closeDb(true); } catch { /* expected: initDb's own catch already closed+nulled db on failure */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('NON-RECOVERY: ensureSchema force-rerun that cannot restore the invariant logs the terminal branch and does not throw', () => {
  const dir = tmpDir('memda-migration-nonrecovery-');
  const dbPath = path.join(dir, 'brain.db');
  const originalConsoleError = console.error;
  const errorCalls = [];
  try {
    // Pass 1: a normal fresh init reaches full schema, including migration 54's
    // knowledge.metadata_json column (SCHEMA_INVARIANTS entry at brain.js:1965).
    // Migration 54 is chosen (over an earlier plain addCol like migration 20's
    // chat_messages.parent_uuid) because it is the LAST migration that touches
    // its own table: migrations 55/56 only touch model_providers/model_registry,
    // so forcing a re-run from v54 with v54 stubbed cannot cascade into an
    // unrelated later-migration failure the way re-running from an earlier
    // version would (migration 22's backfillChatMessageParents hard-depends on
    // chat_messages.parent_uuid existing and throws if it's missing — that is a
    // real, useful HALT, but it is not the non-recovery branch this test targets).
    brain.initDb(dbPath);
    assert.ok(brain.findSchemaIssues(brain.getDb()).length === 0, 'fresh init must satisfy all SCHEMA_INVARIANTS');
    brain.closeDb(true);

    // Simulate the Dropbox-sync-style desync ensureSchema's invariant check guards
    // against: the column is gone even though user_version still says migration 54
    // ran. SQLite (bundled via better-sqlite3) supports DROP COLUMN natively.
    const raw = new Database(dbPath);
    try {
      // Expression indexes on knowledge READ metadata_json (v110's knowledge_agent_assertion, v120's
      // ix_knowledge_agent_scope / ix_knowledge_type / ix_knowledge_mf_source_id, and any later one), so
      // they are dependent artifacts of the column this fixture removes: SQLite refuses the DROP COLUMN
      // while an index still references it ("error in index <name> after drop column"). Dropping every
      // such index first keeps the simulated desync structurally VALID — we are modelling a database
      // that lost the column, not one holding a broken index — and the missing column stays the thing
      // the invariant/non-recovery contract is about. The set is read from sqlite_master rather than
      // named here, so a new migration's index cannot silently re-break this fixture.
      const dependentIndexSql = "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'knowledge' AND sql LIKE '%metadata_json%'";
      const dependentIndexes = raw.prepare(dependentIndexSql).all().map((row) => row.name);
      assert.ok(dependentIndexes.includes('knowledge_agent_assertion'), `v110's expression index is among the dependents: ${JSON.stringify(dependentIndexes)}`);
      for (const name of dependentIndexes) raw.prepare(`DROP INDEX IF EXISTS "${name}"`).run();
      raw.prepare('ALTER TABLE knowledge DROP COLUMN metadata_json').run();
      assert.deepEqual(
        raw.prepare(dependentIndexSql).all(),
        [],
        'the dependent expression indexes are gone too, so this broken fixture is structurally valid',
      );
      assert.equal(
        raw.prepare('PRAGMA table_info(knowledge)').all().some((row) => row.name === 'metadata_json'),
        false,
        'the simulated desync really removed knowledge.metadata_json',
      );
    } finally {
      raw.close();
    }

    // Also stub migration 54 to a no-op so the forced re-run genuinely cannot
    // restore the invariant — this is what makes the terminal "did NOT recover"
    // branch reachable instead of the already-covered recovery path.
    brain.__testing.__setMigrationForTest(54, () => { /* no-op: recovery cannot succeed */ });

    console.error = (...args) => {
      errorCalls.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(' '));
      originalConsoleError.apply(console, args);
    };

    let threw = null;
    try {
      brain.initDb(dbPath);
    } catch (e) {
      threw = e;
    }

    assert.equal(threw, null, 'initDb() must NOT throw when ensureSchema cannot recover — the process still boots');
    assert.ok(
      errorCalls.some((line) => line.includes('re-run did NOT recover')),
      `expected a "re-run did NOT recover" console.error line; got: ${JSON.stringify(errorCalls)}`
    );

    const remaining = brain.findSchemaIssues(brain.getDb());
    assert.ok(
      remaining.some((i) => i.table === 'knowledge' && i.column === 'metadata_json'),
      'the invariant must still be reported broken after the failed recovery attempt'
    );
  } finally {
    console.error = originalConsoleError;
    brain.__testing.__resetMigrationsForTest();
    try { brain.closeDb(true); } catch { /* expected: best-effort teardown after assertions already ran */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
