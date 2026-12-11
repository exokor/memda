'use strict';

// A REAL in-memory settings DB wrapped by a FRESH `lib/main-db-census`, so a test of a
// module reachable from a request handler exercises the real request-zone guard instead of an
// object-literal `dbModule` that can never violate it.
//
// Why a fresh module instance: `REQUEST_MODE` (lib/main-db-census.js:63-68) is read ONCE at module
// load, and the module keeps per-boot state (`_enabled`, `_requestTuples`) on module scope. Pinning
// `CTM_MAIN_DB_REQUEST_MODE` for a test that shares the process's already-loaded census instance
// would silently do nothing, so the cache entry is dropped and re-required AFTER the env is pinned
// -- the same pattern tests-integration/github-session-request-zone.test.js:23-35 uses.
//
// ORDERING CONTRACT for consumers: build the guarded DB BEFORE requiring the module under test, or
// require that module lazily inside the test. A module loaded earlier captured the PREVIOUS census
// instance, whose AsyncLocalStorage is a different zone store, so a read it performs would not be
// observed here. (`require` is memoized per resolved path; `delete require.cache` cannot retarget a
// binding a module already closed over.)
//
// The self-test in createGuardedTestDb is not decoration: `maybeInstrument` returns the RAW handle
// (silently, zero overhead) whenever `CTM_MAIN_DB_TRIPWIRE === '0'`, so a consumer that inherits
// that value from its shell would otherwise hand out an unwrapped handle and every "the guard
// catches this" assertion would vacuously pass.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const CENSUS_MODULE_PATH = require.resolve('../../lib/main-db-census');
const DEFAULT_SCHEMA_SQL = 'CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)';
// Env the guard reads at MODULE LOAD (or at initDb) that must be pinned/cleared for a hermetic
// instance. `CTM_MAIN_DB_TRIPWIRE`: the value that DISARMS wrapping -- cleared, never '0'.
const PINNED_ENV_KEYS = Object.freeze([
  'CTM_MAIN_DB_REQUEST_MODE',
  'DEV_CTM_PORT',
  'CTM_MAIN_DB_TRIPWIRE',
  'CTM_MAIN_DB_REQUEST_VIOLATIONS_FILE',
  // `NODE_TEST_CONTEXT` is set by `node --test`; lib/main-db-census.js disables persistence for it
  // unless an explicit violations-file override is present. The override IS pinned below, so
  // persistence stays on and lands in the temp dir rather than the live ~/.memda/data.
]);

/**
 * @typedef {{method:string, pathname:string, op:string, sql:string, count:number,
 *            firstSeenAt:number, lastSeenAt:number, stack:string[], handleMode:string}} RequestTuple
 */

/**
 * A real in-memory settings handle, wrapped by a fresh real request-zone guard.
 *
 * @param {{ schemaSql?: string, mode?: 'throw'|'budget'|'observe' }} [opts]
 * @returns {{
 *   db: object,                                        // instrumented better-sqlite3 handle (a Proxy)
 *   dbModule: { getSetting: Function, getSettingsByPrefix: Function, getDb: Function, setSetting: Function },
 *   inRequestZone: (fn: Function, zone?: {method?: string, pathname?: string}) => any,
 *   tuples: () => RequestTuple[],
 *   tempDir: string,                                   // the isolated dir removed by close()
 *   close: () => Promise<void>,
 * }}
 */
function createGuardedTestDb(opts = {}) {
  const mode = opts.mode || 'throw';
  // `off` records nothing (lib/main-db-census.js `_guardRequestDbOp` returns before recording), so a
  // helper built in `off` could never be observed by an assertion -- refuse it rather than hand out a
  // handle whose every "the guard catches this" check passes vacuously. `observe` is the non-throwing
  // mode a caller that wants a recorded-but-permitted read should use.
  if (mode === 'off') {
    throw new Error(
      'createGuardedTestDb: mode "off" is not supported -- the guard records nothing in off mode, so '
      + 'no assertion could ever observe a read. Use "observe" for a non-throwing request zone.',
    );
  }
  const schemaSql = opts.schemaSql || DEFAULT_SCHEMA_SQL;

  const savedEnv = {};
  for (const key of PINNED_ENV_KEYS) savedEnv[key] = process.env[key];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-guarded-test-db-'));
  const violationsFile = path.join(tempDir, 'db-census-violations.json');

  // Pin the guard's mode + an isolated persistence file BEFORE the module is loaded, and CLEAR the
  // two variables that would change the answer: `DEV_CTM_PORT` (no longer selects a mode, but the
  // census-arm check still reads it) and `CTM_MAIN_DB_TRIPWIRE` (its '0' returns a RAW handle).
  process.env.CTM_MAIN_DB_REQUEST_MODE = mode;
  delete process.env.DEV_CTM_PORT;
  delete process.env.CTM_MAIN_DB_TRIPWIRE;
  process.env.CTM_MAIN_DB_REQUEST_VIOLATIONS_FILE = violationsFile;

  // Save whatever instance was cached BEFORE dropping it, so close() (and every self-test failure
  // branch) can put the process back exactly as it was: a later `require('lib/main-db-census')` in a
  // module loaded earlier must see the SAME instance it closed over, not a third empty one.
  const priorCacheEntry = require.cache[CENSUS_MODULE_PATH];
  delete require.cache[CENSUS_MODULE_PATH];
  const census = require('../../lib/main-db-census'); // literal (dynamic-require lint); the cache entry was just dropped, so this is a fresh instance

  // Restore the cache entry we replaced: put `prior` back, or delete only when there was none.
  function _restoreCensusCacheEntry() {
    if (priorCacheEntry === undefined) delete require.cache[CENSUS_MODULE_PATH];
    else require.cache[CENSUS_MODULE_PATH] = priorCacheEntry;
  }

  // Stop the census's pending persist timer from recreating the temp dir after we remove it. Invoking
  // the exported flush clears that timer SYNCHRONOUSLY and returns a promise for the in-flight write;
  // the caller decides whether to await it (close) or chain removal onto it (a synchronous failure).
  function _flushCensusPersistence() {
    try { return Promise.resolve(census.flushRequestGuardPersistence()); }
    catch { return Promise.resolve(); } // HANDLE: a flush that cannot start has nothing pending to recreate the dir
  }

  function _removeTempDir() {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* expected: temp dir already gone */ }
  }

  // The one failure cleanup: release the raw handle, put the env and the require-cache entry back,
  // then cancel persistence and remove the dir. Used by every self-test failure branch AND by close().
  function _teardown({ awaitFlush = false } = {}) {
    try { raw.close(); } catch { /* expected: the handle may already be closed by the test */ }
    _restoreEnv(savedEnv);
    _restoreCensusCacheEntry();
    const flushed = _flushCensusPersistence();
    if (awaitFlush) return flushed.then(_removeTempDir, _removeTempDir);
    // A synchronous branch cannot await; remove the dir once the flush settles so a late write cannot
    // recreate it, and report no failure either way.
    flushed.then(_removeTempDir, _removeTempDir);
    return Promise.resolve();
  }

  const raw = new Database(':memory:');
  raw.exec(schemaSql);
  const db = census.maybeInstrument(raw);

  // --- self-test the wrap -----------------------------------------------------------------
  // (a) `maybeInstrument` returns the raw handle when the tripwire is off or the wrap throws.
  if (db === raw) {
    _teardown();
    throw new Error(
      'createGuardedTestDb: lib/main-db-census did not wrap the handle '
      + '(CTM_MAIN_DB_TRIPWIRE was "0", or _wrapConnection threw) -- the guard would never fire',
    );
  }
  // (b) a probe op inside the zone must really be observed. The probe's own tuple is a synthetic
  // `TEST /test` one, so it is cleared with getRequestGuard({reset:true}) before a consumer ever
  // reads tuples() -- otherwise every consumer would see it as an unexplained violation.
  let probeThrew = false;
  try {
    census.runInRequestZone({ method: 'TEST', pathname: '/test' }, () => db.prepare('SELECT 1 AS one').get());
  } catch (error) {
    probeThrew = true;
    if (!error || error.code !== 'CTM_MAIN_DB_REQUEST_FORBIDDEN') throw error;
  }
  const probeTuples = census.getRequestGuard().tuples;
  census.getRequestGuard({ reset: true });
  if (probeTuples.length === 0) {
    _teardown();
    throw new Error(
      'createGuardedTestDb: the probe op inside inRequestZone() recorded no guard tuple -- '
      + 'the handle is not being observed by the request-zone guard',
    );
  }
  if (mode === 'throw' && !probeThrew) {
    _teardown();
    throw new Error('createGuardedTestDb: mode "throw" did not throw on a request-zone op');
  }

  // JSON value encoding identical to db/parts/08-migrate-to-2.js#getSetting / getSettingsByPrefix.
  const dbModule = {
    getSetting(key, defaultValue) {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
      return row ? JSON.parse(row.value) : defaultValue;
    },
    getSettingsByPrefix(prefix) {
      return db.prepare('SELECT key, value FROM settings WHERE key LIKE ?').all(`${prefix}%`)
        .map((row) => ({ key: row.key, value: JSON.parse(row.value) }));
    },
    setSetting(key, value) {
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) '
        + 'ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
    },
    getDb() { return db; },
  };

  function inRequestZone(fn, zone = {}) {
    return census.runInRequestZone(
      { method: zone.method || 'TEST', pathname: zone.pathname || '/test' },
      fn,
    );
  }

  function tuples() { return census.getRequestGuard().tuples; }

  // ASYNC: a guarded op (or the creation probe's getRequestGuard({reset:true})) arms the census's
  // unref'd persist timer, whose callback re-creates this temp dir when it fires. Removing the dir
  // without first stopping that timer left a `ctm-guarded-test-db-*` behind in os.tmpdir() whenever a
  // consumer ran a zone op and closed within REQUEST_PERSIST_DELAY_MS. The exported
  // flushRequestGuardPersistence() clears the timer and awaits the in-flight write; only then is the
  // dir removed, so nothing can recreate it. The require-cache entry we replaced is put back so a
  // module that closed over the PREVIOUS census instance keeps observing that same instance.
  async function close() {
    await _teardown({ awaitFlush: true });
  }

  return { db, dbModule, inRequestZone, tuples, tempDir, close };
}

function _restoreEnv(savedEnv) {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined || value === null) delete process.env[key];
    else process.env[key] = value;
  }
}

module.exports = { createGuardedTestDb, DEFAULT_SCHEMA_SQL, PINNED_ENV_KEYS, CENSUS_MODULE_PATH };
