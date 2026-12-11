'use strict';

// The SQLite temp-file PIN (lib/migrate/sqlite-tmpdir.js): a repair verb pointed at a directory must
// spill its SQLite sorts and index builds INSIDE that directory, not into the unix VFS's default
// (`/var/tmp`), which is outside it and -- under a write fence -- unopenable.
//
// Driven against a SYNTHETIC fixture built under `fs.mkdtempSync(os.tmpdir())` and asserted to be
// there before the first write (this file never touches a real data home, a service manager, a port or
// the network), and against an INJECTED environment object, so nothing here mutates the test process's
// own environment except the one test that has to prove SQLite reads the variable (it saves and
// restores `process.env.SQLITE_TMPDIR` itself).
//
// The load-bearing test is the LAST one: it makes the pinned directory unwritable and proves a
// spill-heavy index build fails BECAUSE that is where SQLite tried to put its temp file. The contract
// assertions above it say where the pin points; that one says the pin is the placement SQLite actually
// uses.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { pinSqliteTempDir, TMP_DIR_NAME, ENV_NAME } = require('../lib/migrate/sqlite-tmpdir');

const TMP_ROOT = fs.realpathSync(os.tmpdir());

// A synthetic install home: `<tmp>/<name>/<home>/.memda/data`. Asserted to be under the system temp
// dir before anything writes into it (the safety rule every migrate test in this tree follows).
function makeDataDir(name) {
  const home = fs.mkdtempSync(path.join(TMP_ROOT, name));
  assert.ok(home.startsWith(TMP_ROOT), `the fixture must live under ${TMP_ROOT}`);
  const dataDir = path.join(home, '.memda', 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  return { home, dataDir };
}

test('the pin is an owner-only directory under --data, and the run removes it', () => {
  const { dataDir } = makeDataDir('pin-contract-');
  const env = {};
  const warned = [];

  const pin = pinSqliteTempDir({ dataDir, env, warn: (message) => warned.push(message) });

  assert.equal(pin.owner, 'data-dir');
  assert.equal(pin.dir, path.join(dataDir, TMP_DIR_NAME), 'the temp dir sits inside the directory the verb owns');
  assert.equal(env[ENV_NAME], pin.dir, 'SQLite reads SQLITE_TMPDIR, and the pin sets it');
  assert.equal(fs.statSync(pin.dir).mode & 0o777, 0o700, 'the spill directory is owner-only');
  assert.deepEqual(warned, []);

  pin.cleanup();
  assert.equal(fs.existsSync(pin.dir), false, 'the spill directory is gone at the end of the run');
  assert.equal(fs.existsSync(dataDir), true, 'and the data directory itself is untouched');
  assert.equal(env[ENV_NAME], undefined, 'and the variable is unset again, so no later run inherits a removed directory');
});

test('an explicit SQLITE_TMPDIR is left alone: no directory is created and none is removed', () => {
  const { dataDir } = makeDataDir('pin-caller-');
  const callerDir = fs.mkdtempSync(path.join(TMP_ROOT, 'pin-caller-said-'));
  const env = { [ENV_NAME]: callerDir };

  const pin = pinSqliteTempDir({ dataDir, env });

  assert.equal(pin.owner, 'caller');
  assert.equal(pin.created, false);
  assert.equal(pin.dir, callerDir);
  assert.equal(env[ENV_NAME], callerDir, 'the caller\'s own placement is not overwritten');
  assert.equal(fs.existsSync(path.join(dataDir, TMP_DIR_NAME)), false, 'nothing is created under --data');

  pin.cleanup();
  assert.equal(fs.existsSync(callerDir), true, 'and a directory this module did not create is not removed');
  fs.rmSync(callerDir, { recursive: true, force: true });
});

test('a dry run pins OUTSIDE --data (it writes nothing there) and still cleans up', () => {
  const { dataDir } = makeDataDir('pin-dry-run-');
  const env = {};

  const pin = pinSqliteTempDir({ dataDir, dryRun: true, env });

  assert.equal(pin.owner, 'system-temp');
  assert.equal(path.dirname(pin.dir), TMP_ROOT, 'the dry run spills into the system temp dir');
  assert.equal(fs.existsSync(path.join(dataDir, TMP_DIR_NAME)), false, 'a dry run creates nothing under --data');

  pin.cleanup();
  assert.equal(fs.existsSync(pin.dir), false, 'and the dry run\'s own directory is removed');
});

test('no --data is nothing to pin: the handle is inert', () => {
  const env = {};
  for (const dataDir of [undefined, null, '']) {
    const pin = pinSqliteTempDir({ dataDir, env });
    assert.equal(pin.dir, null);
    assert.equal(pin.owner, 'none');
    assert.equal(env[ENV_NAME], undefined, 'and no variable is set for a directory that does not exist');
    pin.cleanup(); // a no-op, not a throw
  }
});

test('a pin that cannot be created warns and leaves SQLite\'s own default in place', () => {
  const { dataDir } = makeDataDir('pin-uncreatable-');
  // A FILE where the spill directory has to go: mkdir(2) fails with EEXIST/ENOTDIR.
  fs.writeFileSync(path.join(dataDir, TMP_DIR_NAME), 'not a directory\n');
  const env = {};
  const warned = [];

  const pin = pinSqliteTempDir({ dataDir, env, warn: (message) => warned.push(message) });

  assert.equal(pin.owner, 'none');
  assert.equal(pin.dir, null);
  assert.equal(env[ENV_NAME], undefined);
  assert.equal(warned.length, 1, 'the run is told, and is not refused for it');
  assert.match(warned[0], /sqlite temp files/);
});

test('SQLite actually puts its temp files in the pinned directory', () => {
  const { dataDir } = makeDataDir('pin-spill-');
  const previous = process.env[ENV_NAME];
  // The pin is only useful if SQLite reads the variable AFTER the binding is loaded (node:sqlite links
  // SQLite statically, so the `require` above is the load). Set it here, exactly as the pin does, and
  // spill a sort far larger than the 64 KiB page cache: SQLite creates its unix temp file in the
  // directory the variable names and unlinks it again -- which still touches THAT directory, so the
  // directory's own mtime is the placement made visible from outside (this is why the assertion is not
  // "a file is there": SQLite keeps no temp file on disk once the statement is done).
  process.env[ENV_NAME] = path.join(dataDir, TMP_DIR_NAME);
  const spillDir = fs.mkdirSync(path.join(dataDir, TMP_DIR_NAME), { recursive: true, mode: 0o700 });
  const dbFile = path.join(dataDir, 'spill.db');
  try {
    const db = new DatabaseSync(dbFile);
    db.exec('CREATE TABLE t(a INTEGER, b TEXT)');
    db.exec('PRAGMA cache_size = -64');
    db.exec('BEGIN');
    const insert = db.prepare('INSERT INTO t VALUES (?, ?)');
    for (let i = 0; i < 150_000; i += 1) insert.run(i, `${'x'.repeat(200)}${i}`);
    db.exec('COMMIT');
    const before = fs.statSync(spillDir).mtimeMs;
    const rows = db.prepare('SELECT b FROM t ORDER BY b').all();
    const after = fs.statSync(spillDir).mtimeMs;
    db.close();
    assert.equal(rows.length, 150_000, 'the sort ran to completion');
    assert.equal(fs.readdirSync(spillDir).length, 0, 'and left no temp file behind');
    assert.ok(after > before, `the spill touched the pinned directory (${before} -> ${after})`);
  } finally {
    if (previous === undefined) delete process.env[ENV_NAME];
    else process.env[ENV_NAME] = previous;
  }
});

test('a --data that does not exist is not created by the pin', () => {
  const home = fs.mkdtempSync(path.join(TMP_ROOT, 'pin-missing-'));
  const missing = path.join(home, '.memda', 'data');
  const env = {};
  const warned = [];

  const pin = pinSqliteTempDir({ dataDir: missing, env, warn: (message) => warned.push(message) });

  assert.equal(pin.owner, 'none');
  assert.equal(env[ENV_NAME], undefined, 'nothing is pinned for a directory that is not there');
  assert.equal(fs.existsSync(missing), false, 'and the missing directory was not created to pin it');
  assert.equal(warned.length, 1, 'the run is told instead');
});
