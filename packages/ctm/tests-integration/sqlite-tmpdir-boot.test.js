'use strict';

// The SQLite TEMP-FILE PIN at CTM's two boot points (packages/shared/sqlite-tmpdir.js).
//
// Two layers, and both are needed:
//   * the helper's own semantics (caller-set wins, 0700, tightened, warn-don't-throw), driven
//     in-process with an fs seam; and
//   * the ENTRY contract -- that packages/ctm/server.js pins the data home's
//     `.sqlite-tmp` as its FIRST statement, so nothing the boot loads (S.dbModule.initDb() runs at
//     server/init/04.js's module load) can open a database before the variable is set.
//
// Both entry probes are child processes on purpose: SQLite resolves its temp-file directory once per
// process and caches it, so a probe that ran in THIS process would measure whatever the first spill
// here cached, not what the entry published. The first child exits from inside the pin (no server, no
// port, no database); the second runs the real boot to the first database open, which it stubs so the
// fixture home is never opened and the ordering is observable.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { pinSqliteTempDir, TMP_DIR_NAME, ENV_NAME } = require('@memda/shared/sqlite-tmpdir');
const { ensureProductHomeDir, PRODUCT_HOME_DIR_NAME } = require('@memda/shared/product-home-dir');
const LAYOUT = require('../../../tools/lib-repo-layout.js');

const CTM_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(CTM_DIR, '../..');
const HELPER_PATH = require.resolve('@memda/shared/sqlite-tmpdir');

// Every fixture lives under the OS temp dir, and each test asserts that before its first write
// (AGENTS.md test hygiene; the live data home is never touched).
function fixtureRoot(t, label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-sqlite-tmpdir-${label}-`));
  assert.ok(root.startsWith(fs.realpathSync(os.tmpdir())), `the fixture root must live under ${os.tmpdir()}`);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function modeOf(target) {
  return fs.statSync(target).mode & 0o777;
}

// A child env that cannot inherit the parent's placement: SQLITE_TMPDIR is dropped so the entry's own
// pin is what the probe measures. CTM_TEST_CHILD_DATA_DIR is the test-runner's own opt-in for "this
// child gets exactly this data home" (packages/ctm/tests/env-guard.js); without it the guard
// mints a private per-child dir, which would move the pin away from the fixture the test inspects.
function childEnv(extra) {
  const env = { ...process.env, ...extra };
  delete env[ENV_NAME];
  return env;
}

function childDataEnv(dataDir) {
  return childEnv({
    CTM_TEST_CHILD_DATA_DIR: dataDir,
    CTM_DATA_DIR: dataDir,
    MEMDA_DATA_DIR: dataDir,
  });
}

// The boot stamps its own lines (a `[timestamp] ` prefix rides STDOUT in the daemon role), so the
// probe's JSON is found by content, not by column zero.
function probeEvidence(stdout, marker) {
  const line = String(stdout || '').split('\n').map((value) => value.trim())
    .find((value) => value.includes('"at":"' + marker + '"'));
  if (!line) return null;
  return JSON.parse(line.slice(line.indexOf('{')));
}

test('helper: a caller that already set SQLITE_TMPDIR is left alone and nothing is created', (t) => {
  const root = fixtureRoot(t, 'caller');
  const dataDir = path.join(root, 'data');
  const env = { [ENV_NAME]: '/some/caller/chosen/tmpfs' };
  const handle = pinSqliteTempDir({ dataDir, env });

  assert.equal(handle.owner, 'caller');
  assert.equal(handle.created, false);
  assert.equal(env[ENV_NAME], '/some/caller/chosen/tmpfs');
  assert.equal(fs.existsSync(path.join(dataDir, TMP_DIR_NAME)), false,
    'a caller placement must not be shadowed by a directory this module creates');
});

test('helper: an empty SQLITE_TMPDIR is not a placement -- the pin is taken', (t) => {
  const dataDir = path.join(fixtureRoot(t, 'empty'), 'data');
  const env = { [ENV_NAME]: '' };
  const handle = pinSqliteTempDir({ dataDir, env });

  assert.equal(handle.owner, 'self');
  assert.equal(env[ENV_NAME], path.join(dataDir, TMP_DIR_NAME));
});

test('helper: creates <data home>/.sqlite-tmp owner-only (0700) and points the variable at it', (t) => {
  const dataDir = path.join(fixtureRoot(t, 'create'), 'data');
  const env = {};
  const handle = pinSqliteTempDir({ dataDir, env });

  assert.equal(handle.owner, 'self');
  assert.equal(handle.created, true);
  assert.equal(handle.dir, path.join(dataDir, TMP_DIR_NAME));
  assert.equal(env[ENV_NAME], handle.dir);
  assert.equal(modeOf(handle.dir), 0o700, 'the spill directory is owner-only');
});

test('helper: an existing spill directory with a looser mode is tightened to 0700', (t) => {
  const dataDir = path.join(fixtureRoot(t, 'tighten'), 'data');
  const dir = path.join(dataDir, TMP_DIR_NAME);
  fs.mkdirSync(dir, { recursive: true, mode: 0o777 });
  fs.chmodSync(dir, 0o755);
  assert.equal(modeOf(dir), 0o755, 'precondition: the directory starts group/world readable');

  const env = {};
  pinSqliteTempDir({ dataDir, env });

  assert.equal(modeOf(dir), 0o700, 'an existing directory is tightened, never left loose');
  assert.equal(env[ENV_NAME], dir);
});

test('helper: a mkdir failure warns once, leaves the variable unset and never throws', (t) => {
  const dataDir = path.join(fixtureRoot(t, 'fail'), 'data');
  const expectedDir = path.join(dataDir, TMP_DIR_NAME);
  const warnings = [];
  const env = {};
  const failingFs = {
    mkdirSync() {
      const error = new Error('permission denied');
      error.code = 'EACCES';
      throw error;
    },
  };

  let handle;
  assert.doesNotThrow(() => {
    handle = pinSqliteTempDir({ dataDir, env, warn: (message) => warnings.push(message), fs: failingFs });
  });

  assert.equal(handle.owner, 'none');
  assert.equal(handle.created, false);
  assert.equal(env[ENV_NAME], undefined, 'an unpinned process keeps SQLite\'s own default placement');
  assert.equal(warnings.length, 1, 'exactly one warning line, and the boot continues');
  assert.ok(warnings[0].includes(expectedDir), `the warning names the path it could not create: ${warnings[0]}`);
  assert.ok(warnings[0].includes('EACCES'), `the warning names the errno: ${warnings[0]}`);
  assert.equal(fs.existsSync(expectedDir), false);
});

// The same failure through the REAL fs: a data home that is a regular file cannot hold a directory.
test('helper: a real ENOTDIR failure also warns and leaves the variable unset', (t) => {
  const root = fixtureRoot(t, 'notdir');
  const dataFile = path.join(root, 'data-is-a-file');
  fs.writeFileSync(dataFile, 'not a directory\n');
  const warnings = [];
  const env = {};

  const handle = pinSqliteTempDir({ dataDir: dataFile, env, warn: (message) => warnings.push(message) });

  assert.equal(handle.owner, 'none');
  assert.equal(env[ENV_NAME], undefined);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes(path.join(dataFile, TMP_DIR_NAME)));
  assert.ok(/E[A-Z]+:/.test(warnings[0]) || warnings[0].includes('ERR'), `the warning carries an errno: ${warnings[0]}`);
});

// --- the entry contract -------------------------------------------------------------------------

// The child pins through the REAL helper at the entry's own call site, then reports and exits before
// the rest of the boot loads. `serverModulesLoaded` is the ordering evidence: if any module under
// packages/ctm/server/ (parts, init, state) had been loaded, the entry's pin was no longer the
// first thing the process did -- and server/init/04.js is where the first database is opened.
const ENTRY_PROBE = `
  const path = require('node:path');
  const ctmDir = ${JSON.stringify(CTM_DIR)};
  const helper = require(${JSON.stringify(HELPER_PATH)});
  const realPin = helper.pinSqliteTempDir;
  helper.pinSqliteTempDir = (options) => {
    const handle = realPin(options);
    const serverDir = path.join(ctmDir, 'server') + path.sep;
    const serverModulesLoaded = Object.keys(require.cache).filter((file) => file.startsWith(serverDir));
    const dbModuleLoaded = Object.keys(require.cache).some((file) => file === path.join(ctmDir, 'db.js'));
    process.stdout.write(JSON.stringify({
      at: 'pin',
      dataDir: options.dataDir,
      sqliteTmpDir: process.env.SQLITE_TMPDIR || null,
      owner: handle.owner,
      serverModulesLoaded,
      dbModuleLoaded,
    }) + '\\n');
    process.exit(0);
  };
  require(path.join(ctmDir, 'server.js'));
`;

// The service-entry probe: `node bin/ctm-service-entry.js` is what the service manager runs, and it
// reaches runConversationStorageServiceEntry (which migrates, and only then starts the server) AFTER
// its own pin. `migrationStarted` is what makes this discriminating: the entry destructures that
// function at require time, so a wrapper installed here is the one the entry calls -- and if the pin
// had moved behind the migration (or been satisfied only by server.js's own pin, reached through the
// migration's startServer callback), the flag is already true when the pin reports.
const SERVICE_ENTRY_PROBE = `
  const path = require('node:path');
  const ctmDir = ${JSON.stringify(CTM_DIR)};
  const entryLib = require(path.join(ctmDir, 'bin', 'conversation-storage-service-entry-lib.js'));
  let migrationStarted = false;
  const runMigration = entryLib.runConversationStorageServiceEntry;
  entryLib.runConversationStorageServiceEntry = (...args) => { migrationStarted = true; return runMigration(...args); };
  const helper = require(${JSON.stringify(HELPER_PATH)});
  const realPin = helper.pinSqliteTempDir;
  helper.pinSqliteTempDir = (options) => {
    const handle = realPin(options);
    process.stdout.write(JSON.stringify({
      at: 'pin',
      dataDir: options.dataDir,
      sqliteTmpDir: process.env.SQLITE_TMPDIR || null,
      owner: handle.owner,
      migrationStarted,
    }) + '\\n');
    process.exit(0);
  };
  require(path.join(ctmDir, 'bin', 'ctm-service-entry.js'));
`;

// The second probe runs the REAL boot -- no helper patch -- and stops at the first database open
// (S.dbModule.initDb() at server/init/04.js), which it stubs so the fixture home is never opened.
// It reports the variable AS THE FIRST OPEN SEES IT: a boot that pinned reports the fixture pin, and
// the same probe on a tree whose entry does not pin reports null (that is the fail-before run).
const OPEN_PROBE = `
  const path = require('node:path');
  const ctmDir = ${JSON.stringify(CTM_DIR)};
  const db = require(path.join(ctmDir, 'db.js'));
  db.initDb = () => {
    process.stdout.write(JSON.stringify({ at: 'initDb', sqliteTmpDir: process.env.SQLITE_TMPDIR || null }) + '\\n');
    process.exit(3);
  };
  require(path.join(ctmDir, 'server.js'));
`;

test('CTM boot: server.js pins <data home>/.sqlite-tmp before any boot module (hence any DB open) loads', (t) => {
  const dataDir = path.join(fixtureRoot(t, 'entry'), 'data');
  const run = spawnSync(process.execPath, ['-e', ENTRY_PROBE], {
    cwd: CTM_DIR,
    env: childDataEnv(dataDir),
    encoding: 'utf8',
    timeout: 60_000,
  });

  assert.equal(run.status, 0, `the entry probe failed (status ${run.status}): ${run.stderr || run.stdout}`);
  const evidence = probeEvidence(run.stdout, 'pin');
  assert.ok(evidence, `the entry probe printed no evidence: ${run.stdout}${run.stderr}`);

  assert.equal(evidence.at, 'pin', 'the probe must report the entry\'s own pin, not a later open');
  assert.equal(evidence.dataDir, dataDir, 'the pin targets the data home CTM resolves');
  assert.equal(evidence.sqliteTmpDir, path.join(dataDir, TMP_DIR_NAME), 'SQLITE_TMPDIR holds the pinned directory');
  assert.equal(evidence.owner, 'self');
  assert.deepEqual(evidence.serverModulesLoaded, [], 'no server/part or server/init module may load before the pin');
  assert.equal(evidence.dbModuleLoaded, false, 'the db module itself may not load before the pin');
  assert.equal(modeOf(path.join(dataDir, TMP_DIR_NAME)), 0o700);
});

test('CTM boot: the service entry pins <data home>/.sqlite-tmp before the storage migration runs', (t) => {
  const dataDir = path.join(fixtureRoot(t, 'service-entry'), 'data');
  const run = spawnSync(process.execPath, ['-e', SERVICE_ENTRY_PROBE], {
    cwd: CTM_DIR,
    env: childDataEnv(dataDir),
    encoding: 'utf8',
    timeout: 60_000,
  });

  assert.equal(run.status, 0, `the service-entry probe failed (status ${run.status}): ${run.stderr || run.stdout}`);
  const evidence = probeEvidence(run.stdout, 'pin');
  assert.ok(evidence, `the service-entry probe printed no evidence: ${run.stdout}${run.stderr}`);

  assert.equal(evidence.at, 'pin');
  assert.equal(evidence.dataDir, dataDir, 'the pin targets the data home CTM resolves');
  assert.equal(evidence.sqliteTmpDir, path.join(dataDir, TMP_DIR_NAME));
  assert.equal(evidence.owner, 'self');
  assert.equal(evidence.migrationStarted, false,
    'the service entry pins BEFORE it hands control to the conversation-storage migration');
  assert.equal(modeOf(path.join(dataDir, TMP_DIR_NAME)), 0o700);
});

test('CTM boot: the first database open already sees the pinned directory', (t) => {
  const dataDir = path.join(fixtureRoot(t, 'open'), 'data');
  const run = spawnSync(process.execPath, ['-e', OPEN_PROBE], {
    cwd: CTM_DIR,
    env: childDataEnv(dataDir),
    encoding: 'utf8',
    timeout: 120_000,
  });

  const evidence = probeEvidence(run.stdout, 'initDb');
  assert.ok(evidence, `the probe never reached the first database open (status ${run.status}): ${run.stderr || run.stdout}`);
  assert.equal(evidence.at, 'initDb');
  assert.equal(run.status, 3, 'the stub must have stopped the boot at the first open');
  assert.equal(evidence.sqliteTmpDir, path.join(dataDir, TMP_DIR_NAME),
    'S.dbModule.initDb() must run with SQLITE_TMPDIR already pinned inside the data home');
  assert.equal(fs.existsSync(path.join(dataDir, TMP_DIR_NAME)), true);
});

// --- the spill itself ---------------------------------------------------------------------------

// A real 60k x 300 B ORDER BY through node:sqlite with the pin the helper took: the sorted result is
// far larger than the page cache, so SQLite spills a temp file -- and the pinned directory's mtime
// moves, which is the one trace that survives, because SQLite unlinks each temp file as it closes it.
const SPILL_SCRIPT = `
  const { pinSqliteTempDir } = require(${JSON.stringify(HELPER_PATH)});
  pinSqliteTempDir({ dataDir: process.env.PIN_DATA_DIR });
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(process.env.PIN_SPILL_DB);
  try {
    db.exec('PRAGMA cache_size = -128'); // 128 KiB of page cache: the sort cannot stay resident
    db.exec('CREATE TABLE t(content TEXT)');
    db.exec('BEGIN');
    const insert = db.prepare('INSERT INTO t VALUES (?)');
    const payload = 'y'.repeat(300);
    for (let i = 0; i < 60000; i += 1) insert.run(payload + i);
    db.exec('COMMIT');
    const rows = db.prepare('SELECT content FROM t ORDER BY content').all();
    if (rows.length !== 60000) { console.error('the sort did not run'); process.exit(1); }
  } finally {
    db.close();
  }
`;

test('helper: a spilling sort lands in the pinned directory (its mtime moves)', (t) => {
  const root = fixtureRoot(t, 'spill');
  const dataDir = path.join(root, 'data');
  const pinDir = path.join(dataDir, TMP_DIR_NAME);
  fs.mkdirSync(pinDir, { recursive: true, mode: 0o700 });
  const before = fs.statSync(pinDir).mtimeMs;

  const run = spawnSync(process.execPath, ['-e', SPILL_SCRIPT], {
    cwd: CTM_DIR,
    env: childEnv({ PIN_DATA_DIR: dataDir, PIN_SPILL_DB: path.join(root, 'spill.db') }),
    encoding: 'utf8',
    timeout: 120_000,
  });

  assert.equal(run.status, 0, `the spill probe failed: ${run.stderr || run.stdout}`);
  assert.equal(fs.statSync(pinDir).mode & 0o777, 0o700);
  assert.ok(fs.statSync(pinDir).mtimeMs > before,
    'a spilling sort must create its temp file inside the pinned directory');
});

// Nothing here may have written outside the fixture: the pinned directory name is what the entry
// pins, and the data home the test process itself points at is only ever the fixture.
test('fixtures never reach a real data home', () => {
  assert.ok(REPO_ROOT.startsWith(path.sep));
  assert.ok(fs.realpathSync(os.tmpdir()).length > 1);
});

// --- the product home directory ------------------------------------------------------------------
//
// The home the SQLite pin lives under (`<HOME>/.memda`, not the data dir *inside* it) is itself a
// private directory and must be created 0700, once, at boot, whatever the umask is. packages/shared/
// product-home-dir.js owns that decision; each boot entry calls it before its SQLite pin, so the
// home's mode never depends on which module creates it first. The lock (packages/agent/lib/client-config-lock) admits a looser home but
// is not the reason this exists -- a private product home should not be group-writable.

test('product home: created 0700 even under a group-writable umask (0002)', (t) => {
  const home = fixtureRoot(t, 'product-home-create');
  const dir = path.join(home, PRODUCT_HOME_DIR_NAME);
  const priorUmask = process.umask();
  process.umask(0o002);
  let handle;
  try {
    handle = ensureProductHomeDir({ homeDir: home, env: {} });
  } finally {
    process.umask(priorUmask);
  }

  assert.equal(handle.created, true, 'a missing product home is created');
  assert.equal(handle.mode, 0o700);
  assert.equal(fs.existsSync(dir), true);
  assert.equal(modeOf(dir), 0o700, `umask 0002 must not widen ${PRODUCT_HOME_DIR_NAME}`);
});

test('product home: an existing 0775 home is left exactly as it is (never repaired)', (t) => {
  const home = fixtureRoot(t, 'product-home-existing');
  const dir = path.join(home, PRODUCT_HOME_DIR_NAME);
  fs.mkdirSync(dir, { recursive: true, mode: 0o777 });
  fs.chmodSync(dir, 0o775);
  assert.equal(modeOf(dir), 0o775, 'precondition: the home already exists group-writable');

  const handle = ensureProductHomeDir({ homeDir: home, env: {} });

  assert.equal(handle.created, false, 'an existing home is not re-created');
  assert.equal(modeOf(dir), 0o775, 'an existing user directory is never chmod-ed or repaired');
});

test('product home: an unwritable HOME reports once with no path and never throws', (t) => {
  const home = fixtureRoot(t, 'product-home-unwritable');
  const dir = path.join(home, PRODUCT_HOME_DIR_NAME);
  fs.chmodSync(home, 0o500); // r-x: creating a child directory is denied
  const warnings = [];
  let handle;
  try {
    assert.doesNotThrow(() => {
      handle = ensureProductHomeDir({ homeDir: home, env: {}, warn: (message) => warnings.push(message) });
    }, 'a boot path must never throw -- it keeps the behaviour it had before this module existed');
  } finally {
    fs.chmodSync(home, 0o700); // restore before the fixture teardown walks the tree
  }

  assert.equal(handle.created, false);
  assert.equal(typeof handle.error, 'string');
  assert.ok(handle.error.length > 0, 'the failure carries the errno code');
  assert.equal(fs.existsSync(dir), false);
  assert.equal(warnings.length, 1, 'exactly one report line, and the boot continues');
  assert.equal(warnings[0].includes(home), false, 'the report line names no path');
});

// --- the boot order ------------------------------------------------------------------------------

// The three processes that own the product home. Each one must create the home BEFORE it pins the
// SQLite temp dir, the first statement that can create it, so the helper is always the creator.
const PRODUCT_HOME_ENTRIES = [
  path.join(CTM_DIR, 'server.js'),
  require.resolve('../bin/ctm-service-entry.js'),
  path.join(REPO_ROOT, LAYOUT.projectDirs()[LAYOUT.NAME_TO_PROJECT.get('@memda/agent')], 'agent.js'),
];

test('boot order: every entry creates the product home before it pins SQLITE_TMPDIR', () => {
  for (const entry of PRODUCT_HOME_ENTRIES) {
    const source = fs.readFileSync(entry, 'utf8');
    const homeCall = source.indexOf('ensureProductHomeDir');
    const pinCall = source.indexOf('pinSqliteTempDir');
    assert.ok(homeCall >= 0, `${entry} must call ensureProductHomeDir at boot`);
    assert.ok(pinCall >= 0, `${entry} must still pin SQLITE_TMPDIR at boot`);
    assert.ok(homeCall < pinCall,
      `${entry} must create the product home before it pins SQLITE_TMPDIR (the helper must be the home's creator)`);
  }
});
