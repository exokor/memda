'use strict';

// A process whose role is not the
// Memda daemon or its workers cannot open a dir whose realpath is live-data
// without MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM=1; refusal error code
// SQLITE_OWNER_VIOLATION. Extends the existing guard (brain.js's
// _assertDevBrainDbPathIsNotPrimary, backed by lib/live-data-role-guard.js).
//
// Hermetic: `liveDataDir` is injected (DI) as a tmp dir — this test NEVER
// touches the real ~/.memda/live-data. process.env.MEMDA_PROCESS_ROLE and
// MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM are saved/restored in before()/after(),
// never set at module top level.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  assertLiveDataRoleOwnership,
  assertMigrationAuthority,
} = require('../lib/live-data-role-guard');

let savedRole;
let savedOverride;
before(() => {
  savedRole = process.env.MEMDA_PROCESS_ROLE;
  savedOverride = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
});
after(() => {
  if (savedRole === undefined) delete process.env.MEMDA_PROCESS_ROLE;
  else process.env.MEMDA_PROCESS_ROLE = savedRole;
  if (savedOverride === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = savedOverride;
});

const tmpDirs = [];
function makeTmpDir(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `memda-live-data-guard-${name}-`));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('role unset + target dir IS the (injected) live-data dir → refused with SQLITE_OWNER_VIOLATION', () => {
  delete process.env.MEMDA_PROCESS_ROLE;
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  const liveDataDir = makeTmpDir('live');
  const dbPath = path.join(liveDataDir, 'memda-brain.db');
  assert.throws(
    () => assertLiveDataRoleOwnership(dbPath, { liveDataDir }),
    (error) => {
      assert.equal(error.code, 'SQLITE_OWNER_VIOLATION');
      return true;
    },
  );
});

test('role unset + target dir is NOT the live-data dir → never refused', () => {
  delete process.env.MEMDA_PROCESS_ROLE;
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  const liveDataDir = makeTmpDir('live');
  const otherDir = makeTmpDir('other');
  const dbPath = path.join(otherDir, 'memda-brain.db');
  assert.doesNotThrow(() => assertLiveDataRoleOwnership(dbPath, { liveDataDir }));
});

test('MEMDA_PROCESS_ROLE=memda-daemon opening live-data → never refused (the daemon itself)', () => {
  process.env.MEMDA_PROCESS_ROLE = 'memda-daemon';
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  const liveDataDir = makeTmpDir('live');
  const dbPath = path.join(liveDataDir, 'memda-brain.db');
  assert.doesNotThrow(() => assertLiveDataRoleOwnership(dbPath, { liveDataDir }));
});

test('a worker role (e.g. brain-owner-worker) opening live-data → never refused', () => {
  process.env.MEMDA_PROCESS_ROLE = 'brain-owner-worker';
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  const liveDataDir = makeTmpDir('live');
  const dbPath = path.join(liveDataDir, 'memda-brain.db');
  assert.doesNotThrow(() => assertLiveDataRoleOwnership(dbPath, { liveDataDir }));
});

test('role unset + override MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM=1 → override still works', () => {
  delete process.env.MEMDA_PROCESS_ROLE;
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  const liveDataDir = makeTmpDir('live');
  const dbPath = path.join(liveDataDir, 'memda-brain.db');
  assert.doesNotThrow(() => assertLiveDataRoleOwnership(dbPath, { liveDataDir }));
});

test('a symlinked live-data dir is caught via realpath', () => {
  delete process.env.MEMDA_PROCESS_ROLE;
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  const realTarget = makeTmpDir('real-target');
  const parent = makeTmpDir('parent');
  const liveDataDir = path.join(parent, 'live-data-symlink');
  fs.symlinkSync(realTarget, liveDataDir, 'dir');
  // Open through the SYMLINK TARGET directly (as if some other path resolved there).
  const dbPath = path.join(realTarget, 'memda-brain.db');
  assert.throws(
    () => assertLiveDataRoleOwnership(dbPath, { liveDataDir }),
    (error) => {
      assert.equal(error.code, 'SQLITE_OWNER_VIOLATION');
      return true;
    },
  );
});

// --- Migration authority ---
// Unlike assertLiveDataRoleOwnership (which only defends the live-data DIR),
// migration authority is path-independent: a role-bearing non-owner may not take
// the migrating open of ANY brain database, temp dirs included.

test('a bundled-skill role calling the migrating open is refused (migration_authority)', () => {
  process.env.MEMDA_PROCESS_ROLE = 'memda-bundled-skill:mcp-scan';
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  const dbPath = path.join(makeTmpDir('skill'), 'memda-brain.db');
  assert.throws(
    () => assertMigrationAuthority(dbPath),
    (error) => {
      assert.equal(error.code, 'SQLITE_OWNER_VIOLATION');
      assert.equal(error.reason, 'migration_authority');
      assert.equal(error.role, 'memda-bundled-skill:mcp-scan');
      assert.equal(error.dbPath, dbPath);
      return true;
    },
  );
});

test('every non-owner role is refused the migrating open; the two owner roles are not', () => {
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  const dbPath = path.join(makeTmpDir('roles'), 'memda-brain.db');
  for (const role of ['memda-mcp-stdio', 'brain-query-service', 'memda-runtime-worker',
    'coding-journal-writer-child', 'action-memory-writer', 'session-ingest-child',
    'memda-telemetry-process', 'memda-mcp-gateway-process', 'event-loop-watchdog']) {
    process.env.MEMDA_PROCESS_ROLE = role;
    assert.throws(() => assertMigrationAuthority(dbPath), { code: 'SQLITE_OWNER_VIOLATION' }, role);
  }
  for (const role of ['memda-daemon', 'brain-owner-worker']) {
    process.env.MEMDA_PROCESS_ROLE = role;
    assert.doesNotThrow(() => assertMigrationAuthority(dbPath), role);
  }
});

test('a role-less process (a test, tools/migrate.js) keeps its migrating open', () => {
  delete process.env.MEMDA_PROCESS_ROLE;
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  const dbPath = path.join(makeTmpDir('roleless'), 'memda-brain.db');
  assert.doesNotThrow(() => assertMigrationAuthority(dbPath));
});

test('MEMDA_BRAIN_OPEN=readonly refuses the migrating open even for the daemon', () => {
  process.env.MEMDA_PROCESS_ROLE = 'memda-daemon';
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  const dbPath = path.join(makeTmpDir('forced-ro'), 'memda-brain.db');
  assert.throws(
    () => assertMigrationAuthority(dbPath, { env: { ...process.env, MEMDA_BRAIN_OPEN: 'readonly' } }),
    { code: 'SQLITE_OWNER_VIOLATION', reason: 'migration_authority' },
  );
});

test('the audited repair switch keeps standalone migration working', () => {
  process.env.MEMDA_PROCESS_ROLE = 'memda-bundled-skill:mcp-scan';
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  const dbPath = path.join(makeTmpDir('repair'), 'memda-brain.db');
  assert.doesNotThrow(() => assertMigrationAuthority(dbPath));
});

test('brain.js: initDb calls assertMigrationAuthority right after the dev-path guard', () => {
  const brainSource = fs.readFileSync(path.join(__dirname, '..', 'brain.js'), 'utf8');
  assert.match(
    brainSource,
    /_assertDevBrainDbPathIsNotPrimary\(dbPath\);\s*\n\s*assertMigrationAuthority\(dbPath\);/,
    'initDb() must call assertMigrationAuthority(dbPath) immediately after _assertDevBrainDbPathIsNotPrimary(dbPath)',
  );
});

test('brain.js: initDb/initReadonlyDb route through the SAME guard (no bypassing open path)', () => {
  // "an open path that bypasses ensureDb/initDb fails
  // the existing bare-initdb lint" — this asserts the guard is actually WIRED
  // into brain.js's _assertDevBrainDbPathIsNotPrimary (the function initDb()
  // and initReadonlyDb() both call), not just defined and unused.
  const brainSource = fs.readFileSync(path.join(__dirname, '..', 'brain.js'), 'utf8');
  assert.match(brainSource, /assertLiveDataRoleOwnership\(dbPath, opts\)/, 'guard must be called inside _assertDevBrainDbPathIsNotPrimary');
  const callSites = brainSource.match(/_assertDevBrainDbPathIsNotPrimary\(dbPath\);/g) || [];
  assert.ok(callSites.length >= 2, `expected initDb() AND initReadonlyDb() to both call the shared guard; found ${callSites.length} call site(s)`);
});
