'use strict';

// R4-10: `_tableExists` memoization. The sqlite_master probe ran per call on hot
// read/broadcast paths although the schema is static after migrations. Results (positive AND
// negative) are memoized in a module Map; every runtime CREATE TABLE site invalidates; the memo is
// bypassed while createTables / runMigrations are in progress; entries expire after
// CTM_TABLE_EXISTS_MEMO_TTL_MS (default 60s, min 1s) so schema changes made OUTSIDE this module
// instance (the spawned session_conversations retirement process, retireLegacyStores on the db-owner
// worker thread) self-heal within a minute.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let tmpDir = '';
let db = null;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-r4-10-'));
  process.env.CTM_DATA_DIR = path.join(tmpDir, 'data');
  fs.mkdirSync(process.env.CTM_DATA_DIR, { recursive: true });
  delete require.cache[require.resolve('../db')];
  db = require('../db');
  db.initDb(path.join(tmpDir, 'task-manager.db'));
});

after(() => {
  try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  delete require.cache[require.resolve('../db')];
  delete process.env.CTM_DATA_DIR;
  if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
});

// Count sqlite_master EXISTENCE probes by swapping the live handle's `prepare` via plain
// assignment. Both wrappers CTM may layer on the connection support this: the write-lock
// installs `prepare` as an own instance property, and the db-census Proxy routes `set` of
// `prepare` through its overrides map. (Object.defineProperty on the Proxy recurses its traps
// and a driver-prototype patch never fires — the instance own-property shadows it.)
function withPrepareSpy(fn) {
  const conn = db.getDb();
  const originalPrepare = conn.prepare;
  const probes = [];
  conn.prepare = (sql, ...args) => {
    if (/SELECT 1 FROM sqlite_master WHERE type='table' AND name = \?/.test(String(sql))) probes.push(String(sql));
    return originalPrepare(sql, ...args);
  };
  try { return { result: fn(), probes }; }
  finally { conn.prepare = originalPrepare; }
}

test('R4-10: second _tableExists call for the same table hits the memo (no sqlite_master probe)', () => {
  // getBackupDirInfo → _tableExists('settings') is a stable public entry point.
  db.getBackupDirInfo(); // warm
  const { probes } = withPrepareSpy(() => db.getBackupDirInfo());
  assert.equal(probes.length, 0, 'warm call must be a pure memo hit');
});

test('R4-10: a tracked CREATE site (ensureRuntimeKernelTables) invalidates the memo wholesale', () => {
  db.getBackupDirInfo(); // ensure 'settings' is memoized
  const { probes: warm } = withPrepareSpy(() => db.getBackupDirInfo());
  assert.equal(warm.length, 0, 'sanity: memo warm before the CREATE site runs');

  db.ensureRuntimeKernelTables(db.getDb());

  const { probes: afterCreate } = withPrepareSpy(() => db.getBackupDirInfo());
  assert.equal(afterCreate.length, 1, 'tracked CREATE site must clear the memo → one fresh probe');
  const { probes: rememoized } = withPrepareSpy(() => db.getBackupDirInfo());
  assert.equal(rememoized.length, 0, 'and the fresh result memoizes again');
});

test('R4-10 source guard: memo bypassed during schema mutation; all tracked invalidation sites present', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'db.js')));
  assert.match(source, /_schemaMutationDepth === 0/, 'memo consult is gated on no in-flight DDL');
  // Wrappers around the two DDL passes.
  assert.match(source, /function createTables\(\) \{\n  _enterSchemaMutation\(\);/);
  assert.match(source, /function runMigrations\(\) \{\n  _enterSchemaMutation\(\);/);
  // Runtime CREATE sites invalidate.
  for (const site of [
    'ensureRuntimeKernelTables',
    '_ensureHostedPrimarySchema',
    '_ensureSmartRoutingSummaryTables',
    '_ensureSyncedEntitiesOriginKey',
  ]) {
    const idx = source.indexOf(`function ${site}(`);
    assert.notEqual(idx, -1, `${site} exists`);
    const body = source.slice(idx, source.indexOf('\nfunction ', idx + 10));
    assert.match(body, /_invalidateTableExistsMemo\(\)/, `${site} invalidates the memo`);
  }
  // closeDb + initDb clear it.
  const closeIdx = source.indexOf('function closeDb(options = {}) {');
  assert.match(source.slice(closeIdx, closeIdx + 400), /_invalidateTableExistsMemo\(\)/);
  const initIdx = source.indexOf('function initDb(dbPath) {');
  assert.match(source.slice(initIdx, initIdx + 500), /_invalidateTableExistsMemo\(\)/);
});

test('R4-10: closeDb + re-initDb stays correct (memo cleared across the connection swap, then re-warmed by init)', () => {
  db.getBackupDirInfo(); // warm
  db.closeDb({ checkpointMode: 'NONE' });
  db.initDb(path.join(tmpDir, 'task-manager.db'));
  // initDb itself re-consults _tableExists (e.g. _applyPersistedBackupDirSetting), so the memo
  // may already be legitimately warm here — assert CORRECTNESS on the new connection plus that
  // subsequent calls are memo hits, not that the first post-init call probes.
  const { result } = withPrepareSpy(() => db.getBackupDirInfo());
  assert.ok(result && typeof result.backup_dir === 'string', 'reads work on the fresh connection');
  const { probes: probes2 } = withPrepareSpy(() => db.getBackupDirInfo());
  assert.equal(probes2.length, 0, 'and repeated calls are memo hits');
});

test('R4-10: an expired memo entry re-probes (TTL honors CTM_TABLE_EXISTS_MEMO_TTL_MS, min 1000ms)', async (t) => {
  // The memo's TTL check is a plain Date.now() comparison (db.js: `Date.now() - hit.at <
  // ttlMs`), no setTimeout involved -- advance the mocked Date instead of a real 1100ms sleep.
  // Anchor the mocked clock at the REAL current time (not the mock's default of 0) -- a
  // memo entry warmed by an earlier test carries a real epoch timestamp, and starting the
  // mock at 0 would make `Date.now() - hit.at` go hugely NEGATIVE (still "fresh").
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const previousTtl = process.env.CTM_TABLE_EXISTS_MEMO_TTL_MS;
  process.env.CTM_TABLE_EXISTS_MEMO_TTL_MS = '1000'; // the enforced minimum
  try {
    db.getBackupDirInfo(); // (re-)memoize 'settings' under the tiny TTL
    const { probes: fresh } = withPrepareSpy(() => db.getBackupDirInfo());
    assert.equal(fresh.length, 0, 'within the TTL the entry is a memo hit');
    t.mock.timers.tick(1100);
    const { probes: expired } = withPrepareSpy(() => db.getBackupDirInfo());
    assert.equal(expired.length, 1, 'past the TTL the entry re-probes sqlite_master exactly once');
    const { probes: rememoized } = withPrepareSpy(() => db.getBackupDirInfo());
    assert.equal(rememoized.length, 0, 'and the fresh result memoizes again');
  } finally {
    if (previousTtl === undefined) delete process.env.CTM_TABLE_EXISTS_MEMO_TTL_MS;
    else process.env.CTM_TABLE_EXISTS_MEMO_TTL_MS = previousTtl;
  }
});

test('R4-10: a table dropped BEHIND the memo\'s back (no invalidation hook) is noticed after TTL expiry', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const previousTtl = process.env.CTM_TABLE_EXISTS_MEMO_TTL_MS;
  process.env.CTM_TABLE_EXISTS_MEMO_TTL_MS = '1000';
  try {
    // summarizeRuntimeTokenUsage gates on _tableExists('ctm_runtime_events').
    const withTable = db.summarizeRuntimeTokenUsage({});
    assert.ok(withTable && withTable.unavailable !== true, 'sanity: summary computes while the table exists');

    // Simulate an EXTERNAL schema change: drop the table with a raw exec — none of this module
    // instance's invalidation hooks fire, exactly the spawned-retirement / worker-thread case.
    db.dbFor('ctm_runtime_events').exec('DROP TABLE ctm_runtime_events');

    t.mock.timers.tick(1100);
    const afterExpiry = db.summarizeRuntimeTokenUsage({});
    assert.ok(afterExpiry && typeof afterExpiry === 'object',
      'after TTL expiry the memo re-probes, sees the drop, and the guard serves the empty summary instead of querying a missing table');
    assert.equal(Number(afterExpiry.totals && afterExpiry.totals.sessions || 0), 0, 'empty-summary shape (no sessions)');
  } finally {
    if (previousTtl === undefined) delete process.env.CTM_TABLE_EXISTS_MEMO_TTL_MS;
    else process.env.CTM_TABLE_EXISTS_MEMO_TTL_MS = previousTtl;
    // Restore the runtime tables through the tracked site for any later test.
    db.ensureRuntimeKernelTables(db.getDb());
  }
});
