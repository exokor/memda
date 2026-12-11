'use strict';

// Every long-lived CTM SQLite connection takes its cache_size from packages/shared/memory-profile.js
// (sizes.sqliteCacheKib), and the CTM_DB_CACHE_KIB env override still wins. Runs against isolated hermetic tmp DBs — never the live/primary database.
// (The memda half — brain writer/reader, telemetry-db, the usage-delivery producer journal — runs
// in the agent package's own integration test.)
//
// Profile injection is done by BUILDING a profile with getMemoryProfile(deps) and passing it in,
// or by monkey-free assertion on the resolved profile value; process.env is never written at
// module top level (tools/env-mutation-lint.js).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { getMemoryProfile } = require('@memda/shared/memory-profile');
// The split part modules read the generated state object (S); wire the two driver/lock
// bindings that _openDomainHandle() consumes, instead of pulling the whole db entry (which
// would drag the server/db forward-closure in and reclassify this file as integration).
const S = require('../db/state');
{
  const driver = require('../lib/sqlite-driver');
  const lock = require('@memda/shared/sqlite-write-lock');
  S.classifySqliteError = S.classifySqliteError || driver.classifySqliteError;
  S.ensureSqliteDriverReady = S.ensureSqliteDriverReady || driver.ensureSqliteDriverReady;
  S.getSqliteDriverStatus = S.getSqliteDriverStatus || driver.getSqliteDriverStatus;
  S.loadSqliteDriver = S.loadSqliteDriver || driver.loadSqliteDriver;
  S.recordDriverEvent = S.recordDriverEvent || driver.recordDriverEvent;
  S.installSqliteWriteLock = S.installSqliteWriteLock || lock.installSqliteWriteLock;
  S.retryOnWriteLockBusy = S.retryOnWriteLockBusy || lock.retryOnWriteLockBusy;
}
const writeLock = require('../db/parts/03-write-lock');
const readPoolWorker = require('../workers/read-pool-worker');
const { openUsageLedger } = require('../lib/usage-ledger/store');
const loadSqliteDriver = require('../lib/sqlite-driver').loadSqliteDriver;

const GIB = 1024 * 1024 * 1024;
const SMALL = getMemoryProfile({ totalmem: () => 2 * GIB, constrainedMemory: () => undefined });
const STANDARD = getMemoryProfile({ totalmem: () => 32 * GIB, constrainedMemory: () => undefined });

let dir;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sqlite-cache-profile-'));
});

after(() => {
  try { readPoolWorker._resetReadonlyDbForTests(); } catch { /* expected: no handle open */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: temp cleanup */ }
});

function freshDbPath(name) {
  return path.join(dir, name);
}

function seedDb(filePath, pragmaTableName = 'probe') {
  const Database = loadSqliteDriver({ source: 'sqlite-cache-profile-test' });
  const db = new Database(filePath);
  db.pragma('journal_mode = WAL');
  db.exec(`CREATE TABLE IF NOT EXISTS ${pragmaTableName} (x INTEGER)`);
  db.close();
}

// ---------------------------------------------------------------------------
// The profile is the value source (injection: build the profile, never env)
// ---------------------------------------------------------------------------

test('profile sizes.sqliteCacheKib: ctmBase/sideDb are -2000 KiB in BOTH classes (SQLite compiled default)', () => {
  assert.equal(SMALL.class, 'small');
  assert.equal(STANDARD.class, 'standard');
  assert.equal(SMALL.sizes.sqliteCacheKib.ctmBase, -2000);
  assert.equal(STANDARD.sizes.sqliteCacheKib.ctmBase, -2000);
  assert.equal(SMALL.sizes.sqliteCacheKib.sideDb, -2000);
  assert.equal(STANDARD.sizes.sqliteCacheKib.sideDb, -2000);
});

// ---------------------------------------------------------------------------
// _openDomainHandle (core/telemetry sibling + base-resident handle)
// ---------------------------------------------------------------------------

test('_openDomainHandle sets cache_size = profile ctmBase for an injected profile', () => {
  for (const profile of [SMALL, STANDARD]) {
    const dbPath = freshDbPath(`domain-${profile.class}.db`);
    const d = writeLock._openDomainHandle('core', dbPath, profile);
    try {
      assert.equal(d.pragma('cache_size')[0].cache_size, profile.sizes.sqliteCacheKib.ctmBase);
      assert.equal(d.pragma('foreign_keys')[0].foreign_keys, 1);
    } finally { d.close(); }
  }
});

test('CTM_DB_CACHE_KIB wins over the profile default', () => {
  const saved = process.env.CTM_DB_CACHE_KIB;
  process.env.CTM_DB_CACHE_KIB = '4000';
  try {
    const dbPath = freshDbPath('domain-env.db');
    const d = writeLock._openDomainHandle('telemetry', dbPath, SMALL);
    try { assert.equal(d.pragma('cache_size')[0].cache_size, -4000); } finally { d.close(); }
  } finally {
    if (saved === undefined) delete process.env.CTM_DB_CACHE_KIB;
    else process.env.CTM_DB_CACHE_KIB = saved;
  }
});

// ---------------------------------------------------------------------------
// The usage-ledger side DB (store/init/01.js PRAGMAS)
// ---------------------------------------------------------------------------

test('openUsageLedger applies cache_size = profile sideDb', () => {
  const ledgerPath = freshDbPath('usage.db');
  const store = openUsageLedger(ledgerPath);
  try {
    assert.equal(store.db.pragma('cache_size')[0].cache_size, STANDARD.sizes.sqliteCacheKib.sideDb);
    assert.equal(store.db.pragma('journal_mode')[0].journal_mode, 'wal');
  } finally {
    try { store.db.close(); } catch { /* expected: already closed */ }
  }
});

// ---------------------------------------------------------------------------
// The read-pool worker's read-only handles
// ---------------------------------------------------------------------------

test('_readonlyDb sets cache_size = profile ctmBase and never changes journal_mode', () => {
  const dbPath = freshDbPath('readonly.db');
  seedDb(dbPath);
  try {
    const d = readPoolWorker._readonlyDbForTests(dbPath);
    assert.equal(d.pragma('cache_size')[0].cache_size, STANDARD.sizes.sqliteCacheKib.ctmBase);
    // journal_mode is a property of the FILE (WAL set by the writer above); a read-only connection
    // must not attempt to change it — setting it would throw SQLITE_READONLY/SQLITE_BUSY.
    assert.equal(d.pragma('journal_mode')[0].journal_mode, 'wal');
    assert.equal(d.pragma('query_only')[0].query_only, 1);
  } finally {
    readPoolWorker._resetReadonlyDbForTests();
  }
});

test('_readonlyUsageLedgerDb sets cache_size = profile ctmBase on the ledger sibling', () => {
  const basePath = freshDbPath('base-for-ledger.db');
  seedDb(basePath);
  seedDb(path.join(dir, 'usage.db'), 'usage_files');
  try {
    const h = readPoolWorker._readonlyUsageLedgerDbForTests(basePath);
    assert.ok(h, 'the ledger sibling handle must open once usage.db exists');
    assert.equal(h.pragma('cache_size')[0].cache_size, STANDARD.sizes.sqliteCacheKib.ctmBase);
  } finally {
    readPoolWorker._resetReadonlyDbForTests();
  }
});
