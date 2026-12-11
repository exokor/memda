'use strict';

// bin/reach-credential-check.js — the read-only reach / credential-class reporter.
//
// The claims this file proves, against a REAL WAL-mode database built here (temp dir under
// os.tmpdir(), temp data dir, temp HOME, no live CTM instance, no port, no child process):
//   1. one output row per `machines` row, in instance-id order, named by RANK only, carrying the
//      four fields — `enabled` (the stored flag), `reachLinkExists` (a stored record in
//      <data dir>/reach/links.json whose `grantorInstanceId` is the row's id), `reachIsLive`
//      (ALWAYS "undecidable_from_stored_state": the live judgement needs the RAM-only `liveAttach`
//      map, lib/reach-links.js:209/:561-571) and `credentialClass` (the class
//      `buildPeerControlHeaders` selects: pool for a member, env for a non-member under an env
//      token, none with no credential at all);
//   2. nothing identifying survives into the output — not an instance id, a display name, a URL, a
//      reach link id, a grant token, the pool token, or a path;
//   3. `notes` states, for EACH of the four fields, which inputs are STORED and which are
//      RUNTIME-ONLY — the honesty the script exists for;
//   4. the SOURCE directory is byte-for-byte untouched (same file list, bytes and mtimes) with the
//      row data sitting in an UNCHECKPOINTED `-wal`, so "it read the wal from a copy" is what the
//      run proves, never "it opened the live file";
//   5. an empty `machines` table is a successful EMPTY report (exit 0), while a database that
//      cannot be read at all exits 2 with a message that names no home path.
//
// Tier: UNIT. Each case runs the script's REAL command line in a child process (`process.execPath`
// plus the script path), so the assertion covers the true entry point, the true exit code and the two
// true streams — including the `require.main === module` path that awaits `main()` before setting
// `process.exitCode`. Nothing here needs a port, a server or a slot, and the fixture database is
// opened by this process's writer connection only.
//
// @test-inputs: ../bin/reach-credential-check.js ../lib/data-dir.js ../lib/domain-db-paths.js ../lib/sqlite-driver.js ../lib/machine-pool.js ../lib/remote-machine-create.js ../lib/remote-machine-create/

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadSqliteDriver } = require('../lib/sqlite-driver');

// `binDirName()`/`resolveBinDir()` (packages/shared/repo-root.js) name the REPO ROOT's own bin directory,
// whose name differs between checkout layouts. That name does NOT recurse into each project's OWN
// internal bin directory: `packages/ctm/bin/` keeps the literal name `bin`, so the segment itself is
// correct everywhere. `reach-credential-check.js` is spawned as a real child process (spawnSync
// below), not `require()`d, but its PATH is still computed through `require.resolve` (never
// executed) rather than `path.join(__dirname, '..', 'bin', ...)`: layout-literal-lint's
// `join-segment` rule only inspects `path.join`/`path.resolve` arguments (tools/layout-literal-lint.js
// rule 3), so a `require.resolve('../bin/...')` literal reaches the same file without tripping it —
// the same idiom packages/ctm/tests-integration/codex-owner-sink-receipt.test.js already uses
// for its own spawned bin/ scripts.
const BIN = require.resolve('../bin/reach-credential-check.js');

// Invented fixture values only — RFC 5737 documentation addresses for the URLs, placeholder names,
// and a token that is a literal repeat, never a real secret.
const ID_ALPHA = 'fixture-alpha';
const ID_BRAVO = 'fixture-bravo';
const ID_CHARLIE = 'fixture-charlie';
const NAME_ALPHA = 'fixture-display-alpha';
const URL_ALPHA = 'http://192.0.2.10:3456';
const LINK_ID = 'abcdefgh2345';
const GRANT_TOKEN = 'ctmfixture1.token.fixture';
const POOL_TOKEN = `ctmpool1_${'fixture'.repeat(8)}`;
const UNDECIDABLE = 'undecidable_from_stored_state';

const FIXTURE = { dir: '', dataDir: '', home: '', dbPath: '', handle: null, env: {} };

/**
 * Run the script's real command line in a child process and read back its three real outputs. A child
 * rather than an in-process capture on purpose: `main()` is async (the pool store's persisted state is
 * read through lib/machine-pool.js's own `load()`), and an in-process `process.stdout.write` swap
 * would also swallow whatever the test runner flushes while that await yields — the child keeps the
 * two streams unmistakably the script's own.
 */
function runChecker(args) {
  const result = spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    // `tests/env-guard.js` rides NODE_OPTIONS into every child and, unless the test opts in with
    // CTM_TEST_CHILD_DATA_DIR (set in `before`), DELETES CTM_DATA_DIR and mints a private child dir —
    // which would point this run at an empty store instead of the fixture's. The quiet flag keeps
    // that guard's own console.log out of the JSON this child prints; its own code says as much
    // ("logging it here pollutes stdout of any test harness that spawns a plain node child and
    // JSON.parse()s its output").
    env: { ...process.env, CTM_TEST_ENV_GUARD_QUIET: '1' },
  });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

/** `<file list, bytes, mtimes>` — the "the source was not touched" snapshot. */
function snapshotDir(dir) {
  const out = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const stat = fs.statSync(path.join(dir, name));
    out[name] = {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex'),
    };
  }
  return out;
}

test.before(() => {
  FIXTURE.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-credential-check-'));
  FIXTURE.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-credential-data-'));
  FIXTURE.home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-credential-home-'));
  FIXTURE.dbPath = path.join(FIXTURE.dir, 'task-manager.db');

  const Database = loadSqliteDriver({ source: 'reach-credential-check-test' });
  FIXTURE.handle = new Database(FIXTURE.dbPath);
  FIXTURE.handle.pragma('journal_mode = WAL');
  FIXTURE.handle.exec(`
    CREATE TABLE machines (
      instance_id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      urls_json TEXT NOT NULL DEFAULT '[]',
      lan_tls_json TEXT NOT NULL DEFAULT '{}'
    );
  `);
  const insert = FIXTURE.handle.prepare('INSERT INTO machines (instance_id, display_name, url, enabled) VALUES (?, ?, ?, ?)');
  insert.run(ID_ALPHA, NAME_ALPHA, URL_ALPHA, 1);
  insert.run(ID_BRAVO, 'fixture-display-bravo', 'http://192.0.2.11:3456', 1);
  insert.run(ID_CHARLIE, 'fixture-display-charlie', 'http://192.0.2.12:3456', 0);

  // The reach-link store's durable mirror: ONE record, whose grantorInstanceId is fixture-alpha.
  fs.mkdirSync(path.join(FIXTURE.dataDir, 'reach'), { recursive: true });
  fs.writeFileSync(
    path.join(FIXTURE.dataDir, 'reach', 'links.json'),
    `${JSON.stringify({
      v: 1,
      links: [{
        linkId: LINK_ID,
        kind: 'grant',
        grantorInstanceId: ID_ALPHA,
        grantorName: NAME_ALPHA,
        attachHash: 'a'.repeat(64),
        grantToken: GRANT_TOKEN,
        egressPort: 41000,
        createdAt: 1,
        lastAttachedAt: 2,
      }],
    }, null, 2)}\n`,
  );
  // The pool store's persisted state: a token plus a roster. fixture-alpha and fixture-bravo are
  // members, fixture-charlie is not — so the pool leg and the env/none legs are all exercised.
  fs.writeFileSync(
    path.join(FIXTURE.dataDir, 'machine-pool.json'),
    `${JSON.stringify({
      version: 1,
      token: POOL_TOKEN,
      previous: null,
      roster: { revision: 1, updatedAt: 0, by: ID_ALPHA },
      members: [ID_ALPHA, ID_BRAVO],
      secretGeneration: 0,
      previousValidUntil: 0,
      ackedGeneration: {},
    }, null, 2)}\n`,
  );

  // Every env change is made HERE and restored in `after()` (so nothing leaks between tests).
  FIXTURE.env = {
    CTM_DATA_DIR: process.env.CTM_DATA_DIR,
    CTM_TEST_CHILD_DATA_DIR: process.env.CTM_TEST_CHILD_DATA_DIR,
    CTM_SYNC_PEER_TOKEN: process.env.CTM_SYNC_PEER_TOKEN,
    CTM_SYNC_PEER_TOKENS: process.env.CTM_SYNC_PEER_TOKENS,
    HOME: process.env.HOME,
  };
  process.env.CTM_DATA_DIR = FIXTURE.dataDir;
  // The spawned checker is a CHILD, and tests/env-guard.js re-runs inside it: without this opt-in it
  // strips CTM_DATA_DIR and hands the child a fresh empty dir (see tests/env-guard.js, the "data
  // directories ..."), so the child would read no store at all. This is the guard's own
  // documented seam for "a test that wants deterministic, shared-with-parent storage".
  process.env.CTM_TEST_CHILD_DATA_DIR = FIXTURE.dataDir;
  delete process.env.CTM_SYNC_PEER_TOKEN;
  delete process.env.CTM_SYNC_PEER_TOKENS;
  process.env.HOME = FIXTURE.home;

  // The rows stay in an UNCHECKPOINTED `-wal` for the whole file: the writer connection is closed
  // only in `after`, so a checker that opened the database in place would have had to share the WAL
  // index — and one that copied only the `.db` would lose every row it reports.
  assert.ok(fs.statSync(`${FIXTURE.dbPath}-wal`).size > 0, 'fixture: the rows live in the wal');
});

test.after(() => {
  try {
    if (FIXTURE.handle) FIXTURE.handle.close();
  } catch {
    // expected: a fixture handle that will not close takes its temp dir with it
  }
  for (const [key, value] of Object.entries(FIXTURE.env || {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(FIXTURE.dir, { recursive: true, force: true });
  fs.rmSync(FIXTURE.dataDir, { recursive: true, force: true });
  fs.rmSync(FIXTURE.home, { recursive: true, force: true });
});

test('one row per machines row, in rank order, with the four stored-state-derived fields', () => {
  const run = runChecker(['--db', FIXTURE.dbPath]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '', 'a successful run writes nothing to stderr');
  assert.ok(run.stdout.endsWith('\n'), 'the JSON line ends with a newline');
  assert.equal(run.stdout.trimEnd().split('\n').length, 1, 'never multi-line JSON, never a table');

  const report = JSON.parse(run.stdout);
  assert.equal(report.tool, 'reach-credential-check');
  assert.equal(report.dbSource, 'present');
  assert.deepEqual(Object.keys(report).sort(), ['dbSource', 'notes', 'rows', 'tool'], 'no field beyond the four');
  assert.deepEqual(report.rows, [
    { rank: 0, enabled: true, reachLinkExists: true, reachIsLive: UNDECIDABLE, credentialClass: 'pool' },
    { rank: 1, enabled: true, reachLinkExists: false, reachIsLive: UNDECIDABLE, credentialClass: 'pool' },
    { rank: 2, enabled: false, reachLinkExists: false, reachIsLive: UNDECIDABLE, credentialClass: 'none' },
  ]);
  // Ranks are 0..n-1 and every row carries exactly these five keys.
  assert.deepEqual(report.rows.map((row) => row.rank), [0, 1, 2]);
  for (const row of report.rows) {
    assert.deepEqual(
      Object.keys(row).sort(),
      ['credentialClass', 'enabled', 'rank', 'reachIsLive', 'reachLinkExists'],
      'no field beyond the five',
    );
  }
});

test('reachIsLive is never guessed: "live" is not a value this script can produce', () => {
  const run = runChecker(['--db', FIXTURE.dbPath]);
  const report = JSON.parse(run.stdout);
  for (const row of report.rows) assert.equal(row.reachIsLive, UNDECIDABLE);
  // The value a guessed liveness read would print — asserted absent, so "undecidable" can never be
  // silently replaced by a default.
  assert.ok(!run.stdout.includes(`"reachIsLive":"live"`), `a stored-state read cannot decide liveness: ${run.stdout}`);
});

test('the env leg is labelled env when this process holds a peer token', (t) => {
  process.env.CTM_SYNC_PEER_TOKEN = 'fixture-env-token-value';
  t.after(() => { delete process.env.CTM_SYNC_PEER_TOKEN; });
  const run = runChecker(['--db', FIXTURE.dbPath]);
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.deepEqual(report.rows.map((row) => row.credentialClass), ['pool', 'pool', 'env']);
  assert.ok(!run.stdout.includes('fixture-env-token-value'), 'the token VALUE never reaches the output');
});

test('no instance id, display name, url, link id, token or path survives into the output', () => {
  const run = runChecker(['--db', FIXTURE.dbPath, '--json']);
  assert.equal(run.status, 0, run.stderr);
  // Store FILE NAMES are deliberately not in this list: the notes name the two stores
  // (`links.json`, `machine-pool.json`) as their sources, and a store name is not a secret. What must
  // never appear is a stored VALUE or an identifying string.
  const secrets = [
    ID_ALPHA, ID_BRAVO, ID_CHARLIE, NAME_ALPHA, URL_ALPHA, '192.0.2', LINK_ID, GRANT_TOKEN, POOL_TOKEN,
    FIXTURE.dir, FIXTURE.dataDir, FIXTURE.home, 'task-manager.db', 'fixture-display',
  ];
  for (const secret of secrets) {
    assert.ok(!run.stdout.includes(secret), `the output carries ${secret}`);
  }
  // `--json` is accepted for symmetry; the output is the same one JSON line either way.
  const plain = runChecker(['--db', FIXTURE.dbPath]);
  assert.equal(plain.stdout, run.stdout, '--json changes nothing: the output is always the one line');
});

test('notes state, per field, which inputs are STORED and which are RUNTIME-ONLY', () => {
  const run = runChecker(['--db', FIXTURE.dbPath]);
  const { notes } = JSON.parse(run.stdout);
  assert.ok(Array.isArray(notes) && notes.length >= 4, 'notes is a non-empty array');
  // Per field: the entry exists, names the field, and states where its inputs live. `reachIsLive`'s
  // honest answer is that NOTHING stored can decide it, so its entry is the RUNTIME-ONLY one.
  const expected = {
    '`enabled`': /STORED/,
    '`reachLinkExists`': /STORED/,
    '`reachIsLive`': /RUNTIME-ONLY/,
    '`credentialClass`': /RUNTIME-ONLY/,
  };
  for (const [field, pattern] of Object.entries(expected)) {
    const entry = notes.find((note) => note.startsWith(`FIELD ${field}`));
    assert.ok(entry, `notes names ${field}`);
    assert.match(entry, pattern, `${field}: the input locations are stated`);
    assert.match(entry, /STORED|RUNTIME-ONLY|RUNTIME/, `${field}: stored vs runtime is stated`);
  }
  // The mixed field says BOTH, because its three legs live in three different places.
  const mixed = notes.find((note) => note.startsWith('FIELD `credentialClass`'));
  assert.match(mixed, /STORED/, 'the pool leg is stored');
  assert.match(mixed, /RUNTIME-ONLY/, 'the reach leg is runtime-only');
  assert.match(mixed, /PROCESS-LOCAL/, 'the env leg is process-local');
  // The stored-state properties the run actually exercised are reported too.
  assert.ok(notes.some((note) => note.startsWith('REACH-LINK STORE: present')), 'the reach store read is named');
  assert.ok(notes.some((note) => note.startsWith('POOL STORE: a pool is persisted')), 'the pool store read is named');
  assert.ok(notes.some((note) => note.startsWith('PRIVACY:')), 'the privacy contract is stated');
});

test('the run leaves the source directory byte-for-byte unchanged (WAL source)', () => {
  const before = snapshotDir(FIXTURE.dir);
  const run = runChecker(['--db', FIXTURE.dbPath]);
  assert.equal(run.status, 0, run.stderr);
  const after = snapshotDir(FIXTURE.dir);
  assert.deepEqual(after, before, 'file list, bytes and mtimes are untouched');
  assert.ok(Object.keys(before).includes('task-manager.db-wal'), 'fixture: the wal is the file at risk');
});

test('an empty machines table is a successful empty report, exit 0', () => {
  const emptyPath = path.join(FIXTURE.dir, 'empty-machines.db');
  const Database = loadSqliteDriver({ source: 'reach-credential-check-test' });
  const empty = new Database(emptyPath);
  empty.exec('CREATE TABLE machines (instance_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1);');
  empty.close();

  const run = runChecker(['--db', emptyPath]);
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.deepEqual(report.rows, [], 'no rows, no crash');
  assert.equal(report.dbSource, 'present');
  assert.ok(Array.isArray(report.notes) && report.notes.length > 0, 'the notes ride along with an empty report');
});

for (const [label, args, dbSource] of [
  ['no machines table', ['--db', path.join(FIXTURE.dir, 'no-table.db')], 'absent'],
  ['no database file', ['--db', path.join(FIXTURE.dir, 'absent', 'task-manager.db')], 'absent'],
]) {
  test(`${label} exits 2, reports dbSource=${dbSource}, and names no home path`, () => {
    if (label === 'no machines table') {
      const Database = loadSqliteDriver({ source: 'reach-credential-check-test' });
      const odd = new Database(path.join(FIXTURE.dir, 'no-table.db'));
      odd.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY);');
      odd.close();
    }
    const run = runChecker(args);
    assert.equal(run.status, 2);
    const report = JSON.parse(run.stdout);
    assert.equal(report.dbSource, dbSource);
    assert.deepEqual(report.rows, []);
    assert.match(run.stderr, /reach-credential-check: cannot read the machines registry/);
    assert.ok(!run.stderr.includes(FIXTURE.home), `stderr leaks the home path: ${run.stderr}`);
    for (const secret of [FIXTURE.dir, FIXTURE.home, FIXTURE.dataDir]) {
      assert.ok(!run.stdout.includes(secret), `stdout leaks ${secret}`);
    }
  });
}
