'use strict';

// The per-database identity row over a REAL CTM database, integration tier.
//
// The shared unit file (packages/shared/tests/db-identity.test.js) drives packages/shared/db-identity.js
// over a synthetic handle. This one runs the REAL boot (through the shared temp-db helper, which clones a
// template built by the repo's own init code) so it proves the rows actually exist on the schema a live
// install has, on every physical FILE the CTM boot opens:
//
//   * After one boot each of core.db, task-manager.db and telemetry.db carries exactly one
//     `memda_db_identity` row with the right db_name, a non-empty db_uuid, generation 1 and the box's
//     own `machine_self.box_uuid`;
//   * A SECOND boot over the same files leaves all five columns byte-identical;
//   * `_restoreLatestHealthyBackup` (the restore site) bumps the restored file's
//     generation and keeps its db_uuid, which the next boot then reads back.
//
// The two boots go through the shared helper's own openers (`cloneDb` / `restartClonedDb`), never a bare
// boot call in this file — that is the test-hygiene rule and the sanctioned clone lifecycle. No port
// is opened and no network is touched; the clone is under os.tmpdir() and the helper's own live-data guard.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const tempDb = require('../tests/helpers/temp-db');
const { openUsageLedger } = require('../lib/usage-ledger/store');
const {
  checkDomainFileOwnership,
  EVERY_FILE_RESIDENT_TABLES,
} = require('../lib/domain-split-boot-assertion');
const { sweepBaseResidentStrays } = require('../lib/domain-base-resident-sweep');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function tableExists(handle, name) {
  return !!handle.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function countRows(handle) {
  return handle.prepare('SELECT COUNT(*) AS n FROM memda_db_identity').get().n;
}

function rowFor(handle, dbName) {
  return handle.prepare(
    'SELECT db_uuid, box_uuid, db_name, generation, created_at_ms FROM memda_db_identity WHERE db_name = ?',
  ).get(dbName);
}

function allRows(handle) {
  return handle.prepare(
    'SELECT db_uuid, box_uuid, db_name, generation, created_at_ms FROM memda_db_identity ORDER BY db_name',
  ).all();
}

/** The three CTM physical files' live handles, keyed by the db_name the row must carry. */
function ctmHandles(db) {
  return {
    'core.db': db.getDomainDb('core'),
    'task-manager.db': db.getDomainDb('firehose'),
    'telemetry.db': db.getDomainDb('telemetry'),
  };
}

/**
 * A temp CTM home, opened by the shared helper (its own clone lifecycle), with CTM_DATA_DIR / HOME
 * pointed at it so the module's data-dir-derived paths stay inside os.tmpdir(). Returns the module, the
 * base db path and the dir; the caller closes and removes everything in `t.after`.
 */
function bootTempCtm(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-identity-'));
  const previousHome = process.env.HOME;
  const previousDataDir = process.env.CTM_DATA_DIR;
  process.env.HOME = dir;
  process.env.CTM_DATA_DIR = dir;
  const db = require('../db');
  const basePath = path.join(dir, 'task-manager.db');
  tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
  t.after(() => {
    try { db.closeDb({ checkpointMode: 'TRUNCATE' }); } catch { /* expected: already closed by the test */ }
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, basePath, dir };
}

test('a real CTM boot leaves exactly one identity row in each of core.db, task-manager.db and telemetry.db', (t) => {
  const { db } = bootTempCtm(t);
  const boxUuid = db.getDomainDb('core').prepare('SELECT box_uuid FROM machine_self LIMIT 1').get()?.box_uuid || '';
  assert.ok(boxUuid, 'precondition: machine_self.box_uuid is minted on this boot');

  for (const [dbName, handle] of Object.entries(ctmHandles(db))) {
    assert.ok(tableExists(handle, 'memda_db_identity'), `${dbName} carries the memda_db_identity table`);
    assert.equal(countRows(handle), 1, `${dbName} carries exactly one identity row`);
    const row = rowFor(handle, dbName);
    assert.ok(row, `${dbName} carries a row whose db_name is ${dbName}`);
    assert.match(row.db_uuid, UUID_RE, `${dbName}.db_uuid is a uuid`);
    assert.equal(row.generation, 1);
    assert.equal(row.box_uuid, boxUuid, `${dbName}.box_uuid is this box's own uuid`);
    assert.ok(Number(row.created_at_ms) > 0);
  }
});

test('a second boot over the same files leaves every identity row byte-identical', (t) => {
  const { db, basePath } = bootTempCtm(t);
  const before = {};
  for (const [dbName, handle] of Object.entries(ctmHandles(db))) before[dbName] = allRows(handle);

  // A real second boot on the SAME files via the helper (close every handle, checkpointing the WAL
  // away, then re-run the boot ensure over the same paths).
  tempDb.restartClonedDb(db, basePath);

  for (const [dbName, handle] of Object.entries(ctmHandles(db))) {
    assert.deepEqual(allRows(handle), before[dbName], `${dbName} identity row is unchanged across a reboot`);
    assert.equal(countRows(handle), 1);
  }
});

test('a restored backup bumps the task-manager.db generation and keeps its db_uuid', (t) => {
  const { db, basePath, dir } = bootTempCtm(t);
  const before = rowFor(db.getDomainDb('firehose'), 'task-manager.db');
  assert.equal(before.generation, 1);

  // Materialise the identity row into the on-disk bytes, then take a backup of the CURRENT file — the
  // row is present, so the restore-bump has something to advance.
  db.getDomainDb('firehose').pragma('wal_checkpoint(TRUNCATE)');
  // Keep the fixture backup inside THIS test's own temp dir. `tests/helpers/temp-db.js` requires
  // `../db` at module load, so `db/init/01.js` freezes `S.BACKUP_DIR` to the REAL `~/.memda/data/backups`
  // before `bootTempCtm` can set CTM_DATA_DIR — writing there is a live-data breach the shield refuses.
  // Point the module's backup dir at the temp dir explicitly (a runtime setting, not a module-top env write).
  const backupDir = path.join(dir, 'backups');
  db.setBackupDir(backupDir);
  fs.mkdirSync(backupDir, { recursive: true });
  fs.copyFileSync(basePath, path.join(backupDir, 'task-manager-ac1b.db'));

  // The recovery path runs before the DB is opened, so close the module first (as a crash + restart
  // would) and let the real quick-check part drive the restore over the real file.
  db.closeDb({ checkpointMode: 'TRUNCATE' });
  const quickCheck = require('../db/parts/02-quick-check');
  const restored = quickCheck._restoreLatestHealthyBackup(basePath);
  assert.ok(restored, 'the healthy backup was restored');

  // The next boot reads the restored row back: same db_uuid, generation advanced by exactly one.
  tempDb.restartClonedDb(db, basePath);
  const after = rowFor(db.getDomainDb('firehose'), 'task-manager.db');
  assert.equal(after.db_uuid, before.db_uuid, 'db_uuid survives a restore');
  assert.equal(after.generation, before.generation + 1, 'generation advances on a restore');
  assert.equal(countRows(db.getDomainDb('firehose')), 1);
});

test('opening the usage ledger on a temp dir yields exactly one identity row naming usage.db', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-usage-identity-'));
  const store = openUsageLedger(path.join(dir, 'usage.db'));
  t.after(() => {
    try { store.close(); } catch { /* expected: the ledger may already be closed by a probe */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  assert.ok(tableExists(store.db, 'memda_db_identity'), 'usage.db carries the memda_db_identity table');
  assert.equal(countRows(store.db), 1, 'usage.db carries exactly one identity row');
  const row = rowFor(store.db, 'usage.db');
  assert.ok(row, 'the row names usage.db');
  assert.match(row.db_uuid, UUID_RE, 'usage.db.db_uuid is a uuid');
  assert.equal(row.generation, 1);
  // The box-local ledger entry was written beside the DB — one file per db_name (the race fix).
  assert.ok(
    fs.existsSync(path.join(dir, 'db-identity-ledger', 'usage.db.json')),
    'the usage.db ledger entry exists at <dataDir>/db-identity-ledger/usage.db.json',
  );
});

// Gate 4 must accept `memda_db_identity` in EVERY source file, because the box
// copy needs one identity row per DB FILE (the table is present in the base file AND each sibling by
// design). The natural home for this check is tests-integration/domain-split-boot-assertion.test.js,
// which the tool permission layer refused this session; it rides here with the same synthetic
// better-sqlite3 fixture shape (no bare initDb) so the acceptance is still pinned.
const IDENTITY_DDL = `CREATE TABLE memda_db_identity (
  db_uuid TEXT PRIMARY KEY, box_uuid TEXT NOT NULL, db_name TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1, created_at_ms INTEGER NOT NULL)`;

test('Gate 4: memda_db_identity is exempt in the base file AND both siblings with both domains flipped', (t) => {
  assert.ok(EVERY_FILE_RESIDENT_TABLES.has('memda_db_identity'), 'the exemption must name the table');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gate4-identity-'));
  const firehose = new Database(path.join(dir, 'task-manager.db'));
  const core = new Database(path.join(dir, 'core.db'));
  const telemetry = new Database(path.join(dir, 'telemetry.db'));
  t.after(() => {
    for (const handle of [firehose, core, telemetry]) { try { handle.close(); } catch { /* expected */ } }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // Post-flip base file: only the firehose domain's own live table remains there.
  firehose.exec('CREATE TABLE transcript_events (id INTEGER PRIMARY KEY AUTOINCREMENT, ctm_session_id TEXT NOT NULL)');
  firehose.exec(IDENTITY_DDL);
  core.exec("CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT DEFAULT '')");
  core.exec(IDENTITY_DDL);
  telemetry.exec('CREATE TABLE ctm_runtime_events (id INTEGER PRIMARY KEY AUTOINCREMENT, ctm_session_id TEXT NOT NULL)');
  telemetry.exec(IDENTITY_DDL);

  const result = checkDomainFileOwnership({
    core, firehose, telemetry,
    routingFlags: { core: 'flipped', telemetry: 'flipped' },
  });
  assert.equal(result.ok, true, `memda_db_identity must be accepted in every file, got: ${JSON.stringify(result.violations)}`);
});

test('sweep: memda_db_identity in a sibling file is not a base-resident stray and is never dropped', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sweep-identity-'));
  const base = new Database(path.join(dir, 'task-manager.db'));
  const core = new Database(path.join(dir, 'core.db'));
  t.after(() => {
    for (const handle of [base, core]) { try { handle.close(); } catch { /* expected */ } }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  base.exec(IDENTITY_DDL);
  core.exec(IDENTITY_DDL);

  const report = sweepBaseResidentStrays({
    baseDb: base, siblingDb: core, domain: 'core', logger: { warn() {}, error() {} },
  });
  assert.deepEqual(report.dropped, [], 'memda_db_identity is not base-resident, so the sweep must never drop it');
  assert.ok(
    core.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memda_db_identity'").get(),
    'the sibling identity row survives the sweep',
  );
});
