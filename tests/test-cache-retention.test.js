'use strict';
// The unit owner for tools/test-cache-retention.js --
// its due check, its lock, its ordered run-dir retention, and the two gate call sites.
//
// HOME is pointed at a fixture for the whole file (before/after), so every path the CLI
// resolves -- the result cache, the flake store, runs/prepush and the nightly root -- lands
// inside os.tmpdir(). The real ~/.cache is never read or written by these tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { binScript, binDirName } = require('../packages/shared/repo-root');
const {
  main, run, protectedRunDirs, warnOrphanCacheDirs, resolveMinFreeBytes, isNestedRun,
  STATE_NAME, LOCK_NAME, MIN_FREE_ENV, DEFAULT_MIN_FREE_BYTES,
} = require('../tools/test-cache-retention');
const { pruneRunDirs } = require('../tools/test-result-cache');

const DAY = 24 * 60 * 60 * 1000;
// The two gate scripts through the layout helper (never a literal "bin" segment), so the OSS
// export's moved bin directory resolves too.
const TEST_GATE_SH = binScript('test-gate.sh', __dirname);
const NIGHTLY_GATE_SH = binScript('nightly-gate.sh', __dirname);
const BIN_DIR = binDirName(__dirname);

let sandbox = null;
let savedHome = null;
let savedXdg = null;
let savedPath = null;
let savedMinFree = null;

function cacheDir() { return path.join(process.env.HOME, '.cache', 'ctm-memda-test-results'); }
function nightlyRoot() { return path.join(process.env.HOME, '.cache', 'ctm-memda', 'nightly'); }
function nightlyRepoDir() { return path.join(nightlyRoot(), 'a'.repeat(64)); }

function makeDir(target, ageDays) {
  fs.mkdirSync(target, { recursive: true });
  const when = new Date(Date.now() - ageDays * DAY);
  fs.utimesSync(target, when, when);
  return target;
}

function writeRow(dir, shard, name, ageDays) {
  const shardDir = path.join(dir, shard);
  fs.mkdirSync(shardDir, { recursive: true });
  const target = path.join(shardDir, `${name}.json`);
  const when = new Date(Date.now() - ageDays * DAY);
  fs.writeFileSync(target, JSON.stringify({ recordedAt: when.toISOString() }));
  fs.utimesSync(target, when, when);
  return target;
}

// main() writes its one line to process.stdout; capture it and restore.
//
// The env is the test process's own with NODE_TEST_CONTEXT removed: this file IS a
// `node --test` child, and main()'s nested-run guard (isNestedRun) keys on exactly
// that marker, so the real-run cases below have to hand main() the top-level env a
// gate has. The guard's own case passes the marker deliberately.
function callMain(args, env = topLevelEnv()) {
  const chunks = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    const code = main(args, { env });
    return { code, out: chunks.join('') };
  } finally {
    process.stdout.write = original;
  }
}

function topLevelEnv() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

test.before(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'test-cache-retention-'));
  savedHome = process.env.HOME;
  savedXdg = process.env.XDG_CACHE_HOME;
  savedPath = process.env.PATH;
  savedMinFree = process.env[MIN_FREE_ENV];
  process.env.HOME = sandbox;
 // defaultCacheDir() prefers XDG_CACHE_HOME; a leftover value would point the cache
 // outside the fixture HOME.
  delete process.env.XDG_CACHE_HOME;
 // Pin the free-space floor OFF for the fixture runs: the sandbox lives on whatever
 // volume os.tmpdir() is, so a real 100 GiB floor could flip these runs into pressure
 // mode on a full host and make them non-deterministic. The floor's own cases below
 // set the env explicitly (this key, and never the real ~/.cache).
  process.env[MIN_FREE_ENV] = '0';
});

test.after(() => {
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  if (savedXdg === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = savedXdg;
  if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
  if (savedMinFree === undefined) delete process.env[MIN_FREE_ENV]; else process.env[MIN_FREE_ENV] = savedMinFree;
  fs.rmSync(sandbox, { recursive: true, force: true });
  sandbox = null;
});

test.beforeEach(() => {
  fs.rmSync(cacheDir(), { recursive: true, force: true });
  fs.rmSync(nightlyRoot(), { recursive: true, force: true });
});

test('--if-due is a no-op within the period, and runs when the state is absent or older', (t) => {
  fs.mkdirSync(cacheDir(), { recursive: true });
  const stale = writeRow(cacheDir(), 'aa', 'a'.repeat(64), 40);

 // Absent state -> due: the run happens and records lastCompletedAt.
  const first = callMain(['--if-due', String(DAY)]);
  assert.equal(first.code, 0);
  assert.match(first.out, /^\[test-cache-retention\] removed rows=1 unreadable=0 prepush=0 runs=0 nightly=0 complete=true ms=\d+\n$/);
  assert.equal(fs.existsSync(stale), false, 'the due run pruned the stale row');
  const state = JSON.parse(fs.readFileSync(path.join(cacheDir(), STATE_NAME), 'utf8'));
  assert.ok(Number.isFinite(Date.parse(state.lastCompletedAt)), 'lastCompletedAt is an ISO timestamp');
  assert.deepEqual(state.cursor, { shard: '' });

 // Within the period -> not due, and nothing on disk changes.
  const fresh = writeRow(cacheDir(), 'aa', 'b'.repeat(64), 40);
  const second = callMain(['--if-due', String(DAY)]);
  assert.equal(second.code, 0);
  assert.equal(second.out, '[test-cache-retention] not due\n');
  assert.equal(fs.existsSync(fresh), true, 'a not-due run pruned nothing');

 // Older than the period -> due again.
  fs.writeFileSync(path.join(cacheDir(), STATE_NAME),
    JSON.stringify({ lastCompletedAt: new Date(Date.now() - 2 * DAY).toISOString(), cursor: { shard: '' } }));
  const third = callMain(['--if-due', String(DAY)]);
  assert.equal(third.code, 0);
  assert.match(third.out, /removed rows=1 /);
  assert.equal(fs.existsSync(fresh), false);
});

test('a fresh lock is a busy no-op; a lock older than 1 h is broken and the run proceeds', (t) => {
  fs.mkdirSync(cacheDir(), { recursive: true });
  const stale = writeRow(cacheDir(), 'aa', 'c'.repeat(64), 40);
  const lock = path.join(cacheDir(), LOCK_NAME);
  fs.mkdirSync(lock);

  const busy = callMain([]);
  assert.equal(busy.code, 0);
  assert.equal(busy.out, '[test-cache-retention] busy\n');
  assert.equal(fs.existsSync(stale), true, 'a busy run pruned nothing');
  assert.equal(fs.existsSync(lock), true, 'a busy run did not touch the live lock');

 // Age the lock past the 1 h stale window: it is a crashed run's, so this run takes it.
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(lock, old, old);
  const broken = callMain([]);
  assert.equal(broken.code, 0);
  assert.match(broken.out, /removed rows=1 unreadable=0 prepush=0 runs=0 nightly=0 complete=true ms=\d+\n$/);
  assert.equal(fs.existsSync(stale), false, 'the broken-lock run pruned');
  assert.equal(fs.existsSync(lock), false, 'the lock is released when the run finishes');
});

test('a 0 ms budget skips every step and never claims completion', (t) => {
  fs.mkdirSync(cacheDir(), { recursive: true });
  const stale = writeRow(cacheDir(), 'aa', '1'.repeat(64), 40);

  const result = callMain(['--budget-ms', '0']);

  assert.equal(result.code, 0);
  assert.match(result.out, /^\[test-cache-retention\] removed rows=0 unreadable=0 prepush=0 runs=0 nightly=0 complete=false ms=\d+\n$/);
  assert.equal(fs.existsSync(stale), true, 'nothing was pruned');
  const state = JSON.parse(fs.readFileSync(path.join(cacheDir(), STATE_NAME), 'utf8'));
  assert.equal(state.lastCompletedAt, null, 'an incomplete run does not claim completion');
  assert.deepEqual(state.cursor, { shard: '' });
});

test('a cursor in the state resumes the shard walk instead of starting over', (t) => {
  fs.mkdirSync(cacheDir(), { recursive: true });
  const staleAa = writeRow(cacheDir(), 'aa', '1'.repeat(64), 40);
  const staleBb = writeRow(cacheDir(), 'bb', '2'.repeat(64), 40);
  fs.writeFileSync(path.join(cacheDir(), STATE_NAME), JSON.stringify({ lastCompletedAt: null, cursor: { shard: 'bb' } }));

  const result = callMain([]);

  assert.equal(result.code, 0);
  assert.match(result.out, /^\[test-cache-retention\] removed rows=1 unreadable=0 prepush=0 runs=0 nightly=0 complete=true ms=\d+\n$/);
  assert.equal(fs.existsSync(staleAa), true, 'the shard before the cursor was not re-walked');
  assert.equal(fs.existsSync(staleBb), false, 'the resumed shard was walked');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cacheDir(), STATE_NAME), 'utf8')).cursor, { shard: '' });
});

test('prepush dirs past 1 d go, nightly keeps the 3 newest run-* (past 3 d) plus the one last-run.json names, publication and scoped-release keep 5', (t) => {
  const prepush = path.join(cacheDir(), 'runs', 'prepush');
  const oldPrepush = makeDir(path.join(prepush, 'prepush-20260101T000000-aaaaaa'), 2);
  const newPrepush = makeDir(path.join(prepush, 'prepush-20261113T000000-bbbbbb'), 0.5);

  const repo = nightlyRepoDir();
  const runDirs = [50, 40, 30, 2, 1].map((age, index) => makeDir(path.join(repo, `run-${index}${'0'.repeat(31)}`), age));
  const pointedRun = runDirs[0]; // the OLDEST -- only last-run.json's pointer can save it
  assert.equal(path.basename(pointedRun), 'run-0' + '0'.repeat(31));
  fs.writeFileSync(path.join(repo, 'last-run.json'), JSON.stringify({
    schema: 1, receipt: `${path.basename(pointedRun)}-final.json`, receiptSha256: 'f'.repeat(64),
  }));
  makeDir(path.join(repo, 'receipts'), 90);
  fs.writeFileSync(path.join(repo, 'receipts', 'run-0.json'), '{}');
  fs.writeFileSync(path.join(repo, 'health.json'), '{}');
  const publication = [30, 30, 30, 30, 30, 30, 30].map((age, index) => makeDir(path.join(repo, 'publication', `op-${index}`), age));
  const scoped = [30, 30, 30, 30, 30, 30, 30].map((age, index) => makeDir(path.join(repo, 'scoped-release', `run-${index}`), age));

  assert.deepEqual([...protectedRunDirs(repo)].sort(), [pointedRun, `${pointedRun}-final`].sort());

  const result = callMain([]);
  assert.equal(result.code, 0);
  assert.match(result.out, /^\[test-cache-retention\] removed rows=0 unreadable=0 prepush=1 runs=0 nightly=5 complete=true ms=\d+\n$/);

  assert.equal(fs.existsSync(oldPrepush), false, 'a 2-day prepush dir is gone (prepush now ages out at 1 d)');
  assert.equal(fs.existsSync(newPrepush), true, 'a 12 h prepush dir survives keep=0');
  assert.equal(fs.existsSync(pointedRun), true, 'the run dir last-run.json names survives');
  assert.equal(fs.existsSync(runDirs[1]), false, 'the run dir beyond keep=3 that is older than 3 d is gone');
  for (const kept of runDirs.slice(2)) assert.equal(fs.existsSync(kept), true, kept);
  assert.equal(fs.existsSync(path.join(repo, 'receipts', 'run-0.json')), true, 'receipts/ is untouched');
  assert.equal(fs.existsSync(path.join(repo, 'last-run.json')), true, 'last-run.json is untouched');
  assert.equal(fs.existsSync(path.join(repo, 'health.json')), true, 'health.json is untouched');
 // Two of the seven op-* dirs are beyond keep=5 and older than 14 d, likewise two run-*.
  assert.equal(publication.filter((dir) => fs.existsSync(dir)).length, 5);
  assert.equal(scoped.filter((dir) => fs.existsSync(dir)).length, 5);
});

test('runs/<kind> other than prepush is pruned too (keep 3, past 3 d), which no step owned before', (t) => {
  const runsRoot = path.join(cacheDir(), 'runs');
  const prepushGone = makeDir(path.join(runsRoot, 'prepush', 'prepush-a'), 2);
  const prepushKept = makeDir(path.join(runsRoot, 'prepush', 'prepush-b'), 0.5);
 // browser-selected self-prunes at keep 20/14 d, so without this pass its recent
 // surplus (all beyond keep 3) would never be reclaimed.
  const browser = [10, 8, 6, 4, 2, 1].map((age, index) => makeDir(path.join(runsRoot, 'browser-selected', `run-${index}`), age));
  const repo = nightlyRepoDir();
  const nightlyRuns = [10, 8, 6, 4, 2, 1].map((age, index) => makeDir(path.join(repo, `run-${index}${'0'.repeat(31)}`), age));
  makeDir(path.join(repo, 'receipts'), 90);
  fs.writeFileSync(path.join(repo, 'last-run.json'), '{}');

  const result = callMain([]);

  assert.equal(result.code, 0);
 // prepush keep=0/1 d -> 1; runs/* keep=3/3 d -> the 3 oldest; nightly run-* keep=3/3 d -> the 3 oldest.
  assert.match(result.out, /^\[test-cache-retention\] removed rows=0 unreadable=0 prepush=1 runs=3 nightly=3 complete=true ms=\d+\n$/);
  assert.equal(fs.existsSync(prepushGone), false);
  assert.equal(fs.existsSync(prepushKept), true);
  assert.deepEqual(browser.filter((dir) => fs.existsSync(dir)), browser.slice(3), 'the 3 newest browser-selected run dirs stay');
  assert.deepEqual(nightlyRuns.filter((dir) => fs.existsSync(dir)), nightlyRuns.slice(3), 'the 3 newest nightly run-* dirs stay');
});

test('a shard cursor left by step 1 no longer skips the run-dir steps on independent roots', (t) => {
 // The regression: step() used to gate on `complete`, so a cursor-incomplete prune set
 // complete=false and every later step was skipped -- under the gate's 15 s budget the
 // multi-GB run dirs were then never pruned. Drive run() directly with an injected
 // prune that reports an outstanding cursor, and prove the run-dir steps still ran.
  const stale = makeDir(path.join(cacheDir(), 'runs', 'prepush', 'prepush-old'), 2);
  const result = run({
    opts: { budgetMs: null, ifDueMs: null, dryRun: false },
    cacheDir: cacheDir(),
    nightlyRoot: nightlyRoot(),
    state: { cursor: { shard: '' } },
    startedMs: Date.now(),
    minFreeBytes: 0,
    deps: { prune: () => ({ removed: 0, unreadable: 0, nextShard: 'aa' }) },
  });

  assert.equal(result.complete, false, 'an outstanding cursor keeps the run incomplete');
  assert.equal(result.cursor, 'aa', 'the cursor is carried for the next run');
  assert.equal(result.counts.prepush, 1, 'runs/prepush ran despite the cursor');
  assert.equal(fs.existsSync(stale), false, 'the stale prepush dir was pruned');
});

test('pruneRunDirs trims beyond `keep` regardless of age while free space is under minFreeBytes, oldest-first', (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-run-floor-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const make = (name, ageDays) => {
    const dir = path.join(parent, name);
    fs.mkdirSync(dir);
    const when = new Date(Date.now() - ageDays * DAY);
    fs.utimesSync(dir, when, when);
    return dir;
  };
 // Six RECENT dirs (well inside the 14 d default): only the floor can reclaim them.
  const ages = [10, 8, 6, 4, 2, 1];
  const dirs = ages.map((age, index) => make(`run-${index}`, age));
  const statfs = () => ({ bavail: 0, bsize: 1 }); // 0 bytes free forever -> never reaches the floor

  const result = pruneRunDirs(parent, { keep: 3, minFreeBytes: 1024, statfs, now: new Date() });

  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.removed, dirs.slice(0, 3), 'the 3 oldest surplus dirs go, oldest-first, despite being recent');
  assert.deepEqual(dirs.filter((dir) => fs.existsSync(dir)), dirs.slice(3), 'exactly `keep` newest remain');
});

test('pruneRunDirs stops removing as soon as the floor is met, and an unusable statfs leaves the age rule alone', (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-run-floor-stop-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const make = (name, ageDays) => {
    const dir = path.join(parent, name);
    fs.mkdirSync(dir);
    const when = new Date(Date.now() - ageDays * DAY);
    fs.utimesSync(dir, when, when);
    return dir;
  };
  const dirs = [10, 8, 6, 4, 2, 1].map((age, index) => make(`run-${index}`, age));

 // Two reads under the floor (the pre-check and the first row), then comfortably above it.
  let calls = 0;
  const statfs = () => ({ bavail: calls++ < 2 ? 0 : 10 * 1024 ** 3, bsize: 1 });
  const stopped = pruneRunDirs(parent, { keep: 3, minFreeBytes: 1024, statfs, now: new Date() });
  assert.deepEqual(stopped.removed, [dirs[0]], 'one removal was enough to reach the floor');
  assert.deepEqual(dirs.filter((dir) => fs.existsSync(dir)), dirs.slice(1));

 // A statfs that always throws cannot establish pressure -> the age-only rule stands
 // (nothing here is older than 14 d, so nothing goes).
  const unreadable = pruneRunDirs(parent, { keep: 3, minFreeBytes: 1024, statfs: () => { throw new Error('ENOSYS'); }, now: new Date() });
  assert.deepEqual(unreadable.removed, []);
  assert.deepEqual(dirs.filter((dir) => fs.existsSync(dir)), dirs.slice(1));
});

test('unknown dirs under the nightly parent are warned about once and never removed', (t) => {
  const parent = path.dirname(nightlyRoot()); // <home>/.cache/ctm-memda
  fs.mkdirSync(parent, { recursive: true });
  const orphan = makeDir(path.join(parent, 'nightly-resume-proof'), 5);
  const fresh = makeDir(path.join(parent, 'render-phase-abc'), 1);
  const known = makeDir(path.join(parent, 'nightly'), 5);
  const file = path.join(parent, 'stray.txt');
  fs.writeFileSync(file, 'x');
  fs.utimesSync(file, new Date(Date.now() - 5 * DAY), new Date(Date.now() - 5 * DAY));

  const lines = [];
  const listed = warnOrphanCacheDirs(parent, { warn: (line) => lines.push(line) });

  assert.deepEqual(listed, ['nightly-resume-proof'], 'only the unknown dir older than 3 d is named');
  assert.equal(lines.length, 1, 'exactly one warning line');
  assert.match(lines[0], /^\[test-cache-retention\] warning: 1 unknown dir\(s\) under .*nightly-resume-proof$/);
  for (const kept of [orphan, fresh, known, file]) assert.equal(fs.existsSync(kept), true, kept);
});

test('an invalid or absent CTM_TEST_CACHE_MIN_FREE_BYTES falls back to the documented default', () => {
  assert.equal(resolveMinFreeBytes({}), DEFAULT_MIN_FREE_BYTES);
  assert.equal(resolveMinFreeBytes({ [MIN_FREE_ENV]: '' }), DEFAULT_MIN_FREE_BYTES);
  assert.equal(resolveMinFreeBytes({ [MIN_FREE_ENV]: 'not-a-number' }), DEFAULT_MIN_FREE_BYTES);
  assert.equal(resolveMinFreeBytes({ [MIN_FREE_ENV]: '-5' }), DEFAULT_MIN_FREE_BYTES);
  assert.equal(resolveMinFreeBytes({ [MIN_FREE_ENV]: '0' }), 0);
  assert.equal(resolveMinFreeBytes({ [MIN_FREE_ENV]: '2048' }), 2048);
});

test('--if-due does not skip a run while the volume is under the free-space floor', (t) => {
  fs.mkdirSync(cacheDir(), { recursive: true });
  const stale = writeRow(cacheDir(), 'aa', 'a'.repeat(64), 40);
  fs.writeFileSync(path.join(cacheDir(), STATE_NAME),
    JSON.stringify({ lastCompletedAt: new Date().toISOString(), cursor: { shard: '' } }));

 // Well inside the due period and the floor is off -> not due, nothing changes.
  const calm = callMain(['--if-due', String(DAY)]);
  assert.equal(calm.out, '[test-cache-retention] not due\n');
  assert.equal(fs.existsSync(stale), true);

 // A floor above any real free space (1 PiB) -> pressure, so the run happens now.
  const pressured = callMain(['--if-due', String(DAY)], { ...topLevelEnv(), [MIN_FREE_ENV]: String(1024 ** 5) });
  assert.equal(pressured.code, 0);
  assert.match(pressured.out, /removed rows=1 /);
  assert.equal(fs.existsSync(stale), false, 'disk pressure made the run due despite the fresh state');
});

test('a nested test run is a no-op that never resolves or touches the machine cache', (t) => {
 // NODE_TEST_CONTEXT is what a `node --test` file child carries, and therefore what a
 // gate started by a test (a fixture gate, a --root gate, any nested gate) inherits.
 // The guard must fire before the cache dir is resolved, so a nested run cannot even
 // READ the caller's ~/.cache -- let alone prune it.
  const nestedEnv = { ...topLevelEnv(), NODE_TEST_CONTEXT: 'child-v8' };
  assert.equal(isNestedRun(nestedEnv), true);
  assert.equal(isNestedRun(topLevelEnv()), false);
  assert.equal(isNestedRun({ NODE_TEST_CONTEXT: '' }), false);

  const stale = writeRow(cacheDir(), 'aa', 'e'.repeat(64), 40);
  const result = callMain([], nestedEnv);

  assert.equal(result.code, 0);
  assert.equal(result.out, '[test-cache-retention] skipped (nested test run)\n');
  assert.equal(fs.existsSync(stale), true, 'a nested run pruned nothing');
  assert.equal(fs.existsSync(path.join(cacheDir(), STATE_NAME)), false, 'a nested run wrote no state');
  assert.equal(fs.existsSync(path.join(cacheDir(), LOCK_NAME)), false, 'a nested run took no lock');
});

test('test-gate.sh calls the CLI budgeted before its first phase; nightly-gate.sh calls it once instead of the two inline prunes', () => {
  const gate = fs.readFileSync(TEST_GATE_SH, 'utf8');
  const invocation = `node "$SCRIPT_ROOT/${BIN_DIR}/test-cache-retention.js" --if-due 86400000 --budget-ms 15000 || true`;
  assert.ok(gate.includes(invocation), 'the budgeted, non-fatal CLI call is present');
  const callAt = gate.indexOf(invocation);
  const firstPhaseAt = gate.indexOf('run_phase_group "G0"');
  assert.ok(callAt !== -1 && firstPhaseAt !== -1 && callAt < firstPhaseAt, 'it runs before the first phase group');

 // tools/nightly-gate.sh is routed away from the OSS export (same rule as gate-width-lint.test.js),
 // so its half of this check runs only in a tree that carries it.
  if (!fs.existsSync(NIGHTLY_GATE_SH)) return;
  const nightly = fs.readFileSync(NIGHTLY_GATE_SH, 'utf8');
  assert.equal(nightly.includes('c.prune('), false, 'the inline result-cache prune is gone');
  assert.equal(nightly.includes('pruneFlakeEvents('), false, 'the inline flake-store prune is gone');
  assert.ok(nightly.includes(`node "$ROOT/${BIN_DIR}/test-cache-retention.js"`), 'the nightly calls the retention CLI');
});

test('the two shell files the acceptance criteria name parse', () => {
  for (const file of [TEST_GATE_SH, NIGHTLY_GATE_SH]) {
    if (file === NIGHTLY_GATE_SH && !fs.existsSync(file)) continue; // not exported (see above)
    execFileSync('bash', ['-n', file], { stdio: 'pipe' });
  }
});
