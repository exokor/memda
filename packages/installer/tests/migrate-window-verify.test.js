'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The WINDOW
// verify -- the delta verify a page-migrated database gets INSIDE the run's verify-dbs step, and the
// seal a green `--full-checks` pass writes.
//
// A database the page delta migrated incrementally is verified over the DELTA (verify-window.js), not
// by streaming both sides whole: the KEYED verify compares exactly the CANDIDATE rows the page pass
// derived, and the COUNT proof (`count_T(map(X)) === count_S(X) - planned(X)`, count-proof.js) proves
// nothing was lost by count -- which is what catches a missed DELETE. Every other database keeps the
// full verifier.
//
// A synthetic home, `--sync` run 0, then `--sync --full-checks` (which SEALS the base), then
// three rows are mutated in one database and `--sync` runs again: the receipt reads `checks: 'delta'`,
// that database's migrator record reads `mode: 'incremental'` with a `page.mode === 'page'` page pass,
// and its verify compared only the candidate rows (the keyed counter: a few rows of a much larger
// table) with the count proof green. A corrupted target cell in a CHANGED row fails the keyed verify
// with a `value` mismatch; a deleted target row fails the count proof.
//
// `verifyDb({ immutable: true })` reads a WAL-mode source through `file:<path>?mode=ro&
// immutable=1` and leaves NO `-shm`/`-wal` beside it (a plain read-only open does, which is the whole
// reason the option exists -- migrate-wal-source.test.js pins the same hazard for the full apply).
//
// Everything is SYNTHETIC, built under os.tmpdir(); nothing opens, lists or writes a real data home or
// state/cache dir, no port is bound, no service is started, no network call is made. Brand spellings
// come from ../lib/brand.js -- never a literal -- because this file is published and the oss export
// renames the CURRENT brand.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { verifyDb } = require('../lib/migrate/verify');
const { windowVerifyDb } = require('../lib/migrate/verify-window');
const { CURRENT, LEGACY } = require('../lib/brand');
const { buildRealShapedHome } = require('./fixtures/synthetic-home');

const BRAND = { legacy: LEGACY, current: CURRENT };
// One table, one rowid primary key: a rowid table, so the page pass addresses its changed rows and the
// keyed verify can restrict both scans.
const CLASSES = { schema: 1, dbs: { 'k.db': { tables: { k: { id: 'plain', v: 'plain' } } } } };
const MAPS = { mapName: (name) => name };

function tmpDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  assert.equal(path.dirname(dir), fs.realpathSync(os.tmpdir()), 'the fixture root is under os.tmpdir()');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// core.db's own table (its columns are the manifest's: the sync-run fixtures use the same DDL, so
// nothing here needs a class the manifests do not declare).
function writeCoreDb(dataDir, rows) {
  const db = new DatabaseSync(path.join(dataDir, 'core.db'));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id INTEGER PRIMARY KEY, cwd TEXT, project_path TEXT, title TEXT, provider TEXT)');
    db.exec('DELETE FROM ctm_sessions');
    const ins = db.prepare('INSERT INTO ctm_sessions (id, cwd, project_path, title, provider) VALUES (?, ?, ?, ?, ?)');
    for (const r of rows) ins.run(r.id, r.cwd, r.cwd, r.title, 'example');
  } finally {
    db.close();
  }
}

function coreRowCount(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('SELECT count(*) AS n FROM ctm_sessions').get().n;
  } finally {
    db.close();
  }
}

function syncOpts(f, stage, extra = {}) {
  return {
    verb: 'sync', from: f.srcRoot, stage, homedir: f.toHome, platform: 'linux', sandbox: true,
    log: () => {}, minFreeGb: 0, // no free-space floor: the test must not depend on the host's disk
    ...extra,
  };
}

const runReceipt = (stage, run) => JSON.parse(fs.readFileSync(path.join(stage, 'runs', run, 'receipt.json'), 'utf8'));

// ---- integration: the delta pass, the receipt, and the keyed counter ---------------------

test('a sealed base, then a delta pass -- receipt `checks: delta`, page mode, keyed verify only', async (t) => {
  const root = tmpDir(t, 'win-verify-delta-');
  const f = buildRealShapedHome({ base: root });
  const stage = path.join(root, 'stage');
  // Three runs over a small home: the receipt's `checks`/`mode`/`page` facts need no large table (the
  // keyed counter and the count proof are the unit tests below), so the fixture stays cheap.
  const TOTAL = 30;
  const rows = Array.from({ length: TOTAL }, (_, i) => ({ id: i + 1, cwd: f.srcRoot, title: `row ${i + 1}` }));
  writeCoreDb(f.dataDir, rows);
  assert.equal(coreRowCount(path.join(f.dataDir, 'core.db')), TOTAL);

  // Run 0: no base, so the whole pipeline runs from scratch and the verify is the full one.
  const run0 = await runMigrate(syncOpts(f, stage));
  assert.equal(run0.exitCode, 0, JSON.stringify(run0.refusals));
  assert.equal(runReceipt(stage, run0.sync.run).checks, 'full', 'run 0 has no page base, so its checks are full');

  // Run 1: `--full-checks` seals the base it writes.
  const run1 = await runMigrate(syncOpts(f, stage, { fullChecks: true }));
  assert.equal(run1.exitCode, 0, JSON.stringify(run1.refusals));
  assert.equal(runReceipt(stage, run1.sync.run).checks, 'full', '--full-checks keeps the full verifier');
  const state = JSON.parse(fs.readFileSync(path.join(stage, 'state.json'), 'utf8'));
  assert.ok(state.sealed && state.sealed.at, 'the green --full-checks pass sealed the base');
  assert.equal(state.sealed.baseId, state.baseId, 'the seal names the base it verified');
  const sealedBaseId = state.sealed.baseId;

  // Three rows change in the ONE database, in place.
  const changed = new DatabaseSync(path.join(f.dataDir, 'core.db'));
  try {
    const upd = changed.prepare('UPDATE ctm_sessions SET title = ? WHERE id = ?');
    for (const id of [7, 8, 9]) upd.run(`changed ${id}`, id);
  } finally {
    changed.close();
  }

  // Run 2: the delta pass.
  const run2 = await runMigrate(syncOpts(f, stage));
  assert.equal(run2.exitCode, 0, JSON.stringify(run2.refusals));

  const rec = runReceipt(stage, run2.sync.run);
  assert.equal(rec.checks, 'delta', 'a pass against a complete page base records `checks: delta`');
  const core = rec.dbs.find((d) => d.file === 'core.db');
  assert.ok(core, `the receipt names core.db: ${JSON.stringify(rec.dbs.map((d) => d.file))}`);
  assert.equal(core.mode, 'incremental', `core.db migrated incrementally (${core.mode}/${core.reason})`);
  assert.equal(core.page.mode, 'page', `core.db took the page path (${JSON.stringify(core.page)})`);
  assert.ok(core.page.candidates > 0, 'the page pass derived at least one candidate row');
  // Counts only, never a cell value: the receipt carries no source path.
  assert.equal(fs.readFileSync(path.join(stage, 'runs', run2.sync.run, 'receipt.json'), 'utf8').includes(f.srcRoot), false);

  // A later pass keeps the seal on the base IT promoted (the base moved on).
  const state2 = JSON.parse(fs.readFileSync(path.join(stage, 'state.json'), 'utf8'));
  assert.ok(state2.sealed && state2.sealed.at, 'a green delta pass keeps the seal');
  assert.equal(state2.sealed.baseId, state2.baseId, 'the seal follows the promoted base');
  assert.notEqual(state2.sealed.baseId, sealedBaseId, 'the base really did move on');

  // The window verify is green for the run (the receipt's own verify block names every database), and
  // core.db's page pass derived candidates: the assertions that its verify compared ONLY those
  // candidates, and that the count proof ran, are the unit tests below (the sync result carries counts,
  // never per-row detail).
  assert.equal(run2.verify.ok, true, JSON.stringify(run2.verify));
  assert.ok(run2.verify.dbs.includes('core.db'), `the verify covered core.db: ${JSON.stringify(run2.verify.dbs)}`);
  assert.equal(rec.verify.dbs.includes('core.db'), true, 'the receipt records the verify it ran');
});

// ---- the two failure halves, on a hand-built pair (the window verify in isolation) ----------------

// A source/snapshot pair with a rowid table: `src` is this run's own private snapshot (inPlace), `dst`
// is the migrated target. Values are invented; nothing is brand-spelled. ROWS is deliberately larger
// than the candidate set below, so the keyed verify's `expectedRows` is a readable counter: the full
// verifier would report the whole table.
const ROWS = 40;

function buildPair(dir) {
  const src = path.join(dir, 'k.db');
  const dst = path.join(dir, 'k-target.db');
  for (const file of [src, dst]) {
    const db = new DatabaseSync(file);
    try {
      db.exec('CREATE TABLE k (id INTEGER PRIMARY KEY, v TEXT)');
      const ins = db.prepare('INSERT INTO k (id, v) VALUES (?, ?)');
      for (let i = 1; i <= ROWS; i += 1) ins.run(i, `v${i}`);
    } finally {
      db.close();
    }
  }
  return { src, dst };
}

// The page block a page pass hands the window verify for `k` with the given candidate rowids (two of
// the ROWS rows: the candidates a three-row edit on a table this size would derive).
const CANDIDATES = [2, 3];
const pageFor = (rowids, inPlace = true) => ({
  keys: new Map([['k', { kind: 'rowid', rowids: BigInt64Array.from(rowids.map(BigInt)) }]]),
  sourceCounts: { k: ROWS },
  inPlace,
});

const windowArgs = (pair) => ({
  srcPath: pair.src, dstPath: pair.dst, dbFile: 'k.db', classes: CLASSES, brand: BRAND,
  fromHome: path.dirname(pair.src), toHome: path.dirname(pair.dst), stagingDir: path.dirname(pair.src),
});

const windowItem = { setAsideDrops: [], kvResolutions: [] };

test('the delta verify compares only the candidates and runs the count proof', (t) => {
  const dir = tmpDir(t, 'win-verify-keyed-');
  const pair = buildPair(dir);
  const page = pageFor(CANDIDATES);

  const green = windowVerifyDb({ item: windowItem, page, maps: MAPS, args: windowArgs(pair), verifyDb });
  assert.equal(green.ok, true, JSON.stringify(green.mismatches));

  // The COUNT proof ran and is green, over the whole table on both sides.
  assert.ok(green.counts, 'the window verify attached the count proof');
  assert.equal(green.counts.ok, true, JSON.stringify(green.counts.tables));
  const counted = green.counts.tables.find((x) => x.table === 'k');
  assert.ok(counted, `the count proof covers k: ${JSON.stringify(green.counts.tables)}`);
  assert.deepEqual({ source: counted.source, drops: counted.drops, target: counted.target }, { source: ROWS, drops: 0, target: ROWS });

  // The COUNTER: the keyed scan compared the two candidate rows, not all ROWS of the table -- so the
  // full verifier's whole-table scan did not run for this database.
  const compared = green.tables.k;
  assert.ok(compared, 'the keyed verify reported k');
  assert.equal(compared.expectedRows, CANDIDATES.length, `the keyed verify compared only the candidates (${compared.expectedRows})`);
  assert.equal(compared.actualRows, CANDIDATES.length);
  assert.ok(compared.expectedRows < ROWS, `the full verifier would have compared ${ROWS}`);
});

test('a corrupted target cell in a CHANGED row fails the delta verify (value mismatch)', (t) => {
  const dir = tmpDir(t, 'win-verify-value-');
  const pair = buildPair(dir);
  const page = pageFor(CANDIDATES);

  const green = windowVerifyDb({ item: windowItem, page, maps: MAPS, args: windowArgs(pair), verifyDb });
  assert.equal(green.ok, true, JSON.stringify(green.mismatches));
  assert.equal(green.counts.ok, true);

  // Row 2 is a candidate: its value is inside the keyed scan's scope.
  const db = new DatabaseSync(pair.dst);
  try {
    db.prepare('UPDATE k SET v = ? WHERE id = 2').run('tampered');
  } finally {
    db.close();
  }

  const red = windowVerifyDb({ item: windowItem, page, maps: MAPS, args: windowArgs(pair), verifyDb });
  assert.equal(red.ok, false, 'a tampered candidate cell must fail the delta verify');
  const value = red.mismatches.find((m) => m.kind === 'value');
  assert.ok(value, `a value mismatch is reported: ${JSON.stringify(red.mismatches)}`);
  assert.equal(value.table, 'k');
  // Counts unchanged by a value edit: the count proof stays green, so this failure is the keyed half.
  assert.equal(red.counts.ok, true);
});

test('a deleted target row fails the count proof (a count mismatch, never a value)', (t) => {
  const dir = tmpDir(t, 'win-verify-count-');
  const pair = buildPair(dir);
  const page = pageFor(CANDIDATES);

  // Row 1 is NOT a candidate: the keyed scan cannot see it, so the count proof is the only half that
  // can catch its loss -- which is exactly what the count proof is for.
  const db = new DatabaseSync(pair.dst);
  try {
    db.prepare('DELETE FROM k WHERE id = 1').run();
  } finally {
    db.close();
  }

  const red = windowVerifyDb({ item: windowItem, page, maps: MAPS, args: windowArgs(pair), verifyDb });
  assert.equal(red.ok, false, 'a lost target row must fail the delta verify');
  const count = red.mismatches.find((m) => m.kind === 'count');
  assert.ok(count, `a count mismatch is reported: ${JSON.stringify(red.mismatches)}`);
  assert.equal(count.table, 'k');
  assert.equal(count.source, ROWS);
  assert.equal(count.target, ROWS - 1);
  // The mismatch carries counts and the table name only -- never a cell value.
  assert.equal(JSON.stringify(count).includes('v1'), false);
  assert.equal(red.counts.ok, false);
});

// ---- a REPLACED table is compared WHOLE -----------------------------------------------

// The page block a replaced table hands the window verify: `{kind: 'whole'}` (page-delta-child.js maps
// a replaced table exactly like an added one), so `keyedRestrictions` returns two null predicates and the
// verifier compares EVERY row of the table, not a candidate subset. `sourceCounts` still feeds the count
// proof over the whole table on both sides.
const wholeFor = (inPlace = true) => ({
  keys: new Map([['k', { kind: 'whole' }]]),
  sourceCounts: { k: ROWS },
  inPlace,
});

test('a replaced table is compared WHOLE -- a corrupted cell fails the value compare', (t) => {
  const dir = tmpDir(t, 'win-verify-whole-value-');
  const pair = buildPair(dir);
  const page = wholeFor();

  const green = windowVerifyDb({ item: windowItem, page, maps: MAPS, args: windowArgs(pair), verifyDb });
  assert.equal(green.ok, true, JSON.stringify(green.mismatches));
  // The WHOLE table was compared: the full verifier's own counter, not a two-row candidate subset.
  const compared = green.tables.k;
  assert.ok(compared, `the window verify reported k: ${JSON.stringify(green.tables)}`);
  assert.equal(compared.expectedRows, ROWS, `a whole entry compares every row (${compared.expectedRows})`);
  assert.equal(compared.actualRows, ROWS);
  assert.equal(green.counts.ok, true, JSON.stringify(green.counts.tables));

  // A cell the migration should have carried, in a row NO candidate set would ever name.
  const db = new DatabaseSync(pair.dst);
  try {
    db.prepare('UPDATE k SET v = ? WHERE id = 20').run('tampered');
  } finally {
    db.close();
  }

  const red = windowVerifyDb({ item: windowItem, page, maps: MAPS, args: windowArgs(pair), verifyDb });
  assert.equal(red.ok, false, 'a corrupted cell in a replaced table must fail the whole compare');
  const value = red.mismatches.find((m) => m.kind === 'value');
  assert.ok(value, `a value mismatch is reported: ${JSON.stringify(red.mismatches)}`);
  assert.equal(value.table, 'k');
  // Counts unchanged by a value edit: the count proof stays green, so this failure is the keyed half.
  assert.equal(red.counts.ok, true);
});

test('a replaced table is compared WHOLE -- a deleted row fails the count proof', (t) => {
  const dir = tmpDir(t, 'win-verify-whole-count-');
  const pair = buildPair(dir);
  const page = wholeFor();

  const db = new DatabaseSync(pair.dst);
  try {
    db.prepare('DELETE FROM k WHERE id = 33').run();
  } finally {
    db.close();
  }

  const red = windowVerifyDb({ item: windowItem, page, maps: MAPS, args: windowArgs(pair), verifyDb });
  assert.equal(red.ok, false, 'a lost target row must fail the whole compare');
  const count = red.mismatches.find((m) => m.kind === 'count');
  assert.ok(count, `a count mismatch is reported: ${JSON.stringify(red.mismatches)}`);
  assert.equal(count.table, 'k');
  assert.equal(count.source, ROWS);
  assert.equal(count.target, ROWS - 1);
  assert.equal(JSON.stringify(count).includes('v33'), false, 'a count mismatch never carries a cell value');
  assert.equal(red.counts.ok, false);
});

// ---- the immutable read of a WAL-mode source -----------------------------------------------

test('verifyDb({ immutable: true }) leaves no -shm/-wal beside a WAL-mode source', (t) => {
  const dir = tmpDir(t, 'win-verify-wal-');
  const pair = buildPair(dir);

  // Leave the source WAL-mode with no sidecar: the state a stopped install (and this test) starts from.
  const wal = new DatabaseSync(pair.src);
  try {
    wal.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
  } finally {
    wal.close();
  }
  assert.equal(fs.existsSync(`${pair.src}-wal`), false, 'a clean close checkpoints the WAL away');
  assert.equal(fs.existsSync(`${pair.src}-shm`), false);

  // The hazard the option exists for: a PLAIN read-only open of a WAL database creates the sidecars.
  const plain = new DatabaseSync(pair.src, { readOnly: true });
  try {
    plain.prepare('SELECT count(*) AS n FROM k').get();
  } finally {
    plain.close();
  }
  assert.ok(fs.existsSync(`${pair.src}-wal`) || fs.existsSync(`${pair.src}-shm`),
    'a plain read-only open leaves a sidecar beside a WAL source (see migrate-wal-source.test.js)');
  for (const suffix of ['-wal', '-shm']) fs.rmSync(`${pair.src}${suffix}`, { force: true });

  // The immutable read: read-only, lock-free, and it writes nothing beside the source.
  const result = verifyDb({ ...windowArgs(pair), immutable: true });
  assert.equal(result.ok, true, JSON.stringify(result.mismatches));
  assert.equal(fs.existsSync(`${pair.src}-wal`), false, 'immutable=1 leaves no -wal beside the source');
  assert.equal(fs.existsSync(`${pair.src}-shm`), false, 'immutable=1 leaves no -shm beside the source');
});
