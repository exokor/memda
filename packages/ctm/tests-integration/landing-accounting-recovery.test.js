'use strict';
// The recovery pass is the second arm of the reconciling sweep: it gives a
// terminal-but-unfinished job a recorded transition back into `order`.
//
//   a `blocked` job missing from `order` is found by the pass and repaired automatically within
//          ONE pass — back into `order` (branch still exists, tip proven unlanded) or into
//          `unaccounted[]` with a reason (branch gone / probe inconclusive). THIS IS THE REQUIREMENT.
//   the sweep stays bounded (≤200 candidates/call) and idempotent (a second call settles
//          nothing new).
//   a `parked_conflict` job is covered by the same pass (the fourth unworked state).
//   no job is moved from a terminal state back into `order` without a recorded reason — the
//          recorded-transition rule is preserved.
//   +      the recovery WRITE takes `state.withMutex`, and the pass costs a CONSTANT number of git
//          children per candidate (one probe + one branch question per PROVEN-unlanded candidate).
//
// Everything runs on SCRATCH repositories under os.tmpdir() (never this repository's own
// `<git-common-dir>/landing`), and the states are the CANONICAL ones (`lib/landing/queue`), so a tenth
// state added later still fails this file until the recovery pass classifies it.
//
// Integration tier: this file spawns `bin/land.js` (`child_process`).
//
// @test-inputs: ../lib/landing/recovery.js ../lib/landing/contained-settle.js ../lib/landing/accounting-cli.js ../lib/landing/accounting.js ../lib/landing/queue.js ../lib/landing/queue/init/01.js ../lib/landing/queue/parts/02-main-red.js ../lib/landing/execution-progress.js ../lib/landing/state.js ../lib/landing/config.js ../lib/landing/git.js ../bin/land.js

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const queue = require('../lib/landing/queue');
const store = require('../lib/landing/state');
const recovery = require('../lib/landing/recovery');
const containedSettle = require('../lib/landing/contained-settle');

// The CLI this file spawns, resolved through the module resolver rather than a `path.join` segment: a
// `join-segment` spelling of the bin directory is exactly what tools/layout-literal-lint.js fails (and it
// moves with `packages/ctm/` -> `packages/ctm/` in the memda-oss export, which a `..`-relative
// specifier already follows).
const LAND = require.resolve('../bin/land.js');

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing Recovery Test',
  GIT_AUTHOR_EMAIL: 'landing-recovery-test@example.invalid',
  GIT_COMMITTER_NAME: 'Landing Recovery Test',
  GIT_COMMITTER_EMAIL: 'landing-recovery-test@example.invalid',
};

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-11-19T12:00:00.000Z');
const isoAgo = (ms) => new Date(NOW - ms).toISOString();

const tmpDirs = [];
let prevGitEnv = null;

before(() => {
  prevGitEnv = {
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  };
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
});

after(() => {
  for (const [key, value] of Object.entries(prevGitEnv || {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      void error; /* REPORT: a leftover scratch dir under os.tmpdir() is not a test failure */
    }
  }
});

// --- fixtures ------------------------------------------------------------------------------------

function mkTmp(prefix) {
  // realpath: os.tmpdir() is a symlink on macOS, and `git` compares real paths.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function git(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...sanitizedGitEnv(process.env), ...IDENTITY } });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${res.stderr || res.stdout}`);
  return res.stdout;
}

// A scratch repository with one commit on `main`. No `.ctm.json`: the landing policy then defaults to
// `main` and the box has no integrator configured, so it IS the integrator (the pre-Track-B rule).
function mkRepo(prefix) {
  const repo = path.join(mkTmp(prefix), 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main', '.']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'base']);
  return repo;
}

// A branch whose work is NOT in `main` — the exact shape of a job with unlanded work: the ref exists,
// the tip is real, and no ancestry connects it to the target.
function addLane(repo, branch, file) {
  git(repo, ['checkout', '-q', '-b', branch]);
  fs.writeFileSync(path.join(repo, file), `${branch}\n`);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', `${branch} work`]);
  const tip = git(repo, ['rev-parse', 'HEAD']).trim();
  git(repo, ['checkout', '-q', 'main']);
  return tip;
}

// A job record shaped like the queue's own (`lib/landing/submit.js`), written through the canonical
// writers so the pass reads exactly what production writes. A terminal record is deliberately NOT put
// into `order` — that absence is the whole defect.
function seedJob(root, { id, state, branch, tip, ageMs = 4 * DAY_MS, timestamps = null, ...extra }) {
  const job = {
    contract: store.CONTRACT,
    id,
    repo: root,
    branch,
    tip,
    title: `${branch}: seeded`,
    submittedBy: { session: null, pid: process.pid, cwd: root },
    state,
    reason: state === 'blocked' ? 'target_moving' : null,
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
    timestamps: timestamps || { queued: isoAgo(ageMs), gated: isoAgo(ageMs) },
    gateLog: null,
    ...extra,
  };
  queue.writeJob(root, job);
  if (queue.ACTIVE_STATES.includes(state)) queue.writeQueue(root, [...queue.readQueue(root).order, id]);
  return job;
}

// Run the verb the box-local beat spawns (`lib/fleet-origin-follower.js#accountArgv`).
function landAccount(repo) {
  const run = spawnSync(process.execPath, [LAND, 'account', '--json'], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...sanitizedGitEnv(process.env), ...IDENTITY },
  });
  assert.equal(run.status, 0, `land account --json exited ${run.status}: ${run.stderr}`);
  return JSON.parse(run.stdout);
}

const orderOf = (root) => queue.readQueue(root).order;

// - a blocked job missing from `order` is repaired, or reported with a reason ------------

describe('the pass repairs a stranded blocked job, or reports it', () => {
  test('a blocked job with live unlanded work is back in `order` after ONE pass', () => {
    const repo = mkRepo('landing-recovery-repair-');
    const root = store.landingDir(repo);
    const tip = addLane(repo, 'lane/repair', 'repaired.txt');
    const job = seedJob(root, { id: '3a-blocked-repair', state: 'blocked', branch: 'lane/repair', tip });
    assert.equal(orderOf(root).includes(job.id), false, 'the defect: a blocked job is not in `order`');

    const payload = landAccount(repo);

    assert.equal(payload.boxRole, 'integrator', 'this box is the integrator');
    assert.deepEqual(payload.recovery.recovered, ['3a-blocked-repair'], 'repaired in the one pass');
    assert.deepEqual(payload.recovery.settled, [], 'nothing was contained in the target');
    assert.equal(orderOf(root).includes(job.id), true, 'back in the ordering authority');
    assert.equal(queue.readJob(root, job.id).state, 'queued', 'the record moved to `queued`');
    // A re-queued job is runnable: no `hold`/`parked` left behind (those keep a job out of a runner's reach).
    const record = queue.readJob(root, job.id);
    assert.equal(record.hold, undefined);
    assert.equal(record.parked, undefined);
  });

  test('a blocked job whose branch is GONE stays put and is reported with a reason and its age', () => {
    const repo = mkRepo('landing-recovery-report-');
    const root = store.landingDir(repo);
    const tip = addLane(repo, 'lane/vanished', 'vanished.txt');
    const job = seedJob(root, { id: '3a-blocked-gone', state: 'blocked', branch: 'lane/vanished', tip });
    // The branch ref is deleted: the work is unlanded (`not-an-ancestor`) but no longer reachable.
    git(repo, ['branch', '-D', 'lane/vanished']);

    const payload = landAccount(repo);

    assert.deepEqual(payload.recovery.recovered, [], 'nothing was repaired');
    assert.deepEqual(payload.recovery.flagged.map((row) => [row.id, row.reason]), [['3a-blocked-gone', 'branch-gone']]);
    assert.equal(orderOf(root).includes(job.id), false, 'the job is left exactly where it was');
    assert.equal(queue.readJob(root, job.id).state, 'blocked', 'still blocked — no fabricated repair');
    // The report arm of the census lists it in `unaccounted[]` with a reason and its age.
    const row = payload.unaccounted.find((entry) => entry.id === job.id);
    assert.ok(row, 'the stranded job is in unaccounted[]');
    assert.equal(row.reason, 'blocked-unfinished');
    assert.equal(row.severity, 'structural', 'unfinished work must alarm');
    assert.ok(typeof row.ageMs === 'number' && row.ageMs > 0, 'reported with its age');
  });

  test('an INCONCLUSIVE probe (no target tip) never requeues — the job is reported, not repaired', () => {
    const repo = mkRepo('landing-recovery-inconclusive-');
    const root = store.landingDir(repo);
    const tip = addLane(repo, 'lane/inconclusive', 'inconclusive.txt');
    const job = seedJob(root, { id: '3a-inconclusive', state: 'blocked', branch: 'lane/inconclusive', tip });

    const result = recovery.recoverStrandedJobs({ root, cwd: repo, targetTip: null });

    assert.deepEqual(result.recovered, [], 'a probe that proved nothing never repairs');
    assert.deepEqual(result.flagged.map((row) => [row.id, row.reason]), [['3a-inconclusive', 'not-proven-unlanded']]);
    assert.equal(orderOf(root).includes(job.id), false, 'the job is untouched');
  });
});

// - bounded and idempotent ---------------------------------------------------------------

describe('the sweep is bounded and idempotent', () => {
  test('`limit` caps the candidates scanned, and a second call over a settled store does nothing', () => {
    const repo = mkRepo('landing-recovery-bounded-');
    const root = store.landingDir(repo);
    const mainTip = git(repo, ['rev-parse', 'main']).trim();
    for (let index = 0; index < 5; index += 1) {
      const tip = addLane(repo, `lane/b${index}`, `b${index}.txt`);
      seedJob(root, { id: `3b-${index}`, state: 'blocked', branch: `lane/b${index}`, tip });
    }
    const opts = { root, cwd: repo, target: 'main', targetTip: mainTip, isAncestor: () => false, branchTip: () => 'deadbeef' };

    // Bounded: at most `limit` candidates are scanned, whatever the store holds.
    const capped = recovery.recoverStrandedJobs({ ...opts, limit: 3 });
    assert.equal(capped.scanned, 3, 'exactly the cap was scanned');
    assert.equal(capped.recovered.length, 3, 'exactly the cap was repaired');
    // The default is 200 — one call can never walk an unbounded store.
    assert.equal(recovery.RECOVERY_LIMIT, 200);

    // Draining the rest, then a SECOND pass: nothing new settles, and `order` does not move.
    const drained = recovery.recoverStrandedJobs(opts);
    assert.equal(drained.recovered.length, 2, 'the two the cap left behind');
    const orderAfterFirstDrain = [...orderOf(root)];
    const second = recovery.recoverStrandedJobs(opts);
    assert.deepEqual(second, { settled: [], recovered: [], flagged: [], scanned: 0 }, 'a second call settles nothing new');
    assert.deepEqual(orderOf(root), orderAfterFirstDrain, '`order` is byte-stable across the second call');
    // Every job is now `queued` — nothing left in a recoverable state for a later pass to find.
    assert.equal(queue.listJobs(root).filter((job) => containedSettle.RECOVERABLE_STATES.includes(job.state)).length, 0);
  });
});

// - parked_conflict is covered by the same pass ------------------------------------------

describe('a parked_conflict job is covered by the same pass', () => {
  test('a parked_conflict job with live unlanded work is repaired too', () => {
    const repo = mkRepo('landing-recovery-parked-');
    const root = store.landingDir(repo);
    const tip = addLane(repo, 'lane/parked', 'parked.txt');
    const job = seedJob(root, {
      id: '3c-parked',
      state: 'parked_conflict',
      branch: 'lane/parked',
      tip,
      parked: { at: isoAgo(2 * DAY_MS), why: 'conflict_expired', paths: ['parked.txt'], ageMs: 2 * DAY_MS, firstSince: isoAgo(2 * DAY_MS) },
    });
    assert.equal(orderOf(root).includes(job.id), false, 'a parked job is out of `order`');

    const payload = landAccount(repo);

    assert.deepEqual(payload.recovery.recovered, ['3c-parked'], 'the fourth unworked state is covered');
    assert.equal(orderOf(root).includes(job.id), true);
    const record = queue.readJob(root, job.id);
    assert.equal(record.state, 'queued');
    assert.equal(record.parked, undefined, 'the park is over');
  });
});

// - the recorded-transition rule ---------------------------------------------------------

describe('no terminal job re-enters `order` without a recorded reason', () => {
  test('the repair records `recoveredBy` (reason, prior state, branch, tip, actor) and one transition row', () => {
    const repo = mkRepo('landing-recovery-recorded-');
    const root = store.landingDir(repo);
    const tip = addLane(repo, 'lane/recorded', 'recorded.txt');
    const job = seedJob(root, { id: '3d-recorded', state: 'blocked', branch: 'lane/recorded', tip });

    const result = recovery.recoverJob(root, job.id, { reason: containedSettle.RECOVERY_REASON.BRANCH_STILL_EXISTS, branchTip: tip });
    assert.equal(result.ok, true);
    const record = queue.readJob(root, job.id);
    assert.equal(record.state, 'queued');
    assert.equal(record.reason, null, 'the terminal reason is cleared — `recoveredBy` owns it now');
    assert.deepEqual(Object.keys(record.recoveredBy).sort(), ['at', 'branch', 'branchTip', 'by', 'priorState', 'reason']);
    assert.equal(record.recoveredBy.reason, 'branch-still-exists');
    assert.equal(record.recoveredBy.priorState, 'blocked');
    assert.equal(record.recoveredBy.branch, 'lane/recorded');
    assert.equal(record.recoveredBy.branchTip, tip);
    assert.equal(record.recoveredBy.by, 'recovery');
    assert.equal(record.timestamps.recovered, record.recoveredBy.at, 'the transition is stamped on the record');

    // The metrics stream carries the same transition, so a reader reconstructs it without the job file.
    const metricsFile = fs.readdirSync(path.join(root, 'metrics')).sort().pop();
    const rows = fs.readFileSync(path.join(root, 'metrics', metricsFile), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(rows.some((row) => row.jobId === job.id && row.from === 'blocked' && row.to === 'queued' && row.reason === 'branch-still-exists'), 'the terminal → queued row is recorded');
  });

  test('a non-recoverable state is refused — never silently requeued', () => {
    const repo = mkRepo('landing-recovery-refuse-');
    const root = store.landingDir(repo);
    // `failed` and `canceled` are terminal but their work is NOT unfinished: recovery must refuse them.
    for (const state of ['failed', 'canceled', 'landed']) {
      const job = seedJob(root, { id: `3d-${state}`, state, branch: `lane/${state}`, tip: 'deadbeef' });
      const result = recovery.recoverJob(root, job.id, { reason: 'branch-still-exists', branchTip: 'deadbeef' });
      assert.equal(result.ok, false, `${state} is not recoverable`);
      assert.equal(result.reason, 'not-recoverable');
      assert.equal(orderOf(root).includes(job.id), false, `${state} was not moved into \`order\``);
      assert.equal(queue.readJob(root, job.id).state, state, `${state} is untouched`);
    }
    // A missing id and a moved state are refused too.
    assert.equal(recovery.recoverJob(root, 'no-such-job', {}).reason, 'missing');
    const blocked = seedJob(root, { id: '3d-moved', state: 'blocked', branch: 'lane/moved', tip: 'deadbeef' });
    assert.equal(recovery.recoverJob(root, blocked.id, { priorState: 'parked_conflict' }).reason, 'state-changed');
  });

  test('every job the pass removes from a terminal state carries a recorded reason', () => {
    const repo = mkRepo('landing-recovery-audit-');
    const root = store.landingDir(repo);
    for (const [id, branch] of [['3d-audit-a', 'lane/audit-a'], ['3d-audit-b', 'lane/audit-b']]) {
      const tip = addLane(repo, branch, `${id}.txt`);
      seedJob(root, { id, state: 'blocked', branch, tip });
    }
    recovery.recoverStrandedJobs({ root, cwd: repo, targetTip: git(repo, ['rev-parse', 'main']).trim() });
    for (const job of queue.listJobs(root)) {
      if (job.state !== 'queued') continue;
      assert.ok(job.recoveredBy && typeof job.recoveredBy.reason === 'string' && job.recoveredBy.reason, `${job.id} re-entered order with a recorded reason`);
    }
  });
});

// --- the write takes the queue mutex -------------------------------------------------------------

describe('the recovery write takes state.withMutex', () => {
  test('the mutex directory exists while the transition row is appended, and is released after', () => {
    const repo = mkRepo('landing-recovery-mutex-');
    const root = store.landingDir(repo);
    const tip = addLane(repo, 'lane/mutex', 'mutex.txt');
    seedJob(root, { id: 'mx-1', state: 'blocked', branch: 'lane/mutex', tip });
    assert.equal(fs.existsSync(store.mutexPath(root)), false, 'nothing holds the lock before the recovery');

    // Witness the hold from inside it: `recovery.js` appends the transition row through the queue
    // facade, so a spying `appendMetric` runs inside `state.withMutex`.
    const original = queue.appendMetric;
    let heldDuringWrite = false;
    queue.appendMetric = (dir, entry) => {
      heldDuringWrite = fs.existsSync(store.mutexPath(dir));
      return original(dir, entry);
    };
    try {
      const result = recovery.recoverJob(root, 'mx-1', { reason: 'branch-still-exists', branchTip: tip });
      assert.equal(result.ok, true);
    } finally {
      queue.appendMetric = original;
    }
    assert.equal(heldDuringWrite, true, 'the mutex directory exists while the write happens');
    assert.equal(fs.existsSync(store.mutexPath(root)), false, 'the recovery released the mutex');
  });
});

// --- cost: a constant number of git children per candidate ----------------------------------------

describe('the pass costs a constant number of git children per candidate', () => {
  test('one probe per candidate and one branch question per PROVEN-unlanded candidate', () => {
    const repo = mkRepo('landing-recovery-cost-');
    const root = store.landingDir(repo);
    const mainTip = git(repo, ['rev-parse', 'main']).trim();
    const COUNT = 12; // a fixed batch size for the per-candidate cost check
    for (let index = 0; index < COUNT; index += 1) {
      const tip = addLane(repo, `lane/c${index}`, `c${index}.txt`);
      seedJob(root, { id: `cost-${index}`, state: 'blocked', branch: `lane/c${index}`, tip });
    }

    let probes = 0;
    let branchQuestions = 0;
    const result = recovery.recoverStrandedJobs({
      root,
      cwd: repo,
      target: 'main',
      targetTip: mainTip,
      // The two seams a real pass fills with `git merge-base --is-ancestor` and `git rev-parse`.
      isAncestor: () => { probes += 1; return false; },
      branchTip: (branch) => { branchQuestions += 1; return branch === 'lane/c0' ? null : 'deadbeef'; },
    });

    assert.equal(probes, COUNT, 'one probe per candidate — never a walk');
    assert.equal(branchQuestions, COUNT, 'one branch question per proven-unlanded candidate');
    assert.equal(result.scanned, COUNT);
    assert.equal(result.recovered.length, COUNT - 1, 'the eleven with a live branch are repaired');
    assert.deepEqual(result.flagged.map((row) => row.reason), ['branch-gone'], 'the one whose branch vanished is reported');
  });

  test('a contained candidate costs no branch question — the probe answers it first', () => {
    const repo = mkRepo('landing-recovery-cost2-');
    const root = store.landingDir(repo);
    const tip = addLane(repo, 'lane/contained', 'contained.txt');
    const job = seedJob(root, { id: 'cost-contained', state: 'blocked', branch: 'lane/contained', tip });

    let probes = 0;
    let branchQuestions = 0;
    const result = recovery.recoverStrandedJobs({
      root,
      cwd: repo,
      target: 'main',
      targetTip: tip, // the job's own tip: `merge-base --is-ancestor X X` is true → contained
      isAncestor: () => { probes += 1; return true; },
      branchTip: () => { branchQuestions += 1; return 'deadbeef'; },
    });

    assert.equal(probes, 1, 'the candidate is probed once');
    assert.equal(branchQuestions, 0, 'arm 1 (contained) settles before the branch question');
    assert.deepEqual(result.settled, [job.id], 'settled landed, not requeued');
    assert.deepEqual(result.recovered, []);
    assert.equal(queue.readJob(root, job.id).state, 'landed');
  });
});

// - the rescue loop, and the bound that stops it ------------------------------------------
//
// idempotence holds only while the job STAYS out of the scanned state. If the runner draws the
// repaired job and blocks/parks it a second time (a conflict, a red main, a gate refusal), the next tick
// sees the identical shape — RECOVERABLE state, `refs/heads/<branch>` alive, tip not an ancestor — and
// repairs it again — repeated rescues must be counted and escalated, never retried blindly.
//
// The loop is driven the way the beat drives it: the pass runs, then the runner blocks the job again
// (`queue.finishJob(root, id, { state: 'blocked' })`, the terminal write `parts/02-main-red.js` makes),
// and the pass runs again. `PASSES` passes stand in for `PASSES` fifteen-minute ticks.
describe('the rescue loop and its bound', () => {
  const PASSES = 5;

  // One pass over the store, with the two seams a real beat fills (`git merge-base --is-ancestor` and
  // `git rev-parse`). Everything else — the scan, the bound, the write — is the production code path.
  function runPass(root, repo, targetTip) {
    return recovery.recoverStrandedJobs({ root, cwd: repo, target: 'main', targetTip });
  }

  // The runner drawing the repaired job and hitting a conflict: the terminal write, verbatim
  // (`parts/02-main-red.js#finishJobLocked` drops the id from `order` and records the state).
  function runnerBlocksAgain(root, id, reason) {
    queue.finishJob(root, id, { state: 'blocked', reason });
  }

  test('the rescues are capped at the bound; past it the job is ESCALATED, never repaired again', () => {
    const repo = mkRepo('landing-recovery-loop-');
    const root = store.landingDir(repo);
    const mainTip = git(repo, ['rev-parse', 'main']).trim();
    const tip = addLane(repo, 'lane/loop', 'loop.txt');
    const job = seedJob(root, { id: 'loop-1', state: 'blocked', branch: 'lane/loop', tip });

    const repairs = [];
    const escalations = [];
    for (let pass = 1; pass <= PASSES; pass += 1) {
      const result = runPass(root, repo, mainTip);
      repairs.push(result.recovered.length);
      escalations.push(result.flagged.filter((row) => row.reason === 'rescue-bound-reached').length);
      if (pass < PASSES) runnerBlocksAgain(root, job.id, 'conflict');
    }

    // BOUNDED: the first `RESCUE_BOUND` passes repair (a transient red main self-heals); from the
    // (RESCUE_BOUND+1)th pass the job is refused and reported instead — no repair, ever again.
    assert.deepEqual(repairs, [1, 1, 1, 0, 0], `repaired at most ${recovery.RESCUE_BOUND} times, then escalated`);
    assert.deepEqual(escalations, [0, 0, 0, 1, 1], 'past the bound the pass only ever reports');
    // The record carries the count, and the job is left exactly where the runner put it.
    const record = queue.readJob(root, job.id);
    assert.equal(record.rescueCount, recovery.RESCUE_BOUND, 'the monotonic rescue tally is on the record');
    assert.equal(record.state, 'blocked', 'an escalated job is NOT moved — the recorded-transition rule holds');
    assert.equal(orderOf(root).includes(job.id), false, 'an escalated job is never re-entered into `order`');
  });

  test('an escalated job is REPORTED in `unaccounted[]` with its rescue count in the reason (the beat)', () => {
    const repo = mkRepo('landing-recovery-escalate-');
    const root = store.landingDir(repo);
    const tip = addLane(repo, 'lane/escalate', 'escalate.txt');
    const job = seedJob(root, { id: 'escalate-1', state: 'blocked', branch: 'lane/escalate', tip });

    // Drive the job to its bound over the real verb the beat spawns: each pass repairs it, the runner
    // blocks it again — the exact alternation the loop test above measures.
    for (let pass = 0; pass < recovery.RESCUE_BOUND; pass += 1) {
      const repaired = landAccount(repo);
      assert.deepEqual(repaired.recovery.recovered, [job.id], `pass ${pass + 1} repairs`);
      runnerBlocksAgain(root, job.id, 'conflict');
    }

    const payload = landAccount(repo);

    assert.deepEqual(payload.recovery.recovered, [], 'past the bound the pass repairs nothing');
    assert.deepEqual(
      payload.recovery.flagged.map((row) => [row.id, row.reason, row.count]),
      [['escalate-1', 'rescue-bound-reached', recovery.RESCUE_BOUND]],
      'the escalation row carries the count',
    );
    assert.equal(queue.readJob(root, job.id).state, 'blocked', 'the job is left exactly where the runner put it');
    // The report arm, with the count a human needs: the job is still in `unaccounted[]`, and
    // its reason now says how many rescues preceded the escalation.
    const row = payload.unaccounted.find((entry) => entry.id === job.id);
    assert.ok(row, 'the escalated job is in unaccounted[]');
    assert.equal(row.reason, 'blocked-unfinished:rescued-3', 'a human sees the job was rescued N times');
    assert.equal(row.severity, 'structural', 'still the structural alarm it was');
    assert.equal(payload.counts.unaccounted, 1, 'the census COUNT is unchanged — only the row reason is annotated');
  });
});
