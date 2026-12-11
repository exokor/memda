'use strict';

// Shared DB fixture helper: initDb() on a fresh path runs the
// FULL createTables()/runMigrations() ladder every time, which dominates a lot
// of this suite's wall time when many tests each just need "a task-manager.db
// with the current schema". ensureTemplate() builds that schema ONCE per
// process into a template file; cloneDb() then just copies the (checkpointed,
// so no -wal/-shm to carry along) bytes and calls initDb() again on the copy —
// initDb() still runs (schema is already current, so the migration ladder is a
// no-op walk, not a rebuild), but the expensive part (createTables() DDL) is
// skipped because the tables already exist.
const fs = require('fs');
const os = require('os');
const path = require('path');

const DB_MODULE_PATH = require.resolve('../../db');
const TEMPLATE_DB_NAME = 'task-manager.template.db';
const cache = require('../../../../tools/test-template-cache');
// The shared live-data guard -- this helper is one of the four
// call sites that check explicitly, in addition to the preload.
const { assertNotLiveData } = require('@memda/shared/live-data-guard');
const { isDomainSplitEnabled } = require('../../lib/domain-db-paths');
const REAL_DB_MODULE = require('../../db');
const PROJECT_ROOT = path.resolve(__dirname, '../..');
const _clonedDbPaths = new Set();
const FINGERPRINT_INPUTS = [
  path.join(PROJECT_ROOT, 'db.js'),
  path.join(PROJECT_ROOT, 'lib/migrations'),
  path.join(PROJECT_ROOT, 'lib/db-domains.js'),
  path.join(PROJECT_ROOT, 'lib/db-domain-tables.js'),
  path.join(PROJECT_ROOT, 'lib/domain-db-paths.js'),
  path.join(PROJECT_ROOT, 'lib/domain-split-migration.js'),
  path.join(PROJECT_ROOT, 'lib/schema-indexes.js'),
  path.join(PROJECT_ROOT, '../shared/db-migration-runner.js'),
];

const _privateCleanupRoots = new Set();
function _registerPrivateCleanup(root) {
  if (_privateCleanupRoots.has(root)) return;
  _privateCleanupRoots.add(root);
  process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} });
}
function _isCanonicalDbModule(dbModule) {
  if (dbModule === REAL_DB_MODULE) return true;
  const current = require.cache[DB_MODULE_PATH];
  return !!current && current.loaded === true && current.filename === DB_MODULE_PATH
    && current.exports === dbModule;
}

function _templateRoot(root, dbModule) {
  // Test doubles have no stable schema contract. A freshly required db.js export remains
  // canonical only when it is the loaded export at the resolved canonical module path.
  if (!_isCanonicalDbModule(dbModule)) {
    const privateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-template-double-'));
    _registerPrivateCleanup(privateRoot);
    return privateRoot;
  }
  const sharedRoot = root || process.env.CTM_TEST_TEMPLATE_ROOT;
  if (sharedRoot) return sharedRoot;
  const privateRoot = path.join(process.env.CTM_TEST_TMP_ROOT || os.tmpdir(), `ctm-template-db-${process.pid}`);
  _registerPrivateCleanup(privateRoot);
  return privateRoot;
}
function _checkpointAndClose(stage, dbModule) {
  try { dbModule.getDb().pragma('wal_checkpoint(TRUNCATE)'); } finally { dbModule.closeDb({ checkpointMode: 'TRUNCATE' }); }
  // closeDb closes CTM's domain handles; run a final checkpoint on every closed
  // database sibling so a clone never observes an orphaned WAL.
  const Database = require('better-sqlite3');
  for (const entry of fs.readdirSync(stage, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.db')) continue;
    const d = new Database(path.join(stage, entry.name));
    try { d.pragma('wal_checkpoint(TRUNCATE)'); } finally { d.close(); }
  }
}

// Opening a database OUTSIDE the install's data dir makes the pre-v18 migration ladder take its
// pre-migration backup BESIDE that file (db/parts/05-migrate-to.js _migrationBackupDirFor ->
// path.join(path.dirname(dbPath), 'backups')). Building the template therefore leaves
// <stage>/backups/ in the staging directory (db.js's initDb runs the ladder; a fresh file still
// walks v0->v1). That directory is a side effect of the build, not template content: the cache's
// manifest enumerates FILES only (tools/test-template-cache.js filesForManifest) and its validator
// requires the published directory to hold nothing besides them, so leaving it behind fails the
// build with `template manifest validation failed` and no template is ever published.
// Nothing reads it — cloneDb() copies regular files only — so drop it once the DBs are closed and
// before the cache computes the manifest. Only this known sidecar shape is removed: any OTHER
// non-file entry stays a loud cache-validation failure rather than silently vanishing.
function _removeBuildSidecarDirs(stage) {
  const migrationBackups = path.join(stage, 'backups');
  if (fs.existsSync(migrationBackups)) fs.rmSync(migrationBackups, { recursive: true, force: true });
}

function _templateTopologyNamespace() {
  // A flipped sibling is durable topology, not a runtime preference: boot must
  // promote CTM_DB_DOMAIN_SPLIT=0 when it sees one. Never share that template
  // with the explicit flag-off schema. Fast cutover also changes whether an
  // empty enrolled database is flipped during bootstrap, so it is part of the
  // immutable template identity.
  const split = isDomainSplitEnabled() ? 'split-on' : 'split-off';
  const cutover = process.env.CTM_DB_DOMAIN_SPLIT_FAST_CUTOVER === '0' ? 'cutover-off' : 'cutover-on';
  return `ctm-template-db-v2-${split}-${cutover}`;
}

function ensureTemplate({ dbModule = REAL_DB_MODULE, root } = {}) {
  const cacheRoot = _templateRoot(root, dbModule);
  const published = cache.ensure({ root: cacheRoot, namespace: _templateTopologyNamespace(), inputs: FINGERPRINT_INPUTS, primary: TEMPLATE_DB_NAME,
    build(stage) {
      const target = path.join(stage, TEMPLATE_DB_NAME);
      dbModule.initDb(target);
      _checkpointAndClose(stage, dbModule);
      _removeBuildSidecarDirs(stage);
    },
  });
  return path.join(published.dir, TEMPLATE_DB_NAME);
}

// cloneDb(dir, { name, dbModule }) → dbModule.initDb(clonedPath). Throws if
// path.join(dir, name) already exists (never silently overwrites a caller's
// file). Copies -wal/-shm alongside the base file too, in case a caller's
// template was checkpointed with a mode other than TRUNCATE upstream.
function cloneDb(dir, { name = 'task-manager.db', dbModule = require('../../db') } = {}) {
  // Refuse a marked live data dir BEFORE any template work, and refuse the
  // computed target too (a db-family file inside a marked dir is protected, rule d).
  assertNotLiveData(dir, { op: 'clone test db' });
  const templatePath = ensureTemplate({ dbModule });
  const target = path.join(dir, name);
  assertNotLiveData(target, { op: 'clone test db' });
  if (fs.existsSync(target)) {
    throw new Error(`cloneDb: target already exists: ${target}`);
  }
  fs.copyFileSync(templatePath, target);
  fs.chmodSync(target, 0o600);
  // db.js ALWAYS domain-splits into sibling files next to the main db (core.db,
  // telemetry.db — see lib/db-domains.js); a clone without them opens a main db whose
  // classification says "flipped" while the physical core tables are missing
  // (a clone without them otherwise fails with `no such table: ctm_sessions`).
  // Copy every regular sibling file from the template dir except the main db itself,
  // its -wal/-shm (checkpointed away by ensureTemplate) and the .v0-backup.
  const templateDir = path.dirname(templatePath);
  const templateBase = path.basename(templatePath);
  for (const entry of fs.readdirSync(templateDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (entry.name === templateBase || entry.name.startsWith(`${templateBase}.`) || entry.name.startsWith(`${templateBase}-`)) continue;
    // A DOMAIN sibling's write-lock path or its sibling `.mutex` lock DB is not
    // covered by the `<templateBase>.` prefix above. Copying one would put a stale holder
    // record next to the clone, and opening the `.mutex` would drop a live holder's POSIX
    // lock (enforced repo-wide by tools/lint-shared-copy-parity.js, which keeps the lock
    // path literal confined to the write-lock module) — so skip both by this substring.
    if (entry.name.includes('.write-lock')) continue;
    if (entry.name.endsWith('.meta.json')) continue;
    const siblingTarget = path.join(dir, entry.name);
    fs.copyFileSync(path.join(templateDir, entry.name), siblingTarget);
    fs.chmodSync(siblingTarget, 0o600);
  }
  const opened = dbModule.initDb(target);
  _clonedDbPaths.add(path.resolve(target));
  return opened;
}

// Restart only a path this helper opened from a cloned DB. The registry and
// CTM_DATA_DIR/current-handle checks make this a test clone lifecycle, not a
// generic path-based route to owner initDb().
function restartClonedDb(dbModule, dbPath) {
  if (!dbModule || typeof dbModule.initDb !== 'function' || typeof dbModule.closeDb !== 'function') {
    throw new TypeError('restartClonedDb requires a database module');
  }
  if (typeof dbPath !== 'string' || !path.isAbsolute(dbPath)) throw new TypeError('restartClonedDb requires an absolute clone path');
  const resolvedPath = path.resolve(dbPath);
  if (!_clonedDbPaths.has(resolvedPath) || !fs.existsSync(resolvedPath)) {
    throw new Error('restartClonedDb only accepts an existing path registered by cloneDb');
  }
  const expectedDataDir = path.dirname(resolvedPath);
  if (!process.env.CTM_DATA_DIR || path.resolve(process.env.CTM_DATA_DIR) !== expectedDataDir) {
    throw new Error('restartClonedDb requires CTM_DATA_DIR to match the registered clone parent');
  }
  const openPath = dbModule.getDbPath?.();
  if (openPath && path.resolve(openPath) !== resolvedPath) throw new Error('restartClonedDb path does not match the open clone');
  dbModule.closeDb({ checkpointMode: 'TRUNCATE' });
  return dbModule.initDb(resolvedPath);
}

// ------------------------------------------------------------------------------------------------
// Cross-PROCESS clone reopen (test infrastructure only; multi-hub history qualification).
//
// cloneDb()'s registry is process-local, so a SECOND process cannot prove "the helper opened this
// path" — and cloneDb() correctly refuses an existing target, because overlaying it would destroy
// whatever the first process saved. These two exports are the narrow seam for that case: one process
// records a witness receipt next to the clone it opened, a LATER process reopens the SAME durable
// bytes through it.
//
// What is deliberately NOT here: no path becomes openable without a receipt this module itself wrote
// for a path it registered, and there is no generic "register this path" API — the receipt is the
// only capability. Every validation below runs BEFORE dbModule.initDb() is reachable, and nothing
// here copies, renames or deletes a durable file: the marker is a NEW file ('wx') and reopen only
// reads. The marker carries an identity (real path + device + inode), never payload, SQL, a token, a
// timestamp or a pid.
// ------------------------------------------------------------------------------------------------
const WITNESS_SCHEMA_VERSION = 1;
const WITNESS_FIELDS = Object.freeze(['schemaVersion', 'dbPath', 'device', 'inode']);
const WITNESS_DECIMAL_RE = /^(?:0|[1-9]\d*)$/;

function _lstatOrNull(p) {
  try { return fs.lstatSync(p); } catch (err) { if (err && err.code === 'ENOENT') return null; throw err; }
}

// The runner's scratch root and NOTHING else: no CTM_TEST_TEMPLATE_ROOT fallback, no os.tmpdir(),
// never a real HOME. A missing/unusable root is a refusal, not a default.
function _witnessTmpRoot() {
  const raw = process.env.CTM_TEST_TMP_ROOT;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error('cloned-db witness requires CTM_TEST_TMP_ROOT (no HOME/tmpdir fallback)');
  }
  if (!path.isAbsolute(raw)) throw new Error('cloned-db witness requires an absolute CTM_TEST_TMP_ROOT');
  try { return fs.realpathSync(raw); } catch (err) {
    throw new Error(`cloned-db witness requires CTM_TEST_TMP_ROOT to exist (${err.code || err.message}): ${raw}`);
  }
}

function _realDirOrThrow(dir, label) {
  try { return fs.realpathSync(dir); } catch (err) {
    throw new Error(`cloned-db witness requires a resolvable ${label} (${err.code || err.message}): ${dir}`);
  }
}

function _insideTmpRoot(rootReal, realPath) {
  const rel = path.relative(rootReal, realPath);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`)) return false;
  return !path.isAbsolute(rel);
}

// The recorded clone dir must BE the CTM_DATA_DIR this process declares. Compared by realpath
// (identity), not by string: a runner root reaches a test through /var/folders on macOS but resolves
// to /private/var, and a caller that spells the same directory either way must not be a different
// directory. restartClonedDb()'s own string guard still applies on top of this, unchanged.
function _assertCloneParent(realDbDir) {
  // Reads the ambient CTM_DATA_DIR only to ASSERT the clone parent is the dir this process declares.
  // live-data-adoption-ok: a guard on the inherited value, never a data dir this helper adopts.
  const declared = process.env.CTM_DATA_DIR;
  if (typeof declared !== 'string' || declared.trim() === '') {
    throw new Error('cloned-db witness requires CTM_DATA_DIR to be the clone parent');
  }
  if (_realDirOrThrow(path.resolve(declared), 'CTM_DATA_DIR') !== realDbDir) {
    throw new Error('cloned-db witness requires CTM_DATA_DIR to be the clone parent');
  }
}

function _assertWitnessMarker(marker) {
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) {
    throw new Error('cloned-db witness marker must be a JSON object');
  }
  if (Object.keys(marker).length !== WITNESS_FIELDS.length
    || WITNESS_FIELDS.some((field) => !Object.hasOwn(marker, field))) {
    throw new Error(`cloned-db witness marker must carry exactly {${WITNESS_FIELDS.join(', ')}}`);
  }
  if (marker.schemaVersion !== WITNESS_SCHEMA_VERSION) {
    throw new Error(`cloned-db witness marker schemaVersion must be ${WITNESS_SCHEMA_VERSION}`);
  }
  if (typeof marker.dbPath !== 'string' || !path.isAbsolute(marker.dbPath) || path.resolve(marker.dbPath) !== marker.dbPath) {
    throw new Error('cloned-db witness marker dbPath must be an absolute, normalized path');
  }
  if (typeof marker.device !== 'string' || !WITNESS_DECIMAL_RE.test(marker.device)
    || typeof marker.inode !== 'string' || !WITNESS_DECIMAL_RE.test(marker.inode)) {
    throw new Error('cloned-db witness marker device/inode must be decimal strings');
  }
}

// Record the receipt for a clone THIS process opened via cloneDb(). Returns the witness path.
function recordClonedDbWitness(dbPath, witnessPath) {
  if (typeof dbPath !== 'string' || !path.isAbsolute(dbPath)) throw new TypeError('recordClonedDbWitness requires an absolute clone db path');
  if (typeof witnessPath !== 'string' || !path.isAbsolute(witnessPath)) throw new TypeError('recordClonedDbWitness requires an absolute witness path');
  const resolvedDb = path.resolve(dbPath);
  const resolvedWitness = path.resolve(witnessPath);
  if (!_clonedDbPaths.has(resolvedDb)) {
    throw new Error('recordClonedDbWitness only accepts a path this process cloned through cloneDb');
  }
  const dbStat = _lstatOrNull(resolvedDb);
  if (!dbStat) throw new Error(`recordClonedDbWitness: the clone is gone: ${resolvedDb}`);
  if (dbStat.isSymbolicLink() || !dbStat.isFile()) {
    throw new Error('recordClonedDbWitness: the clone must be a regular file, never a symlink');
  }
  const realDb = fs.realpathSync(resolvedDb);
  const realDbDir = path.dirname(realDb);
  _assertCloneParent(realDbDir);
  if (_realDirOrThrow(path.dirname(resolvedWitness), 'witness directory') !== realDbDir) {
    throw new Error('recordClonedDbWitness requires the witness immediately inside the same clone data dir');
  }
  const existingWitness = _lstatOrNull(resolvedWitness);
  if (existingWitness) {
    const symlink = existingWitness.isSymbolicLink() ? ' (a symlink)' : '';
    throw new Error(`recordClonedDbWitness: witness destination already exists${symlink} — refusing to overwrite it: ${resolvedWitness}`);
  }
  const rootReal = _witnessTmpRoot();
  if (!_insideTmpRoot(rootReal, realDb)) {
    throw new Error(`cloned-db witness requires the clone inside CTM_TEST_TMP_ROOT: ${rootReal}`);
  }
  const stat = fs.statSync(realDb, { bigint: true });
  const body = JSON.stringify({
    schemaVersion: WITNESS_SCHEMA_VERSION,
    dbPath: realDb,
    device: stat.dev.toString(),
    inode: stat.ino.toString(),
  });
  const fd = fs.openSync(resolvedWitness, 'wx', 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, body, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  return resolvedWitness;
}

// Reopen a clone a PREVIOUS process recorded (this process's registry starts empty, so nothing here
// is reachable without a receipt). The marker and the durable bytes it names are validated in full
// BEFORE the confirmed path joins the registry, and the open itself is restartClonedDb()'s existing
// close/guard/owner-init path. A failure is a throw: this never reports a reopen it did not do, and
// it never falls back to copying, cloning or re-initializing a fresh database.
function reopenClonedDbFromWitness(dbModule, witnessPath) {
  if (!dbModule || typeof dbModule.initDb !== 'function' || typeof dbModule.closeDb !== 'function') {
    throw new TypeError('reopenClonedDbFromWitness requires a database module');
  }
  if (typeof witnessPath !== 'string' || !path.isAbsolute(witnessPath)) {
    throw new TypeError('reopenClonedDbFromWitness requires an absolute witness path');
  }
  const resolvedWitness = path.resolve(witnessPath);
  const witnessStat = _lstatOrNull(resolvedWitness);
  if (!witnessStat) throw new Error(`reopenClonedDbFromWitness: witness marker is missing: ${resolvedWitness}`);
  if (witnessStat.isSymbolicLink() || !witnessStat.isFile()) {
    throw new Error('reopenClonedDbFromWitness: witness marker must be a regular file, never a symlink');
  }
  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(resolvedWitness, 'utf8'));
  } catch (err) {
    throw new Error(`reopenClonedDbFromWitness: witness marker is not readable JSON (${err.message})`);
  }
  _assertWitnessMarker(marker);
  const realWitnessDir = _realDirOrThrow(path.dirname(resolvedWitness), 'witness directory');
  _assertCloneParent(path.dirname(marker.dbPath));
  if (realWitnessDir !== path.dirname(marker.dbPath)) {
    throw new Error('reopenClonedDbFromWitness requires the witness immediately inside the recorded clone data dir');
  }
  const rootReal = _witnessTmpRoot();
  if (!_insideTmpRoot(rootReal, realWitnessDir)) {
    throw new Error(`cloned-db witness requires the witness inside CTM_TEST_TMP_ROOT: ${rootReal}`);
  }
  const dbStat = _lstatOrNull(marker.dbPath);
  if (!dbStat) throw new Error(`reopenClonedDbFromWitness: the recorded clone is missing: ${marker.dbPath}`);
  if (dbStat.isSymbolicLink() || !dbStat.isFile()) {
    throw new Error('reopenClonedDbFromWitness: the recorded clone must be a regular file, never a symlink');
  }
  const realDb = fs.realpathSync(marker.dbPath);
  // Defensive: the witness-dir check above already implies an inside-root clone dir, but a path whose
  // RESOLUTION escapes the root (a symlinked parent) must never reach initDb.
  if (realDb !== marker.dbPath || !_insideTmpRoot(rootReal, realDb)) {
    throw new Error(`cloned-db witness requires the recorded clone inside CTM_TEST_TMP_ROOT: ${rootReal}`);
  }
  const stat = fs.statSync(marker.dbPath, { bigint: true });
  if (stat.dev.toString() !== marker.device || stat.ino.toString() !== marker.inode) {
    throw new Error('reopenClonedDbFromWitness: the recorded device/inode no longer match this file (moved or copied since the witness was written)');
  }
  _clonedDbPaths.add(marker.dbPath);
  return restartClonedDb(dbModule, marker.dbPath);
}

// withClonedDb(fn, opts) — mkdtemp + cloneDb + run fn(db, dir) + closeDb() in a
// finally + rm the scratch dir. This is the SINGLE-db-open-at-a-time usage
// pattern (matches every other test in this repo that does
// mkdtempSync + initDb + closeDb in a finally, e.g.
// tests-integration/transcript-store.test.js's withTempDb) -- a caller that
// needs two clones open AT ONCE (see tests-integration/temp-db-helper.test.js)
// must call cloneDb() directly instead, since closeDb() only ever closes
// db.js's single current module-level handle.
async function withClonedDb(fn, opts = {}) {
  const dbModule = opts.dbModule || require('../../db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cloned-db-'));
  try {
    // The scratch dir this helper owns is checked too -- mkdtemp under a marked
    // tmp root (an inherited TMPDIR inside live data) must refuse, not seed a brain there.
    assertNotLiveData(dir, { op: 'clone test db' });
    const db = cloneDb(dir, opts);
    await fn(db, dir);
  } finally {
    try { dbModule.closeDb(); } catch { /* best-effort */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { ensureTemplate, cloneDb, restartClonedDb, recordClonedDbWitness, reopenClonedDbFromWitness, withClonedDb };
