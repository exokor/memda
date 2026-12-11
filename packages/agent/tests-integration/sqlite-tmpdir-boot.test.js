'use strict';

// The SQLite TEMP-FILE PIN at Memda's boot point (packages/shared/sqlite-tmpdir.js).
//
// agent.js resolves the data home by loading brain.js, then pins `<data home>/.sqlite-tmp` at module
// scope -- before `main()` is invoked at the end of the module, so before brain.initDb() opens the
// brain DB and before any child the daemon spawns inherits the variable. The child probe below proves
// that ordering: the entry's pin and brain.initDb() both report, and whichever ran first is the one
// the probe prints. A tree whose entry does not pin reports `at:"initDb"` with SQLITE_TMPDIR unset.
//
// A child process is required, not a preference: SQLite resolves its temp-file directory once per
// process and caches it, so an in-process probe would measure whatever the first spill here cached.
// The probe exits from inside the pin, so no daemon starts, no port is bound and the fixture brain is
// never opened.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { pinSqliteTempDir, TMP_DIR_NAME, ENV_NAME } = require('@memda/shared/sqlite-tmpdir');
const { buildOwnerEnv } = require('../lib/brain-owner-env');
const { createBrainOwnerWorkerClient } = require('../lib/brain-owner-worker-client');
// The writer client's entry is the split loader: it runs the emitted init file that fills the shared
// state object the part reads, so it is required BEFORE the part whose `buildWorkerEnv` is exercised
// below (requiring the part alone leaves `S.OWNER_ENV_KEYS` undefined).
require('../lib/action-memory-writer-client');
const { buildWorkerEnv } = require('../lib/action-memory-writer-client/parts/01-finite-int');

const MEMDA_DIR = path.resolve(__dirname, '..');
const HELPER_PATH = require.resolve('@memda/shared/sqlite-tmpdir');

// Every fixture lives under the OS temp dir, asserted before the first write (AGENTS.md test hygiene).
function fixtureRoot(t, label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `memda-sqlite-tmpdir-${label}-`));
  assert.ok(root.startsWith(fs.realpathSync(os.tmpdir())), `the fixture root must live under ${os.tmpdir()}`);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// The daemon's early boot writes a deps report and a live-data breadcrumb unless it is told not to;
// both are pointed at the fixture here so a probe run never touches the real home. MEMDA_DEPS_DOCTOR=0
// is the flag boot-preflight.js itself reads to skip the doctor entirely.
function childEnv(root) {
  const env = {
    ...process.env,
    MEMDA_DATA_DIR: path.join(root, 'data'),
    MEMDA_SESSIONS_DIR: path.join(root, 'sessions'),
    MEMDA_LIVE_DATA_DIR: path.join(root, 'live-data'),
    MEMDA_DEPS_DOCTOR: '0',
    MEMDA_STORAGE_MIGRATION_BYPASS: '1',
    MEMDA_LOG_TIMESTAMPS: '0',
  };
  delete env[ENV_NAME];
  return env;
}

// The boot stamps its own lines (the daemon role installs a timestamp prefix), so the probe's JSON is
// found by content, not by column zero.
function probeEvidence(stdout) {
  const line = String(stdout || '').split('\n').map((value) => value.trim())
    .find((value) => value.includes('"at":"'));
  if (!line) return null;
  return JSON.parse(line.slice(line.indexOf('{')));
}

const ENTRY_PROBE = `
  const path = require('node:path');
  const memdaDir = ${JSON.stringify(MEMDA_DIR)};
  // The first open the boot reaches (brain.initDb(), inside main()). Reporting from here is what makes
  // the ordering observable: if the pin had not already run, this line is the one the probe prints.
  const brain = require(path.join(memdaDir, 'brain.js'));
  brain.initDb = () => {
    process.stdout.write(JSON.stringify({ at: 'initDb', sqliteTmpDir: process.env.SQLITE_TMPDIR || null }) + '\\n');
    process.exit(3);
  };
  const helper = require(${JSON.stringify(HELPER_PATH)});
  const realPin = helper.pinSqliteTempDir;
  helper.pinSqliteTempDir = (options) => {
    const handle = realPin(options);
    process.stdout.write(JSON.stringify({
      at: 'pin',
      dataDir: options.dataDir,
      sqliteTmpDir: process.env.SQLITE_TMPDIR || null,
      owner: handle.owner,
    }) + '\\n');
    process.exit(0);
  };
  require(path.join(memdaDir, 'agent.js'));
`;

test('Memda helper: creates <data home>/.sqlite-tmp owner-only and points the variable at it', (t) => {
  const dataDir = path.join(fixtureRoot(t, 'unit'), 'data');
  const env = {};
  const handle = pinSqliteTempDir({ dataDir, env });

  assert.equal(handle.owner, 'self');
  assert.equal(handle.created, true);
  assert.equal(env[ENV_NAME], path.join(dataDir, TMP_DIR_NAME));
  assert.equal(fs.statSync(handle.dir).mode & 0o777, 0o700);
});

test('Memda boot: agent.js pins <data home>/.sqlite-tmp before the first database open', (t) => {
  const root = fixtureRoot(t, 'entry');
  const dataDir = path.join(root, 'data');
  const run = spawnSync(process.execPath, ['-e', ENTRY_PROBE], {
    cwd: MEMDA_DIR,
    env: childEnv(root),
    encoding: 'utf8',
    timeout: 120_000,
  });

  assert.equal(run.status, 0, `the entry probe failed (status ${run.status}): ${run.stderr || run.stdout}`);
  const evidence = probeEvidence(run.stdout);
  assert.ok(evidence, `the entry probe printed no evidence: ${run.stdout}${run.stderr}`);

  assert.equal(evidence.at, 'pin', 'agent.js must pin before main() runs -- not at the first database open');
  assert.equal(evidence.dataDir, dataDir, 'the pin targets the data home Memda resolves');
  assert.equal(evidence.sqliteTmpDir, path.join(dataDir, TMP_DIR_NAME), 'SQLITE_TMPDIR holds the pinned directory');
  assert.equal(evidence.owner, 'self');
  assert.equal(fs.statSync(path.join(dataDir, TMP_DIR_NAME)).mode & 0o777, 0o700);
  assert.equal(run.stdout.includes('[memda] Starting MEMDA agent daemon'), false,
    'the probe must stop before main() starts the daemon');
});

// ---------------------------------------------------------------------------------------------
// The db-OWNER WORKER's own pin (lib/brain-owner-env.js `buildOwnerEnv`).
//
// agent.js pins $SQLITE_TMPDIR at boot, but the owner is FORKED with an env REBUILT from an allowlist.
// The rebuild must carry $SQLITE_TMPDIR through: if it drops it, the forked owner falls back to $TMPDIR
// -- and under a write fence (Landlock, or a host whose /var/tmp is missing or read-only) dies with
// SQLITE_CANTOPEN "unable to open database file", reported against the DATABASE path, on its first
// spilling statement. The read-pool child spreads `...process.env` and is unaffected; the owner is the
// one that rebuilds.
//
// A child process is required here too, for the same reason as above: SQLite resolves its temp-file
// directory once per process and caches it. The fixture env is built by the SAME function the client
// calls before it forks (`buildOwnerEnv`), and the probe is the real `node:sqlite` sorter.
// ---------------------------------------------------------------------------------------------

// A stand-in for workers/brain-owner-worker.js: it opens no database, it reports the env the client
// actually forked it with, then answers the client's close handshake. Driving the REAL client (and so
// its own `_spawnOwnerProcess`) is the point -- the report comes from inside the forked process.
const OWNER_PROBE = `
  const fs = require('node:fs');
  fs.writeFileSync(process.env.MEMDA_BRAIN_OWNER_DB_PATH + '.probe.json', JSON.stringify({
    sqliteTmpDir: process.env.SQLITE_TMPDIR || null,
    role: process.env.MEMDA_PROCESS_ROLE || null,
    dataDir: process.env.MEMDA_DATA_DIR || null,
  }));
  process.on('message', (msg) => {
    if (msg && msg.type === 'close') { try { process.send({ type: 'closed' }); } catch { /* expected: the channel can already be gone; exit() below is the bound */ } process.exit(0); }
  });
  process.send({ type: 'ready', status: {} });
`;

// A real SQLite sort (insert 60k wide rows, then ORDER BY the wide column) through the env the owner
// is forked with. The pin DIRECTORY's own mtime is the marker: SQLite unlinks each temp file as it
// closes it, so the placement leaves no file to look at afterwards (the same technique as
// packages/installer/tests/migrate-tmp-pin-verbs.test.js). Mirrors that file's SPILL_SCRIPT.
const OWNER_SPILL = [
  "const { DatabaseSync } = require('node:sqlite');",
  "const db = new DatabaseSync(process.env.OWNER_SPILL_DB);",
  "db.exec('CREATE TABLE t(content TEXT)');",
  "db.exec('BEGIN');",
  "const insert = db.prepare('INSERT INTO t VALUES (?)');",
  "const payload = 'y'.repeat(300);",
  "for (let i = 0; i < 60000; i += 1) insert.run(payload + i);",
  "db.exec('COMMIT');",
  "const rows = db.prepare('SELECT content FROM t ORDER BY content').all();",
  "db.close();",
  "if (rows.length !== 60000) { console.error('the sort did not run'); process.exit(1); }",
].join('');

// The fixture the owner is forked against, plus a $TMPDIR the process cannot write (mode 0500: the
// unix VFS `stat()`s it as a directory and then skips it on `access(dir, R|W|X)`).
function ownerFixture(t, label) {
  const root = fixtureRoot(t, label);
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  return { root, dataDir, dbPath: path.join(dataDir, 'memda-brain.db') };
}

function ownerSourceEnv(root, tmpdir) {
  const env = { ...process.env, HOME: root, TMPDIR: tmpdir, TMP: '', TEMP: '' };
  delete env[ENV_NAME];
  return env;
}

function runSpill(ownerEnv, dbPath) {
  return spawnSync(process.execPath, ['-e', OWNER_SPILL], {
    env: { ...ownerEnv, OWNER_SPILL_DB: dbPath },
    encoding: 'utf8',
    timeout: 120_000,
  });
}

test('owner env: the pin travels into the forked owner, and a caller value wins', async (t) => {
  const { root, dataDir, dbPath } = ownerFixture(t, 'owner-env');
  const bare = { HOME: root, PATH: process.env.PATH || '' };

  // The frame itself: with no caller value the env states the data home's own pin, and creates it.
  const pinned = buildOwnerEnv(dbPath, true, bare);
  assert.equal(pinned[ENV_NAME], path.join(dataDir, TMP_DIR_NAME), 'the owner env states the pin');
  assert.equal(fs.statSync(pinned[ENV_NAME]).mode & 0o777, 0o700, 'the pin directory is owner-only');

  // A caller that placed its own temp dir keeps it, untouched.
  const callerDir = path.join(root, 'caller-tmp');
  assert.equal(
    buildOwnerEnv(dbPath, true, { ...bare, [ENV_NAME]: callerDir })[ENV_NAME],
    callerDir,
    'an explicitly placed $SQLITE_TMPDIR passes through the allowlist unchanged',
  );

  // …and the process the client actually forks sees exactly that env.
  const probePath = path.join(root, 'owner-probe.js');
  fs.writeFileSync(probePath, OWNER_PROBE);
  const client = createBrainOwnerWorkerClient({ dbPath, workerPath: probePath, transport: 'process', initDb: true });
  try {
    await client.start();
    const seen = JSON.parse(fs.readFileSync(`${dbPath}.probe.json`, 'utf8'));
    assert.equal(seen.role, 'brain-owner-worker');
    assert.equal(seen.dataDir, dataDir);
    assert.equal(seen.sqliteTmpDir, path.join(dataDir, TMP_DIR_NAME),
      'the forked owner is pinned inside the data home -- never $TMPDIR');
  } finally {
    await client.close();
  }
});

test('owner env: a spilling statement in the owner env lands in the pin, not in an unwritable $TMPDIR', (t) => {
  const { root, dataDir, dbPath } = ownerFixture(t, 'owner-spill');
  const lockedTmp = path.join(root, 'locked-tmp');
  fs.mkdirSync(lockedTmp, { recursive: true });
  fs.chmodSync(lockedTmp, 0o500);
  // Restored unconditionally (after the spawn AND at teardown) so the fixture can always be removed.
  t.after(() => { try { fs.chmodSync(lockedTmp, 0o700); } catch { /* expected: an already-restored fixture directory must not fail teardown */ } });

  const ownerEnv = buildOwnerEnv(dbPath, true, ownerSourceEnv(root, lockedTmp));
  const pinDir = path.join(dataDir, TMP_DIR_NAME);
  // Captured only if it exists: on a tree with no pin the directory is absent, and the interesting
  // failure is the probe's own exit status (SQLITE_CANTOPEN on a host where the VFS fallbacks are
  // unwritable too), not a stat() throw here.
  const before = fs.existsSync(pinDir) ? fs.statSync(pinDir).mtimeMs : 0;
  let run;
  try {
    run = runSpill(ownerEnv, dbPath);
  } finally {
    fs.chmodSync(lockedTmp, 0o700);
  }

  assert.equal(run.status, 0, `the spill probe failed (status ${run.status}): ${run.stderr || run.stdout}`);
  assert.ok(fs.existsSync(pinDir), `the owner's pin directory must exist: ${pinDir}`);
  assert.ok(fs.statSync(pinDir).mtimeMs > before,
    `the owner's spill must land in ${pinDir}; with the pin dropped it goes to the unix VFS fallback instead`);
  assert.equal(fs.readdirSync(lockedTmp).length, 0, 'nothing may be spilled into the unwritable $TMPDIR');
});

test('owner env (control): the same probe with the pin removed spills outside the data home', (t) => {
  const { root, dbPath } = ownerFixture(t, 'owner-spill-control');
  const writableTmp = path.join(root, 'writable-tmp');
  fs.mkdirSync(writableTmp, { recursive: true });

  const ownerEnv = buildOwnerEnv(dbPath, true, ownerSourceEnv(root, writableTmp));
  // Remove exactly what this fix installs: this is the pre-fix owner env, verbatim.
  delete ownerEnv[ENV_NAME];
  assert.equal(ownerEnv[ENV_NAME], undefined, 'the control env states no pin at all');

  const before = fs.statSync(writableTmp).mtimeMs;
  const run = runSpill(ownerEnv, dbPath);
  assert.equal(run.status, 0, `the control probe failed (status ${run.status}): ${run.stderr || run.stdout}`);
  assert.ok(fs.statSync(writableTmp).mtimeMs > before,
    'the control must prove the probe really spills into $TMPDIR when the pin is absent (otherwise the test above is vacuous)');
});

// ---------------------------------------------------------------------------------------------
// The ACTION-MEMORY WRITER child's own pin (lib/action-memory-writer-client `buildWorkerEnv`).
//
// The writer is forked by the client (`S.fork(..., { env: buildWorkerEnv(...) })`) with an env REBUILT
// from its own allowlist (`S.OWNER_ENV_KEYS`) -- the same constraint as the owner above. The rebuild
// must carry $SQLITE_TMPDIR through: if it drops it, the forked writer falls back to $TMPDIR and, under
// a write fence, dies with SQLITE_CANTOPEN "unable to open database file" against the DATABASE path on
// its first spilling statement (its store, coding/action-memory-store.js, is the better-sqlite3 opener).
//
// Frame level only, no fork: this is exactly the env object the client hands to S.fork, built through
// the client's own builder. The writer resolves its database as
// `<data home>/action-memory/action-memory.db` (coding/action-memory-store.js
// `defaultActionMemoryDbPath`), so the pin's data dir is the action-memory directory.
// ---------------------------------------------------------------------------------------------

function writerFixture(t, label) {
  const root = fixtureRoot(t, label);
  const dataDir = path.join(root, 'data', 'action-memory');
  fs.mkdirSync(dataDir, { recursive: true });
  return { root, dataDir, dbPath: path.join(dataDir, 'action-memory.db') };
}

test('action-memory writer env: the pin travels into the forked writer, and a caller value wins', (t) => {
  const { root, dataDir, dbPath } = writerFixture(t, 'writer-env');
  const bare = { HOME: root, PATH: process.env.PATH || '' };
  const workerOptions = { dbPath, artifactsDir: path.join(dataDir, 'artifacts'), maxWorkerQueue: 8 };

  // The frame itself: with no caller value the env states the writer's own data home pin, and creates it.
  const pinned = buildWorkerEnv(workerOptions, bare);
  assert.equal(pinned[ENV_NAME], path.join(dataDir, TMP_DIR_NAME), 'the writer env states the pin');
  assert.equal(fs.statSync(pinned[ENV_NAME]).mode & 0o777, 0o700, 'the pin directory is owner-only');
  assert.equal(pinned.MEMDA_ACTION_MEMORY_WRITER_DB_PATH, dbPath,
    'the pin is derived from the database the writer opens');

  // A caller that placed its own temp dir keeps it, untouched.
  const callerDir = path.join(root, 'caller-tmp');
  assert.equal(
    buildWorkerEnv(workerOptions, { ...bare, [ENV_NAME]: callerDir })[ENV_NAME],
    callerDir,
    'an explicitly placed $SQLITE_TMPDIR passes through the writer allowlist unchanged',
  );
});
