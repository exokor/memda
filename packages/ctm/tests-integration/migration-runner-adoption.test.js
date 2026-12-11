'use strict';

// CTM's schema ladder adopts the shared migration
// runner (../shared/db-migration-runner.js) — same halt-on-first-failure semantics, same
// settings-row version store, plus a single-shot boot ensures catalog.
// This test drives the REAL migrateSchemaIfNeeded()/runMigrations()/initDb() path against
// a temp-dir fixture DB, same pattern as tests/migration-ladder-halt.test.js.
//
// Never touches ~/.memda/data or ports 3456/3457 — every DB here is a fresh temp-dir file.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { getDbOwnerDispatchDeclaration } = require('../lib/db-owner-op-registry');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// A pre-upgrade backup protects an EXISTING database: a brand-new file (no file, or 0 bytes) takes
// none (05-migrate-to.js#_preV18BackupFor). The backup tests below therefore start from a
// non-empty SQLite file with no CTM schema, so the whole ladder is pending exactly as before.
function seedExistingDb(dbPath) {
  const raw = new Database(dbPath);
  try { raw.exec('CREATE TABLE IF NOT EXISTS pre_existing_marker (x INTEGER)'); } finally { raw.close(); }
}

function freshDbModule(dataDir) {
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db')];
  return require('../db');
}

function readSchemaVersionDirect(dbPath) {
  const raw = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const row = raw.prepare("SELECT value FROM settings WHERE key = 'schema_version'").get();
    return row ? Number(row.value) : 0;
  } finally {
    raw.close();
  }
}

test('ensureRuntimeKernelTables runs exactly twice per fresh boot (was 3x before) — one memoized catalog execution (post-ladder, pre-v18) + one direct post-v18 execution (v18 may flip domain routing after the catalog already ran, so that call is deliberately outside the memoized catalog)', () => {
  const dir = tmpDir('ctm-migration-runner-ensures-');
  const dbPath = path.join(dir, 'task-manager.db');
  const prev = process.env.CTM_DATA_DIR;
  let db = null;
  try {
    db = freshDbModule(dir);
    db._resetRuntimeKernelTablesCallCountForTest();
    db.initDb(dbPath);
    // Invariant to pin: one catalog execution (runner.apply()'s internal runEnsures,
    // covering the normal-path 3x->1x dedupe) + one direct post-v18 execution (restores
    // the earlier same-boot-domain-flip behavior) = 2, NOT a magic number tied to whether
    // migrateToV18() happened to complete/no-op/stay-pending this boot — that call always
    // runs (or attempts to) on a fresh DB, and the direct ensure call after it is
    // unconditional regardless of its outcome.
    assert.equal(
      db._getRuntimeKernelTablesCallCountForTest(),
      2,
      'ensureRuntimeKernelTables must run exactly twice per fresh boot: once via the ensures catalog, once directly post-v18'
    );
  } finally {
    try { if (db && db.getDbPath && db.getDbPath()) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: best-effort teardown */ }
    delete require.cache[require.resolve('../db')];
    if (prev === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('An injected v19 step still runs through the shared runner (schema_version reaches 19)', () => {
  const dir = tmpDir('ctm-migration-runner-v19-');
  const dbPath = path.join(dir, 'task-manager.db');
  const prev = process.env.CTM_DATA_DIR;
  let db = null;
  let calls = 0;
  try {
    db = freshDbModule(dir);
    // migrateSchemaIfNeeded() now guards
    // against a registered v(>17) with no registered v18 (v18 is a deliberate hole owned by
    // migrateToV18, not an ordinary gap-tolerant step). Stub 18 too, as a no-op step that
    // just stamps schema_version=18, to keep proving the runner-driven ladder honors an
    // injected v19 without tripping the new guard.
    db._setMigrationStepForTests(18, () => {
      db.getDb().prepare(
        "INSERT INTO settings (key, value, updated_at) VALUES ('schema_version', ?, datetime('now')) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
      ).run('18');
    });
    db._setMigrationStepForTests(19, () => {
      calls += 1;
      db.getDb().prepare(
        "INSERT INTO settings (key, value, updated_at) VALUES ('schema_version', ?, datetime('now')) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
      ).run('19');
    });
    db.initDb(dbPath);
    assert.equal(calls, 1, 'the injected v19 step must run exactly once');
    // Real steps beyond v19 keep landing over time (schema is at v24 as of this
    // writing) and the ladder does not halt at an injected step — it keeps running
    // to the real latest version. `>= 19` (not `=== 19`) is the durable assertion:
    // the injected step's `calls === 1` above already proves it ran through the
    // shared runner; this just proves the ladder didn't halt or roll back at v19.
    assert.ok(db.getSchemaVersion() >= 19, 'schema_version must reach at least 19 via the runner-driven ladder');
  } finally {
    if (db) db._resetMigrationStepsForTests();
    try { if (db && db.getDbPath && db.getDbPath()) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: best-effort teardown */ }
    delete require.cache[require.resolve('../db')];
    if (prev === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// migrateSchemaIfNeeded()'s runner spec now
// wires backup: { dir: <dataDir>/backups, keep: 2 } — a boot with pending ladder steps must
// leave a pre-migration VACUUM INTO backup file (ctm-pre-v<target>-<timestamp>.db) in that
// directory, same convention as the existing manual/scheduled backup set.
test('A boot with pending ladder steps leaves a ctm-pre-v*.db backup file in <dataDir>/backups', () => {
  const dir = tmpDir('ctm-migration-runner-backup-');
  const dbPath = path.join(dir, 'task-manager.db');
  const prev = process.env.CTM_DATA_DIR;
  let db = null;
  try {
    db = freshDbModule(dir);
    // The guard requires a registered v18 alongside any v(>17) step — stub both as
    // no-op-ish steps that just stamp their own schema_version, same shape as the tests.
    db._setMigrationStepForTests(18, () => {
      db.getDb().prepare(
        "INSERT INTO settings (key, value, updated_at) VALUES ('schema_version', ?, datetime('now')) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
      ).run('18');
    });
    db._setMigrationStepForTests(19, () => {
      db.getDb().prepare(
        "INSERT INTO settings (key, value, updated_at) VALUES ('schema_version', ?, datetime('now')) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
      ).run('19');
    });

    seedExistingDb(dbPath);
    db.initDb(dbPath);

    const backupsDir = path.join(dir, 'backups');
    assert.ok(fs.existsSync(backupsDir), `expected a backups dir to exist at ${backupsDir}`);
    const backupFiles = fs.readdirSync(backupsDir).filter((f) => /^ctm-pre-v\d+-\d+\.db$/.test(f));
    assert.ok(
      backupFiles.length >= 1,
      `expected at least one ctm-pre-v*.db backup file, found: ${JSON.stringify(fs.readdirSync(backupsDir))}`
    );
  } finally {
    if (db) db._resetMigrationStepsForTests();
    try { if (db && db.getDbPath && db.getDbPath()) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: best-effort teardown */ }
    delete require.cache[require.resolve('../db')];
    if (prev === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// (test-DB backup isolation): a pre-migration backup belongs to the DB being
// migrated. Every shell CTM spawns exports CTM_DATA_DIR=<the owner's live data home>, so
// before _migrationBackupDirFor() a test (or CLI) process opening ANY new DB file wrote a
// `ctm-pre-v*.db` into that shared backup dir, and the runner's keep-2 prune could then delete a
// pre-upgrade backup belonging to a different database. These three pin the rule: only a DB in the
// INSTALL's own data dir uses the install's backup dir (which is what keeps CTM_BACKUP_DIR meaningful).
const PRE_V_RE = /^ctm-pre-v\d+-\d+\.db$/;

function preVBackups(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => PRE_V_RE.test(f)) : [];
}

test('A DB outside the install data dir backs up beside itself, never into <CTM_DATA_DIR>/backups', () => {
  const dataDir = tmpDir('ctm-migration-backup-install-');
  const otherDir = tmpDir('ctm-migration-backup-elsewhere-');
  const dbPath = path.join(otherDir, 'task-manager.db');
  const prev = process.env.CTM_DATA_DIR;
  const prevBackupDir = process.env.CTM_BACKUP_DIR;
  let db = null;
  try {
    // Deterministic regardless of the shell this test was launched from: the install's
    // backup dir must be <dataDir>/backups here, not an inherited CTM_BACKUP_DIR.
    delete process.env.CTM_BACKUP_DIR;
    db = freshDbModule(dataDir);
    seedExistingDb(dbPath);
    db.initDb(dbPath);

    assert.ok(
      preVBackups(path.join(otherDir, 'backups')).length >= 1,
      `expected the pre-v17 backup beside the DB at ${path.join(otherDir, 'backups')}`
    );
    assert.deepEqual(
      preVBackups(path.join(dataDir, 'backups')),
      [],
      `a DB outside ${dataDir} must leave no ctm-pre-v* backup in the install's backup dir`
    );
  } finally {
    try { if (db && db.getDbPath && db.getDbPath()) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: best-effort teardown */ }
    delete require.cache[require.resolve('../db')];
    if (prev === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev;
    if (prevBackupDir === undefined) delete process.env.CTM_BACKUP_DIR; else process.env.CTM_BACKUP_DIR = prevBackupDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(otherDir, { recursive: true, force: true });
  }
});

test('The other DB\'s keep-2 prune never touches the install\'s own pre-upgrade backups', () => {
  const dataDir = tmpDir('ctm-migration-backup-keep-install-');
  const otherDir = tmpDir('ctm-migration-backup-keep-elsewhere-');
  const dbPath = path.join(otherDir, 'task-manager.db');
  const prev = process.env.CTM_DATA_DIR;
  const prevBackupDir = process.env.CTM_BACKUP_DIR;
  let db = null;
  try {
    delete process.env.CTM_BACKUP_DIR;
    // Two OLD pre-upgrade backups of the install's real DB: they are the newest 2 of the
    // install's series, so a prune that reached this directory would delete both.
    const installBackups = path.join(dataDir, 'backups');
    fs.mkdirSync(installBackups, { recursive: true });
    const seeded = ['ctm-pre-v17-19990101000001.db', 'ctm-pre-v17-19990101000002.db'];
    for (const name of seeded) fs.writeFileSync(path.join(installBackups, name), 'seeded backup\n');

    db = freshDbModule(dataDir);
    seedExistingDb(dbPath);
    db.initDb(dbPath);

    for (const name of seeded) {
      assert.ok(
        fs.existsSync(path.join(installBackups, name)),
        `${name} was pruned by another DB's migration backup -- the install's pre-upgrade backups must survive`
      );
    }
  } finally {
    try { if (db && db.getDbPath && db.getDbPath()) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: best-effort teardown */ }
    delete require.cache[require.resolve('../db')];
    if (prev === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev;
    if (prevBackupDir === undefined) delete process.env.CTM_BACKUP_DIR; else process.env.CTM_BACKUP_DIR = prevBackupDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(otherDir, { recursive: true, force: true });
  }
});

test('The install\'s own DB still honours a configured CTM_BACKUP_DIR', () => {
  const dataDir = tmpDir('ctm-migration-backup-config-install-');
  const configuredDir = tmpDir('ctm-migration-backup-config-target-');
  const dbPath = path.join(dataDir, 'task-manager.db');
  const prev = process.env.CTM_DATA_DIR;
  const prevBackupDir = process.env.CTM_BACKUP_DIR;
  let db = null;
  try {
    process.env.CTM_BACKUP_DIR = configuredDir;
    db = freshDbModule(dataDir);
    seedExistingDb(dbPath);
    db.initDb(dbPath);

    assert.ok(
      preVBackups(configuredDir).length >= 1,
      `expected the pre-v17 backup in the configured CTM_BACKUP_DIR ${configuredDir}`
    );
    assert.deepEqual(
      preVBackups(path.join(dataDir, 'backups')),
      [],
      'CTM_BACKUP_DIR was configured, so nothing may be written to <dataDir>/backups'
    );
  } finally {
    try { if (db && db.getDbPath && db.getDbPath()) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: best-effort teardown */ }
    delete require.cache[require.resolve('../db')];
    if (prev === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev;
    if (prevBackupDir === undefined) delete process.env.CTM_BACKUP_DIR; else process.env.CTM_BACKUP_DIR = prevBackupDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(configuredDir, { recursive: true, force: true });
  }
});

test('A brand-new DB takes no pre-upgrade backup anywhere (fresh template/staging DBs stay byte-stable)', () => {
  const dataDir = tmpDir('ctm-migration-backup-fresh-install-');
  const otherDir = tmpDir('ctm-migration-backup-fresh-elsewhere-');
  const prev = process.env.CTM_DATA_DIR;
  const prevBackupDir = process.env.CTM_BACKUP_DIR;
  let db = null;
  try {
    delete process.env.CTM_BACKUP_DIR;
    for (const dbPath of [path.join(otherDir, 'task-manager.db'), path.join(dataDir, 'task-manager.db')]) {
      assert.equal(fs.existsSync(dbPath), false, 'precondition: the DB file does not exist yet');
      db = freshDbModule(dataDir);
      db.initDb(dbPath);
      db.closeDb({ checkpointMode: 'NONE' });
      db = null;
      delete require.cache[require.resolve('../db')];
    }
    assert.deepEqual(preVBackups(path.join(otherDir, 'backups')), [], 'no backup beside a brand-new DB');
    assert.deepEqual(preVBackups(path.join(dataDir, 'backups')), [], 'no backup in the install backup dir for a brand-new DB');
    assert.deepEqual(fs.readdirSync(otherDir).filter((f) => f === 'backups'), [], 'no backups/ dir created beside a brand-new DB');
  } finally {
    try { if (db && db.getDbPath && db.getDbPath()) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: best-effort teardown */ }
    delete require.cache[require.resolve('../db')];
    if (prev === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev;
    if (prevBackupDir === undefined) delete process.env.CTM_BACKUP_DIR; else process.env.CTM_BACKUP_DIR = prevBackupDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(otherDir, { recursive: true, force: true });
  }
});

test('Halt parity: a failing injected step still throws db.js MigrationFailedError and halts the ladder', () => {
  const dir = tmpDir('ctm-migration-runner-halt-');
  const dbPath = path.join(dir, 'task-manager.db');
  const prev = process.env.CTM_DATA_DIR;
  let db = null;
  try {
    db = freshDbModule(dir);
    db._setMigrationStepForTests(9, () => { throw new Error('injected v9 failure (runner-adoption guard test)'); });

    let thrown = null;
    try {
      db.initDb(dbPath);
    } catch (e) {
      thrown = e;
    }

    assert.ok(thrown, 'initDb() must throw when a runner-driven ladder step fails');
    assert.ok(
      thrown instanceof db.MigrationFailedError,
      `expected db.js's own MigrationFailedError, got ${thrown && thrown.constructor && thrown.constructor.name}`
    );
    assert.equal(thrown.code, 'MIGRATION_FAILED');
    assert.equal(thrown.version, 9, 'MigrationFailedError.version must name the FIRST failed step');
    assert.equal(readSchemaVersionDirect(dbPath), 8, 'schema_version must stay at the last successful version');
  } finally {
    if (db) db._resetMigrationStepsForTests();
    try { if (db && db.getDbPath && db.getDbPath()) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: best-effort teardown */ }
    delete require.cache[require.resolve('../db')];
    if (prev === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('queue origin migration validates exact schema before stamp and schema-only ensure never stamps', () => {
  const { ensureQueueOriginSchema, migrateQueueSessionOrigin } = require('../lib/migrations/queue-session-origin');
  const raw = new Database(':memory:');
  try {
    raw.exec('PRAGMA foreign_keys=ON; CREATE TABLE ctm_sessions(id TEXT PRIMARY KEY)');
    let stamp = 61;
    assert.equal(ensureQueueOriginSchema(raw), true);
    assert.equal(stamp, 61, 'cold boot ensure is schema only');
    const migrate = () => migrateQueueSessionOrigin({ getDb: () => raw,
      setSchemaVersion: value => { stamp = value; }, nextVersion: 62 });
    migrate();
    assert.equal(stamp, 62);
    raw.prepare('INSERT INTO ctm_sessions VALUES (?)').run('queue-schema-fixture');
    raw.prepare(`INSERT INTO session_queue_origin VALUES(?,?,?,?,?,?,?,?)`).run(
      'queue-schema-fixture', 'queue-schema-fixture', '', 1, 'local-owner', 'automatic', 'a'.repeat(64), 'fixture');
    const before = raw.prepare('SELECT * FROM session_queue_origin').all();
    migrate();
    assert.deepEqual(raw.prepare('SELECT * FROM session_queue_origin').all(), before, 'replay preserves origins');
    raw.prepare('DELETE FROM ctm_sessions').run();
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM session_queue_origin').get().n, 0, 'session deletion cascades');
    raw.exec('DROP TABLE session_queue_origin; CREATE TABLE session_queue_origin (' +
      'ctm_session_id TEXT PRIMARY KEY, root_ctm_session_id TEXT, parent_ctm_session_id TEXT,' +
      'birth_generation TEXT, owner_instance_id TEXT, source_kind TEXT, evidence_sha256 TEXT, created_at TEXT)');
    stamp = 61;
    assert.throws(migrate, { code: 'queue_origin_schema_invalid' });
    assert.equal(stamp, 61, 'malformed schema never advances the stamp');
  } finally { raw.close(); }
});

test('queue-origin core actions use existing owner dispatch without a public setter', () => {
  const db = require('../db');
  for (const action of ['getSessionQueueOrigin', 'backfillSessionQueueOrigins']) {
    assert.equal(typeof db.DB_OWNER_MUTATION_ACTIONS[action], 'function', action);
    assert.equal(db[action], db.DB_OWNER_MUTATION_ACTIONS[action]);
    assert.deepEqual(getDbOwnerDispatchDeclaration('runDbMutation', { action }),
      getDbOwnerDispatchDeclaration('runDbMutation', { action: 'ordinary-existing-action' }));
  }
  assert.equal(Object.hasOwn(db.DB_OWNER_MUTATION_ACTIONS, 'setSessionQueueOrigin'), false);
  assert.equal(typeof db.setSessionQueueOrigin, 'undefined');
});
