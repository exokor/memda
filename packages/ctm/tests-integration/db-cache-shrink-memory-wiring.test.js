'use strict';

// SQLite cache_size intent-declaration + PRAGMA shrink_memory wiring
//
// (a) explicit cache_size on the shared open recipe both the main-thread handle
//     (initDb) and the db-owner worker's handle (db-owner-worker.js's
//     db.initDb(dbPath), running with isMainThread=false) go through.
// (b) db.shrinkMemory() runs PRAGMA shrink_memory, no-op-not-throw when closed.
// (c) _trimMemoryPressureCaches (server.js) fires it on the main handle AND
//     fire-and-forgets the db-owner worker's own 'shrinkMemory' op.
// (d) the op is registered end-to-end: db-owner-op-registry -> worker dispatch.
//
// Runs against an isolated temp DB — never the live/primary database.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db');

let dir;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-cache-shrink-'));
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  db.initDb(path.join(dir, 'shrink.db'));
  assert.ok(db.getDbPath().startsWith(dir), `expected isolated DB, got ${db.getDbPath()}`);
});

after(() => {
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});

test('cache_size is declared once, on the shared open recipe both RW handles go through', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'db.js')));
  const openRecipe = source.slice(
    source.indexOf('function _openDbConnection('),
    source.indexOf('function _openDbWithWalRecovery('),
  );
  assert.match(openRecipe, /d\.pragma\(`cache_size = -\$\{cacheSizeKib\}`\)/,
    'main open recipe must declare an explicit cache_size pragma');
  assert.match(openRecipe, /CTM_DB_CACHE_KIB/, 'cache_size must be env-overridable via CTM_DB_CACHE_KIB');
  assert.doesNotMatch(openRecipe, /maxOldGenerationSizeMb|resourceLimits/,
    'must not touch resourceLimits/heap-cap values');

  // The db-owner worker opens through the SAME function (db-owner-worker.js's
  // db.initDb(dbPath) -> _openDbWithWalRecovery -> _openDbConnection, just off
  // the main thread), so one declaration site covers both long-lived handles.
  assert.match(source, /mainWriteInventory:\s*isMainThread/,
    'test assumption broke: _openDbConnection must still be the single open recipe shared by both threads');
});

test('db.shrinkMemory() runs PRAGMA shrink_memory and is a no-op-not-throw when closed', () => {
  const result = db.shrinkMemory();
  assert.equal(result.ok, true);

  db.closeDb({ checkpointMode: 'NONE' });
  const closedResult = db.shrinkMemory();
  assert.equal(closedResult.ok, false);
  assert.equal(typeof closedResult.reason, 'string');

  // restore for other tests / after() hook
  db.initDb(path.join(dir, 'shrink.db'));
});

test('_trimMemoryPressureCaches (server.js) fires shrinkMemory on both handles', () => {
  const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = server.indexOf('async function _trimMemoryPressureCaches(');
  assert.ok(start >= 0, '_trimMemoryPressureCaches must exist');
  const end = server.indexOf('\nconst _pressureTimer', start);
  const body = server.slice(start, end > start ? end : start + 6000);

  assert.match(body, /dbModule\.shrinkMemory\?\.\(\)/,
    'main handle: _trimMemoryPressureCaches must call dbModule.shrinkMemory()');
  assert.match(body, /_getCtmDbWorkerClient\(\)\?\.request\?\.\(\s*'shrinkMemory'/,
    "db-owner handle: _trimMemoryPressureCaches must fire-and-forget worker.request('shrinkMemory', ...)");
  assert.match(body, /bestEffort:\s*true/, 'the db-owner shrinkMemory op must be best-effort (never blocks the sweep)');
});

test('shrinkMemory is registered end-to-end: op registry -> worker dispatch', () => {
  const { getDbOwnerDispatchDeclaration } = require('../lib/db-owner-op-registry');
  const declaration = getDbOwnerDispatchDeclaration('shrinkMemory');
  assert.ok(declaration, 'shrinkMemory must be a declared db-owner op (or request() throws unknown-op)');
  assert.equal(declaration.opClass, 'background', 'shrinkMemory should be a background/best-effort op, like checkpointWal');

  const workerSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/workers/db-owner-worker.js');
  assert.match(workerSource, /case 'shrinkMemory':/);
  assert.match(workerSource, /db\.shrinkMemory\(\)/);
});

test('read-pool workers are explicitly left alone (they already shrink on recycle)', () => {
  const workerSource = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'workers', 'read-pool-worker.js')));
  assert.match(workerSource, /shrink_memory/i, 'read-pool-worker.js should already shrink on recycle (pre-existing)');
});
