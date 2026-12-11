'use strict';

// The `migrate --sync` verb -- the run receipt, the `--final` pass, the live-race proof, the
// standalone file proof (sync/file-proof.js) and the low-disk proof. A SYNTHETIC legacy home under
// os.tmpdir() (tests/fixtures/synthetic-home.js) with an injected `homedir`; the run writes ONLY under
// `--stage`.
//
// This file is the sibling of `migrate-sync-run.test.js` (which owns the run/state/lock behaviour, the
// census and snapshot wiring and the source-corruption refusals). The two files share the fixture and
// helpers in tests/fixtures/sync-run-helpers.js; the split exists so each file stays well under the unit
// tier's per-file timeout (the runs are synchronous CPU/IO over a real-shaped home, ~0.5-2.5 s each).

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { applyFiles } = require('../lib/migrate/files');
const { runSyncFileStep } = require('../lib/migrate/sync/file-step');
const { proveFiles } = require('../lib/migrate/sync/file-proof');
const { tmpDir } = require('./helpers');
const {
  buildTemplate, removeTemplate, copyHome, writeCoreDb, walk, syncOpts, planEntry, CURRENT,
} = require('./fixtures/sync-run-helpers');

// The synthetic home is built ONCE for the whole file and copied per test (see sync-run-helpers.js).
let template = null;

test.before(() => {
  template = buildTemplate();
});

test.after(() => {
  removeTemplate(template);
});

test('each run leaves a receipt under runs/<id>, with the per-phase timing, rows and bytes', async (t) => {
  const f = copyHome(template, t, 'sync-receipt-');
  const root = f.base;
  const stage = path.join(root, 'stage');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }, { id: 2, cwd: f.srcRoot, title: 'two' }]);

  const r0 = await runMigrate(syncOpts(f, stage, { checkEqual: true }));
  assert.equal(r0.exitCode, 0, JSON.stringify(r0.refusals));
  const file0 = path.join(stage, 'runs', r0.sync.run, 'receipt.json');
  assert.equal(fs.existsSync(file0), true, `the receipt exists at ${file0}`);
  const rec0 = JSON.parse(fs.readFileSync(file0, 'utf8'));
  assert.equal(rec0.run, r0.sync.run);
  assert.equal(rec0.stage, stage);
  // The verdict is the LOW-DISK proof -- the databases against a DB-only from-scratch run,
  // the files against the current source -- never a second copy of the tree.
  assert.equal(rec0.equal.mode, 'db-full+file-proof', 'the receipt records which proof ran');
  assert.equal(rec0.equal.equal, true, 'a --check-equal receipt records the verdict');
  assert.equal(rec0.equal.dbs.equal, true, 'the databases agree');
  assert.ok(rec0.equal.dbs.checked >= 1, 'at least one database was compared');
  assert.equal(rec0.equal.files.equal, true, 'the files agree');
  assert.ok(rec0.equal.files.checked > 0, 'the file proof checked the planned nodes');
  assert.deepEqual(rec0.equal.files.missing, []);
  assert.deepEqual(rec0.equal.files.extra, []);
  assert.equal(typeof rec0.equal.files.bytesHashed, 'number');
  assert.ok(rec0.phases && rec0.phases.total && typeof rec0.phases.total.ms === 'number', 'the receipt carries the phase timing');
  assert.ok(rec0.dbs.some((d) => d.file === 'core.db'), 'the receipt names the database');
  assert.ok(rec0.dbs.every((d) => typeof d.mode === 'string' && typeof d.rows === 'number'), 'per-DB mode and rows');
  assert.equal(rec0.dbs.find((d) => d.file === 'core.db').rows, 2, 'two rows were written for core.db on run 0');
  assert.ok(rec0.bytes.copied > 0, 'the receipt counts the bytes copied');
  assert.ok(rec0.files && typeof rec0.files.copied === 'number', 'the receipt counts the files');
  assert.ok(rec0.verify, 'the receipt carries the verify verdicts');
  assert.equal(typeof rec0.sourceLiveWrites.count, 'number');

  // `equal.summary` -- one { diff, live_race } per DATABASE file and per FILE category, plus
  // the two totals. Every category is always present with both counts.
  const summary = rec0.equal.summary;
  assert.deepEqual(Object.keys(summary.files).sort(),
    ['archive', 'copy', 'extra', 'link', 'missing', 'mode', 'sqlite-nested', 'transform'], JSON.stringify(summary.files));
  for (const v of Object.values(summary.files)) assert.deepEqual(Object.keys(v).sort(), ['diff', 'live_race']);
  assert.ok(summary.dbs['data/core.db'], `the summary names every database: ${JSON.stringify(summary.dbs)}`);
  assert.deepEqual(summary.dbs['data/core.db'], { diff: 0, live_race: 0 });
  assert.equal(summary.diffTotal, 0, 'an equal run has no diff anywhere');
  assert.equal(summary.liveRaceTotal, 0);
  assert.deepEqual(rec0.equal.liveRace.byClass, {}, 'an equal run names no live-race class');

  // The disk record: the stage's bytes at the end, the lowest free bytes on the stage's filesystem, the
  // floor, and the per-boundary samples.
  assert.ok(rec0.disk && Number.isInteger(rec0.disk.stageBytes) && rec0.disk.stageBytes > 0, JSON.stringify(rec0.disk));
  assert.ok(rec0.disk.lowestFreeBytes === null || Number.isInteger(rec0.disk.lowestFreeBytes));
  assert.equal(rec0.disk.minFreeBytes, 0, 'syncOpts sets the floor to 0 so the ordinary tests never refuse');
  assert.ok(Array.isArray(rec0.disk.samples) && rec0.disk.samples.length >= 1, 'free space was sampled at a phase boundary');
  assert.ok(rec0.disk.samples.every((s) => typeof s.at === 'string' && Number.isInteger(s.freeBytes)));

  // The receipt is never a second copy of the data: no path cell value appears in it.
  const text = fs.readFileSync(file0, 'utf8');
  assert.equal(text.includes(f.srcRoot), false, 'the receipt names no source path');

  // A round that writes one more row reports it.
  writeCoreDb(f.dataDir, [
    { id: 1, cwd: f.srcRoot, title: 'one' },
    { id: 2, cwd: f.srcRoot, title: 'two' },
    { id: 3, cwd: f.srcRoot, title: 'three' },
  ]);
  const r1 = await runMigrate(syncOpts(f, stage));
  assert.equal(r1.exitCode, 0, JSON.stringify(r1.refusals));
  const rec1 = JSON.parse(fs.readFileSync(path.join(stage, 'runs', r1.sync.run, 'receipt.json'), 'utf8'));
  assert.equal(rec1.dbs.find((d) => d.file === 'core.db').rows, 1, 'the round reports the one core.db row it wrote');
  assert.equal(rec1.dbs.find((d) => d.file === 'core.db').mode, 'incremental');
  // The sessions clash and the pinned-dir guard ride the receipt as counts and file names only.
  assert.equal(rec1.sessions.archiveDir, 'legacy-archive/sessions-clash');
  for (const k of ['moved', 'identical', 'prefix', 'divergent', 'archived']) assert.equal(typeof rec1.sessions[k], 'number', k);
  assert.ok(rec1.sessions.divergentList === null || typeof rec1.sessions.divergentList === 'string');
  for (const k of ['folded', 'rewrittenShorter', 'refused', 'redir']) assert.equal(typeof rec1.sessions.indexRows[k], 'number', k);
  assert.ok(rec1.pinnedDirAdopt === null || (typeof rec1.pinnedDirAdopt.unaccounted === 'number'
    && typeof rec1.pinnedDirAdopt.arrivedDuringPlan === 'number'
    && (rec1.pinnedDirAdopt.unaccountedList === null || typeof rec1.pinnedDirAdopt.unaccountedList === 'string')));
});

test('--final reads the stopped source in place, takes no snapshot, and keeps the base', async (t) => {
  const f = copyHome(template, t, 'sync-final-');
  const root = f.base;
  const stage = path.join(root, 'stage');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);

  // A live run first: it leaves base/ (the snapshots) and its id.
  const r0 = await runMigrate(syncOpts(f, stage));
  assert.equal(r0.exitCode, 0, JSON.stringify(r0.refusals));
  const state0 = JSON.parse(fs.readFileSync(path.join(stage, 'state.json'), 'utf8'));
  assert.ok(Object.values(state0.dbs).every((d) => typeof d.baseSnap === 'string'));

  // `--final`: no snapshot (base.next is never created), the base survives, the state keeps its id.
  const r1 = await runMigrate(syncOpts(f, stage, { final: true }));
  assert.equal(r1.exitCode, 0, JSON.stringify(r1.refusals));
  const state1 = JSON.parse(fs.readFileSync(path.join(stage, 'state.json'), 'utf8'));
  assert.equal(state1.baseId, state0.baseId, '--final does not advance the base');
  assert.deepEqual(state1.dbs, state0.dbs, '--final keeps the base paths');
  assert.equal(state1.runs, state0.runs + 1);
  assert.equal(typeof state1.finalAt, 'string');
  assert.equal(fs.existsSync(path.join(stage, 'base.next')), false, '--final takes no snapshot');
  assert.equal(fs.existsSync(path.join(stage, 'base')), true, 'the base directory survives --final');
  assert.equal(r1.sync.sourceLiveWrites.count, 0, 'a stopped source does not change during the pass');

  // And the switch still works after it: the staged target is intact and --from-staged can read it.
  assert.equal(fs.existsSync(path.join(stage, 'target', CURRENT.homeDirName)), true);
});

test('--final refuses when a source database changes during the pass', async (t) => {
  const f = copyHome(template, t, 'sync-final-race-');
  const root = f.base;
  const stage = path.join(root, 'stage');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);

  const engine = require('../lib/migrate/engine');
  const r = await runMigrate(syncOpts(f, stage, {
    final: true,
    // The migrated database is rendered normally, and THEN the stopped source moves behind the pass's
    // back (an mtime bump: the fingerprint was taken when the plan resolved it). `--final` refuses.
    dbMigrator: (args) => {
      const out = engine.migrateDb(args);
      const when = new Date(Date.now() + 5000);
      fs.utimesSync(args.srcPath, when, when);
      return out;
    },
  }));
  assert.equal(r.exitCode, 1, 'a source that moved during --final refuses');
  assert.match(r.refusals.join(' '), /--final: the source database/);
  assert.equal(fs.existsSync(path.join(stage, 'state.json')), false, 'a refused first run advances nothing');
});

test('a sync run writes outside --stage nowhere: not the HOME, not the system temp dir', async (t) => {
  const f = copyHome(template, t, 'sync-outside-');
  const root = f.base;
  const stage = path.join(root, 'stage');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);
  // The system temp dir is where a run that was handed no staging root drops its private copies
  // (run-staging.js). Point os.tmpdir() at an empty directory of our own for the length of the run
  // and assert it stays empty: with the stage named, everything staged belongs under the stage.
  const scratch = path.join(root, 'sys-temp');
  fs.mkdirSync(scratch);
  const before = process.env.TMPDIR;
  process.env.TMPDIR = scratch;
  t.after(() => { if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before; });

  const r = await runMigrate(syncOpts(f, stage, { checkEqual: true }));
  assert.equal(r.exitCode, 0, JSON.stringify(r.refusals));
  assert.deepEqual(fs.readdirSync(scratch), [], 'the run left nothing in the system temp dir');
  assert.deepEqual(walk(f.toHome), [], 'the run left nothing under the injected HOME');
  assert.equal(fs.existsSync(path.join(stage, 'work')), true, 'the run staged under --stage');
});

// ---------------------------------------------------------------------------------------------------
// The low-disk proof. `--check-equal` no longer writes a second full tree into
// <stage>/full (a real home's staged target is many GB); the reference run builds ONLY the databases,
// and the file side is proven against the current source, node by node, by sync/file-proof.js.
// ---------------------------------------------------------------------------------------------------

test('file-proof: a correct staged tree is equal, and each planted defect is named', async (t) => {
  const root = tmpDir(t, 'file-proof-');
  const src = path.join(root, 'src');
  const staged = path.join(root, 'staged');
  fs.mkdirSync(path.join(src, 'dir'), { recursive: true });
  fs.writeFileSync(path.join(src, 'a.txt'), 'hello\n');
  fs.writeFileSync(path.join(src, 'cfg.json'), '{"home":"/legacy/home/data"}\n');
  fs.writeFileSync(path.join(src, 'dir', 'inner.txt'), 'inner\n');
  fs.symlinkSync('a.txt', path.join(src, 'link'));
  const nestedSrc = path.join(src, 'dir', 'nested.db');
  {
    const db = new DatabaseSync(nestedSrc);
    try {
      db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
      db.exec("INSERT INTO t (v) VALUES ('one')");
    } finally {
      db.close();
    }
  }

  const plan = {
    ok: true,
    srcRoot: src,
    dstRoot: staged,
    excludes: new Set(),
    entries: [
      planEntry(path.join(src, 'a.txt'), path.join(staged, 'a.txt'), 'copy'),
      planEntry(path.join(src, 'cfg.json'), path.join(staged, 'cfg.json'), { transform: 'config-json' }),
      planEntry(path.join(src, 'link'), path.join(staged, 'link'), 'copy'),
      planEntry(path.join(src, 'dir'), path.join(staged, 'dir'), 'copy'),
    ],
  };
  const maps = { mapPath: (p) => String(p).split('/legacy/home').join('/new/home'), mapName: (n) => n };
  const build = () => {
    fs.rmSync(staged, { recursive: true, force: true });
    fs.mkdirSync(path.join(root, 'work'), { recursive: true });
    applyFiles(plan, { maps, stagingDir: path.join(root, 'work') });
  };
  const prove = (state = null) => proveFiles({ plan, stagedRoot: staged, realTargetRoot: staged, state, maps });

  build();
  const ok = prove();
  assert.equal(ok.equal, true, JSON.stringify(ok));
  assert.deepEqual({ differ: ok.differ, missing: ok.missing, extra: ok.extra }, { differ: [], missing: [], extra: [] });
  assert.ok(ok.checked >= 5, 'every planned node was checked');
  assert.ok(ok.bytesHashed > 0, 'the proof hashed the copied bytes');
  // The nested database went through VACUUM INTO, so its bytes are NOT the source's: it is compared
  // logically, and that is what keeps this case green.
  assert.notEqual(fs.readFileSync(nestedSrc, 'utf8').length, 0);
  // The transform really rewrote its output (an identity transform would make the case vacuous).
  assert.match(fs.readFileSync(path.join(staged, 'cfg.json'), 'utf8'), /new\/home/);

  // (1) a byte flip in a staged copy -> differ
  fs.writeFileSync(path.join(staged, 'a.txt'), 'hellp\n');
  assert.deepEqual(prove().differ, [{ rel: 'a.txt', why: 'bytes' }]);
  build();

  // (2) a missing staged file -> missing
  fs.rmSync(path.join(staged, 'a.txt'));
  assert.deepEqual(prove().missing, ['a.txt']);
  build();

  // (3) a staged file the plan does not explain -> extra
  fs.writeFileSync(path.join(staged, 'EXTRA.bin'), 'nobody planned me\n');
  assert.deepEqual(prove().extra, ['EXTRA.bin']);
  build();

  // (4) a changed link text -> differ
  fs.rmSync(path.join(staged, 'link'));
  fs.symlinkSync('somewhere-else', path.join(staged, 'link'));
  assert.deepEqual(prove().differ, [{ rel: 'link', why: 'link' }]);
  build();

  // (5) a transform output edited -> differ (re-running the transformer is what proves it)
  fs.writeFileSync(path.join(staged, 'cfg.json'), '{"nope":true}\n');
  assert.deepEqual(prove().differ, [{ rel: 'cfg.json', why: 'transform-output' }]);
  build();

  // (6) a nested SQLite row changed -> differ, compared logically
  {
    const db = new DatabaseSync(path.join(staged, 'dir', 'nested.db'));
    try {
      db.exec("UPDATE t SET v = 'two' WHERE id = 1");
    } finally {
      db.close();
    }
  }
  assert.deepEqual(prove().differ, [{ rel: 'dir/nested.db', why: 'sqlite' }]);
  build();

  // (7) the SOURCE moving after the sync copied it, where NO declared live-write class explains the
  // path, is a DIFFERENCE (`undeclared-live-race`) -- never equal, and never silently forgiven.
  const before = fs.lstatSync(path.join(src, 'a.txt'), { bigint: true });
  const state = {
    files: {
      'a.txt': {
        type: 'file',
        mode: Number(before.mode) & 0o7777,
        size: Number(before.size),
        mtimeNs: String(before.mtimeNs),
        ctimeNs: String(before.ctimeNs),
        ino: String(before.ino),
      },
    },
  };
  fs.appendFileSync(path.join(src, 'a.txt'), 'the live server wrote here\n');
  const raced = prove(state);
  assert.equal(raced.liveRace.count, 0, JSON.stringify(raced));
  assert.deepEqual(raced.differ, [{ rel: 'a.txt', why: 'undeclared-live-race' }]);
  assert.equal(raced.categories.copy.diff, 1, 'the undeclared race is a diff in its category');
  assert.equal(raced.categories.copy.live_race, 0);
  assert.equal(raced.equal, false, 'a race no class explains is not equal');
});

test('file-proof: a DECLARED-class source race is a live race, named by its class', async (t) => {
  const root = tmpDir(t, 'file-proof-class-');
  const src = path.join(root, 'src');
  const staged = path.join(root, 'staged');
  // `data/scrollback/...` is a declared live-write class (live-writes.js): a terminal snapshot the
  // running services write. A source file there that moves under the run is explained, so it is a live
  // race, never a difference.
  fs.mkdirSync(path.join(src, 'data', 'scrollback'), { recursive: true });
  fs.writeFileSync(path.join(src, 'data', 'scrollback', 'frame-1'), '{"frame":1}\n');
  const plan = {
    ok: true,
    srcRoot: src,
    dstRoot: staged,
    excludes: new Set(),
    entries: [
      planEntry(path.join(src, 'data'), path.join(staged, 'data'), 'copy'),
      planEntry(path.join(src, 'data', 'scrollback'), path.join(staged, 'data', 'scrollback'), 'copy'),
    ],
  };
  const maps = { mapPath: (p) => String(p), mapName: (n) => n };
  fs.rmSync(staged, { recursive: true, force: true });
  fs.mkdirSync(path.join(root, 'work'), { recursive: true });
  applyFiles(plan, { maps, stagingDir: path.join(root, 'work') });

  const srcFile = path.join(src, 'data', 'scrollback', 'frame-1');
  const before = fs.lstatSync(srcFile, { bigint: true });
  const state = {
    files: {
      'data/scrollback/frame-1': {
        type: 'file',
        mode: Number(before.mode) & 0o7777,
        size: Number(before.size),
        mtimeNs: String(before.mtimeNs),
        ctimeNs: String(before.ctimeNs),
        ino: String(before.ino),
      },
    },
  };
  fs.appendFileSync(srcFile, 'the running server wrote here\n');
  const raced = proveFiles({ plan, stagedRoot: staged, realTargetRoot: staged, state, maps });
  assert.equal(raced.equal, true, JSON.stringify(raced));
  assert.deepEqual(raced.differ, [], 'a declared-class race is never a difference');
  assert.equal(raced.liveRace.count, 1);
  assert.deepEqual(raced.liveRace.paths, ['data/scrollback/frame-1']);
  assert.deepEqual(raced.liveRace.byClass, { scrollback: 1 }, 'the race names its declared class');
  assert.equal(raced.categories.copy.live_race, 1, 'the live race is counted in its category');
  assert.equal(raced.categories.copy.diff, 0);
});

test('check-equal proves the files without a second copy, and keeps <stage>/full/ database-only', async (t) => {
  const f = copyHome(template, t, 'sync-full-');
  const root = f.base;
  const stage = path.join(root, 'stage');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);

  const r = await runMigrate(syncOpts(f, stage, {
    checkEqual: true,
    // The one difference this run plants: a staged file nothing in the plan (or the manifest) explains.
    fileApplier: (ctx) => {
      const out = runSyncFileStep(ctx, { prev: null, holder: null });
      fs.writeFileSync(path.join(ctx.targetRoot, 'EXTRA.bin'), 'nobody planned me\n');
      return out;
    },
  }));
  assert.equal(r.exitCode, 1, JSON.stringify(r.refusals));
  assert.match(r.refusals.join(' '), /differs from a fresh database render/);
  assert.match(r.refusals.join(' '), /1 extra/);
  assert.equal(r.sync.equal.equal, false);
  assert.deepEqual(r.sync.equal.files.extra, ['EXTRA.bin']);
  assert.deepEqual(r.sync.equal.files.differ, []);
  assert.equal(r.sync.equal.dbs.equal, true, 'the databases still agree');

  // The reference tree is KEPT on a difference, and holds only databases (plus the run's own `migrate/`
  // bookkeeping): no second copy of the file tree was ever written, on a real home or here.
  const fullHome = path.join(stage, 'full', CURRENT.homeDirName);
  const files = walk(fullHome).filter((p) => fs.statSync(p).isFile());
  assert.ok(files.length > 0, 'the reference run wrote its databases');
  const nonDb = files.filter((p) => !p.endsWith('.db') && !p.includes(`${path.sep}migrate${path.sep}`));
  assert.deepEqual(nonDb, [], `the reference run wrote no non-database file: ${nonDb.join(', ')}`);
  assert.ok(files.some((p) => p.endsWith('core.db')), 'the reference run rendered the databases from scratch');
  assert.equal(fs.existsSync(path.join(fullHome, 'receipt.json')), false, 'no run receipt in the reference tree');
  assert.equal(fs.existsSync(path.join(fullHome, 'migrated-from.json')), false, 'no run receipt in the reference tree');
});

test('a source that moves under the run is a live race, never a difference', async (t) => {
  const f = copyHome(template, t, 'sync-race-');
  const root = f.base;
  const stage = path.join(root, 'stage');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);
  // `data/scrollback/...` is a declared live-write class (live-writes.js): the running services write
  // their terminal snapshots there, so a source file that moves under the run is explained.
  const racy = path.join(f.dataDir, 'scrollback', 'frame-1');
  fs.mkdirSync(path.dirname(racy), { recursive: true });
  fs.writeFileSync(racy, '{"frame":1}\n');

  // Run 1: the ordinary sync. It records the (size, mtimeNs, ctimeNs, ino) of every source path it
  // copied, which is the record run 2's proof races the source against.
  const r0 = await runMigrate(syncOpts(f, stage));
  assert.equal(r0.exitCode, 0, JSON.stringify(r0.refusals));
  const state0 = JSON.parse(fs.readFileSync(path.join(stage, 'state.json'), 'utf8'));
  assert.ok(state0.files.files['data/scrollback/frame-1'], 'run 1 recorded the source path');

  // Run 2: the live legacy server writes into its own file AFTER the sync copied it, so the staged copy
  // holds the older version by construction. The proof must report a live race -- never equal, never a
  // difference (the run cannot be blamed for what the source did under it).
  const r = await runMigrate(syncOpts(f, stage, {
    checkEqual: true,
    fileApplier: (ctx) => {
      const out = runSyncFileStep(ctx, { prev: state0.files, holder: null });
      fs.appendFileSync(racy, 'the live server wrote here\n');
      return out;
    },
  }));
  assert.equal(r.exitCode, 0, JSON.stringify(r.refusals));
  assert.equal(r.sync.equal.equal, true, 'a live race is not a difference');
  assert.equal(r.sync.equal.files.liveRace.count, 1, JSON.stringify(r.sync.equal.files));
  assert.deepEqual(r.sync.equal.files.liveRace.paths, ['data/scrollback/frame-1']);
  assert.deepEqual(r.sync.equal.files.differ, []);
  // The receipt names the declared class of the race, and the summary counts it in its category.
  assert.deepEqual(r.sync.equal.liveRace.byClass, { scrollback: 1 }, JSON.stringify(r.sync.equal.liveRace));
  assert.equal(r.sync.equal.summary.files.copy.live_race, 1);
  assert.equal(r.sync.equal.summary.liveRaceTotal, 1);
  assert.equal(r.sync.equal.summary.diffTotal, 0, 'a declared-class race is never a diff');
  const rec = JSON.parse(fs.readFileSync(path.join(stage, 'runs', r.sync.run, 'receipt.json'), 'utf8'));
  assert.equal(rec.equal.files.liveRace.count, 1, 'the receipt lists the live race');
  assert.deepEqual(rec.equal.liveRace.byClass, { scrollback: 1 }, 'the receipt names the class');
});

// a source race NO declared live-write class explains is a DIFFERENCE, not a live race -- the
// run is not equal (nothing accounts for why the source moved).
test('an undeclared source race counts as a difference, and the run is not equal', async (t) => {
  const f = copyHome(template, t, 'sync-race-undeclared-');
  const root = f.base;
  const stage = path.join(root, 'stage');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);
  // `data/transcript-pins/README` is NOT one of live-writes.js's declared classes.
  const racy = path.join(f.dataDir, 'transcript-pins', 'README');

  const r0 = await runMigrate(syncOpts(f, stage));
  assert.equal(r0.exitCode, 0, JSON.stringify(r0.refusals));
  const state0 = JSON.parse(fs.readFileSync(path.join(stage, 'state.json'), 'utf8'));

  const r = await runMigrate(syncOpts(f, stage, {
    checkEqual: true,
    fileApplier: (ctx) => {
      const out = runSyncFileStep(ctx, { prev: state0.files, holder: null });
      fs.appendFileSync(racy, 'the live server wrote here\n');
      return out;
    },
  }));
  assert.equal(r.exitCode, 1, 'an unexplained source race fails the run');
  assert.equal(r.sync.equal.equal, false);
  assert.equal(r.sync.equal.files.liveRace.count, 0, 'nothing explains this race, so it is not a live race');
  // `transcript-pins` is an ARCHIVE-class name (files.js carries it to `<target>/legacy-archive/`), so the
  // differ is named by its staged rel path and counted in the `archive` category, not `copy`.
  assert.deepEqual(r.sync.equal.files.differ, [{ rel: 'legacy-archive/data/transcript-pins/README', why: 'undeclared-live-race' }]);
  assert.equal(r.sync.equal.summary.files.archive.diff, 1);
  assert.equal(r.sync.equal.summary.files.copy.diff, 0);
  assert.equal(r.sync.equal.summary.diffTotal, 1);
  assert.equal(r.sync.equal.summary.liveRaceTotal, 0);
  assert.match(r.refusals.join(' '), /1 differ/, JSON.stringify(r.refusals));
});

// the low-disk floor. `--min-free-gb <n>` (default 150 GiB) stops the run at its next phase
// boundary, and never starts the `--check-equal` DB-only render when starting it would cross the floor
// -- the equality proof is never skipped silently. `statfs` is the test seam.
test('a low free-space floor refuses before the --check-equal DB run starts, never skipping it', async (t) => {
  const f = copyHome(template, t, 'sync-lowdisk-');
  const root = f.base;
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);
  const GIB = 1024 ** 3;

  // (a) free space already below the floor at START: the run refuses at the first phase
  // boundary, BEFORE the snapshot phase writes anything -- no base.next, no work, no target.
  const stageA = path.join(root, 'stage-a');
  const rA = await runMigrate(syncOpts(f, stageA, {
    checkEqual: true,
    minFreeGb: 10,
    statfs: () => ({ bsize: 4096, bavail: 1024 * 1024 }), // 4 GiB free, below the 10 GiB floor
  }));
  assert.equal(rA.exitCode, 1, JSON.stringify(rA.refusals));
  assert.equal(rA.ok, false);
  assert.match(rA.refusals.join(' '), /low_disk: 4\.0 GB free < floor 10\.0 GB/, JSON.stringify(rA.refusals));
  assert.equal(fs.existsSync(path.join(stageA, 'full')), false, 'the reference DB run never started');
  assert.equal(fs.existsSync(path.join(stageA, 'state.json')), false, 'a refused run advances nothing');
  assert.equal(fs.existsSync(path.join(stageA, 'base.next')), false, 'the start refusal precedes the snapshot');
  assert.equal(fs.existsSync(path.join(stageA, 'work')), false, 'the start refusal precedes the staging dir');
  assert.equal(fs.existsSync(path.join(stageA, 'target')), false, 'the start refusal precedes the target');
  const recA = JSON.parse(fs.readFileSync(path.join(stageA, 'runs', rA.sync.run, 'receipt.json'), 'utf8'));
  assert.match(recA.refusals.join(' '), /low_disk:/);
  assert.equal(recA.disk.lowestFreeBytes, 4 * GIB, 'the receipt records the low free bytes it saw');
  assert.equal(recA.disk.minFreeBytes, 10 * GIB);
  assert.deepEqual(recA.disk.samples, [{ at: 'start', freeBytes: 4 * GIB }], 'the start sample is the only one');

  // (b) free space ABOVE the floor, but the DB-only render would cross it: the estimate (the base.next
  // database sizes) is what refuses, at the boundary just before that render.
  const stageB = path.join(root, 'stage-b');
  const rB = await runMigrate(syncOpts(f, stageB, {
    checkEqual: true,
    minFreeGb: 10,
    statfs: () => ({ bsize: 4096, bavail: 10 * 262144 + 2 }), // 10 GiB + 8 KiB free
  }));
  assert.equal(rB.exitCode, 1, JSON.stringify(rB.refusals));
  assert.match(rB.refusals.join(' '), /low_disk: 10\.0 GB free < floor 10\.0 GB/, JSON.stringify(rB.refusals));
  assert.equal(fs.existsSync(path.join(stageB, 'full')), false, 'the reference DB run never started');

  // (c) free space ABOVE the floor at START, below it at the after-run boundary: the run does the
  // snapshot phase (base.next exists) and refuses at its next phase boundary -- before the DB run.
  const stageC = path.join(root, 'stage-c');
  let calls = 0;
  const rC = await runMigrate(syncOpts(f, stageC, {
    checkEqual: true,
    minFreeGb: 10,
    statfs: () => (++calls === 1
      ? { bsize: 4096, bavail: 12 * 262144 } // the start sample: 12 GiB free, above the floor
      : { bsize: 4096, bavail: 1024 * 1024 }), // every later boundary: 4 GiB free, below it
  }));
  assert.equal(rC.exitCode, 1, JSON.stringify(rC.refusals));
  assert.match(rC.refusals.join(' '), /low_disk: 4\.0 GB free < floor 10\.0 GB/, JSON.stringify(rC.refusals));
  assert.equal(fs.existsSync(path.join(stageC, 'base.next')), true, 'the snapshot phase ran before the boundary');
  assert.equal(fs.existsSync(path.join(stageC, 'full')), false, 'the reference DB run never started');
  assert.equal(fs.existsSync(path.join(stageC, 'state.json')), false, 'a refused run advances nothing');
  const recC = JSON.parse(fs.readFileSync(path.join(stageC, 'runs', rC.sync.run, 'receipt.json'), 'utf8'));
  assert.equal(recC.disk.lowestFreeBytes, 4 * GIB, JSON.stringify(recC.disk));
  assert.deepEqual(recC.disk.samples.map((s) => s.at), ['start', 'after-run'], 'both boundaries were sampled');
});
