'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The SQLite temp-file PIN of the MIGRATOR's own verbs (lib/migrate/sqlite-tmpdir.js + index.js
// `tmpPinForRun` + rehearse.js): a repair verb must spill its SQLite sorts and index builds INSIDE the
// directory it owns, never into the unix VFS's default (`/var/tmp`), which is outside that directory
// and -- under a write fence -- unopenable (`SQLITE_CANTOPEN`, reported against the DATABASE path).
//
// Where each verb's directory is:
//   * `migrate`/`--apply` writes `--home/<home dir>/data`, which does not exist until the transform-dbs
//     step creates it, so the pin is taken THERE -- past every refusal and every dry-run return, because
//     a refusal must not put a directory under `--home` (the quiesce refusal test pins that rule too);
//   * `--rehearse` owns its scratch dir from the first statement, so its pin goes up front (before the
//     plan stage, whose copies and scans are the first SQLite work the run does) AND the inner apply is
//     handed the same root, so its own staging copies land there as well.
//
// SAFETY: every fixture is SYNTHETIC, built under `fs.mkdtempSync(os.tmpdir())` through tests/helpers
// `tmpDir` (which asserts the root is under the system temp dir and removes it after the test). No real
// data home (~/.memda, ~/.memda, ~/.local/state/ctm-memda, ~/.cache/ctm-memda*), no service manager, no
// port and no network is touched, and the process's own SQLITE_TMPDIR/TMPDIR are saved and restored.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { CURRENT, LEGACY } = require('../lib/brand');
const childProcess = require('node:child_process');

const { tmpDir } = require('./helpers');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
// The pin directory name (sqlite-tmpdir.js TMP_DIR_NAME), spelled here so a rename is caught loudly.
const TMP_DIR_NAME = '.migrate-tmp';
// The staging directory prefixes engine.js / census.js / nested-sqlite.js `stageSource` hand to
// `os.tmpdir()` when no caller names a directory. Spelled as the `-plan-` / `-census-` / `-snapshot-`
// tail only: no brand literal in this file, and the assertion is about the run leaving a staging
// directory in the system temp dir, whichever brand the export spells the module with.
const STAGING_IN_TMPDIR = /-(plan|census|snapshot)-/;

// The committed column manifest, read exactly as the migrator reads it.
const MANIFEST = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));

const INTEGER_COLUMNS = new Set(['importance', 'access_count', 'embed_failed_count', 'occurred_at_ms', 'extraction_attempts', 'generation']);
const qi = (name) => `"${String(name).replace(/"/g, '""')}"`;

function createTable(db, table, columns, { pk = null, withoutRowid = false } = {}) {
  const defs = Object.keys(columns).map((column) => `${qi(column)} ${INTEGER_COLUMNS.has(column) ? 'INTEGER' : 'TEXT'}${column === pk ? ' PRIMARY KEY' : ''}`);
  db.exec(`CREATE TABLE ${qi(table)} (${defs.join(', ')})${withoutRowid ? ' WITHOUT ROWID' : ''}`);
}

function insertRow(db, table, row) {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${qi(table)} (${columns.map(qi).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...columns.map((c) => row[c]));
}

const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

// 'memda-coding'-shaped: the composite the brain's own partial indexes spell, derived from brand.js so
// no brand literal is pinned in this file.
const CODING_SOURCE = `${LEGACY.spellings[11]}-coding`;

// A synthetic legacy install: `<base>/alice/<legacy home>/data/` (the source) and `<base>/bob` (the new
// HOME). `rows` fills the brain's `memories` table: a WITHOUT ROWID table with a wide text column is the
// cheapest way to make a SCAN sort (census.js orders a `wr` table by its primary key, and the sorter
// holds the wide value too), which is what makes SQLite reach for a temp file at all.
function fixture(t, { rows = 6, contentBytes = 32, withoutRowid = false, extraColumn = null } = {}) {
  const base = tmpDir(t, 'migrate-tmp-pin-');
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `the fixture must live under ${os.tmpdir()}`);
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'bob');
  const sourceRoot = path.join(fromHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  fs.mkdirSync(toHome, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  // The legacy .env states both default-changed settings explicitly, so a real --apply is a
  // reading and not an assumed default (which the pinned-defaults verify rule refuses).
  write(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  createTable(core, 'worker_sessions', MANIFEST.dbs['core.db'].tables.worker_sessions, { pk: 'ctm_session_id' });
  if (extraColumn) core.exec(`ALTER TABLE worker_sessions ADD COLUMN ${qi(extraColumn)} TEXT`);
  insertRow(core, 'worker_sessions', {
    ctm_session_id: 's1',
    report_path: `${sourceRoot}/data/worker-reports/r1.md`,
    created_at: '2026-01-01T00:00:00Z',
  });
  core.close();

  const brainPath = path.join(dataDir, LEGACY.brainDbFile);
  const brain = new DatabaseSync(brainPath);
  const memoriesColumns = MANIFEST.dbs[CURRENT.brainDbFile].tables.memories;
  createTable(brain, 'memories', memoriesColumns, { pk: 'id', withoutRowid });
  const columns = Object.keys(memoriesColumns);
  const payload = 'y'.repeat(contentBytes);
  brain.exec('BEGIN');
  const insert = brain.prepare(`INSERT INTO ${qi('memories')} (${columns.map(qi).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
  for (let i = 0; i < rows; i += 1) {
    const row = {};
    for (const column of columns) row[column] = '';
    row.id = `m${i}`;
    row.source = CODING_SOURCE;
    row.source_channel = 'coding';
    row.memory_type = 'coding_journal';
    row.timestamp = '2026-01-01T00:00:00Z';
    row.content = `${payload}${i}`;
    insert.run(...columns.map((c) => row[c]));
  }
  brain.exec('COMMIT');
  // The brand-literal DDL the engine rewrites: a partial index whose predicate spells the LEGACY brand,
  // recreated (DROP + CREATE) by the engine's DDL step in the non-identity pair -- the very shape the
  // readopt fix was written for.
  brain.exec(`CREATE INDEX idx_memories_project_journal ON memories(source_channel, content)
    WHERE archived_at IS NULL AND source = '${CODING_SOURCE}' AND memory_type = 'coding_journal'`);
  brain.close();

  write(path.join(dataDir, LEGACY.brainIdentityFile), `${JSON.stringify({ instanceId: `${LEGACY.identityPrefix}box-ab12` })}\n`);
  write(path.join(dataDir, 'vapid.json'), '{ "publicKey": "PUB", "privateKey": "PRIV" }\n');
  write(path.join(dataDir, 'config.json'), `${JSON.stringify({ dataDir: `${sourceRoot}/data` })}\n`);
  // A pid no process can hold (above every pid_max), so the preflight's liveness check reads it as gone.
  write(path.join(dataDir, 'memda.pid'), '2147483646\n');
  return { base, fromHome, toHome, sourceRoot, dataDir, from: sourceRoot, home: toHome };
}

const targetRootOf = (f) => path.join(f.toHome, CURRENT.homeDirName);
const targetDataDirOf = (f) => path.join(targetRootOf(f), 'data');
const targetPinDir = (f) => path.join(targetDataDirOf(f), TMP_DIR_NAME);

// One listing of the directory this test calls its temp dir. A run may add and remove its own staging
// directories, so the assertion is about the DELTA (the names this run left behind), never about
// equality. The directory is the test's OWN (TMPDIR is pointed at a private fixture): the test runner
// runs other files' fixtures in the real system temp dir concurrently, so a listing of THAT one could
// show a sibling test's staging directory at any moment and turn this into a flake.
const listTmp = () => new Set(fs.readdirSync(fs.realpathSync(os.tmpdir())));

// A private temp dir for the duration of one test: `os.tmpdir()` (and so every default staging
// directory a run would create) resolves to it, and the variable is put back afterwards.
function withPrivateTmp(t) {
  const dir = tmpDir(t, 'migrate-pin-tmp-');
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  t.after(() => {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
  });
  return dir;
}

function delta(before, after) {
  return [...after].filter((name) => !before.has(name));
}

// Every readopt-style run below must not inherit a pin: the module's contract is that the variable is
// dropped again with its directory. These tests therefore assert the process's own environment goes back
// to what it was, not merely that the run's directory is gone.
function withCleanEnv(t) {
  const saved = { SQLITE_TMPDIR: process.env.SQLITE_TMPDIR, TMPDIR: process.env.TMPDIR };
  delete process.env.SQLITE_TMPDIR;
  delete process.env.TMPDIR;
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

const applyOptions = (f, extra = {}) => ({
  from: f.from,
  home: f.home,
  verb: 'apply',
  homedir: f.toHome,
  // The rehearsal's own run, i.e. the same apply with every system seam inert: this test is
  // about the run's SQLite temp files, not about the steps that leave the process.
  sandbox: true,
  log: () => {},
  ...extra,
});

// A real SQLite sort through the pin a run has taken, measured from a FRESH process (spawned at a
// moment the run's own step boundary hands us) and by the pinned directory's own mtime -- the one
// placement SQLite keeps no file in to look at afterwards, because it unlinks each temp file as it
// closes it.
//
// Why a child process: SQLite resolves its temp-file directory ONCE per process, at the first temp
// file, and caches it. A probe inside this process would therefore measure whatever the first spill in
// this test file happened to cache -- and would poison every later run in the file, since a run's pin
// directory is removed when the run ends (the unix VFS then reports the failure against the DATABASE
// path: `SQLITE_CANTOPEN`, "unable to open database file", which is the defect this module exists for).
// A child inherits `SQLITE_TMPDIR`, so what it measures is exactly the placement the run published.
const SPILL_SCRIPT = [
  "const { DatabaseSync } = require('node:sqlite');",
  "const db = new DatabaseSync(process.env.PIN_SPILL_DB);",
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

let spillScratchDir = null;
function spillScratch() {
  // Remade on demand: a test's own cleanup removes it, and the next test in this file starts fresh.
  if (!spillScratchDir || !fs.existsSync(spillScratchDir)) {
    spillScratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-pin-spill-'));
    assert.ok(spillScratchDir.startsWith(fs.realpathSync(os.tmpdir())), `the probe root must live under ${os.tmpdir()}`);
  }
  return spillScratchDir;
}

function provokesSpill(markerDir) {
  const before = fs.statSync(markerDir).mtimeMs;
  const file = path.join(spillScratch(), `spill-${process.pid}-${Date.now()}.db`);
  const run = childProcess.spawnSync(process.execPath, ['-e', SPILL_SCRIPT], {
    encoding: 'utf8', env: { ...process.env, PIN_SPILL_DB: file },
  });
  fs.rmSync(file, { force: true });
  assert.equal(run.status, 0, `the spill probe failed: ${run.stderr || run.stdout}`);
  return fs.statSync(markerDir).mtimeMs > before;
}

test('an apply pins SQLite temp files inside the target data dir, past every refusal, and drops the pin at the end', async (t) => {
  withCleanEnv(t);
  withPrivateTmp(t);
  const f = fixture(t);
  const pinDir = targetPinDir(f);
  const before = listTmp();
  const seen = [];
  t.after(() => { fs.rmSync(spillScratch(), { recursive: true, force: true }); });

  const crash = (name) => {
    // The step-boundary seam runs AFTER the step's own record is durable, so this samples the
    // run mid-flight -- with the transform-dbs step (the first database write) already behind it.
    if (name !== 'transform-dbs') return;
    seen.push({
      env: process.env.SQLITE_TMPDIR || null,
      exists: fs.existsSync(pinDir),
      mode: fs.existsSync(pinDir) ? fs.statSync(pinDir).mode & 0o777 : null,
      spilled: provokesSpill(pinDir),
    });
  };

  const result = await runMigrate(applyOptions(f, { crash }));
  assert.equal(result.exitCode, 0, result.refusals.join('; '));

  assert.equal(seen.length, 1, 'the run reached the transform-dbs boundary');
  assert.equal(seen[0].exists, true, 'the pin directory exists while the run owns the target');
  assert.equal(seen[0].env, pinDir, 'SQLITE_TMPDIR points at the pin, which is what SQLite consults first');
  assert.equal(seen[0].mode, 0o700, 'the spill directory is owner-only');
  assert.equal(seen[0].spilled, true, 'a spilling sort lands in the pinned directory');
  assert.equal(fs.existsSync(pinDir), false, 'the pin directory is removed with the run');
  assert.equal(process.env.SQLITE_TMPDIR, undefined, 'and the variable is unset again, so nothing inherits a removed directory');
  assert.deepEqual(delta(before, listTmp()).filter((name) => STAGING_IN_TMPDIR.test(name)), [], 'the run left no staging directory in the system temp dir');
  assert.equal(fs.existsSync(path.join(targetDataDirOf(f), CURRENT.brainDbFile)), true, 'the migrated brain is where it always was');
});

test('a refusal path pins nothing: no pin directory, no variable, nothing under --home', async (t) => {
  withCleanEnv(t);
  withPrivateTmp(t);
  // An unclassified column refuses at the plan stage, i.e. before the run has any directory of its own.
  const f = fixture(t, { extraColumn: 'mystery' });
  const before = listTmp();
  const result = await runMigrate(applyOptions(f));

  assert.equal(result.exitCode, 1, result.refusals.join('; '));
  assert.equal(result.partial, false, 'nothing was written');
  assert.equal(fs.existsSync(targetRootOf(f)), false, 'nothing under --home, not even the target root');
  assert.equal(process.env.SQLITE_TMPDIR, undefined, 'and no pin was taken for a run that refused');
  assert.deepEqual(delta(before, listTmp()).filter((name) => STAGING_IN_TMPDIR.test(name)), [], 'and nothing was staged in the system temp dir either');
});

test('a dry run writes nothing under --home and pins nothing there', async (t) => {
  withCleanEnv(t);
  withPrivateTmp(t);
  const f = fixture(t);
  const result = await runMigrate({ ...applyOptions(f), verb: null, dryRun: true });

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.deepEqual(fs.readdirSync(f.toHome), [], 'nothing was created under --home');
  assert.equal(fs.existsSync(targetPinDir(f)), false, 'a dry run creates no spill directory under the target');
  assert.equal(process.env.SQLITE_TMPDIR, undefined, 'and pins nothing');
});

test('--rehearse pins inside its own scratch dir, before the plan stage that reads the copy', async (t) => {
  withCleanEnv(t);
  withPrivateTmp(t);
  const f = fixture(t);
  const scratch = tmpDir(t, 'migrate-pin-scratch-');
  const pinDir = path.join(scratch, TMP_DIR_NAME);
  const before = listTmp();
  const seen = [];
  t.after(() => { fs.rmSync(spillScratch(), { recursive: true, force: true }); });

  // The rehearsal hands this straight to the inner apply (rehearse.js -> ctx.apply), so the samples are
  // that apply's own step boundaries. `preflight` is the first: the pin is already there, taken before
  // the plan stage opened anything, and the inner apply never re-pins (SQLITE_TMPDIR is already set).
  const crash = (name) => {
    if (!fs.existsSync(pinDir)) return;
    // The spill probe runs once (it is a child process): the placement it measures is the same at every
    // boundary, and the later boundaries only have to agree that the pin has not moved.
    seen.push({ name, env: process.env.SQLITE_TMPDIR || null, spilled: name === 'preflight' ? provokesSpill(pinDir) : null });
  };

  const result = await runMigrate({
    from: f.from, home: path.join(scratch, 'home'), verb: 'rehearse', scratch,
    homedir: f.toHome, platform: process.platform, port: 1, crash, log: () => {},
  });

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.ok(seen.length >= 2, `the inner apply reported its boundaries (${seen.map((s) => s.name).join(',')})`);
  assert.equal(seen[0].name, 'preflight', 'the pin is taken before the plan stage, not after it');
  assert.equal(seen[0].env, pinDir, 'the rehearsal pins SQLITE_TMPDIR inside its own scratch dir');
  assert.ok(seen.every((s) => s.env === pinDir), 'the inner apply never moves the pin');
  assert.equal(seen[0].spilled, true, 'a spilling sort lands in the pinned directory');
  assert.equal(fs.existsSync(pinDir), false, 'the pin directory goes with the run');
  assert.equal(process.env.SQLITE_TMPDIR, undefined, 'and the variable is unset again');
  assert.deepEqual(delta(before, listTmp()).filter((name) => STAGING_IN_TMPDIR.test(name)), [], 'the rehearsal staged nothing in the system temp dir');
  assert.equal(fs.existsSync(scratch), false, 'a clean rehearsal removes its whole scratch tree, pin and all');
});
