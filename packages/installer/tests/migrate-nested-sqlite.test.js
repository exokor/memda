'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// SQLite is never `copyFileSync`'d.
//
//   A live-written nested DB in a copy-class dir arrives as a CONSISTENT snapshot
//          (`PRAGMA integrity_check` = ok) with no `-wal`, and a row count between the counts before
//          and after the copy. The writer is a CHILD PROCESS, bounded by a deadline and killed in
//          `after()`; the fixture is under os.tmpdir() (asserted before the first write).
//   A plugin-declared `db` gets brand/path rewriting and verify, through the column manifest
//          the plugin's own `memda.migrate.home` entry names.
//
// The run is data-only (no verb): no service, integration or exec is ever reached. Fixtures are
// synthetic and neutral — no real host, home or session name appears here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { readManifest, verifyFiles } = require('../lib/migrate/files-manifest');
const { CURRENT, LEGACY } = require('../lib/brand');

const HOME = LEGACY.homeDirName; // the source home dir; in tools the brand pair is the identity
const NESTED_REL = `live-data/notes.db`;

// The writer CHILD: it opens the fixture database in WAL mode, creates the table, says `ready`, and
// then inserts a row every couple of milliseconds until it is killed. It touches ONLY the fixture db
// it is handed (MIGRATE_FIXTURE_DB); nothing under a real data home is ever opened.
const WRITER = `
'use strict';
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.MIGRATE_FIXTURE_DB);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA busy_timeout = 5000');
db.exec('CREATE TABLE IF NOT EXISTS turns (id INTEGER PRIMARY KEY, note TEXT)');
db.prepare('INSERT INTO turns (note) VALUES (?)').run('turn-0');
process.stdout.write('ready\\n');
let n = 0;
const timer = setInterval(() => {
  try {
    db.prepare('INSERT INTO turns (note) VALUES (?)').run('turn-' + (++n));
  } catch (error) {
    process.stderr.write(String((error && error.message) || error) + '\\n');
  }
}, 2);
const stop = () => { clearInterval(timer); try { db.close(); } catch { /* expected: closing */ } process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
`;

function write(file, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
  return file;
}

// One fake legacy install: <base>/alice/<.memda> (the source home) and <base>/bob (the new HOME).
function fixture(t, prefix = 'migrate-nested-') {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  const fromHome = path.join(base, 'alice');
  const srcRoot = path.join(fromHome, HOME);
  const toHome = path.join(base, 'bob');
  fs.mkdirSync(path.join(srcRoot, 'data'), { recursive: true });
  fs.mkdirSync(toHome, { recursive: true });
  write(path.join(srcRoot, 'data', '.env'), 'CTM_TELEMETRY=0\n');
  return { base, fromHome, toHome, srcRoot, targetRoot: path.join(toHome, CURRENT.homeDirName) };
}

function startWriter(t, dbPath) {
  const child = spawn(process.execPath, ['-e', WRITER], {
    env: { ...process.env, MIGRATE_FIXTURE_DB: dbPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
  });
  const ready = new Promise((resolve, reject) => {
    // The child is bounded: if it never says `ready` the test fails rather than hanging.
    const deadline = setTimeout(() => reject(new Error('the fixture writer never became ready')), 30_000);
    deadline.unref();
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
      if (out.includes('ready')) { clearTimeout(deadline); resolve(); }
    });
    child.on('exit', (code) => { clearTimeout(deadline); reject(new Error(`the fixture writer exited early (${code})`)); });
  });
  return { child, ready };
}

// Poll a predicate until it holds, with a deadline: the live-writer test must never hang on a child
// process that stopped producing rows.
async function waitFor(predicate, { deadlineMs = 15_000, stepMs = 20 } = {}) {
  const until = Date.now() + deadlineMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() > until) return false;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

// A read-only connection with a busy timeout: the writer is running, so a plain read can land on a
// commit and has to wait rather than fail.
function readCount(dbPath, table) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return Number(db.prepare(`SELECT count(*) AS n FROM "${table}"`).get().n);
  } finally {
    db.close();
  }
}

// ── A live-written nested DB arrives as a consistent snapshot with no journal ─────────────

test('a nested WAL database written while the copy runs arrives consistent, with no -wal/-shm', async (t) => {
  const f = fixture(t);
  const nested = path.join(f.srcRoot, NESTED_REL);
  fs.mkdirSync(path.dirname(nested), { recursive: true });
  const writer = startWriter(t, nested);
  await writer.ready;
  // The writer inserts every couple of milliseconds; give it a moment so the copy starts over a
  // database that already has committed rows (and an un-checkpointed -wal beside it).
  await waitFor(() => readCount(nested, 'turns') >= 3);
  const before = readCount(nested, 'turns');
  const result = await runMigrate({ from: f.srcRoot, home: f.toHome, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  const after = readCount(nested, 'turns');

  const target = path.join(f.targetRoot, NESTED_REL);
  assert.equal(fs.existsSync(target), true, 'the nested database is carried to the target');
  // No journal sidecar rides along -- the snapshot is ONE consistent file.
  assert.equal(fs.existsSync(`${target}-wal`), false, 'no -wal beside the target snapshot');
  assert.equal(fs.existsSync(`${target}-shm`), false, 'no -shm beside the target snapshot');

  // The snapshot is a valid database, and its own integrity check passes.
  const db = new DatabaseSync(target, { readOnly: true });
  let integrity;
  let snapshotRows;
  try {
    integrity = db.prepare('PRAGMA integrity_check').all();
    snapshotRows = Number(db.prepare('SELECT count(*) AS n FROM turns').get().n);
  } finally {
    db.close();
  }
  assert.deepEqual(integrity.map((row) => row.integrity_check), ['ok'], 'integrity_check is ok');

  // The row count sits between the two readings of the LIVE source: the writer kept inserting, so the
  // snapshot is a point in time rather than a torn or truncated read.
  assert.ok(before > 0, `the fixture writer produced rows before the copy (${before})`);
  assert.ok(after >= before, `the live source kept moving (before ${before}, after ${after})`);
  assert.ok(snapshotRows >= before && snapshotRows <= after,
    `snapshot rows ${snapshotRows} must sit between ${before} and ${after}`);

  // The manifest records the snapshot's own bytes plus the source as read.
  const manifest = JSON.parse(fs.readFileSync(path.join(f.targetRoot, 'migrate', 'files-manifest.json'), 'utf8'));
  const entry = manifest.entries.find((item) => item.rel === NESTED_REL);
  assert.ok(entry, `the manifest names ${NESTED_REL}: ${manifest.entries.map((e) => e.rel).join(', ')}`);
  assert.equal(entry.action, 'snapshot');
  assert.equal(entry.snapshot, true);
  assert.equal(entry.bytes, fs.statSync(target).size);
  assert.match(entry.sourceSha256, /^[0-9a-f]{64}$/, 'the source main file as read is recorded');
  assert.ok(entry.sourceBytes > 0);
  assert.deepEqual(Object.keys(entry.tables), ['turns']);
  assert.equal(entry.tables.turns, snapshotRows, 'the row counts recorded are the snapshot\'s');

  // An UNDECLARED nested database is reported, not rewritten: its brand/home-path cells counted.
  const reported = result.nestedDbs.find((item) => item.rel === NESTED_REL);
  assert.ok(reported, `the run reports the nested database: ${JSON.stringify(result.nestedDbs)}`);
  assert.equal(typeof reported.brandCells, 'number');
  assert.equal(typeof reported.pathCells, 'number');
  assert.equal(result.files.applied.snapshotted, 1, 'the file step counts the snapshot');

  // verify-files (the run's own step) passed over the whole manifest, snapshot entry included.
  assert.equal(result.filesVerify.ok, true, JSON.stringify(result.filesVerify));
});

test('verify-files checks a snapshot entry against the TARGET, never against the moving source', async (t) => {
  const f = fixture(t, 'migrate-nested-verify-');
  const nested = path.join(f.srcRoot, NESTED_REL);
  fs.mkdirSync(path.dirname(nested), { recursive: true });
  const db = new DatabaseSync(nested);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec("CREATE TABLE turns (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO turns (note) VALUES ('a'), ('b'), ('c');");
  db.close();

  const result = await runMigrate({ from: f.srcRoot, home: f.toHome, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  const target = path.join(f.targetRoot, NESTED_REL);
  const manifest = readManifest(f.targetRoot);
  assert.deepEqual(verifyFiles({ targetRoot: f.targetRoot, manifest }), { ok: true, checked: manifest.entries.length, mismatches: [], sourceChangedSinceTransform: 0 });
  assert.equal(manifest.entries.filter((entry) => entry.snapshot === true).length, 1, 'one snapshot entry');

  // A row that went missing from the target is caught by the recorded count, not by a source hash.
  const damaged = new DatabaseSync(target);
  damaged.exec("DELETE FROM turns WHERE note = 'b';");
  damaged.close();
  const outcome = verifyFiles({ targetRoot: f.targetRoot, manifest: readManifest(f.targetRoot) });
  assert.equal(outcome.ok, false);
  assert.match(outcome.mismatches.join('; '), /turns has 2 row\(s\), the manifest recorded 3/);

  // Truncating the file is caught as a database that is no longer readable at all.
  fs.writeFileSync(target, Buffer.alloc(4096, 0x41));
  const broken = verifyFiles({ targetRoot: f.targetRoot, manifest: readManifest(f.targetRoot) });
  assert.equal(broken.ok, false);
  assert.match(broken.mismatches.join('; '), /not a database/);
});

// ── A plugin-declared database goes through the engine with the plugin's own manifest ─────

function installVoicePlugin(srcRoot, { action = 'db', classes = 'columns.json' } = {}) {
  const dir = path.join(srcRoot, 'plugins', 'node_modules', 'demo-plugin');
  write(path.join(dir, 'columns.json'), `${JSON.stringify({
    schema: 1,
    dbs: { 'notes.db': { tables: { turns: { id: 'plain', note: 'tag', cwd: 'path' } } } },
  }, null, 2)}\n`);
  write(path.join(dir, 'package.json'), `${JSON.stringify({
    name: 'demo-plugin',
    version: '1.0.0',
    memda: { apiVersion: 1, id: 'demo', migrate: { home: { 'notes.db': { action, classes, reason: 'the plugin owns this database' } } } },
  }, null, 2)}\n`);
  write(path.join(srcRoot, 'plugins', 'memda-plugins.json'), `${JSON.stringify({ schema: 1, plugins: [{ name: 'demo-plugin', spec: 'demo-plugin' }] }, null, 2)}\n`);
}

test('a plugin-declared db is migrated through the plugin manifest and verified', async (t) => {
  const f = fixture(t, 'migrate-nested-plugin-');
  installVoicePlugin(f.srcRoot);
  const sourceCell = `${f.fromHome}/${HOME}/data/notes.db`;
  const db = new DatabaseSync(path.join(f.srcRoot, 'notes.db'));
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY, note TEXT, cwd TEXT);');
  db.prepare('INSERT INTO turns (note, cwd) VALUES (?, ?)').run('memda-coding', sourceCell);
  db.close();

  const result = await runMigrate({ from: f.srcRoot, home: f.toHome, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  // It went through the ENGINE (result.dbs), not the file step: a database the column manifest does
  // not class would have refused column by column, so reaching exit 0 IS the manifest being used.
  const migrated = result.dbs.find((item) => item.file === 'notes.db');
  assert.ok(migrated, `the plugin database is an engine database: ${JSON.stringify(result.dbs.map((d) => d.file))}`);
  assert.equal(migrated.target, 'notes.db');
  assert.equal(migrated.verify.ok, true, JSON.stringify(migrated.verify));
  assert.equal(result.files.applied.snapshotted || 0, 0, 'a declared db is not snapshotted by the file step');

  const target = path.join(f.targetRoot, 'data', 'notes.db');
  const out = new DatabaseSync(target, { readOnly: true });
  let row;
  try {
    row = out.prepare('SELECT note, cwd FROM turns').get();
  } finally {
    out.close();
  }
  // `path`: the run's home map rewrote the cell's legacy home prefix to the target home.
  assert.equal(row.cwd, `${f.toHome}/${CURRENT.homeDirName}/data/notes.db`);
  assert.equal(row.note, 'memda-coding', 'a semantic/tag cell is byte-identical in tools');
});

test('a plugin db manifest that cannot be read is a named refusal, never a silent byte copy', async (t) => {
  const f = fixture(t, 'migrate-nested-plugin-bad-');
  installVoicePlugin(f.srcRoot, { classes: 'missing.json' });
  write(path.join(f.srcRoot, 'notes.db'), 'not a database either\n');

  const result = await runMigrate({ from: f.srcRoot, home: f.toHome, log: () => {} });
  assert.equal(result.exitCode, 1);
  assert.match(result.refusals.join('; '), /plugin demo declares a db manifest that is not readable JSON/);
});

// ── A nested database holding a 64-bit INTEGER above 2^53 is carried, not fatal ───────────
//
// This test fails on the code before the fix: `countBrandCells` reads every
// cell of an UNDECLARED nested database to COUNT the brand / legacy-home-path cells, and node:sqlite
// throws `RangeError [ERR_OUT_OF_RANGE]: Value is too large to be represented as a JavaScript number:
// 4611686024099567417` reading such an INTEGER as a JS number -- so the whole file step exited 3 on a
// database it was only counting, and wrote no stack anywhere. The snapshot is now read as bigints
// (nested-sqlite.js `useBigInts`): a bigint is never a brand/path spelling (it is SKIPPED), and the
// value is carried byte-identical -- VACUUM INTO copies it, with no `Number()` round-trip.
const BIG_INT = 4611686024099567417n; // 2^62 + 5_672_179_513 -- a value past the safe-integer range
const MIN_INT64 = -(2n ** 63n);

test('an INTEGER cell above 2^53 in a nested database is carried byte-identical, not fatal', async (t) => {
  const f = fixture(t, 'migrate-nested-bigint-');
  const nested = path.join(f.srcRoot, NESTED_REL);
  fs.mkdirSync(path.dirname(nested), { recursive: true });
  const brandCell = `${f.fromHome}/${HOME}/data/notes`;
  const db = new DatabaseSync(nested);
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY, big INTEGER, small INTEGER, note TEXT)');
  db.prepare('INSERT INTO turns (big, small, note) VALUES (?, ?, ?)').run(BIG_INT, 42, brandCell);
  db.prepare('INSERT INTO turns (big, small, note) VALUES (?, ?, ?)').run(MIN_INT64, 7, 'plain');
  db.close();

  const result = await runMigrate({ from: f.srcRoot, home: f.toHome, log: () => {} });
  assert.equal(result.exitCode, 0, `the file step must not die on a 64-bit cell: ${result.refusals.join('; ')}`);

  const target = path.join(f.targetRoot, NESTED_REL);
  assert.equal(fs.existsSync(target), true, 'the nested database is carried');
  // Read the target the SAME way the migrator reads a cell: a bigint above 2^53, no precision loss.
  const out = new DatabaseSync(target, { readOnly: true });
  let rows;
  try {
    const stmt = out.prepare('SELECT id, big, small, note FROM turns ORDER BY id');
    stmt.setReadBigInts(true);
    rows = stmt.all();
  } finally {
    out.close();
  }
  assert.equal(rows.length, 2);
  assert.equal(rows[0].big, BIG_INT, 'the value above 2^53 survives byte-identical');
  assert.equal(typeof rows[0].big, 'bigint', '...as a 64-bit integer, never a rounded JS number');
  assert.equal(rows[1].big, MIN_INT64, 'the most-negative 64-bit integer survives byte-identical');
  assert.equal(rows[0].small, 42n, 'an ordinary INTEGER cell is carried too');
  // The nested database is UNDECLARED: its cells are carried, never rewritten -- the brand/home-path
  // cell is COUNTED, not mapped (counts only). Both prove the scanner still read the text cells.
  assert.equal(rows[0].note, brandCell, 'an undeclared nested database is carried, never rewritten');
  const reported = result.nestedDbs.find((item) => item.rel === NESTED_REL);
  assert.ok(reported, `the run reports the nested database: ${JSON.stringify(result.nestedDbs)}`);
  assert.equal(reported.brandCells, 1, 'the brand-bearing cell is still counted');
  assert.equal(reported.pathCells, 1, 'the legacy-home-path cell is still counted');
  // verify-files passed over the whole manifest, the snapshot entry included.
  assert.equal(result.filesVerify.ok, true, JSON.stringify(result.filesVerify));
});

// The engine path: a DECLARED database is rewritten column by column, so its cells are read too. A
// classed column that holds an INTEGER above 2^53 must be read as a bigint (or the run dies) and
// carried verbatim, while a real path cell beside it is still rewritten to the target home.
test('a declared database holding an INTEGER above 2^53 still rewrites its path cells', async (t) => {
  const f = fixture(t, 'migrate-nested-bigint-engine-');
  const db = new DatabaseSync(path.join(f.srcRoot, 'data', 'core.db'));
  db.exec('CREATE TABLE images (id INTEGER PRIMARY KEY, file_path)');
  db.prepare('INSERT INTO images (file_path) VALUES (?)').run(`${f.fromHome}/${HOME}/data/a.png`);
  db.prepare('INSERT INTO images (file_path) VALUES (?)').run(BIG_INT); // an INTEGER above 2^53 in a classed column
  db.close();

  const result = await runMigrate({ from: f.srcRoot, home: f.toHome, log: () => {} });
  assert.equal(result.exitCode, 0, `the engine must not die on a 64-bit cell: ${result.refusals.join('; ')}`);

  const out = new DatabaseSync(path.join(f.targetRoot, 'data', 'core.db'), { readOnly: true });
  let rows;
  try {
    const stmt = out.prepare('SELECT id, file_path FROM images ORDER BY id');
    stmt.setReadBigInts(true);
    rows = stmt.all();
  } finally {
    out.close();
  }
  assert.equal(rows[0].file_path, `${f.toHome}/${CURRENT.homeDirName}/data/a.png`, 'the path cell is rewritten to the target home');
  assert.equal(rows[1].file_path, BIG_INT, 'the INTEGER cell above 2^53 is carried byte-identical, never Number()-ed');
});
