'use strict';

// The `migrate --sync` verb. A SYNTHETIC legacy home
// under os.tmpdir() (tests/fixtures/synthetic-home.js) with an injected `homedir`; the run writes ONLY
// under `--stage`, and every path cell in the staged target names the injected HOME's own home dir.
//
// This file owns the run pipeline's SINGLE-PASS cases: the early refusals, the census and snapshot
// wiring, the `--min-free-gb` parse, the source-corruption refusals and the `sealStatus` unit. Its
// siblings own the rest: `migrate-sync-run-races.test.js` has the run receipt, `--final`, the live-race
// cases, the standalone file proof and the low-disk proof, and
// `tests-integration/migrate-sync-run-heavy.test.js` has every case that drives two or more whole sync
// passes (a full pass is seconds of real migrator durability I/O, not test waste -- a CPU profile puts
// this file's wall in `fsync`/`execFileSync`/the fixture's own per-row writes). All three share the
// fixture and helpers in tests/fixtures/sync-run-helpers.js, and the split exists so this file stays
// well inside the unit tier's per-file timeout.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { parseArgs } = require('../lib/args');
const { vacuumInto } = require('../lib/migrate/backup');
const {
  buildTemplate, removeTemplate, copyHome, toWalNoSidecar, brainCounts, writeCoreDb, readCore, walk,
  sourceCopies, syncOpts, BRAIN_DB_FILE, CURRENT,
} = require('./fixtures/sync-run-helpers');
const { tmpDir } = require('./helpers');

// The synthetic home is built ONCE for the whole file and copied per test (see sync-run-helpers.js).
let template = null;

test.before(() => {
  template = buildTemplate();
});

test.after(() => {
  removeTemplate(template);
});

test('a stage that holds HOME or the source home is refused, nothing written', async (t) => {
  const f = copyHome(template, t, 'sync-guard-');
  const bad = await runMigrate(syncOpts(f, f.toHome));
  assert.equal(bad.exitCode, 1);
  assert.match(bad.refusals.join(' '), /contains your HOME|inside one another/);
});

test('a concurrent second run is refused by the lock', async (t) => {
  const f = copyHome(template, t, 'sync-lock-');
  const root = f.base;
  const stage = path.join(root, 'stage');
  fs.mkdirSync(stage, { recursive: true });
  // A LIVE lock (this process's own pid) refuses.
  fs.writeFileSync(path.join(stage, 'sync.lock'), `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`);
  const r = await runMigrate(syncOpts(f, stage));
  assert.equal(r.exitCode, 1);
  assert.match(r.refusals.join(' '), /another sync is running/);
});

// The census reads the SAME file the rest of the run reads -- the run's own resolver snapshots
// each source database `--sync` (in the census step), so the receipt's phase record lists `snapshot`
// BEFORE `census` (object key order), names EVERY database, and carries a per-database timing/size.
test('the snapshot phase precedes the census and names every database', async (t) => {
  const f = copyHome(template, t, 'sync-phases-');
  const stage = path.join(f.base, 'stage');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);

  const r = await runMigrate(syncOpts(f, stage));
  assert.equal(r.exitCode, 0, JSON.stringify(r.refusals));
  const rec = JSON.parse(fs.readFileSync(path.join(stage, 'runs', r.sync.run, 'receipt.json'), 'utf8'));

  const names = Object.keys(rec.phases);
  assert.ok(names.includes('snapshot') && names.includes('census'), names.join(', '));
  assert.ok(names.indexOf('snapshot') < names.indexOf('census'), `snapshot must precede census: ${names.join(', ')}`);
  assert.ok(names.indexOf('preflight') < names.indexOf('snapshot'), `snapshot comes after preflight: ${names.join(', ')}`);

  const snap = rec.phases.snapshot;
  assert.equal(typeof snap.at, 'string', 'the phase records when the first snapshot began');
  const files = snap.perDb.map((d) => d.file).sort();
  assert.deepEqual(files, ['data/core.db', `data/${BRAIN_DB_FILE}`], JSON.stringify(snap.perDb));
  assert.equal(snap.dbs, files.length, 'dbs counts every database the run snapshotted');
  for (const d of snap.perDb) {
    // A live sync snapshots through SQLite's own read-only read; `immutable` is `--final`'s stopped-source
    // read. Either way it recorded a timing and a size.
    assert.ok(['read-only', 'read-only-retake', 'immutable'].includes(d.how), JSON.stringify(d));
    assert.equal(typeof d.ms, 'number');
    assert.ok(d.bytes > 0, `the snapshot records the file's size: ${JSON.stringify(d)}`);
  }
  // The databases the run migrated are exactly the snapshot set (the census and the rest of the run
  // agree on one file per database). That agreement IS the wiring: the census reads what the
  // resolver snapshotted, so the run never byte-copies a live source (census.js `readSource`, reached
  // through index.js's `dbSourceOverride` seam; migrate-census.test.js proves the seam itself).
  assert.deepEqual(rec.dbs.map((d) => `data/${d.file}`).sort(), files);
  // Nothing was staged beside the source: a sync run's scratch lives under <stage>/work and is gone when
  // the run drops it (index.js's run-staging pin), so no multi-GB copy is left in the source home.
  assert.deepEqual(fs.readdirSync(path.join(stage, 'work')), [], 'the run left no staged copy behind');
});

// The wiring test for the census rule: the CENSUS must never byte-copy a LIVE source database --
// a raw copy of a database the running services write is torn (a later read can fail with
// "database disk image is malformed"). The path is index.js's
// `dbSourceOverride` seam, reached through run.js's inner apply, so this test injects ONE spy filesystem
// into both (run.js forwards its own `fs` seam into the pipeline it drives): drop `readSource` from
// index.js's census call and core.db is copied out of the live home here instead of read from `base.next`.
//
// The claim is STRICT: every plan-stage reader that opens a source
// database -- the census, the provider-key count and the pending-work count -- reads
// the run's own `base.next` snapshot through index.js's `sourceSnapshotFor`, so in a sync run NO copy is
// taken out of the source data dir at all. The filesystem spy runs through run.js's inner apply too
// (`fs: fsImpl` in runOnce), which is what makes the copies visible here.
test('the census byte-copies no source database -- it reads the base.next snapshot', async (t) => {
  const f = copyHome(template, t, 'sync-census-snapshot-');
  const stage = path.join(f.base, 'stage');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);
  // WAL with no sidecar, so "did anything open the LIVE source in place?" has a filesystem answer below.
  toWalNoSidecar(path.join(f.dataDir, 'core.db'));

  // TWO observation channels, because the census stages through node:fs ITSELF (census.js's own
  // `stageSource`, which takes a staging directory but no fs seam):
  //  * `allCopy` sees EVERY copyFileSync in this process, the census's included -- this is the channel
  //    that can actually see the regression.
  //  * `seam` sees only the copies made through the run's own `fs` seam, so a non-empty list is the
  //    proof that run.js forwards its fs into the pipeline it drives (`fs: fsImpl` in runOnce).
  const allCopy = t.mock.method(fs, 'copyFileSync');
  const seam = [];
  const spy = {
    ...fs,
    copyFileSync: (src, dest, ...rest) => {
      seam.push({ src: String(src), dest: String(dest) });
      return fs.copyFileSync(src, dest, ...rest);
    },
  };

  const r = await runMigrate({ ...syncOpts(f, stage), fs: spy });
  assert.equal(r.exitCode, 0, JSON.stringify(r.refusals));

  // Every copy this run made OUT OF the source data dir, by the staging child it landed in.
  // The file step's own byte-for-byte carry (fs-writable.js `copyFileHashed`) first TRIES a copy-on-write
  // clone with COPYFILE_FICLONE_FORCE, which this spy records whether or not the clone succeeds. That is
  // the carry of a planned file to the target (its stream fallback was never visible here), not a
  // plan-stage reader staging a live database, so it is left out of the claim below.
  const isCarryClone = (c) => c.arguments[2] === fs.constants.COPYFILE_FICLONE_FORCE;
  const copied = allCopy.mock.calls.filter((c) => !isCarryClone(c))
    .map((c) => ({ src: String(c.arguments[0]), dest: String(c.arguments[1]) }));
  const fromSource = copied.filter((c) => c.src.startsWith(`${f.dataDir}${path.sep}`));
  t.diagnostic(`copies out of the source data dir, by staging child: ${JSON.stringify(sourceCopies(f, stage, copied))}`);

  // THE CLAIM THIS TEST EXISTS FOR (strict form, pass 9): no plan-stage reader byte-copied a live source
  // database. A copy here is exactly what killed a run -- and, for the two counts, the raw copy of
  // a live brain would report `sealed: 0` on a torn read and carry sealed credentials out of their home.
  assert.deepEqual(fromSource, [],
    `a plan-stage reader byte-copied a live source database: ${JSON.stringify(fromSource)}`);

  // The WIRING: run.js's `fs: fsImpl`. Only the copies that came back through the injected
  // filesystem are here; without the forwarding this list is empty and the assertion below fails.
  t.diagnostic(`copies through the run's own fs seam: ${JSON.stringify(seam)}`);
  assert.ok(seam.length > 0, 'run.js did not forward its fs seam into the pipeline: the spy saw no copy at all');

  // The census read the run's own snapshot: the resolver snapshotted every source database into
  // `base.next`, and the run then promoted it to `base` (the run's base for the next increment).
  const state = JSON.parse(fs.readFileSync(path.join(stage, 'state.json'), 'utf8'));
  assert.deepEqual(Object.keys(state.dbs).sort(), ['core.db', BRAIN_DB_FILE].sort());
  for (const file of Object.keys(state.dbs)) {
    assert.equal(state.dbs[file].baseSnap, `data/${file}`, `${file}'s base snapshot is the one this run read`);
    assert.ok(fs.existsSync(path.join(stage, 'base', 'data', file)), `${file}'s snapshot is on disk`);
  }
  const runDir = path.join(stage, 'runs', fs.readdirSync(path.join(stage, 'runs'))[0]);
  const rec = JSON.parse(fs.readFileSync(path.join(runDir, 'receipt.json'), 'utf8'));
  assert.deepEqual(rec.phases.snapshot.perDb.map((d) => d.file).sort(), ['data/core.db', `data/${BRAIN_DB_FILE}`].sort(),
    'the snapshot phase names every database the census then read');
  // ... and nothing opened the LIVE source in place: a read-only open of a WAL database leaves
  // `<db>-shm` beside it, and the migrator never writes under --from. Their absence, next to the
  // snapshot's presence, is what "the census read the snapshot, not the source" means on disk.
  for (const file of ['core.db', BRAIN_DB_FILE]) {
    assert.equal(fs.existsSync(path.join(f.dataDir, `${file}-wal`)), false, `${file}-wal was created beside the live source`);
    assert.equal(fs.existsSync(path.join(f.dataDir, `${file}-shm`)), false, `${file}-shm was created beside the live source`);
  }
  // And the migrated copy holds the snapshot's content, not a torn read of the live file.
  assert.deepEqual(readCore(path.join(stage, 'target', CURRENT.homeDirName, 'data', 'core.db')).map((row) => row.id), [1]);
  assert.deepEqual(fs.readdirSync(path.join(stage, 'work')), [], 'nothing staged outlives the run');
});

// The refusal the provider-key count exists for, on the SYNC path. The source brain holds one
// sealed credential and there is no `keys/provider.key` beside it, so the run must refuse -- and it
// reaches that refusal only because the count reads the run's snapshot STRICTLY: a read that degraded to
// `readable: false` would report `sealed: 0` and carry the brain out of its home with no key to open it.
test('a sealed brain with no key file still refuses in a sync run', async (t) => {
  const f = copyHome(template, t, 'sync-sealed-no-key-');
  const stage = path.join(f.base, 'stage');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);
  const brain = new DatabaseSync(path.join(f.dataDir, BRAIN_DB_FILE));
  brain.exec('CREATE TABLE IF NOT EXISTS model_providers (id TEXT PRIMARY KEY, api_key_encrypted TEXT)');
  brain.prepare('INSERT OR REPLACE INTO model_providers (id, api_key_encrypted) VALUES (?, ?)').run('p1', `v1:${'A'.repeat(16)}:${'B'.repeat(22)}:${'C'.repeat(32)}`);
  brain.close();
  assert.equal(fs.existsSync(path.join(f.dataDir, 'keys', 'provider.key')), false, 'this home has no key file');

  const r = await runMigrate(syncOpts(f, stage));
  assert.equal(r.exitCode, 1, `a sealed credential with no key file is a refusal: ${JSON.stringify(r.refusals)}`);
  assert.ok(r.refusals.some((line) => /sealed provider credential/.test(line)), JSON.stringify(r.refusals));
  assert.equal(fs.existsSync(path.join(stage, 'target', CURRENT.homeDirName, 'data', BRAIN_DB_FILE)), false,
    'the refusal wrote nothing into the target');
});

// `--min-free-gb <n>` is the low-disk floor flag -- `migrate --sync` only, a number, and its
// value reaches the run options (the floor the run compares against; the default is the run's own).
test('--min-free-gb parses as a migrate-only number and reaches the run options', () => {
  const ok = parseArgs(['migrate', '--sync', '--from', '/old/.memda', '--stage', '/stage', '--min-free-gb', '200']);
  assert.equal(ok.flags.minFreeGb, 200, JSON.stringify(ok.flags));
  assert.equal(
    parseArgs(['migrate', '--sync', '--from', '/old/.memda', '--stage', '/stage']).flags.minFreeGb,
    undefined,
    'no flag => no value (the run applies its own 150 GiB default)',
  );
  assert.throws(() => parseArgs(['start', '--min-free-gb', '5']), /--min-free-gb is only for/, 'migrate-only');
  assert.throws(() => parseArgs(['migrate', '--sync', '--stage', '/s', '--min-free-gb', 'lots']), /non-negative number/, 'a number');
  assert.throws(() => parseArgs(['migrate', '--sync', '--stage', '/s', '--min-free-gb', '-1']), /non-negative number/, 'not negative');
});

// `database disk image is malformed` -- no database name and no phase. The immutable read of a WAL
// database with no sidecar is a torn read when a live writer touches the file while it runs, so a
// failed immutable attempt is retaken through the ordinary read-only connection (the consistent online
// snapshot), and a plain read that still reports corruption FAILS the run by name -- never a skip.
// ---------------------------------------------------------------------------------------------------

test('a torn immutable snapshot is retaken read-only, and the snapshot phase records every database', async (t) => {
  const f = copyHome(template, t, 'sync-retake-');
  const stage = path.join(f.base, 'stage');
  const torn = path.join(f.dataDir, BRAIN_DB_FILE);
  toWalNoSidecar(torn);

  let immutableAttempts = 0;
  const r = await runMigrate(syncOpts(f, stage, {
    // The seam: the immutable attempt for THIS database throws SQLITE_CORRUPT, exactly as a torn read
    // does under a live writer. The plain read-only read that follows is the real one.
    snapshotVacuum: (location, dest) => {
      if (String(location).includes('immutable=1') && String(location).includes(BRAIN_DB_FILE)) {
        immutableAttempts += 1;
        throw Object.assign(new Error('database disk image is malformed'), { errcode: 11 });
      }
      return vacuumInto(location, dest);
    },
  }));
  assert.equal(immutableAttempts, 1, 'the immutable read was attempted once for the torn database');
  assert.equal(r.exitCode, 0, JSON.stringify(r.refusals));

  // The snapshot phase: when it started, how many databases, the total ms, and one line per database --
  // rel path, how it was taken, its size. Names, numbers and timestamps only: never a cell value.
  const phase = r.sync.phases.snapshot;
  assert.ok(phase && Array.isArray(phase.perDb) && phase.perDb.length > 0, JSON.stringify(r.sync.phases));
  assert.equal(typeof phase.at, 'string', 'the phase records when the snapshot began');
  assert.equal(phase.dbs, phase.perDb.length, 'dbs counts the per-database records');
  assert.ok(Number.isInteger(phase.ms) && phase.ms >= 0, `ms: ${phase.ms}`);
  for (const d of phase.perDb) {
    assert.deepEqual(Object.keys(d).sort(), ['bytes', 'file', 'how', 'ms'], JSON.stringify(d));
    assert.equal(typeof d.file, 'string');
    assert.ok(['immutable', 'read-only', 'read-only-retake'].includes(d.how), d.how);
    assert.ok(Number.isInteger(d.bytes) && d.bytes > 0, `${d.file}: ${d.bytes}`);
    assert.ok(Number.isInteger(d.ms) && d.ms >= 0, `${d.file}: ${d.ms}`);
  }
  assert.equal(JSON.stringify(phase).includes(f.srcRoot), false, 'the phase names no source path');
  const retaken = phase.perDb.filter((d) => d.how === 'read-only-retake');
  assert.equal(retaken.length, 1, JSON.stringify(phase.perDb));
  assert.equal(retaken[0].file, `data/${BRAIN_DB_FILE}`, 'the retake is named by its rel path');

  // The retake is a real snapshot of the source, and it is what the run committed into base/.
  const snap = path.join(stage, 'base', 'data', BRAIN_DB_FILE);
  assert.ok(fs.existsSync(snap), `the retaken snapshot is in base/: ${snap}`);
  assert.deepEqual(brainCounts(snap), brainCounts(torn));
  assert.deepEqual(brainCounts(snap), { memories: 2, checkpoints: 2 }, 'the fixture brain\'s own rows');
});

test('a snapshot that reports corruption on the plain read-only read fails the run, naming its rel path and phase', async (t) => {
  const f = copyHome(template, t, 'sync-corrupt-');
  const stage = path.join(f.base, 'stage');
  const victim = path.join(f.dataDir, BRAIN_DB_FILE);
  toWalNoSidecar(victim);

  const attempts = [];
  const r = await runMigrate(syncOpts(f, stage, {
    snapshotVacuum: (location, dest) => {
      if (String(location).includes(BRAIN_DB_FILE)) {
        attempts.push(String(location).includes('immutable=1') ? 'immutable' : 'read-only');
        throw Object.assign(new Error('database disk image is malformed'), { errcode: 11 });
      }
      return vacuumInto(location, dest);
    },
  }));
  assert.equal(r.exitCode, 1, JSON.stringify(r.refusals));
  assert.equal(r.ok, false);
  assert.deepEqual(attempts, ['immutable', 'read-only'], 'the immutable attempt was retaken read-only before refusing');
  const text = r.refusals.join('\n');
  assert.match(text, new RegExp(`snapshot data/${BRAIN_DB_FILE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: source database reports corruption on a plain read-only read: `), text);
  assert.match(text, /database disk image is malformed/, 'the wrapped error keeps the SQLite detail');

  // A database is never skipped: nothing was committed, and the failure is a receipt that names it too.
  assert.equal(fs.existsSync(path.join(stage, 'state.json')), false, 'a refused run advances nothing');
  const rec = JSON.parse(fs.readFileSync(path.join(stage, 'runs', r.sync.run, 'receipt.json'), 'utf8'));
  assert.equal(rec.refusals.join('\n'), text, 'the receipt names what the refusal names');
  assert.ok(rec.phases.snapshot.perDb.some((d) => d.file === `data/${BRAIN_DB_FILE}` && d.how === 'failed'), JSON.stringify(rec.phases.snapshot));
});

test('a really corrupt database (a truncated copy in a temp home) makes the run fail, naming it', async (t) => {
  const f = copyHome(template, t, 'sync-really-corrupt-');
  const stage = path.join(f.base, 'stage');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);
  fs.truncateSync(path.join(f.dataDir, 'core.db'), 100); // the header is there, no page after it

  const r = await runMigrate(syncOpts(f, stage));
  assert.equal(r.exitCode, 1, JSON.stringify(r.refusals));
  assert.equal(r.ok, false);
  assert.notEqual(r.exitCode, 3, 'an unreadable source is a refusal, never an internal error');
  assert.match(r.refusals.join('\n'), /data[\\/]core\.db/, 'the refusal names the database');
  assert.equal(fs.existsSync(path.join(stage, 'state.json')), false, 'nothing was committed');
  const rec = JSON.parse(fs.readFileSync(path.join(stage, 'runs', r.sync.run, 'receipt.json'), 'utf8'));
  assert.equal(rec.run, r.sync.run);
  assert.match(rec.refusals.join('\n'), /data[\\/]core\.db/);
  assert.ok(fs.existsSync(path.join(stage, 'runs', r.sync.run, 'receipt.json')), 'the failed run left a receipt');
});

// ================================================================================================
// The deferred integrity check on the last catch-up commit GATES the seal
// ================================================================================================
//
// The integrity check left the delta apply transaction; run.js now runs it over the
// tables `syncDb` NAMED, right after the apply commits. A failure is a named refusal (exit 1, the stage
// does not advance and never seals); a green check records `{ ok, tables, ms, at, baseId }` per database
// in `state.json`, and `sealStatus` refuses unless every incrementally-migrated database carries an `ok`
// record for the SAME base the seal names.
//
// The two run-driven cases (the failed-integrity refusal and the green-record pass) each drive two
// whole sync passes, so they live in tests-integration/migrate-sync-run-heavy.test.js beside the other
// multi-pass cases. What is left here is `sealStatus`'s own decision table, which takes no run at all.

const { sealStatus, writeState, writeBaseId, readState, fileCheckpointPath, appendFileCheckpoint } = require('../lib/migrate/sync/state');

test('sealStatus names integrity_missing, integrity_failed and integrity_stale (and green seals)', (t) => {
  const dir = tmpDir(t, 'sync-seal-');
  const at = new Date().toISOString();
  const state = (dbs) => ({ schema: 1, baseId: '1-T0', runs: 1, dbs, files: {}, pinnedCommit: null, at: 'T0', sealed: { at, baseId: '1-T0' } });
  const write = (name, dbs) => { const s = path.join(dir, name); writeState(s, state(dbs)); writeBaseId(s, '1-T0'); return s; };

  // (a) an incremental database with NO integrity record is integrity_missing.
  let r = sealStatus(write('missing', { 'app.db': { schemaSig: null, baseSnap: 'app.db', mode: 'incremental' } }));
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.match(r.reason, /^integrity_missing: /);

  // (b) a FAILED record is integrity_failed.
  r = sealStatus(write('failed', { 'app.db': { schemaSig: null, baseSnap: 'app.db', mode: 'incremental', integrity: { ok: false, tables: 1, ms: 0, at, baseId: '1-T0' } } }));
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.match(r.reason, /^integrity_failed: /);

  // (c) a record for a DIFFERENT base is integrity_stale.
  r = sealStatus(write('stale', { 'app.db': { schemaSig: null, baseSnap: 'app.db', mode: 'incremental', integrity: { ok: true, tables: 1, ms: 0, at, baseId: '2-T9' } } }));
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.match(r.reason, /^integrity_stale: /);

  // (d) a green record for the SEALED base seals.
  r = sealStatus(write('green', { 'app.db': { schemaSig: null, baseSnap: 'app.db', mode: 'incremental', integrity: { ok: true, tables: 2, ms: 1, at, baseId: '1-T0' } } }));
  assert.equal(r.ok, true, JSON.stringify(r));

  // (e) a FULL-rendered database is EXEMPT: `engine.migrateDb` checked it whole inside its own render.
  r = sealStatus(write('full', { 'app.db': { schemaSig: null, baseSnap: 'app.db', mode: 'full' } }));
  assert.equal(r.ok, true, JSON.stringify(r));
});

// ================================================================================================
// The file step's crash checkpoint, at the RUN level
// ================================================================================================
//
// `run.js` passes `<stage>/files-checkpoint.jsonl` to the file applier and deletes it only once a run has
// committed `state.json` (or committed a converged pass). These two cases drive the wiring end to end: a
// clean run leaves no checkpoint behind, and a run that starts from a killed run's checkpoint (no
// `state.json`) skips the checkpointed files with no re-hash and then clears the checkpoint.

test('a clean run commits state.json and leaves no checkpoint behind', async (t) => {
  const f = copyHome(template, t, 'sync-checkpoint-clean-');
  const stage = path.join(f.base, 'stage');
  const r = await runMigrate(syncOpts(f, stage));
  assert.equal(r.exitCode, 0, JSON.stringify(r.refusals));
  assert.ok(fs.existsSync(path.join(stage, 'state.json')), 'the run committed state.json');
  assert.equal(fs.existsSync(fileCheckpointPath(stage)), false, 'a clean run must not leave a checkpoint');
  assert.equal(r.sync.checkpoint.wrote > 0, true, 'the file step checkpointed the files it wrote');
  assert.equal(r.sync.checkpoint.torn, 0, 'a clean run leaves no torn line');
});

test('a checkpoint-only resume skips its files with no re-hash, then clears the checkpoint', async (t) => {
  const f = copyHome(template, t, 'sync-resume-checkpoint-');
  const stage = path.join(f.base, 'stage');
  // Run 0 completes: the target is populated and state.json records every carried file.
  const first = await runMigrate(syncOpts(f, stage));
  assert.equal(first.exitCode, 0, JSON.stringify(first.refusals));
  const inner = readState(stage).files.files;
  // Only the FILE records go in the checkpoint (`syncFiles` checkpoints the files it writes); a directory
  // record would be trusted too, but the count below is about files.
  const fileRels = Object.keys(inner).filter((rel) => inner[rel] && inner[rel].type === 'file');
  assert.ok(fileRels.length >= 4, `the fixture home carries files: ${fileRels.length}`);

  // A KILLED second run: its file step appended the checkpoint but never wrote state.json. Take state.json
  // away, write the checkpoint holding half the file records, and append a torn final line.
  fs.rmSync(path.join(stage, 'state.json'));
  const half = fileRels.slice(0, Math.ceil(fileRels.length / 2));
  appendFileCheckpoint(fileCheckpointPath(stage), half.map((srcRel) => ({ srcRel, record: inner[srcRel] })));
  fs.appendFileSync(fileCheckpointPath(stage), '{"srcRel":"torn/line","record"');

  const r = await runMigrate(syncOpts(f, stage));
  assert.equal(r.exitCode, 0, JSON.stringify(r.refusals));
  assert.equal(r.sync.checkpoint.read, half.length, 'every valid checkpoint line was read');
  assert.equal(r.sync.checkpoint.torn, 1, 'the torn final line is counted, never trusted');
  // A checkpointed file is skipped through `isUnchanged` (its recorded ctime/size/ino/mode still match), so
  // it is neither re-hashed by adoption nor re-copied. The files the checkpoint did NOT cover have no prev
  // record and are ADOPTED, never re-copied from scratch.
  assert.ok(r.sync.files.unchanged >= half.length, `the checkpointed files were not skipped: ${JSON.stringify(r.sync.files)}`);
  assert.ok(r.sync.files.adopted > 0, `the un-checkpointed files were not adopted: ${JSON.stringify(r.sync.files)}`);
  assert.equal(fs.existsSync(fileCheckpointPath(stage)), false, 'the run spent the checkpoint and removed it');
  assert.ok(fs.existsSync(path.join(stage, 'state.json')), 'the resume committed its own state.json');
});
