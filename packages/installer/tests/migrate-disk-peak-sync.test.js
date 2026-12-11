'use strict';

// The HONEST disk pre-check for a `migrate --sync` pass into its stage target
// (`lib/migrate/run-staging.js`), the live-box floor that replaces the 64 MiB `DISK_MARGIN_BYTES`, and
// the cheap early check that runs before the snapshot phase (`lib/migrate/sync/run.js`).
//
// WHAT IS PINNED
//   (1) a carried file or entry (copy, transform, archive: all the same) counts
//       `max(0, planned bytes - bytes ALREADY at the same target path)`, credited PER FILE, and the DB
//       side counts the LARGEST single database transient (its private copy plus its `-wal`) plus the
//       persistent growth `sum(max(0, planned - existing target db))` -- never the sum of all databases;
//   (2) the run requires `free >= peak + floor`, the floor defaulting to
//       `max(50 GiB, 5% of the target filesystem's total size)` and overridable with `diskFloorBytes` /
//       `--disk-floor-gb`; the refusal line carries `floor=<bytes>` and the per-class credit;
//   (3) a cheap early check (`largestSourceDatabaseBytes` + `earlyLowDiskRefusal`) refuses a --sync that
//       could not hold even the largest visible source database beside the floor, before the census.
//
// Every size here is MADE UP and every file is a few kilobytes: the `statfs` / `fsImpl` are the run's
// own seams, so no large file is ever created and the numbers do not depend on how full the host disk is.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const {
  planRunDiskSpace, estimateRunBytes, readsInPlacePredicate, resolveDiskFloor, resolveFloorOption, DISK_MARGIN_BYTES,
} = require('../lib/migrate/run-staging');
const { largestSourceDatabaseBytes, earlyLowDiskRefusal } = require('../lib/migrate/sync/run');
const { runMigrate } = require('../lib/migrate');
const { tmpDir } = require('./helpers');
const {
  buildTemplate, removeTemplate, copyHome, writeCoreDb, syncOpts,
} = require('./fixtures/sync-run-helpers');

const GIB = 1024 ** 3;
const TIB = 1024 ** 4;
const BLOCK = 4096;

// A statfs seam over made-up numbers: `total` is the filesystem's size (`blocks * bsize`, the 5% floor's
// own input) and `free` what a non-root process may still write (`bavail * bsize`). One-byte blocks, so
// `free = need +/- 1` is exact. `total: null` reads as "this filesystem's size cannot be measured",
// which keeps the 50 GiB minimum.
function fakeStatfs({ free, total = null }) {
  return () => ({
    bsize: 1,
    blocks: total === null ? 0 : Math.round(total),
    bfree: 0,
    bavail: Math.floor(free),
    files: 0,
    ffree: 0,
  });
}

// One plan + its target tree. `files` are the carried entries (`{ rel, bytes, action }`); `staged` names
// the rel paths the STAGE target already holds (at the same bytes unless `stagedBytes` says otherwise).
// `db` is the engine's own database (`{ bytes, stagedBytes }`). The plan's `dstRoot` is the run's
// "real home" and every `dst` hangs off it; the run's target root is the stage's own `target/<home>`, so
// the pre-check must re-root a plan destination onto the stage to credit it.
function world(t, { files, staged = {}, db = null }) {
  const base = tmpDir(t, 'disk-peak-');
  const srcHome = path.join(base, 'src-home');
  const srcRoot = path.join(srcHome, 'data');
  const planDstRoot = path.join(base, 'real-home');
  const stage = path.join(base, 'stage');
  const targetRoot = path.join(stage, 'target', 'home');
  fs.mkdirSync(srcRoot, { recursive: true });
  fs.mkdirSync(path.join(targetRoot, 'data'), { recursive: true });

  const entries = [];
  for (const file of files) {
    const src = path.join(srcRoot, file.rel);
    fs.mkdirSync(path.dirname(src), { recursive: true });
    fs.writeFileSync(src, Buffer.alloc(file.bytes));
    const dst = path.join(planDstRoot, 'data', file.rel);
    entries.push({ name: file.rel, src, dst, action: file.action || 'copy', area: 'data' });
    if (staged[file.rel] !== undefined) {
      const stagedPath = path.join(targetRoot, 'data', file.rel);
      fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
      fs.writeFileSync(stagedPath, Buffer.alloc(staged[file.rel]));
    }
  }
  const dbEntries = [];
  if (db) {
    const src = path.join(srcRoot, db.name || 'core.db');
    fs.writeFileSync(src, Buffer.alloc(db.bytes));
    const dst = path.join(planDstRoot, 'data', db.name || 'core.db');
    dbEntries.push({ entry: { name: db.name || 'core.db', src, dst, action: 'db', area: 'data' } });
    if (db.stagedBytes !== undefined) {
      fs.writeFileSync(path.join(targetRoot, 'data', db.name || 'core.db'), Buffer.alloc(db.stagedBytes));
    }
  }
  const filePlan = { srcRoot: srcHome, dstRoot: planDstRoot, entries };
  return { base, srcHome, srcRoot, planDstRoot, stage, targetRoot, filePlan, dbEntries, target: { root: targetRoot, dataDir: path.join(targetRoot, 'data') } };
}

// ------------------------------------------------------------------------------------------------
// (a) a sync into a stage target that ALREADY holds most files at the same paths
// ------------------------------------------------------------------------------------------------

test('disk peak: a sync into a stage target credits every file already at the same path', (t) => {
  const files = [];
  const staged = {};
  for (let i = 0; i < 7; i += 1) {
    files.push({ rel: `carried-${i}.jsonl`, bytes: BLOCK });
    staged[`carried-${i}.jsonl`] = BLOCK; // already there, byte for byte: net 0
  }
  files.push({ rel: 'new.jsonl', bytes: BLOCK }); // nothing at the path: the full block is new
  const w = world(t, { files, staged, db: { name: 'core.db', bytes: 2 * BLOCK, stagedBytes: 2 * BLOCK } });

  const floor = GIB;
  const { report, estimate } = planRunDiskSpace({
    filePlan: w.filePlan, dbEntries: w.dbEntries, target: w.target, stagingRoot: w.stage, fsImpl: fs, diskFloorBytes: floor,
  });

  // The DB side: growth is max(0, planned - existing) = 0, the transient is the ONE database (a max,
  // never a sum over databases), and the credit is the bytes already at its target path.
  assert.equal(report.targetBytes, BLOCK, 'only the one file with nothing at its path is new');
  assert.equal(report.stagingPeak, 2 * BLOCK, 'the peak is the largest single database, not the sum');
  assert.equal(report.creditBytes, 7 * BLOCK + 2 * BLOCK, '7 carried files plus the database were credited');
  assert.equal(report.creditEntries, 8);
  assert.equal(report.floor, floor, 'the named floor is the effective margin');
  assert.equal(report.margin, floor, 'margin keeps its name and now carries the floor');

  // The honest need is the net-new bytes plus the staged peak plus the floor -- not every planned byte.
  const need = BLOCK + 2 * BLOCK + floor;
  assert.equal(report.need, need);
  assert.equal(report.checks.length, 1);
  assert.equal(report.checks[0].name, 'target');
  assert.equal(report.checks[0].need, need, 'target and staging share one filesystem: one check, one need');
  assert.equal(estimate.targetBytes, report.targetBytes);

  // free = need + 1: the run passes.
  const pass = planRunDiskSpace({
    filePlan: w.filePlan, dbEntries: w.dbEntries, target: w.target, stagingRoot: w.stage, fsImpl: fs,
    statfs: fakeStatfs({ free: need + 1 }), diskFloorBytes: floor,
  });
  assert.equal(pass.ok, true, JSON.stringify(pass.refusal));
  assert.equal(pass.report.checks[0].available, need + 1);

  // free = need - 1: the run refuses, and the line names the floor and the credit.
  const refuse = planRunDiskSpace({
    filePlan: w.filePlan, dbEntries: w.dbEntries, target: w.target, stagingRoot: w.stage, fsImpl: fs,
    statfs: fakeStatfs({ free: need - 1 }), diskFloorBytes: floor,
  });
  assert.equal(refuse.ok, false);
  assert.match(refuse.refusal, /^not enough disk space: /);
  assert.ok(refuse.refusal.includes(`has ${need - 1} byte(s) free, the run needs ${need}`), refuse.refusal);
  assert.ok(refuse.refusal.includes(`target=${BLOCK} staging-peak=${2 * BLOCK}`), refuse.refusal);
  assert.ok(refuse.refusal.includes(`floor=${floor}`), refuse.refusal);
  assert.ok(refuse.refusal.includes(`credit=${7 * BLOCK + 2 * BLOCK}B/8 file(s)`), refuse.refusal);
  assert.ok(refuse.refusal.endsWith('nothing was written under the target'), refuse.refusal);
  // The line names the filesystem it measured (its own long-standing shape) and nothing else: the
  // plan's own "real home" -- the tree the run is NOT writing to -- never appears in it.
  assert.ok(refuse.refusal.includes(refuse.report.checks[0].path), refuse.refusal);
  assert.equal(refuse.refusal.includes(w.planDstRoot), false);
});

test('disk peak: a partial credit counts only the bytes the target is missing', (t) => {
  const w = world(t, {
    files: [{ rel: 'grew.jsonl', bytes: 3 * BLOCK }],
    staged: { 'grew.jsonl': BLOCK }, // 2 blocks short
    db: null,
  });
  const { report } = planRunDiskSpace({ filePlan: w.filePlan, target: w.target, stagingRoot: w.stage, fsImpl: fs, diskFloorBytes: 0 });
  assert.equal(report.targetBytes, 2 * BLOCK);
  assert.equal(report.creditBytes, BLOCK);
  assert.equal(report.creditEntries, 1);
});

// ------------------------------------------------------------------------------------------------
// (b) a fresh switch: today's numbers, plus the new floor
// ------------------------------------------------------------------------------------------------

test('disk peak: a fresh switch reads exactly as before, and the floor is the only addition', (t) => {
  const files = [];
  for (let i = 0; i < 4; i += 1) files.push({ rel: `f${i}.jsonl`, bytes: BLOCK });
  const w = world(t, { files, db: { name: 'core.db', bytes: 3 * BLOCK } });

  const estimate = estimateRunBytes({ filePlan: w.filePlan, dbEntries: w.dbEntries, fsImpl: fs });
  assert.equal(estimate.targetBytes, 4 * BLOCK + 3 * BLOCK, "today's sum: every planned byte");
  assert.equal(estimate.stagingPeak, 3 * BLOCK);
  assert.equal(estimate.creditBytes, 0, 'nothing is at a target path: nothing is credited');
  assert.equal(estimate.creditEntries, 0);

  const floor = 7 * BLOCK;
  const { report } = planRunDiskSpace({ filePlan: w.filePlan, dbEntries: w.dbEntries, target: w.target, stagingRoot: w.stage, fsImpl: fs, diskFloorBytes: floor });
  // Today's formula, with the floor in the margin's place.
  assert.equal(report.need, report.targetBytes + report.stagingPeak + report.margin);
  assert.equal(report.need, 7 * BLOCK + 3 * BLOCK + floor);
  assert.equal(report.margin, floor);

  // The same plan with no `dstRoot`/`dst` at all (an older caller, a unit test): identical numbers.
  const bare = { srcRoot: w.filePlan.srcRoot, entries: w.filePlan.entries.map(({ name, src, action, area }) => ({ name, src, action, area })) };
  const bareEstimate = estimateRunBytes({ filePlan: bare, dbEntries: w.dbEntries, fsImpl: fs });
  assert.equal(bareEstimate.targetBytes, estimate.targetBytes);
  assert.equal(bareEstimate.creditBytes, 0);
  assert.equal(bareEstimate.creditEntries, 0);
});

// ------------------------------------------------------------------------------------------------
// (c) the floor default = max(50 GiB, 5% of total), and the option overrides it
// ------------------------------------------------------------------------------------------------

test('disk floor: max(50 GiB, 5% of the filesystem total), overridable by bytes or GiB', () => {
  // A small filesystem: the 50 GiB minimum wins.
  assert.equal(resolveDiskFloor({ dir: '/nowhere', fsImpl: fs, statfs: fakeStatfs({ free: GIB, total: 100 * GIB }) }), 50 * GIB);
  // A large one: 5% wins.
  assert.equal(resolveDiskFloor({ dir: '/nowhere', fsImpl: fs, statfs: fakeStatfs({ free: GIB, total: 4 * TIB }) }), Math.round(0.05 * 4 * TIB));
  // No total to read: the minimum is the report figure.
  assert.equal(resolveDiskFloor({ dir: '/nowhere', fsImpl: fs, statfs: fakeStatfs({ free: GIB }) }), 50 * GIB);
  // An explicit byte count always wins.
  assert.equal(resolveDiskFloor({ explicit: 12345, dir: '/nowhere', fsImpl: fs, statfs: fakeStatfs({ free: GIB, total: 4 * TIB }) }), 12345);

  // The two option spellings.
  assert.equal(resolveFloorOption({ diskFloorBytes: 999 }), 999);
  assert.equal(resolveFloorOption({ diskFloorGb: 2 }), 2 * GIB);
  assert.equal(resolveFloorOption({ diskFloorGb: 1.5 }), Math.round(1.5 * GIB));
  assert.equal(resolveFloorOption({}), null, 'no option named: the default applies');
  assert.equal(resolveFloorOption({ diskFloorGb: -1 }), null, 'a negative floor is not a floor');
});

test('disk floor: a caller that names no floor keeps the 64 MiB margin; a named floor is what runs', (t) => {
  const files = [{ rel: 'a.jsonl', bytes: BLOCK }];
  const w = world(t, { files });

  // No floor named: the long-standing 64 MiB `DISK_MARGIN_BYTES` headroom, byte for byte as before. The
  // live-box default (`resolveDiskFloor`) is resolved by the `--sync` verb, not here, so a plain apply
  // and every existing caller keep today's numbers.
  const byDefault = planRunDiskSpace({ filePlan: w.filePlan, target: w.target, stagingRoot: w.stage, fsImpl: fs, statfs: fakeStatfs({ free: 200 * GIB, total: 100 * GIB }) });
  assert.equal(byDefault.report.floor, DISK_MARGIN_BYTES);
  assert.equal(byDefault.report.margin, DISK_MARGIN_BYTES);
  assert.equal(byDefault.ok, true, '200 GiB free clears the 64 MiB margin by a mile');

  // A named floor is the effective margin, and one byte under peak + floor refuses.
  const total = 4 * TIB;
  const bigFloor = Math.round(0.05 * total);
  const bigNeed = BLOCK + bigFloor;
  const refuse = planRunDiskSpace({ filePlan: w.filePlan, target: w.target, stagingRoot: w.stage, fsImpl: fs, statfs: fakeStatfs({ free: bigNeed - 1, total }), diskFloorBytes: bigFloor });
  assert.equal(refuse.report.floor, bigFloor);
  assert.equal(refuse.ok, false, 'peak + floor is just over the free space');
  assert.ok(refuse.refusal.includes(`floor=${bigFloor}`), refuse.refusal);
  const bigPass = planRunDiskSpace({ filePlan: w.filePlan, target: w.target, stagingRoot: w.stage, fsImpl: fs, statfs: fakeStatfs({ free: bigNeed, total }), diskFloorBytes: bigFloor });
  assert.equal(bigPass.ok, true, 'exactly peak + floor passes');
});

// ------------------------------------------------------------------------------------------------
// (d) the early check: the largest source database a cheap look can see
// ------------------------------------------------------------------------------------------------

test('early check: the largest READS AS a database, plus its -wal; a name alone is not counted', (t) => {
  const base = tmpDir(t, 'disk-early-');
  const srcRoot = path.join(base, 'legacy-home');
  const dataDir = path.join(srcRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  // A real SQLite database in the data dir, with a `-wal` beside it.
  const core = path.join(dataDir, 'core.db');
  const db = new DatabaseSync(core);
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
  db.close();
  fs.writeFileSync(`${core}-wal`, Buffer.alloc(64));

  // A larger file that merely ENDS in `.db` (not SQLite): a cheap look must not count it.
  fs.writeFileSync(path.join(dataDir, 'not-a-database.db'), Buffer.alloc(8192));
  // A real database at the top of the home too.
  const top = path.join(srcRoot, 'other.db');
  const other = new DatabaseSync(top);
  other.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
  other.close();

  const expected = Math.max(fs.statSync(core).size + 64, fs.statSync(top).size);
  assert.equal(largestSourceDatabaseBytes({ sourceRoot: srcRoot, fsImpl: fs }), expected);
  assert.ok(expected >= 8192, 'the header sniff kept the text file out and the databases in');

  // A source a cheap look finds no database in: 0, and that never refuses.
  const empty = path.join(base, 'empty-home');
  fs.mkdirSync(path.join(empty, 'data'), { recursive: true });
  assert.equal(largestSourceDatabaseBytes({ sourceRoot: empty, fsImpl: fs }), 0);
  assert.equal(largestSourceDatabaseBytes({ sourceRoot: path.join(base, 'missing'), fsImpl: fs }), 0, 'a source that is not there is not a refusal');
});

test('early check: free below the largest database plus the floor refuses, naming the numbers', () => {
  const floor = 50 * GIB;
  assert.equal(earlyLowDiskRefusal({ free: 100 * GIB, largestDbBytes: 8 * GIB, floorBytes: floor }), null);
  assert.equal(earlyLowDiskRefusal({ free: 58 * GIB, largestDbBytes: 8 * GIB, floorBytes: floor }), null, 'exactly enough passes');
  const refusal = earlyLowDiskRefusal({ free: 57 * GIB, largestDbBytes: 8 * GIB, floorBytes: floor });
  assert.match(refusal, /^low_disk: 57\.0 GB free < floor 50\.0 GB: the largest source database needs 8589934592 byte\(s\) plus the floor/);
  assert.equal(earlyLowDiskRefusal({ free: null, largestDbBytes: 8 * GIB, floorBytes: floor }), null, 'no statfs never refuses');
  assert.equal(earlyLowDiskRefusal({ free: 1, largestDbBytes: 0, floorBytes: floor }), null, 'no database found never refuses');
});

test('early check: a --sync whose stage cannot hold its own database refuses before base.next', async (t) => {
  const f = copyHome(template, t, 'disk-early-run-');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);
  const stage = path.join(f.base, 'stage');

  // One byte free on the stage's filesystem, floor 0: the start boundary passes (1 >= 0), so it is the
  // EARLY check that refuses -- seconds in, before the snapshot phase and long before the census.
  const r = await runMigrate({
    ...syncOpts(f, stage),
    statfs: () => ({ bsize: BLOCK, blocks: 0, bfree: 0, bavail: 0, files: 0, ffree: 0 }),
  });

  assert.equal(r.exitCode, 1, JSON.stringify(r.refusals));
  assert.equal(r.ok, false);
  assert.match(r.refusals.join(' '), /^low_disk: 0\.0 GB free < floor 0\.0 GB: the largest source database needs \d+ byte\(s\) plus the floor; nothing was written under the stage$/);
  assert.equal(fs.existsSync(path.join(stage, 'base.next')), false, 'the refusal precedes the snapshot phase');
  assert.equal(fs.existsSync(path.join(stage, 'base')), false);
  assert.equal(fs.existsSync(path.join(stage, 'work')), false, 'the refusal precedes the staging dir');
  assert.equal(fs.existsSync(path.join(stage, 'target')), false, 'the refusal precedes the target');
  assert.equal(fs.existsSync(path.join(stage, 'state.json')), false, 'a refused run advances nothing');

  // The run's own directory is still there, so the receipt carries the refusal.
  const runs = fs.readdirSync(path.join(stage, 'runs'));
  assert.equal(runs.length, 1);
  const rec = JSON.parse(fs.readFileSync(path.join(stage, 'runs', runs[0], 'receipt.json'), 'utf8'));
  assert.ok(rec.refusals.some((line) => /^low_disk: /.test(line)), JSON.stringify(rec.refusals));
  assert.ok(rec.disk && Number.isInteger(rec.disk.minFreeBytes), JSON.stringify(rec.disk));
});

// ------------------------------------------------------------------------------------------------
// (e) the DB transient the under-count fix adds: `staged + credited`
//
// A pass that reads the stage's own snapshot (`base/`, `base.next/`) stages no copy, so a database's
// transient is the target bytes the `<dst>.partial` duplicates; a `--final` pass (or any pass reading a
// source under NEITHER snapshot dir) stages a full copy AND keeps the target db, so its transient is the
// copy PLUS those bytes. The default (no predicate) is today's `bytes`.
// ------------------------------------------------------------------------------------------------

// A db-only world whose SOURCE the caller places: under `<stage>/base.next/` (read in place) or beside
// it (the live source, staged). `existing` is what the target already holds at the same destination path
// (0/undefined = nothing there yet). One database, so `stagingPeak` is that database's own transient.
function dbWorld(t, { name = 'core.db', bytes, existing = undefined, underBaseNext = false }) {
  const base = tmpDir(t, 'disk-transient-');
  const stage = path.join(base, 'stage');
  const targetRoot = path.join(stage, 'target', 'home');
  const planDstRoot = path.join(base, 'real-home');
  const srcRoot = underBaseNext ? path.join(stage, 'base.next') : path.join(base, 'src-home');
  const src = path.join(srcRoot, 'data', name);
  fs.mkdirSync(path.dirname(src), { recursive: true });
  fs.writeFileSync(src, Buffer.alloc(bytes));
  const dst = path.join(planDstRoot, 'data', name);
  if (existing !== undefined) {
    fs.mkdirSync(path.join(targetRoot, 'data'), { recursive: true });
    fs.writeFileSync(path.join(targetRoot, 'data', name), Buffer.alloc(existing));
  }
  const filePlan = { srcRoot, dstRoot: planDstRoot, entries: [] };
  const dbEntries = [{ entry: { name, src, dst, action: 'db', area: 'data' } }];
  return { base, stage, targetRoot, planDstRoot, src, dst, filePlan, dbEntries, target: { root: targetRoot, dataDir: path.join(targetRoot, 'data') } };
}

test('disk peak: a --final-style pass stages a copy AND keeps the credited target (transient = bytes + credited)', (t) => {
  const bytes = 4 * BLOCK;
  const existing = 3 * BLOCK;
  const w = dbWorld(t, { bytes, existing }); // source under src-home/, under neither snapshot dir
  const readsInPlace = readsInPlacePredicate(path.join(w.stage, 'base'));
  assert.equal(readsInPlace(w.src), false, 'the live source is not under base/ or base.next/: it is staged');

  const floor = GIB;
  const growth = bytes - existing;      // 1 block: the net new bytes at the target path
  const credited = existing;            // the target db the .partial duplicates until the rename
  const peak = bytes + credited;        // the staged copy PLUS the credited target
  const need = growth + peak + floor;   // = growth + (bytes + credited) + floor

  const pass = planRunDiskSpace({
    filePlan: w.filePlan, dbEntries: w.dbEntries, target: w.target, stagingRoot: w.stage, fsImpl: fs,
    statfs: fakeStatfs({ free: need }), diskFloorBytes: floor, readsInPlace,
  });
  assert.equal(pass.ok, true, JSON.stringify(pass.refusal));
  assert.equal(pass.report.targetBytes, growth, 'the persistent growth is bytes - credited');
  assert.equal(pass.report.stagingPeak, peak, 'the staged copy plus the credited target');
  assert.equal(pass.report.creditBytes, credited);
  assert.equal(pass.report.need, need);

  const refuse = planRunDiskSpace({
    filePlan: w.filePlan, dbEntries: w.dbEntries, target: w.target, stagingRoot: w.stage, fsImpl: fs,
    statfs: fakeStatfs({ free: need - 1 }), diskFloorBytes: floor, readsInPlace,
  });
  assert.equal(refuse.ok, false, 'one byte less than the honest peak must refuse');
  assert.equal(refuse.report.stagingPeak, peak);
  assert.ok(refuse.refusal.includes(`staging-peak=${peak}`), refuse.refusal);
});

test('disk peak: a non-final pass reads its own base.next snapshot in place (transient = the credited target)', (t) => {
  const bytes = 3 * BLOCK;
  const existing = 3 * BLOCK;
  const w = dbWorld(t, { bytes, existing, underBaseNext: true }); // source under <stage>/base.next/
  const readsInPlace = readsInPlacePredicate(path.join(w.stage, 'base'));
  assert.equal(readsInPlace(w.src), true, 'a source under base.next/ is read in place: nothing is staged');

  const floor = GIB;
  const credited = existing;
  const growth = bytes - credited; // 0 here: the target already holds the same bytes
  const need = growth + credited + floor;

  const pass = planRunDiskSpace({
    filePlan: w.filePlan, dbEntries: w.dbEntries, target: w.target, stagingRoot: w.stage, fsImpl: fs,
    statfs: fakeStatfs({ free: need }), diskFloorBytes: floor, readsInPlace,
  });
  assert.equal(pass.ok, true, JSON.stringify(pass.refusal));
  assert.equal(pass.report.targetBytes, growth);
  assert.equal(pass.report.stagingPeak, credited, 'nothing is staged: the transient is the credited target alone');
  assert.equal(pass.report.need, need);
  assert.equal(pass.report.need, (3 * BLOCK - 3 * BLOCK) + 3 * BLOCK + floor);

  const refuse = planRunDiskSpace({
    filePlan: w.filePlan, dbEntries: w.dbEntries, target: w.target, stagingRoot: w.stage, fsImpl: fs,
    statfs: fakeStatfs({ free: need - 1 }), diskFloorBytes: floor, readsInPlace,
  });
  assert.equal(refuse.ok, false, 'one byte less than growth + credited + floor must refuse');
});

test('disk peak: a fresh switch reads the same with or without the sync predicate (credited 0, staged = bytes)', (t) => {
  const bytes = 3 * BLOCK;
  const w = dbWorld(t, { bytes }); // no target db: credited 0
  const readsInPlace = readsInPlacePredicate(path.join(w.stage, 'base'));
  assert.equal(readsInPlace(w.src), false);

  const withPredicate = estimateRunBytes({ filePlan: w.filePlan, dbEntries: w.dbEntries, fsImpl: fs, readsInPlace });
  const withoutPredicate = estimateRunBytes({ filePlan: w.filePlan, dbEntries: w.dbEntries, fsImpl: fs });
  assert.equal(withPredicate.targetBytes, bytes, 'a fresh switch: all bytes are new');
  assert.equal(withPredicate.stagingPeak, bytes, 'credited 0, so the staged copy is the whole transient');
  assert.equal(withPredicate.creditBytes, 0);
  assert.deepEqual(withPredicate, withoutPredicate, 'a fresh switch is unchanged by the predicate');

  // An in-place pass into a FRESH target stages nothing and credits nothing: its transient is 0 (the
  // first-pass under-count the early check guards, run-staging.js header).
  const inPlaceFresh = estimateRunBytes({ filePlan: w.filePlan, dbEntries: w.dbEntries, fsImpl: fs, readsInPlace: () => true });
  assert.equal(inPlaceFresh.stagingPeak, 0);
  assert.equal(inPlaceFresh.targetBytes, bytes, 'the .partial still grows the target by the whole db');
});

test('readsInPlacePredicate: base/ and base.next/ are in place; the live source and non-strings are not', () => {
  const stage = '/tmp/does-not-need-to-exist/stage';
  const baseDir = path.join(stage, 'base');
  const readsInPlace = readsInPlacePredicate(baseDir);
  assert.equal(readsInPlace(path.join(baseDir, 'data', 'core.db')), true, 'under base/');
  assert.equal(readsInPlace(path.join(stage, 'base.next', 'data', 'core.db')), true, 'under base.next/');
  assert.equal(readsInPlace(path.join(stage, 'src-home', 'data', 'core.db')), false, 'the live source, beside both');
  assert.equal(readsInPlace(baseDir), false, 'the root itself is not inside itself');
  assert.equal(readsInPlace(path.join(stage, 'base.next')), false, 'the base.next/ root itself is not inside itself');
  assert.equal(readsInPlace(''), false, 'no path is not in place');
  assert.equal(readsInPlace(undefined), false, 'a missing path is not in place');
  assert.equal(readsInPlace(123), false, 'a non-string path is not in place');
});

// The synthetic home is built ONCE for the whole file and copied per test (see sync-run-helpers.js).
let template = null;

test.before(() => {
  template = buildTemplate();
});

test.after(() => {
  removeTemplate(template);
});
