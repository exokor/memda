'use strict';

// Shared brain-DB fixture helper, mirroring
// packages/ctm/tests/helpers/temp-db.js: brain.initDb() on a fresh
// path runs the FULL createTables()/migration ladder every time, which a lot
// of tests pay per-test (model-admin.test.js: 26x, workflow-routing.test.js:
// once per `it` via a top-level beforeEach, etc). ensureTemplate() builds
// that schema ONCE per process into a template file; cloneDb() then just
// copies the (checkpointed, so no -wal/-shm to carry along) bytes and calls
// brainModule.initDb() again on the copy — the migration ladder walk is a
// no-op (schema is already current) so only the cheap part runs.
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEMPLATE_DB_NAME = 'brain.template.db';
const cache = require('../../../../tools/test-template-cache');
// The shared live-data guard -- this helper is one of the four
// call sites that check explicitly, in addition to the preload.
const { assertNotLiveData } = require('@memda/shared/live-data-guard');
const REAL_BRAIN_MODULE_PATH = require.resolve('../../brain');
const REAL_BRAIN_MODULE = require(REAL_BRAIN_MODULE_PATH);
const PROJECT_ROOT = path.resolve(__dirname, '../..');
const FINGERPRINT_INPUTS = [
  path.join(PROJECT_ROOT, 'brain.js'),
  path.join(PROJECT_ROOT, 'brain/schema.js'),
  path.join(PROJECT_ROOT, 'brain/migrations.js'),
  path.join(PROJECT_ROOT, 'packages/shared/db-migration-runner.js'),
];

const _privateCleanupRoots = new Set();
function _registerPrivateCleanup(root) {
  if (_privateCleanupRoots.has(root)) return;
  _privateCleanupRoots.add(root);
  process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} });
}
function _isLoadedCanonicalBrainModule(brainModule) {
  if (brainModule === REAL_BRAIN_MODULE) return true;
  const loaded = require.cache[REAL_BRAIN_MODULE_PATH];
  return loaded?.loaded === true
    && loaded.filename === REAL_BRAIN_MODULE_PATH
    && loaded.exports === brainModule;
}
function _templateRoot(root, brainModule) {
  // A fresh require after cache eviction is still the canonical module only while
  // it is the current export for brain.js. Shape-compatible injected doubles are
  // never permitted to publish into, or consume, the shared run template cache.
  if (!_isLoadedCanonicalBrainModule(brainModule)) {
    const privateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-template-double-'));
    _registerPrivateCleanup(privateRoot);
    return privateRoot;
  }
  const sharedRoot = root || process.env.MEMDA_TEST_TEMPLATE_ROOT || process.env.CTM_TEST_TEMPLATE_ROOT;
  if (sharedRoot) return sharedRoot;
  const privateRoot = path.join(os.tmpdir(), `memda-template-brain-db-${process.pid}`);
  _registerPrivateCleanup(privateRoot);
  return privateRoot;
}
function _checkpointAndClose(stage, brainModule) {
  try { brainModule.getDb().pragma('wal_checkpoint(TRUNCATE)'); } finally { brainModule.closeDb(true); }
  const Database = require('better-sqlite3');
  for (const entry of fs.readdirSync(stage, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.db')) continue;
    const d = new Database(path.join(stage, entry.name));
    try { d.pragma('wal_checkpoint(TRUNCATE)'); } finally { d.close(); }
  }
}
function ensureTemplate({ brainModule = REAL_BRAIN_MODULE, root } = {}) {
  const published = cache.ensure({ root: _templateRoot(root, brainModule), namespace: 'memda-template-brain-db', inputs: FINGERPRINT_INPUTS, primary: TEMPLATE_DB_NAME,
    build(stage) {
      brainModule.initDb(path.join(stage, TEMPLATE_DB_NAME));
      _checkpointAndClose(stage, brainModule);
    },
  });
  return path.join(published.dir, TEMPLATE_DB_NAME);
}

// cloneDb(dir, { name, brainModule }) → brainModule.initDb(clonedPath).
// Throws if path.join(dir, name) already exists (never silently overwrites
// a caller's file). Caller is responsible for closeDb()'ing any previously
// open db BEFORE calling this (brain.initDb() itself closes a differently-
// pathed open db, but callers in this repo are asked to always closeDb()
// explicitly before re-initializing).
// A test that seeds a brain deletes the files in its data dir first. A CTM shell exports the LIVE
// MEMDA_DATA_DIR (~/.memda/live-data), so a test file run raw (`node --test`, not
// tests/run-hermetic.js) that adopts the inherited dir would clobber a live data dir.
// Refuse any dir inside the REAL ~/.memda -- os.userInfo(), because the hermetic runner may fake HOME.
function assertDisposableDataDir(dir) {
  const realMemda = path.join(os.userInfo().homedir, '.memda');
  const resolve = (p) => { try { return fs.realpathSync(p); } catch { /* expected: not created yet -- compare the literal path */ return path.resolve(p); } };
  const target = resolve(dir);
  const memda = resolve(realMemda);
  if (target === memda || target.startsWith(memda + path.sep)) {
    throw new Error(`refusing to use ${dir} as a test brain data dir: it is inside ${realMemda} (live Memda data). `
      + 'Run Memda tests through tests/run-hermetic.js, or unset MEMDA_DATA_DIR.');
  }
  // The shared marker walk as well, so a live data dir at ANY
  // configured location -- not just one spelled under the real ~/.memda -- is refused, with the
  // same MEMDA_LIVE_DATA_PROTECTED code the preload throws. Deliberately AFTER the real-home
  // check: rule (b) protects `~/.memda` itself (it is an ancestor of the existing
  // `~/.memda/data`), so running the walk first would replace this function's historical
  // run-hermetic.js message for every `~/.memda` path -- which tests/temp-brain-db-guard.test.js
  // asserts. Both orders refuse; only the message differs.
  assertNotLiveData(dir, { op: 'seed test brain' });
  return dir;
}

function cloneDb(dir, { name = 'brain.db', brainModule = require('../../brain'), root } = {}) {
  assertDisposableDataDir(dir);
  const templatePath = ensureTemplate({ brainModule, root });
  const target = path.join(dir, name);
  if (fs.existsSync(target)) {
    throw new Error(`cloneDb: target already exists: ${target}`);
  }
  fs.copyFileSync(templatePath, target);
  fs.chmodSync(target, 0o600);
  return brainModule.initDb(target);
}

module.exports = { ensureTemplate, cloneDb, assertDisposableDataDir };
