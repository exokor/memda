'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The run's OWN staging root (lib/migrate/run-staging.js), and the disk-space pre-check that has to
// pass before the first write under the target.
//
// The defect this file pins: an `--apply` staged FULL private copies of the source databases
// (`withStagedSource` / `stageSource`: the db plus its `-wal`, sealed
// provider-key rows inside) into the SYSTEM TEMP FOLDER -- `os.tmpdir()` -- because the only caller
// that ever named a staging root was the rehearsal (`rehearse.js:420`). Everything else (census, the
// plan stage, verify-dbs, the provider-key count, the receipt count) fell back to the temp dir.
//
// What is pinned here:
//   (a) during a real-shape `--apply`, NOT ONE file or directory is created under the system temp
//       dir, and every staged copy is observed under the run's own staging root;
//   (b) after a FAILED verify, the staging root is gone and the system temp dir is still untouched;
//   (c) a refusal that happens AFTER the root was created leaves no directory under `--home`;
//   (d) the root is 0700 and a staged file inside it 0600 (`copyFileSync` keeps the SOURCE's mode);
//   (e) the disk pre-check refuses before anything is written when the target's free space is below
//       what the run needs, naming both numbers and the path, and passes (printing its line) when it
//       is not;
//   (f) the SIGINT/SIGTERM cleanup handler removes the root, uninstalls itself and then re-raises the
//       signal with its default disposition (unit-tested: a real signal cannot be delivered to this
//       process without killing the test runner).
//
// A DRY RUN owns a root too (a private `mkdtemp` under the system temp dir, or a child of
// `--staging-dir`), with the same modes and the same cleanup: migrate-dryrun-staging.test.js pins
// that end to end, including the `--staging-dir` refusals and the pre-switch pending-work count.
//
// Safety: every fixture is SYNTHETIC, built under `fs.mkdtempSync(os.tmpdir())` through
// tests/fixtures/synthetic-home.js (which refuses to build anywhere else), asserted to live under
// the system temp dir before the first write. Nothing here opens, lists or writes a real data home or
// state/cache dir; no port is bound, no service is started, no network call is made (the run's own
// service/exec/integration seams are injected). Fixture names are invented, and every brand-spelled
// expectation comes from ../lib/brand.js -- never a literal -- because this file is published and the
// oss export renames the CURRENT brand.

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate, formatMigrate } = require('../lib/migrate');
const { createRunStaging, installSignalCleanup, estimateRunBytes, planRunDiskSpace, STAGE_DIR_PREFIX, SIGNALS } = require('../lib/migrate/run-staging');
const mapsModule = require('../lib/migrate/maps');
const { CURRENT, LEGACY } = require('../lib/brand');
const { stoppedCheckout, tmpDir } = require('./helpers');
const { buildRealShapedHome } = require('./fixtures/synthetic-home');

const DATA_DIR_NAME = 'data';
// The two settings a real `--apply` needs stated (pinned-defaults.js refuses an assumed default):
// TEST-NET hosts only; nothing resolves or connects.
const ENV_PINS = 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n';

// ------------------------------------------------------------------------------------------------
// fixture + seams (the real-shape home migrate-wal-source.test.js drives, and the same stubs)
// ------------------------------------------------------------------------------------------------

function fixture(t, options = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-stage-')));
  assert.equal(path.dirname(base), fs.realpathSync(os.tmpdir()), 'the fixture root is under os.tmpdir()');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const home = buildRealShapedHome({ base, ...options });
  fs.writeFileSync(path.join(home.dataDir, '.env'), ENV_PINS);
  // The legacy checkout the pinned defaults are read from (its telemetry/feedback default comes out of
  // it): the product directory name is the brand map's own spelling, never a literal.
  const productDir = path.join(home.legacySource, LEGACY.spellings[8]);
  fs.mkdirSync(productDir, { recursive: true });
  fs.writeFileSync(path.join(productDir, 'package.json'), '{ "name": "legacy" }\n');
  return home;
}

function applyOptions(f, extra = {}) {
  return {
    from: f.srcRoot,
    home: f.toHome,
    verb: 'apply',
    homedir: f.toHome,
    platform: 'linux',
    port: 4599,
    legacySource: f.legacySource,
    integrations: {
      planIntegrations: () => ({ items: [], refusals: [] }),
      applyIntegrations: () => ({ applied: [], backedUp: [] }),
      finalizeIntegrations: () => ({ removed: [] }),
      rollbackIntegrations: () => ({ restored: [] }),
    },
    service: { startService: async () => ({ running: true, pid: 4242 }), stopService: async () => ({ stopped: true }) },
    exec: (file, args = []) => (args.includes('is-active') ? { status: 0, stdout: 'inactive\n', stderr: '' } : { status: 0, stdout: '', stderr: '' }),
    log: () => {},
    ...stoppedCheckout(f.base),
    ...extra,
  };
}

const targetRootOf = (f) => path.join(f.toHome, CURRENT.homeDirName);
const targetDataDirOf = (f) => path.join(targetRootOf(f), DATA_DIR_NAME);

// A private temp dir for one test: `os.tmpdir()` (and so every default staging directory a run would
// create) resolves to it for the duration. It is made from the REAL temp dir, before TMPDIR moves, and
// put back afterwards. The run is expected to create NOTHING here -- that is what (a) and (b) assert.
function watchTmp(t) {
  const watched = tmpDir(t, 'migrate-stage-watch-');
  const saved = { TMPDIR: process.env.TMPDIR, SQLITE_TMPDIR: process.env.SQLITE_TMPDIR };
  process.env.TMPDIR = watched;
  delete process.env.SQLITE_TMPDIR;
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  return watched;
}

// An fs seam that RECORDS what the run writes where: every directory it creates, every copy it makes
// and every mode it sets. That is how "every staged copy is under the run's root" is observed while
// the copies are alive (they are removed again inside the same call), and it is the only way to see a
// staged FILE's mode at all.
function recordingFs(calls) {
  const record = (kind, target) => { calls.push({ kind, target: typeof target === 'string' ? path.resolve(target) : target }); };
  return {
    ...fs,
    mkdtempSync: (prefix, ...rest) => {
      const dir = fs.mkdtempSync(prefix, ...rest);
      record('mkdtemp', dir);
      return dir;
    },
    mkdirSync: (dir, ...rest) => {
      const made = fs.mkdirSync(dir, ...rest);
      record('mkdir', dir);
      return made;
    },
    copyFileSync: (src, dst, ...rest) => {
      const out = fs.copyFileSync(src, dst, ...rest);
      record('copy', dst);
      return out;
    },
    chmodSync: (file, mode) => {
      calls.push({ kind: 'chmod', target: path.resolve(file), mode });
      return fs.chmodSync(file, mode);
    },
  };
}

const under = (parent, child) => child === parent || child.startsWith(`${parent}${path.sep}`);

// A NARROW spy on the core module's `mkdtempSync`, for the one staging path that carries no `fs` seam:
// `files.js` reaches nested-sqlite.js's `snapshotDatabase({ src, dst, stagingDir })` (nested-sqlite.js:205)
// and verify.js reaches `withStagedSource(srcPath, stagingDir, …)` (verify.js:1005) WITHOUT the run's
// `fsImpl`, so those private copies are made with `node:fs` itself. The wrapper records and delegates,
// is installed for exactly one run, and is restored in `finally`, so nothing else in this file sees it.
async function withMkdtempSpy(run) {
  const coreFs = require('node:fs');
  const original = coreFs.mkdtempSync;
  const made = [];
  coreFs.mkdtempSync = (prefix, ...rest) => {
    const dir = original.call(coreFs, prefix, ...rest);
    made.push(path.resolve(dir));
    return dir;
  };
  try {
    return { made, result: await run() };
  } finally {
    coreFs.mkdtempSync = original;
  }
}


// The run's staging root as it stands on disk, read from `--home` (the run's own result object is not
// assigned yet while a step boundary is being sampled).
function stageRootIn(home) {
  const name = fs.readdirSync(home).find((entry) => entry.startsWith(STAGE_DIR_PREFIX));
  return name ? path.join(home, name) : null;
}

// ------------------------------------------------------------------------------------------------
// (a) + (d): a real-shape apply stages NOTHING in the system temp dir, and everything under the run's
// own root -- 0700, with the staged files 0600
// ------------------------------------------------------------------------------------------------

test('run staging: a real apply creates nothing in the system temp dir and stages under its own 0700 root', async (t) => {
  const f = fixture(t);
  const watched = watchTmp(t);
  const calls = [];
  const seen = [];

  const result = await runMigrate(applyOptions(f, {
    fs: recordingFs(calls),
    // Samples taken at two step boundaries: `preflight` is BEFORE the census (the provider-key read has
    // already staged the brain by then, which is what creates the root), `transform-dbs` is after the
    // target data dir exists.
    crash: (name) => {
      if (!['preflight', 'transform-dbs'].includes(name)) return;
      const dir = stageRootIn(f.toHome);
      seen.push({ name, dir, exists: Boolean(dir), mode: dir ? fs.statSync(dir).mode & 0o777 : null });
    },
  }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(result.ok, true);

  // The run owns a root, it is the run's (not the caller's), and it is inside `--home`.
  assert.equal(result.staging.owner, 'run');
  const root = result.staging.dir;
  assert.ok(root && root.startsWith(`${f.toHome}${path.sep}`), `the staging root is under --home: ${root}`);
  assert.ok(path.basename(root).startsWith(STAGE_DIR_PREFIX), path.basename(root));

  // (a) nothing at all was created in the system temp dir, before, during or after.
  assert.deepEqual(fs.readdirSync(watched), [], 'the system temp dir is untouched');

  // Every directory the run made and every copy it wrote is inside the run's own tree: the staging
  // root for the staged copies, the target root for the migrated files. NOTHING in the temp dir.
  const outside = calls.filter((call) => call.kind !== 'chmod').filter((call) => !(under(root, call.target) || under(targetRootOf(f), call.target)));
  assert.deepEqual(outside, [], 'every directory and copy the run made is under its own root or the target');
  assert.ok(calls.some((call) => call.kind === 'mkdtemp' && under(root, call.target)), 'the staged copies are made under the run root');
  assert.ok(calls.some((call) => call.kind === 'copy' && under(root, call.target)), 'a staged copy of a source database lives under the run root');

  // (d) the root is 0700 while the run owns it, and every staged FILE is chmodded 0600 (a
  // `copyFileSync` would otherwise hand the copy the SOURCE's mode).
  assert.deepEqual(seen.map((sample) => sample.exists), [true, true], JSON.stringify(seen));
  assert.deepEqual(seen.map((sample) => sample.mode), [0o700, 0o700], JSON.stringify(seen));
  const stagedFiles = calls.filter((call) => call.kind === 'chmod' && call.mode === 0o600);
  assert.ok(stagedFiles.length > 0, 'at least one staged file was made owner-only');
  assert.ok(stagedFiles.every((call) => under(root, call.target) || under(targetDataDirOf(f), call.target)), JSON.stringify(stagedFiles));

  // And the run's directory goes with the run.
  assert.equal(fs.existsSync(root), false, 'the staging root is removed with the run');
  assert.deepEqual(fs.readdirSync(f.toHome), [CURRENT.homeDirName], 'only the migrated install is left under --home');
});

// ------------------------------------------------------------------------------------------------
// (a') an UNDECLARED nested database: the file step snapshots it (files.js `copyEntry` →
// `snapshotDatabase`), and that snapshot's private copy is staged under the run root too
// ------------------------------------------------------------------------------------------------

// The nested file's name inside the carried directory. Invented, and not a manifest key: the file step
// finds it by its SQLite header, not by name (`files.js` `hasSqliteMagic`).
const NESTED_DB = 'nested-notes.db';
// A carried directory that is NOT the brain dir: `scratch` is a `copy`-class data-level entry
// (file-classes.json), and nothing about the brain layout can be confused by it.
const CARRIED_DIR = 'scratch';

test('run staging: an undeclared nested database is snapshotted under the run root, never in the temp dir', async (t) => {
  const f = fixture(t);
  // A REAL database inside a directory the file step copies whole: a byte copy of a hot SQLite file is
  // the classic way to corrupt a copy, so the file step SNAPSHOTS it (VACUUM INTO) from a private copy.
  const rel = `${DATA_DIR_NAME}/${CARRIED_DIR}/${NESTED_DB}`;
  const nested = path.join(f.srcRoot, DATA_DIR_NAME, CARRIED_DIR, NESTED_DB);
  fs.mkdirSync(path.dirname(nested), { recursive: true });
  const db = new DatabaseSync(nested);
  try {
    db.exec("CREATE TABLE turns (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO turns (note) VALUES ('a'), ('b'), ('c');");
  } finally {
    db.close();
  }
  // The control fixture is built BEFORE `TMPDIR` moves: its base directory is a `mkdtemp` under the
  // system temp dir, and it must not appear in the watched directory (see the last assertions).
  const g = fixture(t);
  const watched = watchTmp(t);
  let root = null;

  const { made, result } = await withMkdtempSpy(async () => runMigrate(applyOptions(f, {
    // The file step's own boundary: by then the nested snapshot has been taken (transform-files), and
    // the run root still exists.
    crash: (name) => { if (name === 'transform-files') root = stageRootIn(f.toHome); },
  })));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(result.filesVerify.ok, true, JSON.stringify(result.filesVerify));

  // The run reports the nested database as a SNAPSHOT (counts only: its rel, and the cell counts).
  assert.equal(result.files.applied.snapshotted, 1, `snapshotted: ${JSON.stringify(result.files.applied)}`);
  const reported = result.nestedDbs.find((item) => item.rel === rel);
  assert.ok(reported, `the run reports the nested database: ${JSON.stringify(result.nestedDbs)}`);

  // It arrived as ONE consistent file, with no journal sidecar (the snapshot is not a byte copy).
  const target = path.join(targetRootOf(f), rel);
  assert.equal(fs.existsSync(target), true, 'the nested database is carried to the target');
  assert.equal(fs.existsSync(`${target}-wal`), false, 'no -wal beside the target snapshot');
  assert.equal(fs.existsSync(`${target}-shm`), false, 'no -shm beside the target snapshot');

  // Its private read copy was staged under the RUN's root -- the file step's own `files-stage` child --
  // and not one byte was created in the system temp dir.
  assert.ok(root, 'the run owned a staging root while the file step ran');
  const filesStage = path.join(root, 'files-stage');
  assert.ok(made.some((dir) => under(filesStage, dir)), `the snapshot was staged under ${filesStage}: ${JSON.stringify(made)}`);
  assert.deepEqual(made.filter((dir) => under(watched, dir)), [], 'no private copy was staged in the system temp dir');
  assert.deepEqual(fs.readdirSync(watched), [], 'the system temp dir is untouched');

  // And the run's directory goes with the run.
  assert.equal(fs.existsSync(root), false, 'the staging root is removed with the run');
  assert.deepEqual(fs.readdirSync(f.toHome), [CURRENT.homeDirName], 'only the migrated install is left under --home');

  // The control, same real-shape home with no nested database: the file step stages nothing at all, so
  // the observation above is caused by the nested database rather than by something else in the home.
  const control = await withMkdtempSpy(async () => runMigrate(applyOptions(g)));
  assert.equal(control.result.exitCode, 0, control.result.refusals.join('; '));
  assert.equal(control.result.files.applied.snapshotted, 0, `nothing is snapshotted: ${JSON.stringify(control.result.files.applied)}`);
  const controlStage = path.join(control.result.staging.dir, 'files-stage');
  assert.equal(control.made.some((dir) => under(controlStage, dir)), false, `nothing is staged under ${controlStage}: ${JSON.stringify(control.made)}`);
  assert.deepEqual(fs.readdirSync(watched), [], 'the system temp dir is untouched by the control run too');
});

// ------------------------------------------------------------------------------------------------
// (b) a FAILED verify: the staging root is gone and the temp dir is still untouched
// ------------------------------------------------------------------------------------------------

test('run staging: a failed verify removes the run root and leaves the system temp dir untouched', async (t) => {
  const f = fixture(t);
  const watched = watchTmp(t);
  const calls = [];
  let root = null;

  const result = await runMigrate(applyOptions(f, {
    fs: recordingFs(calls),
    // The verify failure is injected the way a real one arrives: the TARGET is not what the migration
    // wrote (a tampered copy is exactly what verify-dbs exists to catch), so the run refuses with the
    // target already written -- i.e. AFTER every staged copy was made.
    crash: (name) => {
      if (name !== 'transform-dbs') return;
      root = stageRootIn(f.toHome);
      // The migrated brain, named the way the run names it (the brand map may rename the file).
      const migrated = mapsModule.createMaps({ legacy: LEGACY, current: CURRENT, fromHome: f.fromHome, toHome: f.toHome }).mapName(path.basename(f.brainPath));
      fs.writeFileSync(path.join(targetDataDirOf(f), migrated), 'not a database any more\n');
    },
  }));

  assert.equal(result.exitCode, 1, result.refusals.join('; '));
  assert.equal(result.partial, true, 'the target was written');
  assert.ok(root && fs.existsSync(root) === false, 'the run root is gone after the failed verify');
  assert.ok(calls.some((call) => call.kind === 'copy' && under(root, call.target)), 'the run really did stage copies under its root');
  assert.deepEqual(fs.readdirSync(watched), [], 'the system temp dir is untouched');
});

// ------------------------------------------------------------------------------------------------
// (c) a refusal AFTER the root was created leaves no directory under --home
// ------------------------------------------------------------------------------------------------

test('run staging: a refusal after the root was created leaves no directory under --home', async (t) => {
  const f = fixture(t, { extraUnclassified: true });
  const watched = watchTmp(t);
  // An unclassified data-dir entry refuses at the plan stage: the census and the provider-key read have
  // already run by then, so the run's root exists and must be taken away again.
  const calls = [];

  const result = await runMigrate(applyOptions(f, { fs: recordingFs(calls) }));

  assert.equal(result.exitCode, 1, result.refusals.join('; '));
  assert.equal(result.partial, false, 'nothing was written under the target');
  assert.ok(calls.some((call) => call.kind === 'mkdir' && path.basename(call.target).startsWith(STAGE_DIR_PREFIX)), 'the run did create its staging root');
  assert.deepEqual(fs.readdirSync(f.toHome), [], 'nothing at all is left under --home');
  assert.deepEqual(fs.readdirSync(watched), [], 'and nothing in the system temp dir');
});

// ------------------------------------------------------------------------------------------------
// (e) the disk-space pre-check
// ------------------------------------------------------------------------------------------------

// A stubbed `statfsSync`: `available` bytes on every filesystem, and the dirs it was asked about.
function fixedFreeSpace(available, asked = []) {
  return (dir) => {
    asked.push(dir);
    return { bsize: 4096, blocks: 0, bfree: 0, bavail: Math.floor(available / 4096), files: 0, ffree: 0 };
  };
}

test('run staging: the disk pre-check refuses before any write when the target has too little space', async (t) => {
  const f = fixture(t);
  const asked = [];

  const result = await runMigrate(applyOptions(f, { statfs: fixedFreeSpace(4096, asked) }));

  assert.equal(result.exitCode, 1, result.refusals.join('; '));
  assert.equal(result.ok, false);
  assert.equal(result.partial, false, 'the refusal happens before the first write under the target');
  assert.equal(fs.existsSync(targetRootOf(f)), false, 'nothing at all was written under the target');

  // The numbers are the run's own: need = what it writes + the staged peak + the margin.
  const disk = result.disk;
  assert.equal(disk.need, disk.targetBytes + disk.stagingPeak + disk.margin);
  assert.equal(disk.checks.length, 1);
  assert.equal(disk.checks[0].name, 'target');
  assert.equal(disk.checks[0].available, 4096);
  assert.ok(asked.length > 0 && under(f.toHome, asked[0]), `the free space was read on the target's filesystem: ${asked[0]}`);

  const refusal = result.refusals.join('; ');
  assert.match(refusal, /not enough disk space/);
  assert.ok(refusal.includes('has 4096 byte(s) free'), refusal);
  assert.ok(refusal.includes(`needs ${disk.need}`), refusal);
  assert.ok(refusal.includes(disk.checks[0].path), refusal);
  assert.match(formatMigrate(result), /disk: need=\d+ \(target=\d+ staging-peak=\d+\) available=4096/);

  // The same fixture, with room: the run proceeds (so the refusal really was the disk check), prints
  // one count line, and carries the same numbers on the result.
  const ok = await runMigrate(applyOptions(f, { statfs: fixedFreeSpace(2 ** 50) }));
  assert.equal(ok.exitCode, 0, ok.refusals.join('; '));
  assert.equal(ok.disk.need, ok.disk.targetBytes + ok.disk.stagingPeak + ok.disk.margin);
  assert.equal(ok.disk.checks[0].available, 2 ** 50);
  assert.ok(ok.disk.stagingPeak > 0, 'the staged peak is a real number');
  assert.match(formatMigrate(ok), new RegExp(`disk: need=${ok.disk.need} \\(target=${ok.disk.targetBytes} staging-peak=${ok.disk.stagingPeak}\\) available=${2 ** 50}`));
});

test('run staging: the disk pre-check counts every planned database and the peak of the staged copies', (t) => {
  const base = tmpDir(t, 'migrate-stage-estimate-');
  const src = path.join(base, 'core.db');
  fs.writeFileSync(src, Buffer.alloc(4096));
  fs.writeFileSync(`${src}-wal`, Buffer.alloc(512));
  const dir = path.join(base, 'carried');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.txt'), Buffer.alloc(100));
  fs.writeFileSync(path.join(dir, 'b.txt'), Buffer.alloc(200));
  const transform = path.join(base, 'settings.env');
  fs.writeFileSync(transform, Buffer.alloc(50));

  const estimate = estimateRunBytes({
    dbEntries: [{ entry: { src } }, { entry: { src: path.join(base, 'brain.db') } }],
    filePlan: {
      entries: [
        { action: 'db', src },
        { action: 'skip', src: path.join(base, 'memda.pid') },
        { action: 'rebuild', src: path.join(base, 'cache') },
        { action: 'copy', src: dir },
        { action: { transform: 'dotenv' }, src: transform },
      ],
    },
  });

  assert.equal(estimate.dbs, 2);
  assert.equal(estimate.stagingPeak, 4096 + 512, 'one database is staged at a time: the peak, not the sum');
  // The two databases (one of them missing, so 0 bytes) plus the copied tree and the transformed file;
  // the `db` entry is counted once (by the engine), and `skip`/`rebuild` write nothing.
  assert.equal(estimate.targetBytes, 4096 + 512 + 0 + 300 + 50);
  // No clone credit and no overlap here: one entry per source path.
  assert.equal(estimate.cloneableBytes, 0);
  assert.equal(estimate.overlapBytes, 0);
  // The breakdown adds up to exactly what the run writes.
  const summed = Object.values(estimate.byClass).reduce((sum, counts) => sum + counts.bytes, 0);
  assert.equal(summed, estimate.targetBytes, JSON.stringify(estimate.byClass));
});

// The over-count this fixes: a carried directory entry that ALSO holds entries the plan carved out of it
// (the engine's databases, a nested/excluded file) counted those bytes twice -- a target far larger than
// the home, and a refusal on a machine with room. Every byte is counted once, and "once" is the class
// that carries it.
test('run staging: the disk estimate counts each byte once, and reports its classes', (t) => {
  const base = tmpDir(t, 'migrate-stage-dedupe-');
  const carried = path.join(base, 'carried');
  fs.mkdirSync(carried, { recursive: true });
  fs.writeFileSync(path.join(carried, 'a.txt'), Buffer.alloc(100));
  const nested = path.join(carried, 'nested.jsonl');
  fs.writeFileSync(nested, Buffer.alloc(60));
  const transform = path.join(base, 'settings.env');
  fs.writeFileSync(transform, Buffer.alloc(50));
  // A database the engine migrates: the plan did NOT name it in `excludes`, so the tree walk meets it
  // too. Its bytes must be counted once (under `db`), never twice.
  const db = path.join(carried, 'brain.sqlite');
  fs.writeFileSync(db, Buffer.alloc(4096));
  fs.writeFileSync(`${db}-wal`, Buffer.alloc(512));
  fs.writeFileSync(`${db}-shm`, Buffer.alloc(128));

  const filePlan = {
    srcRoot: base,
    // The nested entry the directory walk excludes because it is carried by its own entry.
    excludes: new Set([path.resolve(nested)]),
    entries: [
      { action: 'copy', src: carried },
      { action: 'copy', src: nested },
      { action: { transform: 'dotenv' }, src: transform },
    ],
  };
  const dbEntries = [{ entry: { src: db } }];

  const estimate = estimateRunBytes({ filePlan, dbEntries });
  assert.equal(estimate.dbs, 1);
  assert.equal(estimate.stagingPeak, 4096 + 512);
  // a.txt + nested.jsonl + settings.env, plus the database once.
  assert.equal(estimate.targetBytes, 4096 + 512 + 100 + 60 + 50);
  assert.equal(estimate.byClass.db.bytes, 4096 + 512);
  assert.equal(estimate.byClass.copy.bytes, 100 + 60, 'the nested entry rides its own copy, not the tree');
  assert.equal(estimate.byClass.copy.entries, 2);
  assert.equal(estimate.byClass.transform.bytes, 50);
  // The bytes skipped because an ancestor/earlier entry already counted them: the db and both sidecars.
  assert.equal(estimate.overlapBytes, 4096 + 512 + 128);
  assert.equal(estimate.overlapEntries, 3);
  // The breakdown is the estimate: nothing counted twice, nothing dropped.
  const summed = Object.values(estimate.byClass).reduce((sum, counts) => sum + counts.bytes, 0);
  assert.equal(summed, estimate.targetBytes, JSON.stringify(estimate.byClass));
});

// A plan that DOES exclude a database (the real `excludeMigratedDatabase` shape): the tree walk skips it
// outright, so it is neither counted nor double-counted.
test('run staging: a database excluded from its parent tree is counted once', (t) => {
  const base = tmpDir(t, 'migrate-stage-excluded-db-');
  const carried = path.join(base, 'carried');
  fs.mkdirSync(carried, { recursive: true });
  fs.writeFileSync(path.join(carried, 'a.txt'), Buffer.alloc(100));
  const db = path.join(carried, 'core.db');
  fs.writeFileSync(db, Buffer.alloc(4096));
  fs.writeFileSync(`${db}-wal`, Buffer.alloc(512));

  const estimate = estimateRunBytes({
    filePlan: { srcRoot: base, excludes: new Set([db, `${db}-wal`].map((p) => path.resolve(p))), entries: [{ action: 'copy', src: carried }] },
    dbEntries: [{ entry: { src: db } }],
  });
  assert.equal(estimate.targetBytes, 4096 + 512 + 100);
  assert.equal(estimate.byClass.copy.bytes, 100);
  assert.equal(estimate.overlapBytes, 0, 'the tree never counted the excluded database at all');
});

// Two plan entries naming the SAME source are counted once (the second is overlap), whatever their kinds.
test('run staging: two entries naming one source are counted once', (t) => {
  const base = tmpDir(t, 'migrate-stage-samesrc-');
  const file = path.join(base, 'shared.bin');
  fs.writeFileSync(file, Buffer.alloc(777));
  const estimate = estimateRunBytes({ filePlan: { srcRoot: base, entries: [{ action: 'copy', src: file }, { action: 'copy', src: file }] } });
  assert.equal(estimate.targetBytes, 777);
  assert.equal(estimate.byClass.copy.entries, 2);
  assert.equal(estimate.byClass.copy.bytes, 777);
  assert.equal(estimate.overlapBytes, 777);
  assert.equal(estimate.overlapEntries, 1);
});

// The clone-aware estimate: on a filesystem that can clone, a byte-for-byte entry costs ~0; a transformed
// entry and a VACUUM INTO database keep their full size.
test('run staging: the clone-aware estimate zeroes byte-for-byte carries only', (t) => {
  const base = tmpDir(t, 'migrate-stage-clone-est-');
  const carried = path.join(base, 'carried');
  fs.mkdirSync(carried, { recursive: true });
  fs.writeFileSync(path.join(carried, 'a.txt'), Buffer.alloc(100));
  fs.writeFileSync(path.join(carried, 'b.txt'), Buffer.alloc(200));
  const transform = path.join(base, 'settings.env');
  fs.writeFileSync(transform, Buffer.alloc(50));
  const db = path.join(base, 'core.db');
  fs.writeFileSync(db, Buffer.alloc(4096));
  // A `copy`-class file that IS a database: the file step SNAPSHOTS it, so it is never cloned.
  const copyDb = path.join(base, 'stray.db');
  fs.writeFileSync(copyDb, Buffer.concat([Buffer.from('SQLite format 3\u0000'), Buffer.alloc(1024)]));

  const filePlan = {
    srcRoot: base,
    entries: [
      { action: 'copy', src: carried },
      { action: { transform: 'dotenv' }, src: transform },
      { action: 'copy', src: copyDb },
    ],
  };
  const dbEntries = [{ entry: { src: db } }];

  const plain = estimateRunBytes({ filePlan, dbEntries });
  assert.equal(plain.targetBytes, 4096 + 300 + 50 + 1040);
  assert.equal(plain.cloneableBytes, 0);

  const cloned = estimateRunBytes({ filePlan, dbEntries, clone: { probed: true, supported: true } });
  assert.equal(cloned.cloneableBytes, 300, 'the byte-for-byte tree is reported as cloneable');
  assert.equal(cloned.targetBytes, 4096 + 50 + 1040, 'the db, the transform and the stray snapshot keep their size');
  assert.equal(cloned.stagingPeak, 4096, 'the staging peak stays conservative (full size)');
  assert.equal(cloned.byClass.copy.bytes, 1040, 'only the stray database is a non-cloneable copy');
  const summed = Object.values(cloned.byClass).reduce((sum, counts) => sum + counts.bytes, 0);
  assert.equal(summed, cloned.targetBytes, JSON.stringify(cloned.byClass));
});

// An fs seam whose `copyFileSync` succeeds (or throws) for the FICLONE_FORCE flag, so the probe can be
// driven both ways without a real APFS/btrfs volume.
function probeFs({ throws = false, calls = [] } = {}) {
  return new Proxy(fs, {
    get(target, prop) {
      if (prop === 'copyFileSync') {
        return (src, dst, flags) => {
          if (flags === fs.constants.COPYFILE_FICLONE_FORCE) {
            calls.push(path.basename(dst));
            if (throws) {
              const error = new Error('clone not supported');
              error.code = 'ENOTSUP';
              throw error;
            }
            fs.copyFileSync(src, dst);
            return;
          }
          return fs.copyFileSync(src, dst, flags);
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const stagedFiles = (dir) => fs.readdirSync(dir).filter((name) => name.startsWith('.migrate-cloneprobe-'));

test('run staging: the clone probe reports support, cleans up, and drives the estimate', (t) => {
  const base = tmpDir(t, 'migrate-stage-probe-');
  const carried = path.join(base, 'carried');
  fs.mkdirSync(carried, { recursive: true });
  fs.writeFileSync(path.join(carried, 'a.txt'), Buffer.alloc(1000));
  const filePlan = { srcRoot: base, entries: [{ action: 'copy', src: carried }] };
  const target = { dataDir: path.join(base, 'target', 'data') };

  // A filesystem that clones: the probe succeeds, leaves nothing behind, and the estimate is 0 for the
  // byte-for-byte tree.
  const calls = [];
  const ok = planRunDiskSpace({ filePlan, target, fsImpl: probeFs({ calls }), statfs: fixedFreeSpace(2 ** 40) });
  assert.equal(ok.report.clone.probed, true);
  assert.equal(ok.report.clone.supported, true);
  assert.equal(ok.report.cloneableBytes, 1000);
  assert.equal(ok.report.targetBytes, 0);
  assert.equal(calls.length, 1, 'the probe clones exactly one temp file');
  assert.deepEqual(stagedFiles(base), [], 'the probe leaves no file behind');

  // A filesystem that refuses to clone (the real ext4 case): the probe still runs, cleans up, and the
  // estimate is unchanged from today's full size.
  const refused = planRunDiskSpace({ filePlan, target, fsImpl: probeFs({ throws: true }), statfs: fixedFreeSpace(2 ** 40) });
  assert.equal(refused.report.clone.probed, true);
  assert.equal(refused.report.clone.supported, false);
  assert.equal(refused.report.targetBytes, 1000);
  assert.equal(refused.report.cloneableBytes, 0);
  assert.deepEqual(stagedFiles(base), [], 'the probe cleans up after a throwing clone');

  // A dry run writes nothing under the target and probes nothing.
  const dry = planRunDiskSpace({ filePlan, target, dryRun: true, stagingRoot: base, fsImpl: fs, statfs: fixedFreeSpace(2 ** 40) });
  assert.equal(dry.report.clone.probed, false);
  assert.deepEqual(stagedFiles(base), []);
});

test('run staging: the refusal line names the top classes by bytes', (t) => {
  const base = tmpDir(t, 'migrate-stage-refusal-classes-');
  const carried = path.join(base, 'carried');
  fs.mkdirSync(carried, { recursive: true });
  fs.writeFileSync(path.join(carried, 'big.bin'), Buffer.alloc(3000));
  const transform = path.join(base, 'settings.env');
  fs.writeFileSync(transform, Buffer.alloc(50));
  const filePlan = { srcRoot: base, entries: [{ action: 'copy', src: carried }, { action: { transform: 'dotenv' }, src: transform }] };

  const { refusal } = planRunDiskSpace({
    filePlan,
    target: { dataDir: path.join(base, 'target', 'data') },
    fsImpl: fs,
    statfs: fixedFreeSpace(1),
  });
  assert.match(refusal, /not enough disk space/);
  assert.match(refusal, /top: copy=3000, transform=50/);
  // No path from the fixture leaks into the refusal -- counts and byte totals only.
  assert.ok(!refusal.includes(carried), refusal);
});

// ------------------------------------------------------------------------------------------------
// (f) the interrupt handler, unit-tested
// ------------------------------------------------------------------------------------------------

test('run staging: the signal handler cleans the root up and then re-raises the signal', () => {
  const emitter = new EventEmitter();
  const raised = [];
  let cleaned = 0;
  const uninstall = installSignalCleanup({
    cleanup: () => { cleaned += 1; },
    emitter,
    raise: (signal) => raised.push(signal),
  });

  assert.deepEqual([...SIGNALS], ['SIGINT', 'SIGTERM']);
  for (const signal of SIGNALS) assert.equal(emitter.listenerCount(signal), 1, `${signal} has exactly one handler`);

  emitter.emit('SIGTERM');
  assert.equal(cleaned, 1, 'the run root was removed');
  assert.deepEqual(raised, ['SIGTERM'], 'the signal is re-raised with its default disposition');
  assert.equal(emitter.listenerCount('SIGTERM'), 0, 'and no handler of ours is left behind');
  assert.equal(emitter.listenerCount('SIGINT'), 0);

  uninstall(); // the run ended normally: uninstalling twice is a no-op, never a throw
  assert.equal(emitter.listenerCount('SIGTERM'), 0);
});

// A child process that owns a run root (the real module, the real handler) and then waits on the event
// loop, so the parent's real SIGTERM is delivered while the root exists.
const SIGNAL_SCRIPT = [
  "const fs = require('node:fs');",
  "const { createRunStaging } = require(process.argv[1]);",
  'const home = process.argv[2];',
  'const ready = process.argv[3];',
  'const result = { dryRun: false, staging: null };',
  'const staging = createRunStaging({ options: { home }, result, fs, log: () => {} });',
  "staging.stageDir('census-stage');",
  "fs.writeFileSync(ready, 'ready\\n');",
  // A parent that never signals is a failure, not a hang: die with a distinctive status.
  'setTimeout(() => process.exit(9), 60000);',
].join('');

const settle = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

test('run staging: a real SIGTERM removes the run root and re-raises the signal', async (t) => {
  const base = tmpDir(t, 'migrate-stage-signal-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const ready = path.join(base, 'ready');
  const child = childProcess.spawn(process.execPath, ['-e', SIGNAL_SCRIPT, path.join(__dirname, '..', 'lib', 'migrate', 'run-staging.js'), home, ready], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));

  const deadline = Date.now() + 20000;
  while (!fs.existsSync(ready) && child.exitCode === null && child.signalCode === null && Date.now() < deadline) await settle(20);
  assert.ok(fs.existsSync(ready), 'the child announced its staging root');
  const root = stageRootIn(home);
  assert.ok(root, `the run root exists while the child is alive (${fs.readdirSync(home)})`);

  child.kill('SIGTERM');
  const outcome = await new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));

  assert.equal(outcome.signal, 'SIGTERM', `the child dies by the signal it was sent (exit ${outcome.code})`);
  assert.equal(fs.existsSync(root), false, 'the run root went with the signal');
  assert.deepEqual(fs.readdirSync(home), [], 'nothing is left under --home');
});

// ------------------------------------------------------------------------------------------------
// (g) a REHEARSAL stages every private copy inside the scratch dir it owns, never in the temp dir
//
// Driven the way tests/migrate-rehearse.test.js drives it (`runMigrate({ verb: 'rehearse', from,
// scratch, keep, homedir, log })`), but over the real-shape home this file already uses, and with the
// system temp dir WATCHED.
// ------------------------------------------------------------------------------------------------

test('run staging: a rehearsal stages every private copy inside its scratch dir, nothing in the temp dir', async (t) => {
  const f = fixture(t);
  const watched = watchTmp(t);
  const scratch = path.join(f.base, 'scratch');

  const { made, result } = await withMkdtempSpy(async () => runMigrate({
    verb: 'rehearse',
    from: f.srcRoot,
    scratch,
    keep: true,
    homedir: f.toHome,
    log: () => {},
  }));

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.rehearse.apply.ok, true, JSON.stringify(result.refusals));
  assert.equal(result.rehearse.scratch, scratch);

  // The scratch dir is the run's own tree: the inner apply is handed it as `stagingRoot`, so every
  // private copy of what the rehearsal read is made there -- and not one byte in the system temp dir.
  assert.ok(made.length > 0, 'the rehearsal staged at least one private copy');
  assert.deepEqual(made.filter((dir) => !dir.startsWith(`${scratch}${path.sep}`)), [], `every private copy is inside ${scratch}: ${JSON.stringify(made)}`);
  assert.deepEqual(made.filter((dir) => under(watched, dir)), [], 'no private copy was staged in the system temp dir');
  assert.deepEqual(fs.readdirSync(watched), [], 'nothing is created in the system temp dir');

  // `--keep` keeps the scratch tree, and the run left no staging child of its own in it.
  assert.equal(fs.existsSync(path.join(scratch, 'home')), true, 'the rehearsed target home is in the scratch dir');
  assert.deepEqual(fs.readdirSync(scratch).filter((name) => name.endsWith('-stage')), [], `no staging child is left behind: ${JSON.stringify(fs.readdirSync(scratch))}`);
});

test('run staging: a run that never staged anything installs no handler and drops cleanly', (t) => {
  const base = tmpDir(t, 'migrate-stage-idle-');
  const before = { SIGINT: process.listenerCount('SIGINT'), SIGTERM: process.listenerCount('SIGTERM') };
  const result = { dryRun: false, staging: null };
  const staging = createRunStaging({ options: { home: path.join(base, 'home') }, result, fs, log: () => {} });

  assert.equal(staging.runRoot(), null, 'no directory before the first stageDir() call');
  assert.equal(result.staging, null, 'and nothing to report');

  const dir = staging.stageDir('census-stage');
  assert.ok(dir.startsWith(result.staging.dir));
  assert.equal(fs.statSync(result.staging.dir).mode & 0o777, 0o700);
  assert.equal(process.listenerCount('SIGTERM'), before.SIGTERM + 1, 'the handler exists exactly while the root does');

  staging.drop();
  staging.drop(); // idempotent: the run's own `finally` and a refusal path can both call it
  assert.equal(fs.existsSync(result.staging.dir), false);
  assert.equal(process.listenerCount('SIGTERM'), before.SIGTERM, 'and the handler is gone again');
  assert.equal(staging.runRoot(), null);
});

test('run staging: a dry run owns a private root under the system temp dir and stages nothing under --home', (t) => {
  const base = tmpDir(t, 'migrate-stage-dry-');
  const watched = watchTmp(t);
  const result = { dryRun: true };
  const staging = createRunStaging({ options: { home: path.join(base, 'home') }, result, fs, log: () => {} });

  // The dry run stages in ONE directory this run created -- a `mkdtemp` under the system temp dir,
  // 0700, removed with the run -- and never under `--home` (migrate-dryrun-staging.test.js drives the
  // whole run; this is the unit-level reading of the same rule).
  const dir = staging.stageDir('census-stage');
  assert.equal(dir, path.join(result.staging.dir, 'census-stage'));
  assert.equal(result.staging.owner, 'run');
  assert.equal(result.staging.dryRun, true);
  assert.ok(under(watched, result.staging.dir), `the dry run's root is in the system temp dir: ${result.staging.dir}`);
  assert.equal(fs.statSync(result.staging.dir).mode & 0o777, 0o700);
  assert.equal(fs.existsSync(path.join(base, 'home')), false, 'nothing was created under --home');

  staging.drop();
  assert.equal(fs.existsSync(result.staging.dir), false, 'and the root goes with the run');
  assert.deepEqual(fs.readdirSync(watched), [], 'leaving the system temp dir exactly as it was');
});

test('run staging: a caller-named root is used as it is, never created or removed here', (t) => {
  const base = tmpDir(t, 'migrate-stage-caller-');
  const root = path.join(base, 'scratch');
  fs.mkdirSync(root);
  const result = { dryRun: false };
  const staging = createRunStaging({ options: { home: path.join(base, 'home'), stagingRoot: root }, result, fs, log: () => {} });

  assert.equal(staging.runRoot(), root);
  assert.equal(result.staging.owner, 'caller');
  assert.equal(staging.stageDir('plan-stage'), path.join(root, 'plan-stage'));
  assert.equal(fs.existsSync(root), true);
  staging.drop();
  assert.equal(fs.existsSync(root), true, "a caller's own root is not this run's to remove");
  assert.equal(fs.existsSync(path.join(root, 'plan-stage')), false, 'the run removed only what it created there');
});
