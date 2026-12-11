'use strict';

// The `migrate --sync` run pipeline's HEAVY cases: every one here drives TWO OR MORE whole sync passes
// (up to four) over the real-shaped fixture home, and the widest of them writes 120 rows first. They
// live in the integration tier because a single pass is seconds of real migrator durability I/O, not
// test waste: a CPU profile of the unit-tier twin (tests/migrate-sync-run.test.js) puts its 81 s wall in
// `fsync` (sync/journal.js `writeDurable`), `execFileSync` (sync/page-delta.js `buildArtifacts` and
// backup.js `snapshotSourceDatabase`) and the fixture's own row-by-row insert -- never in a spin.
//
// The unit-tier twin keeps the single-pass cases, the early refusals and the pure parse/seal units, which
// run in well under a second each. The two files share the fixture and helpers in
// tests/fixtures/sync-run-helpers.js; nothing below differs from the unit-tier twin except the require
// paths (both files sit one level under packages/installer/, so `../lib/...` is unchanged and the fixture is
// `../tests/...`).

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('../tests/helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const engine = require('../lib/migrate/engine');
const { syncDb } = require('../lib/migrate/sync/db-delta');
const {
  buildTemplate, removeTemplate, copyHome, writeCoreDb, readCore, walk, syncOpts, BRAIN_DB_FILE, CURRENT,
} = require('../tests/fixtures/sync-run-helpers');

// The synthetic home is built ONCE for the whole file and copied per test (see sync-run-helpers.js).
let template = null;

test.before(() => {
  template = buildTemplate();
});

test.after(() => {
  removeTemplate(template);
});

test('run 0 then three mutation rounds: each --sync --check-equal is equal, and the target path cells name HOME', async (t) => {
  const f = copyHome(template, t, 'sync-run-');
  const root = f.base;
  const stage = path.join(root, 'stage');
  writeCoreDb(f.dataDir, [
    { id: 1, cwd: f.srcRoot, title: 'one' },
    { id: 2, cwd: path.join(f.srcRoot, 'data'), title: 'two' },
  ]);

  // Run 0: no base -> the whole pipeline runs from scratch, and check-equal compares it to itself.
  const r0 = await runMigrate(syncOpts(f, stage, { checkEqual: true }));
  assert.equal(r0.exitCode, 0, JSON.stringify(r0.refusals));
  assert.equal(r0.sync.equal.equal, true, 'run 0 must equal a fresh full run');
  assert.ok(r0.sync.state.runs === 1, JSON.stringify(r0.sync.state));

  const stagedHome = path.join(stage, 'target', CURRENT.homeDirName);
  assert.ok(fs.existsSync(stagedHome), `the staged target exists at ${stagedHome}`);

  // The staged target's path cells name the INJECTED HOME, never the stage dir.
  const rows = readCore(path.join(stagedHome, 'data', 'core.db'));
  assert.equal(rows.length, 2);
  for (const r of rows) {
    assert.ok(r.cwd.startsWith(path.join(f.toHome, CURRENT.homeDirName)), `cwd names HOME: ${r.cwd}`);
    assert.ok(!r.cwd.includes(stage), `cwd must not name the stage: ${r.cwd}`);
  }

  // Nothing was written into the injected HOME: the run wrote only under --stage.
  const realHome = path.join(f.toHome, CURRENT.homeDirName);
  assert.equal(fs.existsSync(realHome), false, `${realHome} must not exist after --sync`);
  const before = walk(f.toHome);
  assert.deepEqual(before, [], 'the injected HOME has no entries: the run wrote only under --stage');

  // The run's private staging (source copies, SQLite temp, clash lists) lives under the stage too.
  assert.equal(fs.existsSync(path.join(stage, 'work')), true, 'the run stages under --stage');

  // Three mutation rounds.
  for (let round = 1; round <= 3; round += 1) {
    writeCoreDb(f.dataDir, [
      { id: 1, cwd: path.join(f.srcRoot, 'round', String(round)), title: `one-${round}` },
      { id: 2, cwd: path.join(f.srcRoot, 'data'), title: 'two' },
      { id: 3, cwd: path.join(f.srcRoot, 'added', String(round)), title: `three-${round}` },
    ]);
    fs.writeFileSync(path.join(f.dataDir, 'connection-alerts-state.json'), `{"round": ${round}}\n`); // add
    fs.writeFileSync(path.join(f.dataDir, 'plugin-origins.json'), `{"round": ${round}}\n`);          // change
    fs.rmSync(path.join(f.dataDir, 'owner-asks-dismissed.json'), { force: true });                    // delete
    const r = await runMigrate(syncOpts(f, stage, { checkEqual: true }));
    assert.equal(r.exitCode, 0, `round ${round}: ${JSON.stringify(r.refusals)}`);
    assert.equal(r.sync.equal.equal, true, `round ${round} must equal a fresh full run`);
    assert.equal(r.sync.state.runs, round + 1);
    const rr = readCore(path.join(stagedHome, 'data', 'core.db'));
    assert.equal(rr.length, 3, `round ${round}: the staged target has the mutated rows`);
    assert.match(rr.find((x) => x.id === 1).cwd, new RegExp(`round/${round}$`));
  }

  // And the injected HOME is still untouched.
  assert.deepEqual(walk(f.toHome), before, 'nothing under the injected HOME changed');
});

test('a failed run leaves state.json unchanged, and the next run is equal', async (t) => {
  const f = copyHome(template, t, 'sync-fail-');
  const root = f.base;
  const stage = path.join(root, 'stage');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);

  const r0 = await runMigrate(syncOpts(f, stage, { checkEqual: true }));
  assert.equal(r0.exitCode, 0, JSON.stringify(r0.refusals));
  const stateFile = path.join(stage, 'state.json');
  const stateAfter0 = fs.readFileSync(stateFile, 'utf8');
  const aheadFile = path.join(stage, 'target-ahead.json');
  assert.equal(fs.existsSync(aheadFile), false, 'a clean run leaves no target-ahead record');

  // Inject a throw in the FILES step: the fileApplier seam throws before the run can finish, AFTER the
  // transform-dbs step already committed deltas into the staged target.
  const r1 = await runMigrate(syncOpts(f, stage, {
    fileApplier: () => { throw new Error('injected files-step failure'); },
  }));
  assert.notEqual(r1.exitCode, 0, 'the injected failure must fail the run');
  // state.json is BYTE-IDENTICAL: the failed run's residue lives in its own file, never here.
  assert.equal(fs.readFileSync(stateFile, 'utf8'), stateAfter0, 'a failed run leaves state.json byte-identical');
  const ahead1 = JSON.parse(fs.readFileSync(aheadFile, 'utf8'));
  assert.ok(Array.isArray(ahead1.dbs) && ahead1.dbs.length > 0, 'target-ahead names the databases the failed run wrote');
  assert.equal(ahead1.lastRun.failed, true, 'the record names the failed run');
  assert.equal(ahead1.lastRun.id, r1.sync.run);

  // The next run (no injection) is still equal to a fresh full run, and clears the residue.
  const r2 = await runMigrate(syncOpts(f, stage, { checkEqual: true }));
  assert.equal(r2.exitCode, 0, JSON.stringify(r2.refusals));
  assert.equal(r2.sync.equal.equal, true);
  assert.equal(fs.existsSync(aheadFile), false, 'a successful run clears the target-ahead record');
});

// ---- --render-whole <db> (closure_cost) ----------------------------------------------------

// Per-table row counts of one database file. Counts and table names only, never a cell value.
function tableCounts(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
    const out = {};
    for (const name of names) {
      try { out[name] = db.prepare(`SELECT count(*) AS n FROM "${name}"`).get().n; } catch { /* HANDLE: a table shape this build cannot count is left out */ }
    }
    return out;
  } finally {
    db.close();
  }
}

// A database named by --render-whole that CHANGED (the page pass proves it) is rendered WHOLE
// from the new source: the holder entry is mode:'full', reason:'closure_cost', ms>0, and syncDb is never
// called for it. The target equals a fresh full render of the new source, per-table. With no
// change, the SAME flag keeps the incremental path (mode:'incremental', 0 rows) -- a no-op stays a no-op.
test('--render-whole renders a changed named database whole, never calling syncDb for it', async (t) => {
  const f = copyHome(template, t, 'render-whole-changed-');
  const stage = path.join(f.base, 'stage');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);

  // Run 0: no base -> the whole pipeline renders from scratch and (publish()) writes the page artifacts
  // beside the snapshot, so the NEXT run's page pass has a base to diff against.
  const r0 = await runMigrate(syncOpts(f, stage));
  assert.equal(r0.exitCode, 0, JSON.stringify(r0.refusals));

  // A change in the NAMED database (a row added).
  writeCoreDb(f.dataDir, [
    { id: 1, cwd: f.srcRoot, title: 'one' },
    { id: 2, cwd: f.srcRoot, title: 'two' },
  ]);

  // The `syncDb` seam sees every per-database incremental call this run makes: it must see the OTHER
  // database (the fixture brain) and never the named one, which is what "syncDb was not called for it"
  // means (see the report: a seam, not the delta work dir, because syncDb's scratch is shared per run).
  // The `engine.migrateDb` spy is the second channel: it records every whole render the run performs.
  const migrateSpy = t.mock.method(engine, 'migrateDb'); // no implementation: the original still runs
  const syncDbCalls = [];
  const r1 = await runMigrate(syncOpts(f, stage, {
    renderWhole: ['core.db'],
    syncDb: (args) => { syncDbCalls.push(args.dbFile); return syncDb(args); },
  }));
  assert.equal(r1.exitCode, 0, JSON.stringify(r1.refusals));

  const entry = r1.sync.dbs.find((d) => d.file === 'core.db');
  assert.ok(entry, `no core.db entry: ${JSON.stringify(r1.sync.dbs)}`);
  assert.equal(entry.mode, 'full', JSON.stringify(entry));
  assert.equal(entry.reason, 'closure_cost', JSON.stringify(entry));
  assert.ok(Number.isInteger(entry.ms) && entry.ms > 0, `the render was timed: ${JSON.stringify(entry)}`);
  // The seam is live (it saw the other database) and it did NOT see the named one.
  assert.ok(syncDbCalls.includes(BRAIN_DB_FILE), `the syncDb seam saw nothing: ${JSON.stringify(syncDbCalls)}`);
  assert.ok(!syncDbCalls.includes('core.db'), `syncDb was called for the named database: ${JSON.stringify(syncDbCalls)}`);

  // (5): the closure_cost database gets the SAME verify the existing `mode: 'full'` fallback gets.
  // That fallback is `engine.migrateDb(...)`, whose result carries no page block, so `dbVerifyItems` hands
  // the verifier `page: null` (verify-window.js `pageByEntry`) and the full `verifyDb` runs -- never the
  // page-window verify an incremental migrator's page block selects. The run calls `engine.migrateDb` as a
  // property lookup, so the spy (second channel) sees the closure_cost render of core.db and no render of
  // the brain (which stayed incremental).
  const migrated = migrateSpy.mock.calls.map((c) => c.arguments[0].dbFile);
  assert.ok(migrated.includes('core.db'), `the closure_cost render did not go through engine.migrateDb: ${JSON.stringify(migrated)}`);
  assert.ok(!migrated.includes(BRAIN_DB_FILE), `the brain was re-rendered whole: ${JSON.stringify(migrated)}`);
  assert.equal(r1.verify.ok, true, JSON.stringify(r1.verify));
  assert.ok(r1.verify.dbs.includes('core.db'), `core.db was not verified: ${JSON.stringify(r1.verify.dbs)}`);

  // (6): convergence counts a closure_cost database as MOVED (it rendered), so the pass is not a
  // no-op: passDelta reads its page record (mode 'page', pagesChanged > 0) and its rows.
  assert.equal(r1.sync.nothingToSync, false, 'a closure_cost render is not a no-op');
  assert.ok(r1.sync.delta.pages > 0 && r1.sync.delta.rows > 0, JSON.stringify(r1.sync.delta));

  // The target equals a FULL render of the new source: a fresh run in its own stage renders every database
  // whole, and the named database's per-table counts (and its rows) match the closure_cost target.
  const freshStage = path.join(f.base, 'stage-fresh');
  const fresh = await runMigrate(syncOpts(f, freshStage));
  assert.equal(fresh.exitCode, 0, JSON.stringify(fresh.refusals));
  const got = path.join(stage, 'target', CURRENT.homeDirName, 'data', 'core.db');
  const ref = path.join(freshStage, 'target', CURRENT.homeDirName, 'data', 'core.db');
  assert.deepEqual(tableCounts(got), tableCounts(ref), 'the closure_cost render equals a fresh full render, per table');
  assert.equal(tableCounts(got).ctm_sessions, 2, 'the new source row is in the target');
  assert.deepEqual(readCore(got), readCore(ref), 'the rows match a fresh full render');
});

test('--render-whole with no change keeps the incremental path (0 rows, nothing to sync)', async (t) => {
  const f = copyHome(template, t, 'render-whole-idle-');
  const stage = path.join(f.base, 'stage');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);

  const r0 = await runMigrate(syncOpts(f, stage));
  assert.equal(r0.exitCode, 0, JSON.stringify(r0.refusals));

  // No source change at all: the named database's page pass reports 0 changed pages, so the flag does
  // not change the path -- today's incremental pass runs (and writes 0 rows).
  const syncDbCalls = [];
  const r1 = await runMigrate(syncOpts(f, stage, {
    renderWhole: ['core.db'],
    syncDb: (args) => { syncDbCalls.push(args.dbFile); return syncDb(args); },
  }));
  assert.equal(r1.exitCode, 0, JSON.stringify(r1.refusals));

  const entry = r1.sync.dbs.find((d) => d.file === 'core.db');
  assert.ok(entry, `no core.db entry: ${JSON.stringify(r1.sync.dbs)}`);
  assert.equal(entry.mode, 'incremental', JSON.stringify(entry));
  assert.equal(entry.rows, 0, 'a no-change database moves 0 rows');
  assert.ok(syncDbCalls.includes('core.db'), `the flag changed the path: syncDb did not run for core.db (${JSON.stringify(syncDbCalls)})`);
  assert.equal(r1.sync.nothingToSync, true, 'a no-change pass still reports nothing to sync');
  assert.deepEqual(r1.sync.delta, { pages: 0, rows: 0, files: 0 }, JSON.stringify(r1.sync.delta));
});

// ================================================================================================
// (condition 2): the deferred integrity check on the last catch-up commit GATES the seal
// ================================================================================================
//
// Moved `PRAGMA integrity_check` out of the delta apply transaction; run.js now runs it over the
// tables `syncDb` NAMED, right after the apply commits. A failure is a named refusal (exit 1, the stage
// does not advance and never seals); a green check records `{ ok, tables, ms, at, baseId }` per database
// in `state.json`, and `sealStatus` refuses unless every incrementally-migrated database carries an `ok`
// record for the SAME base the seal names.

const { sealStatus } = require('../lib/migrate/sync/state');

// Garble one NON-ROOT leaf page of `table` in a database file, so a read-only
// `PRAGMA integrity_check(<table>)` reports it instead of the real bytes quietly serving the data.
function garbleLeafPage(file, table) {
  const ro = new DatabaseSync(file, { readOnly: true });
  let pageSize; let root; let leaf;
  try {
    pageSize = Number(ro.prepare('PRAGMA page_size').get().page_size);
    root = Number(ro.prepare('SELECT rootpage FROM sqlite_master WHERE name = ?').get(table).rootpage);
    leaf = ro.prepare("SELECT pageno FROM dbstat WHERE name = ? AND pagetype = 'leaf'").all(table)
      .map((r) => Number(r.pageno)).filter((p) => p !== root)[0];
  } finally {
    ro.close();
  }
  if (!leaf) return null;
  const fd = fs.openSync(file, 'r+');
  try {
    fs.writeSync(fd, Buffer.alloc(pageSize, 0xff), 0, pageSize, (leaf - 1) * pageSize);
  } finally {
    fs.closeSync(fd);
  }
  return leaf;
}

test('a --sync pass whose deferred integrity check fails exits non-zero and does not seal', async (t) => {
  const f = copyHome(template, t, 'sync-integrity-');
  const stage = path.join(f.base, 'stage');
  // Enough rows, wide enough, that `ctm_sessions` has a NON-ROOT leaf page to garble. `misc` is NOT
  // added: an extra table the run's manifest classes nowhere makes the run refuse "unclassified table",
  // and with a ONE-table staged database the rule selects the whole-database integrity form (the
  // named list is past half of 1), so the refusal names the DATABASE, not the table -- the table-level
  // naming is proven by integrityCheck's own unit test.
  const rows = [];
  for (let i = 1; i <= 120; i += 1) rows.push({ id: i, cwd: f.srcRoot, title: `t${i}-${'x'.repeat(120)}` });
  writeCoreDb(f.dataDir, rows);

  const r0 = await runMigrate(syncOpts(f, stage));
  assert.equal(r0.exitCode, 0, JSON.stringify(r0.refusals));

  const targetCore = path.join(stage, 'target', CURRENT.homeDirName, 'data', 'core.db');
  assert.ok(fs.existsSync(targetCore), targetCore);
  // Fold any -wal into the main file, so the bytes garbled below are the committed ones.
  { const d = new DatabaseSync(targetCore); try { d.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } finally { d.close(); } }
  const stateBefore = fs.readFileSync(path.join(stage, 'state.json'), 'utf8');
  const leaf = garbleLeafPage(targetCore, 'ctm_sessions');
  assert.ok(leaf, 'ctm_sessions really has a non-root leaf page to garble');

  // The test seam stands in for `syncDb`: it NAMES the table the (now corrupt) target was written with,
  // exactly as a real incremental commit would, and writes nothing. The OTHER database keeps an empty
  // deferred list (nothing was written for it), so only core.db can fail.
  const calls = [];
  const seam = (args) => {
    calls.push(args.dbFile);
    return {
      mode: 'incremental', reason: null, tables: {}, ftsRebuilt: [], crossRow: [], closure: [], ms: 1,
      checks: { scope: 'rows', fkMs: 1, fkRows: 0, replacedFkTables: [], integrityDeferred: args.dbFile === 'core.db' ? ['ctm_sessions'] : [] },
    };
  };
  const r1 = await runMigrate(syncOpts(f, stage, { syncDb: seam }));
  assert.equal(r1.exitCode, 1, JSON.stringify(r1.refusals));
  assert.equal(r1.ok, false);
  assert.notEqual(r1.exitCode, 3, 'a failed integrity check is a refusal, never an internal error');
  assert.ok(calls.includes('core.db'), `the syncDb seam did not run for core.db: ${JSON.stringify(calls)}`);
  assert.match(r1.refusals.join('\n'), /integrity_check failed on core\.db/, r1.refusals.join('\n'));
  // The one-table staged database makes the rule pick the whole-database form, so the refusal names
  // the database and its integrity verdict, not the table (integrityCheck's own unit test proves the table-level naming).
  assert.match(r1.refusals.join('\n'), /\(whole database\)|ctm_sessions/, r1.refusals.join('\n'));
  // The failed pass advanced nothing: state.json is BYTE-IDENTICAL to the last good pass (no integrity
  // record for the failed pass, no new run, no new seal).
  assert.equal(fs.readFileSync(path.join(stage, 'state.json'), 'utf8'), stateBefore, 'a failed pass leaves state.json byte-identical');
  assert.equal(JSON.parse(stateBefore).runs, 1, 'the last good pass is still run 1');
});

test('a real incremental --sync pass records an ok integrity record, and the stage still seals', async (t) => {
  const f = copyHome(template, t, 'sync-seal-run-');
  const stage = path.join(f.base, 'stage');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);
  const r0 = await runMigrate(syncOpts(f, stage));
  assert.equal(r0.exitCode, 0, JSON.stringify(r0.refusals));

  writeCoreDb(f.dataDir, [
    { id: 1, cwd: f.srcRoot, title: 'one' },
    { id: 2, cwd: f.srcRoot, title: 'two' },
  ]);
  const r1 = await runMigrate(syncOpts(f, stage));
  assert.equal(r1.exitCode, 0, JSON.stringify(r1.refusals));

  const entry = r1.sync.dbs.find((d) => d.file === 'core.db');
  assert.ok(entry, `no core.db entry: ${JSON.stringify(r1.sync.dbs)}`);
  assert.equal(entry.mode, 'incremental', JSON.stringify(entry));
  assert.ok(entry.integrity && entry.integrity.ok === true, `the incremental pass recorded no green integrity: ${JSON.stringify(entry.integrity)}`);
  assert.ok(entry.integrity.tables >= 1, JSON.stringify(entry.integrity));

  const state = JSON.parse(fs.readFileSync(path.join(stage, 'state.json'), 'utf8'));
  const rec = Object.values(state.dbs).find((d) => d.integrity);
  assert.ok(rec, `no integrity record was written into state.json: ${JSON.stringify(state.dbs)}`);
  assert.equal(rec.mode, 'incremental');
  assert.equal(rec.integrity.ok, true);
  assert.equal(rec.integrity.baseId, state.baseId, 'the record names the state baseId');
  assert.equal(typeof rec.integrity.at, 'string');

  const seal = sealStatus(stage);
  assert.equal(seal.ok, true, JSON.stringify(seal));
});
