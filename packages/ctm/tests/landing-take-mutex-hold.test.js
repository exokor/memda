'use strict';
// `takeNextBatch` must not hold the landing mutex for the
// automatic releases' READ-ONLY work.
//
// THE CONTRACT. `<landing>/.mutex` is the landing queue's only cross-process lock, and `land submit`
// waits 10 s for it (`state.withMutex`, `MUTEX_VISIBLE_MS` = 1 s of warning). All four automatic releases
// run from inside the take's hold, and the release fence re-measures EVERY held job through
// `refusalForMember` (`tools/quarantine-release-guard.js#checkQuarantineReleaseRange` — a per-commit walk
// with a pickaxe per removed row, seconds of synchronous CPU per job). With many held jobs the guard can
// outlive the 10 s mutex window, so every concurrent submit fails `mutex_timeout`.
//
// WHAT THIS FILE PINS, on a scratch landing store and a scratch repo, with a guard whose every call
// costs real synchronous CPU (about 0.4 s — see `slowGuard`) and 7 held release jobs (no runnable job
// at all):
//   (a) the OLD shape — the same 7 calls inside the mutex — prints state.js's own
//       `[landing-mutex] hold ... label=takeNextBatch` line: the failure, on this fixture;
//   (b) `takeNextBatch` prints NO such line, while the guard still answers all 7 of them;
//   (c) the holds are still released, on the V move, exactly as before;
//   (d) a take with nothing changed runs no per-job git at all.
//
// The measurement is `state.js`'s own hold timer (the `[landing-mutex] hold` line), never a re-timed
// copy of it: a hold under 1 s is a hold that prints nothing.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const queue = require('../lib/landing/queue');
const queueHolds = require('../lib/landing/queue-holds');
const holdsState = require('../lib/landing/queue-holds/state');
const state = require('../lib/landing/state');
const { makeRepoTracker } = require('./helpers/git-repo-fixture');

// OpenSSL key stretching at a FIXED iteration count, ~0.4 s a call on this host. A work count, never a
// clock: `test-timing-lint` forbids a test that waits on a delay, and nothing here reads the time.
const GUARD_ITERATIONS = 1_500_000;
const HELD = 7;
const LEDGER = '.quarantine/quarantine.json';

const repos = makeRepoTracker();
const stores = [];

after(() => {
  repos.cleanup();
  for (const dir of stores) fs.rmSync(dir, { recursive: true, force: true });
  // The seams are MODULE state (`queue-holds/state.js`, one holder per process), so a case that wired
  // one clears it here — the same reset `landing-quarantine-release.test` does in its own `after`.
  queue.setQueueOwnedSeams({
    refusalForMember: null, releaseGuardAvailable: null, holdPredatesRunnerCode: null,
    revertPendingFor: null, stillRed: null,
  });
});

// The guard stand-in. Two properties matter and this has both: it is SYNCHRONOUS, like the real one
// (whose body runs `execFileSync`), and it burns REAL CPU, so seven calls inside a hold are a hold
// state.js's own wall-clock timer can see and seven calls outside it are not. That second property is
// what makes the before/after pair honest — and it is why the cost is a fixed work count rather than a
// delay. `answer` is a switch the cases flip.
function slowGuard() {
  const calls = [];
  const guard = (args) => {
    calls.push(args);
    crypto.pbkdf2Sync('take-mutex-fence-guard', 'refuse', GUARD_ITERATIONS, 64, 'sha512');
    return guard.answer();
  };
  guard.calls = calls;
  guard.answer = () => ({ reason: 'fence refused this release' });
  return guard;
}

// `[landing-mutex] hold` lines, captured from the console the library itself writes to.
function captureMutexWarns(fn) {
  const lines = [];
  const real = console.warn;
  console.warn = (msg, ...rest) => {
    const text = String(msg);
    if (text.includes('[landing-mutex]') && text.includes(' hold ')) lines.push(text);
    else real(msg, ...rest);
  };
  try {
    return { value: fn(), lines };
  } finally {
    console.warn = real;
  }
}

// Every git call the QUEUE-HOLDS module makes, so "no per-job git" is a count and not a feeling.
function countHoldsGit() {
  const real = holdsState.runGitRaw;
  const calls = [];
  holdsState.runGitRaw = (cwd, args) => { calls.push(args); return real(cwd, args); };
  return {
    calls,
    perJob: () => calls.filter((args) => args[0] === 'merge-base' || args[0] === 'diff'
      || (args[0] === 'rev-parse' && args.includes('--git-dir'))).length,
    restore: () => { holdsState.runGitRaw = real; },
  };
}

// A scratch repo with three commits — `base`, `v`, `w` — `main` at `w`, and V pinned to `v`: the job
// tip is `base` (an ancestor of `main`, so the fence's "release already happened" arm cannot fire and
// the re-measure arm is the one under test), and the hold records the OLDER `base` as its V, which is
// what makes `v !== heldV` true and sends the sweep to the guard.
//
// `base` carries a PER-FIXTURE nonce. Commit SHAs are content-addressed, so two fixtures built in the
// same second from identical content would share them — and the fence's memo is keyed `id@tip@V`, so a
// page from one case would be served to the next. The nonce is what makes every case's store its own.
let repoSeq = 0;
function scratchRepo() {
  const repo = repos.make({ prefix: 'take-mutex-' });
  fs.writeFileSync(path.join(repo.dir, 'fixture.txt'), `fixture ${(repoSeq += 1)} ${process.pid} ${Date.now()}\n`);
  fs.writeFileSync(path.join(repo.dir, 'count.txt'), 'base\n');
  repo.git('add', '-A');
  repo.git('commit', '-qm', 'base');
  const base = repo.git('rev-parse', 'main').trim();
  fs.writeFileSync(path.join(repo.dir, 'count.txt'), 'v\n');
  repo.git('add', '-A');
  repo.git('commit', '-qm', 'v');
  const v = repo.git('rev-parse', 'main').trim();
  fs.writeFileSync(path.join(repo.dir, 'count.txt'), 'w\n');
  repo.git('add', '-A');
  repo.git('commit', '-qm', 'w');
  const tip = repo.git('rev-parse', 'main').trim();
  repo.git('update-ref', 'refs/landing/validated/main', v);
  return { ...repo, base, v, tip };
}

// `HELD` jobs of the release reason, each naming one ledger entry, each recording the OLD V (`base`)
// while V stands at `v` — the shape a backlog of held release jobs is in.
function heldWorld() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'take-mutex-store-'));
  stores.push(root);
  state.ensureDirs(root);
  const repo = scratchRepo();
  for (let i = 0; i < HELD; i += 1) {
    const id = `mutex-hold-${i}`;
    queue.enqueue(root, {
      contract: state.CONTRACT,
      id,
      repo: path.join(repo.dir, '.git'),
      branch: id,
      tip: repo.base,
      title: `${id}: fixture`,
      kind: null,
      submittedBy: { session: 'session-mutex', pid: process.pid, cwd: repo.dir },
      state: 'queued',
      reason: null,
      priority: 'normal',
      priorityHistory: [],
      preemptions: 0,
      base: null,
      train: null,
      tree: null,
      verdict: null,
      conflictPaths: [],
      conflictPreview: null,
      overlapWithTarget: [],
      policySource: 'refs/heads/main',
      runnerPid: null,
      timestamps: { queued: queue.nowIso() },
      gateLog: null,
    });
    queue.holdJob(root, id, {
      reason: queueHolds.HOLD_REASON_QUARANTINE_RELEASE,
      base: repo.base,
      paths: [LEDGER],
      failing: [LEDGER],
      quarantineRelease: { v: repo.base, entries: [`${LEDGER}: tests/red.test.js :: a fenced case`] },
      by: 'quarantine_release_fence',
      rerun: 'the fence refused this release',
      evidence: {},
    });
  }
  return { root, repo };
}

// A store whose one hold NAMES NO ROWS — the legacy `refuseUnvalidated` shape arm (3) exists for. It is
// measured here because arm (1) can still supersede it; what arm (3) never allows is holding it forever.
function emptyHoldWorld() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'take-mutex-empty-'));
  stores.push(root);
  state.ensureDirs(root);
  const repo = scratchRepo();
  const id = 'mutex-empty-hold';
  queue.enqueue(root, {
    contract: state.CONTRACT, id, repo: path.join(repo.dir, '.git'), branch: id, tip: repo.base,
    title: `${id}: fixture`, kind: null,
    submittedBy: { session: 'session-mutex', pid: process.pid, cwd: repo.dir },
    state: 'queued', reason: null, priority: 'normal', priorityHistory: [], preemptions: 0,
    base: null, train: null, tree: null, verdict: null, conflictPaths: [], conflictPreview: null,
    overlapWithTarget: [], policySource: 'refs/heads/main', runnerPid: null,
    timestamps: { queued: queue.nowIso() }, gateLog: null,
  });
  queue.holdJob(root, id, {
    reason: queueHolds.HOLD_REASON_QUARANTINE_RELEASE,
    base: repo.base, paths: [LEDGER], failing: [LEDGER],
    quarantineRelease: { v: repo.base, entries: [] }, by: 'quarantine_release_fence',
    rerun: 'the fence refused this release', evidence: {},
  });
  return { root, repo };
}

const heldIds = (root) => queue.readQueue(root).order.filter((id) => Boolean(queue.readJob(root, id).hold));

// The queue's own writers, injected exactly as the production factory injects them — this is the
// ORIGINAL call shape (`releaseFenceHolds` measuring in the lock, no `precomputed` map).
function fenceDeps(guard) {
  return {
    readQueue: queue.readQueue,
    readJob: queue.readJob,
    releaseHoldLocked: queue.releaseHold,
    finishJobLocked: queue.finishJob,
    appendMetric: queue.appendMetric,
    nowIso: queue.nowIso,
    refusalForMember: guard,
    releaseGuardAvailable: () => true,
  };
}

describe('the take does not hold the mutex for the fence\'s re-measurement', () => {
  let world;
  let guard;
  // The fence's CODE input (`holdPredatesRunnerCode` → `runner-code.js#shouldHandOff`): true means "the
  // hold was written by different landing code", i.e. the guard itself may have been fixed. It is the one
  // input the memo key cannot carry, so the pass asks for it before it re-uses a page.
  const codeStale = { value: false };

  before(() => {
    world = heldWorld();
    guard = slowGuard();
    // The production wiring: the runner sets the fence's seams once at boot
    // (`batch-runner/init/01.js`), and unwired the fence sweep re-evaluates nothing at all.
    queue.setQueueOwnedSeams({
      refusalForMember: guard,
      releaseGuardAvailable: () => true,
      holdPredatesRunnerCode: () => codeStale.value,
    });
  });

  test('(a) BEFORE: the same calls inside the mutex hold the mutex, on this fixture', () => {
    const before = heldIds(world.root);
    assert.strictEqual(before.length, HELD, 'the fixture starts with every job held');
    const { value, lines } = captureMutexWarns(() => state.withMutex(
      world.root,
      () => queueHolds.releaseFenceHolds(world.root, fenceDeps(guard)),
      { label: 'takeNextBatch' },
    ));
    assert.strictEqual(guard.calls.length, HELD, 'one re-measurement per held job, inside the hold');
    assert.deepStrictEqual([...value], [], 'a refusal releases nothing');
    assert.strictEqual(lines.length, 1, `expected the hold warning, got: ${JSON.stringify(lines)}`);
    assert.match(lines[0], /\[landing-mutex\] hold \d+ms on \.mutex .*label=takeNextBatch/);
  });

  test('(b) AFTER: takeNextBatch answers the same 7 refusals with no hold warning', () => {
    guard.calls.length = 0;
    const { value: taken, lines } = captureMutexWarns(() => queue.takeNextBatch(world.root, { targetTip: world.repo.tip }));
    assert.deepStrictEqual(taken, [], 'every job is held: there is nothing runnable to draw');
    assert.strictEqual(guard.calls.length, HELD, 'the guard still answered every held job');
    // The same seven calls that warned in (a) are still made — case (b) differs from case (a) only in
    // WHERE they run, which is exactly what the absent warning line measures.
    assert.deepStrictEqual(lines, [], `the guard work is outside the hold now, but it warned: ${JSON.stringify(lines)}`);
    assert.strictEqual(heldIds(world.root).length, HELD, 'a refusal never releases: every job is still held');
  });

  test('(c) the holds are still released, on the V move', () => {
    // V reaches the commit whose release the fence was waiting to have proved, and the rule stops
    // refusing — the one input the memo cannot re-use, because V is part of the key.
    guard.answer = () => ({ base: null, reason: null, unmeasured: false });
    world.repo.git('update-ref', 'refs/landing/validated/main', world.repo.tip);
    guard.calls.length = 0;
    const { lines } = captureMutexWarns(() => queue.takeNextBatch(world.root, { targetTip: world.repo.tip }));
    assert.strictEqual(guard.calls.length, HELD, 'the V move re-measured every held job');
    assert.deepStrictEqual(lines, [], 'and still no hold warning');
    assert.deepStrictEqual(heldIds(world.root), [], 'all seven were released, exactly as before the change');
  });

  test('(d) a tick with nothing changed runs no per-job git at all', () => {
    const fresh = heldWorld();
    // Back to refusing (case (c) left the guard answering clean), and tick one measures — and
    // memoises — all seven refusals, outside the lock.
    guard.answer = () => ({ reason: 'fence refused this release' });
    guard.calls.length = 0;
    captureMutexWarns(() => queue.takeNextBatch(fresh.root, { targetTip: fresh.repo.tip }));
    assert.strictEqual(guard.calls.length, HELD, 'the first tick measures every held job');
    assert.strictEqual(heldIds(fresh.root).length, HELD, 'still refused, still held');
    const git = countHoldsGit();
    try {
      guard.calls.length = 0;
      const { lines } = captureMutexWarns(() => queue.takeNextBatch(fresh.root, { targetTip: fresh.repo.tip }));
      assert.strictEqual(guard.calls.length, 0, 'nothing changed: the guard is not asked again');
      assert.strictEqual(git.perJob(), 0, `no per-job git on the unchanged tick (calls: ${JSON.stringify(git.calls)})`);
      assert.deepStrictEqual(lines, []);
    } finally {
      git.restore();
    }
  });

  test('(f) a guard fix with V standing still still releases — the memo cannot hide it', () => {
    const fresh = heldWorld();
    codeStale.value = false;
    guard.answer = () => ({ reason: 'fence refused this release' });
    guard.calls.length = 0;
    captureMutexWarns(() => queue.takeNextBatch(fresh.root, { targetTip: fresh.repo.tip }));
    assert.strictEqual(guard.calls.length, HELD, 'the first tick measures every held job');
    assert.strictEqual(heldIds(fresh.root).length, HELD, 'refused, so held');
    // V does NOT move and the target does not move: the ONLY thing that changed is the code the hold was
    // written by (a fix to the lazily-loaded guard moves the verdict with V standing still).
    codeStale.value = true;
    guard.answer = () => ({ base: null, reason: null, unmeasured: false });
    guard.calls.length = 0;
    const { lines } = captureMutexWarns(() => queue.takeNextBatch(fresh.root, { targetTip: fresh.repo.tip }));
    assert.strictEqual(guard.calls.length, HELD, 'the code change re-measured every held job');
    assert.deepStrictEqual(lines, [], 'still no hold warning');
    assert.deepStrictEqual(heldIds(fresh.root), [], 'all seven released after the guard fix');
    codeStale.value = false;
  });

  test('(e) an empty-named hold is released only by a tick that really measured it', () => {
    // (e1) The measured tick releases it — arm (3), the "never hold an empty release" rule, reaches the
    //      same verdict outside the lock that it reached inside.
    const world1 = emptyHoldWorld();
    guard.calls.length = 0;
    let warns = captureMutexWarns(() => queue.takeNextBatch(world1.root, { targetTip: world1.repo.tip }));
    assert.deepStrictEqual(heldIds(world1.root), [], 'the empty release was cleared');
    assert.deepStrictEqual(warns.lines, [], 'and still outside the hold');
    // (e2) The FAILURE path: with the guard unavailable the pass files no entry for this job at all, and
    //      an unmeasured job is never released — the same "nothing releases on a non-answer" gate the
    //      in-lock sweep keeps (`releaseGuardAvailable() === false` returns before it reads a hold).
    const world2 = emptyHoldWorld();
    queue.setQueueOwnedSeams({ releaseGuardAvailable: () => false });
    warns = captureMutexWarns(() => queue.takeNextBatch(world2.root, { targetTip: world2.repo.tip }));
    assert.deepStrictEqual(warns.lines, [], 'no hold warning either way');
    assert.deepStrictEqual(heldIds(world2.root), ['mutex-empty-hold'], 'an unmeasured hold is not released');
    queue.setQueueOwnedSeams({ releaseGuardAvailable: () => true });
    //      and the next measured tick does release it, so the job is never stuck.
    queue.takeNextBatch(world2.root, { targetTip: world2.repo.tip });
    assert.deepStrictEqual(heldIds(world2.root), [], 'the next measured tick clears it');
  });
});
