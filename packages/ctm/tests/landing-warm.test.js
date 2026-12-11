'use strict';
// Acceptance tests for the warm path.
//
// THE CONTRACT. While the head job gates, the runner PREDICTS each waiting job's merged tree
// (`main` ⊕ the jobs ahead of it ⊕ itself), computes the planner's selection on that tree and reads
// the content-addressed result cache. The uncached part is the job's Δ. It is INSTRUMENTATION: no
// test process is spawned (`warm.js` never runs a runner), one reusable `land-warm` worktree is
// reused for every prediction, and `job.warm` is advisory — `LAND_WARM=0` writes nothing at all.
//
// The git fixtures come from tests/helpers/git-repo-fixture.js (a real work tree under os.tmpdir(),
// so this file stays unit-tier); the landing store is a scratch directory, never `.git/landing`.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');
const train = require('../lib/landing/train');
const stats = require('../lib/landing/stats');
const warm = require('../lib/landing/warm');
const { makeRepoTracker } = require('./helpers/git-repo-fixture');
const { projectDirs } = require('../../../tools/lib-repo-layout');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');

// The layout table's own name (`packages/ctm`), never a
// literal: layout-literal-lint owns this file (tools/layout-literal-lint.js).
const CTM_DIR = projectDirs().ctm;
// One test file of the ctm project, and the launcher `train.launcherFor` routes it to.
const ctmTest = (name) => `${CTM_DIR}/tests/${name}`;
const CTM_LAUNCHER = Object.freeze({ id: 'ctm', dir: CTM_DIR, argv: (files) => ['bin/run-test-suite.js', ...files] });
const launcherForCtm = (file) => ({ launcher: CTM_LAUNCHER, file: String(file).slice(CTM_DIR.length + 1) });

const tracker = makeRepoTracker();
const stores = [];

after(() => {
  tracker.cleanup();
  for (const root of stores) fs.rmSync(root, { recursive: true, force: true });
});

function store(prefix = 'landing-warm-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  stores.push(root);
  state.ensureDirs(root);
  return root;
}

// A fixture repository: `main` (one init commit) plus `count` branches, each one commit ahead of it.
// Those commits are the jobs' tips, so `buildBatchTrain` has real objects to merge.
function repoWithJobs(count = 3) {
  const repo = tracker.make({ prefix: 'ctm-warm-repo-' });
  const base = repo.git('rev-parse', 'main').trim();
  const tips = [];
  for (let index = 1; index <= count; index += 1) {
    repo.git('checkout', '-q', '-b', `b${index}`, base);
    fs.writeFileSync(path.join(repo.dir, `job${index}.txt`), `job ${index}\n`);
    repo.git('add', `job${index}.txt`);
    repo.git('commit', '-q', '-m', `job ${index}`);
    tips.push(repo.git('rev-parse', 'HEAD').trim());
  }
  repo.git('checkout', '-q', 'main');
  return { repo, base, tips };
}

function seedJob(root, { id, branch, tip, extra = {} }) {
  queue.enqueue(root, {
    contract: state.CONTRACT,
    id,
    repo: path.join(root, '..'),
    branch,
    tip,
    title: `${branch}: fixture`,
    kind: null,
    submittedBy: { session: 'session-warm', pid: process.pid, cwd: root },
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
    ...extra,
  });
  return queue.readJob(root, id);
}

const jobOf = (id, branch, tip) => ({ id, branch, tip, title: `${branch}: fixture` });

// A fake planner: only the dispositions matter to `plan`, and it records that it ran.
function fakePlanner(dispositions, calls = []) {
  return (args) => {
    calls.push(args);
    return { dispositions };
  };
}

// ================================================================================================
// Three queued jobs, three predicted trees
// ================================================================================================

describe('predict builds main ⊕ jobs ahead ⊕ job', () => {
  test('the three trees equal what buildBatchTrain gives for the same members', () => {
    const { repo, tips } = repoWithJobs(3);
    const jobs = [jobOf('j1', 'b1', tips[0]), jobOf('j2', 'b2', tips[1]), jobOf('j3', 'b3', tips[2])];
    const predictions = warm.predict({ cwd: repo.dir, target: 'main', jobs });
    assert.equal(predictions.length, 3);
    for (const prediction of predictions) assert.equal(prediction.skipped, null);
    // One pinned base for the whole pass (buildBatchTrain's own `baseOid` rule).
    assert.equal(predictions[0].base, predictions[2].base);
    // Job 1 is a fast-forward (its branch descends from `main`), so its train IS its own commit —
    // the one case whose OID is not a fresh `commit-tree` and therefore comparable byte for byte.
    assert.equal(predictions[0].train, tips[0]);
    for (let index = 0; index < jobs.length; index += 1) {
      const members = jobs.slice(0, index + 1).map((job) => jobOf(job.id, job.branch, job.tip));
      const built = train.buildBatchTrain(repo.dir, 'main', members, { baseOid: predictions[0].base });
      // The TREE is the deterministic half (a merge commit's OID embeds its timestamp, so two calls
      // a second apart legitimately differ); the train must point at exactly that tree.
      assert.equal(predictions[index].tree, built.tree, `tree for job ${index + 1}`);
      assert.equal(repo.git('rev-parse', `${predictions[index].train}^{tree}`).trim(), predictions[index].tree);
      assert.equal(predictions[index].jobId, jobs[index].id);
    }
  });
});

// ================================================================================================
// A conflicting or held job, and everything behind it, is skipped
// ================================================================================================

describe('conflictPreview / hold stop the chain', () => {
  test('a conflict preview gives conflict, then behind_skipped', () => {
    const { repo, tips } = repoWithJobs(3);
    const jobs = [
      jobOf('j1', 'b1', tips[0]),
      { ...jobOf('j2', 'b2', tips[1]), conflictPreview: { base: tips[0], paths: ['job1.txt'] } },
      jobOf('j3', 'b3', tips[2]),
    ];
    const predictions = warm.predict({ cwd: repo.dir, target: 'main', jobs });
    assert.deepEqual(predictions.map((row) => row.skipped), [null, 'conflict', 'behind_skipped']);
    assert.equal(predictions[1].tree, null);
    assert.equal(predictions[2].tree, null);
  });

  test('a hold gives held, then behind_skipped', () => {
    const { repo, tips } = repoWithJobs(3);
    const jobs = [
      jobOf('j1', 'b1', tips[0]),
      { ...jobOf('j2', 'b2', tips[1]), hold: { reason: 'conflict' } },
      jobOf('j3', 'b3', tips[2]),
    ];
    const predictions = warm.predict({ cwd: repo.dir, target: 'main', jobs });
    assert.deepEqual(predictions.map((row) => row.skipped), [null, 'held', 'behind_skipped']);
  });
});

// ================================================================================================
// The plan lists exactly the tests with no cached pass
// ================================================================================================

describe('plan is the uncached, cache-eligible selection', () => {
  test('delta is the eligible tests whose decision is not a hit; ineligible is counted', () => {
    const { repo } = repoWithJobs(1);
    const calls = [];
    const plan = fakePlanner([
      { file: 'tests/a.test.js', project: 'ctm', disposition: 'run' },
      { file: 'tests/b.test.js', project: 'ctm', disposition: 'run' },
      { file: 'tests/c.test.js', project: 'ctm', disposition: 'not-impacted' },
      { file: 'tests/d.test.js', project: 'ctm', disposition: 'run' },
    ], calls);
    // The fixture cache: `a` has no entry, `b` has a cached PASS, `d` is not cache-eligible.
    const cache = {
      'tests/a.test.js': { eligible: true, hit: false },
      'tests/b.test.js': { eligible: true, hit: true },
      'tests/d.test.js': { eligible: false, reason: 'ineligible-tier' },
    };
    const prediction = { jobId: 'j1', base: 'base', tree: 'tree', train: 'train' };
    const record = warm.plan(
      { dir: repo.dir, root: repo.dir, prediction, planBase: 'base' },
      { plan, decide: (file) => cache[file] },
    );
    assert.deepEqual(record.delta, ['tests/a.test.js']);
    assert.equal(record.selected, 3, 'only `run` rows are selected');
    assert.equal(record.ineligible, 1);
    assert.equal(record.jobId, 'j1');
    assert.equal(record.base, 'base');
    assert.equal(record.tree, 'tree');
    assert.equal(typeof record.planMs, 'number');
    assert.ok(record.planMs >= 0);
    assert.ok(Number.isFinite(Date.parse(record.at)), `at must be an ISO instant, got ${record.at}`);
    // The planner was asked for the predicted tree, in snapshot mode.
    assert.equal(calls.length, 1);
    assert.equal(calls[0].mode, 'snapshot');
    assert.equal(calls[0].root, repo.dir);
    assert.equal(calls[0].base, 'base');
    assert.equal(calls[0].target, 'train');
  });

  test('the record reaches the `land status` row (the read model carries it)', () => {
    // `land status` prints `queue.jobSummary(job)` rows (`bin/land.js#cmdStatus`), so a record the
    // read model drops would never reach the suffix the row appends.
    const root = store();
    const warmRecord = { base: 'b', tree: 't', train: 'tr', selected: 4, delta: ['a', 'b'], ineligible: 1, planMs: 3, at: 'now' };
    seedJob(root, { id: 'j1', branch: 'b1', tip: 'a'.repeat(40), extra: { warm: warmRecord } });
    const summary = queue.jobSummary(queue.readJob(root, 'j1'));
    assert.deepEqual(summary.warm, warmRecord);
    assert.equal(warm.warmSuffix(summary.warm), '  warm: selected 4, needs 2');
    // A job that was never warmed carries an explicit null, and its row is unchanged.
    seedJob(root, { id: 'j2', branch: 'b2', tip: 'b'.repeat(40) });
    const plain = queue.jobSummary(queue.readJob(root, 'j2'));
    assert.equal(plain.warm, null);
    assert.equal(warm.warmSuffix(plain.warm), '');
  });
});

// ================================================================================================
// No test process, ONE reusable land-warm worktree
// ================================================================================================

describe('one reused worktree, no runner', () => {
  test('three predictions reuse exactly one land-warm worktree and spawn only git', async () => {
    const { repo, tips } = repoWithJobs(3);
    const jobs = [jobOf('j1', 'b1', tips[0]), jobOf('j2', 'b2', tips[1]), jobOf('j3', 'b3', tips[2])];
    const predictions = warm.predict({ cwd: repo.dir, target: 'main', jobs });
    const trainsRoot = path.join(repo.dir, '.worktrees');
    fs.mkdirSync(trainsRoot, { recursive: true });
    // The spawn spy: every child process the warm pass starts goes through this, and it records the
    // argv. `warm.js` must never name a test runner — a warm plan RUNS NO TEST.
    const spawned = [];
    const runGitRaw = (cwd, argv) => {
      spawned.push(argv);
      return require('../lib/landing/git').runGitRaw(cwd, argv);
    };
    const dirs = [];
    for (const prediction of predictions) {
      dirs.push(await warm.checkout({ cwd: repo.dir, trainsRoot, prediction }, { runGitRaw }));
    }
    assert.deepEqual(dirs, predictions.map(() => path.join(trainsRoot, 'land-warm')));
    const entries = train.worktreeList(repo.dir).filter((entry) => path.basename(entry.path) === 'land-warm');
    assert.equal(entries.length, 1, 'exactly one land-warm worktree, reused');
    assert.equal(entries[0].path, path.join(trainsRoot, 'land-warm'));
    const head = require('../lib/landing/git').runGitRaw(dirs[0], ['rev-parse', 'HEAD']).stdout.trim();
    assert.equal(head, predictions[2].train, 'the worktree was moved to the last prediction');
    // No argv names a test runner, a test file, or node itself.
    for (const argv of spawned) {
      assert.equal(argv[0] === 'rev-parse' || argv[0] === 'worktree' || argv[0] === 'checkout' || argv[0] === 'config' || argv[0] === 'ls-files' || argv[0] === 'status', true, `unexpected git argv: ${argv.join(' ')}`);
      assert.equal(argv.some((token) => /test-runner-adapter|run-test-suite|hermetic|--test\b/.test(token)), false, `warm spawned a test: ${argv.join(' ')}`);
    }
  });
});

// ================================================================================================
// The status line and the stats line
// ================================================================================================

describe('the two read paths', () => {
  test('the status suffix is `warm: selected N, needs M`, and skipped says so', () => {
    assert.equal(warm.warmSuffix({ selected: 7, delta: ['a', 'b', 'c'] }), '  warm: selected 7, needs 3');
    assert.equal(warm.warmSuffix({ base: 'b', skipped: 'conflict', at: 'now' }), '  warm: skipped (conflict)');
    assert.equal(warm.warmSuffix({ base: 'b', skipped: 'behind_skipped', at: 'now' }), '  warm: skipped (behind_skipped)');
    // A job with no warm record prints exactly what it printed before this change.
    assert.equal(warm.warmSuffix(undefined), '');
    assert.equal(warm.warmSuffix(null), '');
    assert.equal(warm.warmSuffix({}), '');
  });

  test('stats reports the Δ distribution and planMs p50/p90', () => {
    const jobs = [
      { id: 'a', warm: { delta: [], planMs: 10 } },
      { id: 'b', warm: { delta: ['x'], planMs: 20 } },
      { id: 'c', warm: { delta: ['x', 'y', 'z'], planMs: 40 } },
      { id: 'd', warm: { base: 'b', skipped: 'conflict', at: 'now' } },
      { id: 'e' },
    ];
    const summary = stats.warmSummary(jobs);
    assert.equal(summary.n, 3, 'skipped predictions carry no Δ');
    assert.equal(summary.skipped, 1);
    assert.equal(summary.max, 3);
    assert.equal(summary.withinBudgetShare, 1);
    assert.deepEqual([summary.planMsP50, summary.planMsP90], [20, 40]);
    const line = stats.warmLine(summary);
    assert.match(line, /^warm +n 3 +skipped 1 +delta p50 \d+ +p90 \d+ +max 3 +withinBudget 100\.0% \(<=200\) +planMs p50 20 +p90 40$/);
    // A repository that never warmed prints no line and grows no `--json` key.
    assert.equal(stats.warmSummary([]), null);
    assert.equal('warm' in stats.summarize([], { warmJobs: [] }), false);
    assert.equal('warm' in stats.summarize([], { warmJobs: jobs }), true);
  });
});

// ================================================================================================
// LAND_WARM=0 writes nothing
// ================================================================================================

describe('the flag', () => {
  test('enabled reads the env it is given, and the sweep writes nothing when off', async () => {
    assert.equal(warm.enabled({}), true, 'default ON');
    assert.equal(warm.enabled({ LAND_WARM: '0' }), false);
    assert.equal(warm.enabled({ LAND_WARM: 'false' }), false);
    assert.equal(warm.enabled({ LAND_WARM: '1' }), true);

    const { repo, tips } = repoWithJobs(2);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: tips[0] });
    const ctx = { root, cwd: repo.dir };
    const written = await warm.sweep(ctx, repo.dir, { target: 'main' }, { env: { LAND_WARM: '0' }, progress: () => {} });
    assert.equal(written, 0);
    assert.equal(queue.readJob(root, 'j1').warm, undefined);
  });

  test('the depth flag is clamped to the window and never below one', async () => {
    const { repo, tips } = repoWithJobs(3);
    const root = store();
    for (let index = 0; index < 3; index += 1) seedJob(root, { id: `j${index + 1}`, branch: `b${index + 1}`, tip: tips[index] });
    const ctx = { root, cwd: repo.dir };
    const planned = [];
    const deps = {
      env: { LAND_WARM_DEPTH: '2' },
      plan: fakePlanner([{ file: 'tests/a.test.js', disposition: 'run' }], planned),
      decide: () => ({ eligible: true, hit: false }),
      progress: () => {},
    };
    const written = await warm.sweep(ctx, repo.dir, { target: 'main', batch: { max: 8 } }, deps);
    assert.equal(written, 2, 'LAND_WARM_DEPTH=2 caps the pass');
    // Job 2 adds its own-set planner call (job 1's is the main-based one — the first job of
    // a chain has no separate own base), so a two-job pass makes three calls.
    assert.equal(planned.length, 3);
    assert.equal(queue.readJob(root, 'j3').warm, undefined, 'the third job was never predicted');
    const first = queue.readJob(root, 'j1').warm;
    assert.equal(first.selected, 1);
    assert.deepEqual(first.delta, ['tests/a.test.js']);
    assert.equal(first.ineligible, 0);
    assert.ok(Number.isFinite(Date.parse(first.at)));
  });

  test('single flight: sweeps that arrive mid-pass coalesce into ONE follow-up pass, never an overlapping one', async () => {
    const { repo, tips } = repoWithJobs(2);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: tips[0] });
    seedJob(root, { id: 'j2', branch: 'b2', tip: tips[1] });
    const ctx = { root, cwd: repo.dir };
    const planned = [];
    const deps = {
      plan: fakePlanner([{ file: 'tests/a.test.js', disposition: 'run' }], planned),
      decide: () => ({ eligible: true, hit: false }),
      progress: () => {},
    };
    // Three un-awaited calls, as the queue sweep makes them after back-to-back landings.
    const results = await Promise.all([
      warm.sweep(ctx, repo.dir, { target: 'main' }, deps),
      warm.sweep(ctx, repo.dir, { target: 'main' }, deps),
      warm.sweep(ctx, repo.dir, { target: 'main' }, deps),
    ]);
    assert.deepEqual(results.slice(1), [0, 0], 'a call that arrives mid-pass does not start its own pass');
    assert.equal(results[0], 2, 'the first pass writes both jobs; the coalesced follow-up finds them unchanged');
    // Three planner calls per two-job pass (the fix adds job 2's own-set call): exactly two passes,
    // not three.
    assert.equal(planned.length, 6, 'exactly two passes over two jobs (the first + one coalesced follow-up), not three');
    // The guard releases: a later call starts a fresh pass.
    await warm.sweep(ctx, repo.dir, { target: 'main' }, deps);
    assert.equal(planned.length, 9);
  });

  test('a second sweep over an unchanged queue writes nothing (the record is compared, not stamped)', async () => {
    const { repo, tips } = repoWithJobs(2);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: tips[0] });
    seedJob(root, { id: 'j2', branch: 'b2', tip: tips[1] });
    const ctx = { root, cwd: repo.dir };
    const deps = {
      plan: fakePlanner([{ file: 'tests/a.test.js', disposition: 'run' }]),
      decide: () => ({ eligible: true, hit: false }),
      progress: () => {},
    };
    assert.equal(await warm.sweep(ctx, repo.dir, { target: 'main' }, deps), 2);
    const before = queue.readJob(root, 'j1').warm.at;
    assert.equal(await warm.sweep(ctx, repo.dir, { target: 'main' }, deps), 0);
    assert.equal(queue.readJob(root, 'j1').warm.at, before, 'an unchanged measurement does not churn the job file');
  });

  test('a conflicting job and everything behind it are recorded as skipped', async () => {
    const { repo, tips } = repoWithJobs(3);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: tips[0] });
    seedJob(root, { id: 'j2', branch: 'b2', tip: tips[1], extra: { conflictPreview: { base: tips[0], paths: ['job1.txt'] } } });
    seedJob(root, { id: 'j3', branch: 'b3', tip: tips[2] });
    const ctx = { root, cwd: repo.dir };
    const written = await warm.sweep(ctx, repo.dir, { target: 'main' }, {
      plan: fakePlanner([]),
      decide: () => ({ eligible: true, hit: false }),
      progress: () => {},
    });
    assert.equal(written, 3);
    assert.equal(queue.readJob(root, 'j2').warm.skipped, 'conflict');
    assert.equal(queue.readJob(root, 'j3').warm.skipped, 'behind_skipped');
    assert.equal(queue.readJob(root, 'j1').warm.skipped, undefined);
  });

  test('one job that cannot be planned is REPORTed and the others are still measured', async () => {
    const { repo, tips } = repoWithJobs(2);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: tips[0] });
    seedJob(root, { id: 'j2', branch: 'b2', tip: tips[1] });
    const lines = [];
    let call = 0;
    const written = await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, {
      plan: () => {
        call += 1;
        if (call === 1) throw new Error('planner exploded');
        return { dispositions: [] };
      },
      decide: () => ({ eligible: true, hit: false }),
      progress: (line) => lines.push(line),
    });
    assert.equal(written, 1, 'the second job was still planned');
    assert.equal(queue.readJob(root, 'j1').warm, undefined);
    assert.equal(queue.readJob(root, 'j2').warm.selected, 0);
    assert.ok(lines.some((line) => line.includes('warm: job j1 skipped')), `progress must report the failure: ${lines.join(' | ')}`);
  });
});

// ================================================================================================
// The record carries the job's OWN affected set
// ================================================================================================

describe('the own-set planner call and the recorded impact', () => {
  test('job 2’s impact comes from a planner call at job 1’s BUILT train, not main', async () => {
    const { repo, base, tips } = repoWithJobs(2);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: tips[0] });
    seedJob(root, { id: 'j2', branch: 'b2', tip: tips[1] });
    const calls = [];
    const deps = {
      // The fake planner answers by BASE: the main-based call sees the whole chain (job 1's tests too),
      // the own-set call at job 1's train sees only job 2's own change.
      plan: (args) => {
        calls.push(args);
        return {
          dispositions: args.base === tips[0]
            ? [{ file: 'tests/own.test.js', disposition: 'run' }]
            : [
              { file: 'tests/ahead.test.js', disposition: 'run' },
              { file: 'tests/main.test.js', disposition: 'run' },
            ],
        };
      },
      decide: () => ({ eligible: true, hit: false }),
      progress: () => {},
    };
    assert.equal(await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, deps), 2);
    const first = queue.readJob(root, 'j1').warm;
    const second = queue.readJob(root, 'j2').warm;
    // The record carries the job's own tip and the train it measured.
    assert.equal(first.jobTip, tips[0]);
    assert.equal(second.jobTip, tips[1]);
    assert.equal(first.train, tips[0], 'job 1 is a fast-forward, so its train is its own commit');
    // Job 1's own base IS its plan base, so its single main-based call already measured its own diff.
    assert.deepEqual(first.impact, { all: false, files: ['tests/ahead.test.js', 'tests/main.test.js'] });
    // Job 2's impact comes from the SECOND call, whose base is job 1's BUILT train.
    assert.deepEqual(second.impact, { all: false, files: ['tests/own.test.js'] });
    const atJob1 = calls.filter((call) => call.target === first.train);
    assert.equal(atJob1.length, 1, 'job 1 makes exactly one planner call');
    assert.equal(atJob1[0].base, base, 'the first job of a chain is measured against main');
    const own = calls.filter((call) => call.base === first.train);
    assert.equal(own.length, 1, 'exactly one own-set call, and it is job 2’s');
    assert.equal(own[0].target, second.train);
    assert.notEqual(own[0].base, second.base, 'job 2’s own base is job 1’s train, not main');
  });

  test('job 2’s own base is job 1’s train AS CHECKOUT LEFT IT — the REFRESHED commit', async () => {
    const { repo, tips } = repoWithJobs(2);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: tips[0] });
    seedJob(root, { id: 'j2', branch: 'b2', tip: tips[1] });
    // Job 2's train is BUILT on job 1's UNrefreshed train (tips[0]). The refresh pass then re-commits
    // job 1's train (`train.refreshTrain`) and the worktree is detached onto the new commit, which is
    // why job 2's own base must be the refreshed commit: measuring from the unrefreshed one would fold
    // job 1's derived-file regeneration into job 2's own diff (and a derived path can force a planner
    // fallback, i.e. an `all` impact). Both halves are faked here, so no real worktree is needed.
    const refreshed = ['a'.repeat(40), 'b'.repeat(40)];
    const calls = [];
    let passes = 0;
    const written = await warm.sweep({ root, cwd: repo.dir }, repo.dir, {
      target: 'main',
      refresh: [{ paths: ['gen/INDEX.txt'], run: 'true' }],
    }, {
      plan: (args) => {
        calls.push(args);
        return { dispositions: [{ file: 'tests/a.test.js', disposition: 'run' }] };
      },
      decide: () => ({ eligible: true, hit: false }),
      progress: () => {},
      refreshTrain: async () => { passes += 1; return { train: refreshed[passes - 1], tree: `tree-${passes}` }; },
      runGitRaw: () => ({ status: 0, stdout: '', stderr: '' }),
    });
    assert.equal(written, 2);
    assert.equal(passes, 2, 'the refresh pass ran once per predicted job');
    const first = queue.readJob(root, 'j1').warm;
    const second = queue.readJob(root, 'j2').warm;
    assert.equal(first.train, refreshed[0], 'the record carries the refreshed train');
    assert.equal(second.train, refreshed[1]);
    const own = calls.filter((call) => call.target === refreshed[1]);
    assert.equal(own.length, 2, 'job 2 is planned twice: the main-based Δ and the own set');
    assert.equal(own[1].base, refreshed[0], 'the own set is measured from job 1’s REFRESHED train');
    assert.notEqual(own[1].base, tips[0], 'never from the train predict() built job 2 on');
    assert.equal(calls.filter((call) => call.target === refreshed[0]).length, 1, 'job 1 makes one call');
  });

  test('a fallback plan (broad or component) records impact `all`', async () => {
    const { repo, tips } = repoWithJobs(1);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: tips[0] });
    const written = await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, {
      plan: () => ({ fallback: true, dispositions: [{ file: 'tests/a.test.js', disposition: 'run' }] }),
      decide: () => ({ eligible: true, hit: false }),
      progress: () => {},
    });
    assert.equal(written, 1);
    assert.deepEqual(queue.readJob(root, 'j1').warm.impact, { all: true, files: null });
  });

  test('an own plan wider than LAND_WARM_IMPACT_MAX_FILES records impact `all`', async () => {
    const { repo, tips } = repoWithJobs(1);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: tips[0] });
    const written = await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, {
      env: { LAND_WARM_IMPACT_MAX_FILES: '2' },
      plan: () => ({
        dispositions: ['a', 'b', 'c'].map((name) => ({ file: `tests/${name}.test.js`, disposition: 'run' })),
      }),
      decide: () => ({ eligible: true, hit: false }),
      progress: () => {},
    });
    assert.equal(written, 1);
    assert.deepEqual(queue.readJob(root, 'j1').warm.impact, { all: true, files: null });
    // The constant is the default the flag falls back to.
    assert.equal(warm.WARM_IMPACT_MAX_FILES, 2000);
    assert.equal(warm.warmImpactMaxFiles({}), 2000);
    assert.equal(warm.warmImpactMaxFiles({ LAND_WARM_IMPACT_MAX_FILES: '0' }), 2000);
    assert.equal(warm.warmImpactMaxFiles({ LAND_WARM_IMPACT_MAX_FILES: 'nope' }), 2000);
    assert.equal(warm.warmImpactMaxFiles({ LAND_WARM_IMPACT_MAX_FILES: '5' }), 5);
  });

  test('an identical second sweep writes nothing now that the record carries jobTip and impact', async () => {
    const { repo, tips } = repoWithJobs(1);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: tips[0] });
    const deps = {
      plan: () => ({ dispositions: [{ file: 'tests/a.test.js', disposition: 'run' }] }),
      decide: () => ({ eligible: true, hit: false }),
      progress: () => {},
    };
    assert.equal(await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, deps), 1);
    const before = queue.readJob(root, 'j1').warm;
    assert.equal(await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, deps), 0);
    assert.equal(queue.readJob(root, 'j1').warm.at, before.at);
    assert.deepEqual(queue.readJob(root, 'j1').warm.impact, before.impact);
  });

  test('a throwing own-set call records impact null plus impactError, and the record is still written', async () => {
    const { repo, tips } = repoWithJobs(2);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: tips[0] });
    seedJob(root, { id: 'j2', branch: 'b2', tip: tips[1] });
    const written = await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, {
      // The own-set call is the one based on job 1's built train; only that call explodes.
      plan: (args) => {
        if (args.base === tips[0]) throw new Error('own planner exploded');
        return { dispositions: [{ file: 'tests/a.test.js', disposition: 'run' }] };
      },
      decide: () => ({ eligible: true, hit: false }),
      progress: () => {},
    });
    assert.equal(written, 2, 'the failure is REPORTed, never fatal to the record');
    const second = queue.readJob(root, 'j2').warm;
    assert.equal(second.impact, null);
    assert.equal(second.impactError, 'own planner exploded');
    // The rest of the record is real: the main-based Δ, the counts, the tip.
    assert.equal(second.selected, 1);
    assert.deepEqual(second.delta, ['tests/a.test.js']);
    assert.equal(second.jobTip, tips[1]);
    // Job 1 never made an own-set call, so it has no error and a real impact.
    assert.equal(queue.readJob(root, 'j1').warm.impactError, undefined);
    assert.deepEqual(queue.readJob(root, 'j1').warm.impact, { all: false, files: ['tests/a.test.js'] });
  });
});

// ================================================================================================
// The enforcement check: nothing outside the read models reads `job.warm`
// ================================================================================================

describe('no module under lib/landing/ reads `job.warm` outside the allowed set', () => {
  // The rule: a record is contributed that only the status/stats read paths (and the
  // modules that own the warm plan — warm.js today, queue-batches.js for `impactOf`) may read.
  // Everything else must keep treating the queue as it did before this change.
  const ALLOWED = new Set(['warm.js', 'queue-batches.js', 'queue-read-models.js', 'ctm-view.js', 'stats.js']);

  function warmReads(source, field = 'warm') {
    const acorn = require('acorn');
    const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
    const hits = [];
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const child of node) walk(child);
        return;
      }
      if (node.type === 'MemberExpression' && !node.computed && node.property && node.property.name === field) {
        // `deps.warm` is the INJECTION SEAM (`sweepDeps.warm?.(...)` in queue-holds.js), never a job
        // field: the sweep hook is handed in, not read off a record.
        const objectName = node.object && node.object.type === 'Identifier' ? node.object.name : '';
        if (!/deps$/i.test(objectName)) hits.push(node.property.loc ? node.property.loc.start.line : 0);
      }
      for (const key of Object.keys(node)) {
        if (key === 'loc' || key === 'range') continue;
        walk(node[key]);
      }
    };
    walk(ast);
    return hits;
  }

  test('the check itself fires on a job read (positive control)', () => {
    assert.deepEqual(warmReads('const x = job.warm;\n'), [1]);
    assert.deepEqual(warmReads('const x = deps.warm;\n'), []);
  });

  test('every lib/landing module outside the allowed set is clean', () => {
    const dir = path.join(__dirname, '..', 'lib', 'landing');
    const offenders = [];
    for (const name of fs.readdirSync(dir).filter((file) => file.endsWith('.js'))) {
      if (ALLOWED.has(name)) continue;
      const hits = warmReads(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (hits.length) offenders.push(`${name}:${hits.join(',')}`);
    }
    assert.deepEqual(offenders, [], `only the read models may read job.warm: ${offenders.join(' ')}`);
  });

  // The run's record is a SEPARATE top-level key (`warmRun`), because `sweep` rewrites `job.warm`
  // wholesale. The same rule applies to it: nothing in admission, proof lookup, batch verdicts or the
  // fence may read it, so the allowed set is the one above.
  test('the same allowed set covers job.warmRun', () => {
    const dir = path.join(__dirname, '..', 'lib', 'landing');
    const offenders = [];
    for (const name of fs.readdirSync(dir).filter((file) => file.endsWith('.js'))) {
      if (ALLOWED.has(name)) continue;
      const hits = warmReads(fs.readFileSync(path.join(dir, name), 'utf8'), 'warmRun');
      if (hits.length) offenders.push(`${name}:${hits.join(',')}`);
    }
    assert.deepEqual(offenders, [], `only the read models may read job.warmRun: ${offenders.join(' ')}`);
  });

  test('the API surface is the one the callers use', () => {
    for (const name of ['WARM_DEPTH_DEFAULT', 'WARM_MAX_TESTS_DEFAULT', 'enabled', 'predict', 'checkout', 'plan', 'sweep']) {
      assert.ok(Object.hasOwn(warm, name), `warm.js must export ${name}`);
    }
    assert.equal(warm.WARM_DEPTH_DEFAULT, 3);
    assert.equal(warm.WARM_MAX_TESTS_DEFAULT, 200);
  });
});

// ================================================================================================
// The warm RUN and its early notice
// ================================================================================================

// The run half's fake seams. `runShell` is injectable (train.runShell spawns a real `/bin/sh`), as
// are the worktree prep, the result reader and the launcher routing, so every case below runs with no
// test process and no worktree.
function noGeneratorDeps(overrides = {}) {
  const calls = [];
  const deps = {
    env: {},
    progress: () => {},
    revParseOrNull: () => 'c'.repeat(40),
    trainsRootFor: () => '/tmp/warm-trains',
    prepareDir: (args) => `/tmp/warm-trains/land-${'warm-run'}${args.dir ? '' : ''}`,
    launcherFor: launcherForCtm,
    runShell: async (command, options) => {
      calls.push({ command, options });
      return { status: 0, signal: null, timedOut: false, aborted: false, error: null, seconds: 0.01 };
    },
    readResults: () => null,
    ...overrides,
  };
  return { deps, calls };
}

function runWatch(root, id, delta, extra = {}) {
  queue.updateJob(root, id, {
    warm: { base: 'a'.repeat(40), tree: 'd'.repeat(40), train: 'e'.repeat(40), jobTip: null, selected: delta.length, delta, ineligible: 0, impact: { all: false, files: [] } },
    ...extra,
  });
}

describe('runDelta', () => {
  test('groups the Δ by launcher, runs one command per group with the background tenant env', async () => {
    const { repo } = repoWithJobs(1);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: repo.git('rev-parse', 'main').trim() });
    runWatch(root, 'j1', [ctmTest('a.test.js'), ctmTest('b.test.js')]);
    const job = queue.readJob(root, 'j1');
    queue.updateJob(root, 'j1', { warm: { ...job.warm, jobTip: job.tip } });
    const { deps, calls } = noGeneratorDeps({
      readResults: () => new Map([['tests/a.test.js', 'PASS'], ['tests/b.test.js', 'FAIL']]),
      logFd: null,
    });
    const result = await warm.runDelta({ cwd: repo.dir, root, job: queue.readJob(root, 'j1'), config: {} }, deps);
    assert.equal(result.ran, true);
    assert.equal(result.passed, 1);
    assert.deepEqual(result.failing, [ctmTest('b.test.js')]);
    assert.equal(result.skipped, 0);
    assert.equal(result.error, null);
    assert.equal(calls.length, 1, 'one command for the one launcher group');
    assert.equal(calls[0].command, "'node' 'bin/run-test-suite.js' 'tests/a.test.js' 'tests/b.test.js'");
    assert.equal(calls[0].options.extra.CTM_TEST_SLOT_BACKGROUND, '1', 'the run is a background tenant');
    assert.equal(calls[0].options.cwd, `/tmp/warm-trains/land-warm-run/${CTM_DIR}`);
    assert.ok(Number.isFinite(result.seconds));
  });

  test('a file with no launcher is skipped; a missing train is unrunnable and never throws', async () => {
    const { repo } = repoWithJobs(1);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: repo.git('rev-parse', 'main').trim() });
    runWatch(root, 'j1', [ctmTest('a.test.js'), 'nowhere/orphan.test.js']);
    const job = queue.readJob(root, 'j1');
    queue.updateJob(root, 'j1', { warm: { ...job.warm, jobTip: job.tip } });
    const { deps } = noGeneratorDeps({
      launcherFor: (file) => (String(file).startsWith(`${CTM_DIR}/`) ? launcherForCtm(file) : null),
      readResults: () => new Map([['tests/a.test.js', 'PASS']]),
      logFd: null,
    });
    const ran = await warm.runDelta({ cwd: repo.dir, root, job: queue.readJob(root, 'j1'), config: {} }, deps);
    assert.equal(ran.skipped, 1, 'the orphan file is skipped');
    assert.equal(ran.passed, 1);

    const gone = await warm.runDelta({ cwd: repo.dir, root, job: queue.readJob(root, 'j1'), config: {} }, { ...deps, revParseOrNull: () => null });
    assert.equal(gone.ran, false);
    assert.equal(gone.error, 'train_gone');
  });

  test('an unattributable group sets error and lists NO failing file (a false notice is worse than none)', async () => {
    const { repo } = repoWithJobs(1);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: repo.git('rev-parse', 'main').trim() });
    runWatch(root, 'j1', [ctmTest('a.test.js')]);
    const job = queue.readJob(root, 'j1');
    queue.updateJob(root, 'j1', { warm: { ...job.warm, jobTip: job.tip } });
    const { deps } = noGeneratorDeps({ readResults: () => null, logFd: null });
    const result = await warm.runDelta({ cwd: repo.dir, root, job: queue.readJob(root, 'j1'), config: {} }, deps);
    assert.equal(result.error, `unattributable:ctm`);
    assert.deepEqual(result.failing, []);
  });

  test('a receipt that omits one of the files the group ran is unattributable too', async () => {
    const { repo } = repoWithJobs(1);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: repo.git('rev-parse', 'main').trim() });
    runWatch(root, 'j1', [ctmTest('a.test.js'), ctmTest('b.test.js')]);
    const job = queue.readJob(root, 'j1');
    queue.updateJob(root, 'j1', { warm: { ...job.warm, jobTip: job.tip } });
    const { deps } = noGeneratorDeps({ readResults: () => new Map([['tests/a.test.js', 'PASS']]), logFd: null });
    const result = await warm.runDelta({ cwd: repo.dir, root, job: queue.readJob(root, 'j1'), config: {} }, deps);
    assert.equal(result.error, `unattributable:ctm`);
    assert.deepEqual(result.failing, []);
    assert.equal(result.passed, 0);
  });
});

// The run-start seam: a sweep whose plan is injectable, so a job reaches the head with a real
// `job.warm` record and only the RUN is faked.
function sweepDeps(overrides = {}) {
  const calls = [];
  const deps = {
    env: {},
    progress: () => {},
    plan: fakePlanner([{ file: ctmTest('a.test.js'), disposition: 'run' }]),
    decide: () => ({ eligible: true, hit: false }),
    launcherFor: launcherForCtm,
    revParseOrNull: () => 'c'.repeat(40),
    trainsRootFor: () => '/tmp/warm-trains',
    prepareDir: () => '/tmp/warm-trains/land-warm-run',
    runShell: async (command, options) => {
      calls.push({ command, options });
      return { status: 0, signal: null, timedOut: false, aborted: false, error: null, seconds: 0.01 };
    },
    readResults: () => new Map([['tests/a.test.js', 'PASS']]),
    logFd: null,
    ...overrides,
  };
  return { deps, calls };
}

// A run starts asynchronously (`maybeStartRun` is un-awaited), so a case that wants to observe it
// mid-flight polls for the observation instead of assuming a tick boundary.
// A native PASS receipt plus the cache row that points at it: the exact evidence
// `test-result-cache.lookupDecision` demands before it calls a digest a pass
// (tools/test-result-schema.js:290-322 `validateCapturedNativeRow`).
function recordPass(cacheLib, { cacheDir, file, digest, tree }) {
  const crypto = require('crypto');
  const outputPath = path.join(cacheDir, `attempt-${path.basename(file)}.output`);
  fs.writeFileSync(outputPath, 'ok 1 - fixture\n');
  const outputDigest = crypto.createHash('sha256').update(fs.readFileSync(outputPath)).digest('hex');
  const at = new Date('2026-01-01T00:00:00.000Z').toISOString();
  const row = {
    file,
    digest,
    verdict: 'PASS',
    exitCode: 0,
    attempts: [{
      attempt: 1, verdict: 'PASS', cached: false, bundle: null, qualification: null, timedOut: false,
      cancelled: false, terminalExitStall: false, exitHang: false, outputTruncated: false, signal: null,
      terminalSummaryComplete: true, exitCode: 0, durationMs: 1, startedAt: at, finishedAt: at,
      outputPath, outputDigest,
      cleanup: { ok: true, terminal: true, fixture: { ok: true }, lease: { ok: true } },
    }],
    skips: [],
    quarantined: [],
  };
  const receiptPath = path.join(cacheDir, `receipt-${path.basename(file)}.json`);
  fs.writeFileSync(receiptPath, JSON.stringify({
    tree, artifactDigest: 'e'.repeat(64), lane: 'wp5-fixture', phases: [], tests: [row], skips: [], flaky: [],
    quarantined: [], resources: { leases: [] }, startedAt: at, finishedAt: at, verdict: 'PASS', planPath: null, cachedCount: 0,
  }));
  cacheLib.record(digest, { verdict: 'PASS', file, tree, receiptPath, recordedAt: at }, { dir: cacheDir });
}

function deferredRunShell(calls) {
  let release;
  const done = new Promise((resolve) => { release = resolve; });
  return {
    release,
    runShell: async (command, options) => {
      calls.push({ command, options });
      await done;
      return { status: 0, signal: null, timedOut: false, aborted: false, error: null, seconds: 0.01 };
    },
  };
}

describe('starting the run from the sweep', () => {
  test('a five-file Δ plans, and once the run’s passes are cached the same tree plans Δ = 0', () => {
    const { repo, base, tips } = repoWithJobs(1);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: tips[0] });
    const files = [1, 2, 3, 4, 5].map((n) => ctmTest(`w${n}.test.js`));
    fs.mkdirSync(path.join(repo.dir, CTM_DIR, 'tests'), { recursive: true });
    for (const file of files) fs.writeFileSync(path.join(repo.dir, file), "'use strict';\n");
    // The real descriptor refuses to cache unless the tooling that ran the digest is the checkout's
    // own (tools/lib-test-cache-descriptor.js:40-47 `cacheSourceKnown`), so the fixture supplies that
    // identity plus the two lookups the digest is built from.
    const dir = fs.realpathSync(repo.dir);
    const shas = { adapterSha: 'a'.repeat(40), launcherSha: 'b'.repeat(40), envLibSha: 'c'.repeat(40) };
    const blobShaOf = new Map([
      ['tools/test-runner-adapter.js', shas.adapterSha],
      ['tools/test-process-launcher.js', shas.launcherSha],
      ['tools/lib-test-env.js', shas.envLibSha],
      ...files.map((file) => [file, 'f'.repeat(40)]),
    ]);
    const graph = {
      cacheSource: { root: dir, records: new Map(files.map((file) => [file, { blobSha: blobShaOf.get(file) }])) },
      edges: new Map(), readEdges: new Map(), dynamicCounts: new Map(), undeclaredSourceReads: new Map(),
    };
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warm-cache-'));
    stores.push(cacheDir);
    const seen = [];
    const baseDeps = {
      plan: fakePlanner(files.map((file) => ({ file, disposition: 'run' }))),
      resourceClass: [],
      grap: undefined,
      graph,
      blobShaOf,
      toolchainIdentity: { root: dir, shas },
      cacheDir,
      lookupDecision: (digest, options) => { seen.push({ digest, options }); return null; },
    };
    const prediction = { jobId: 'j1', base, tree: 'd'.repeat(40), train: 'e'.repeat(40) };
    const first = warm.plan({ dir, root, prediction, planBase: base, jobTip: tips[0] }, baseDeps);
    assert.equal(first.delta.length, 5, JSON.stringify(first));
    assert.equal(first.ineligible, 0);
    assert.equal(seen.length, 5, 'the decider ran once per selected file');
    assert.deepEqual(seen[0].options, { dir: cacheDir }, 'the fixture cache dir is the one looked up');
    // What the run would then have recorded: a native PASS receipt plus the cache row that points at
    // it — the real `record()` shape the launcher writes (tools/test-result-cache.js:200-225).
    const cacheLib = require('../../../tools/test-result-cache');
    for (const [index, { digest }] of seen.entries()) {
      recordPass(cacheLib, { cacheDir, file: files[index], digest, tree: 'd'.repeat(40) });
    }
    const second = warm.plan({ dir, root, prediction, planBase: base, jobTip: tips[0] }, { ...baseDeps, lookupDecision: undefined });
    assert.equal(second.delta.length, 0, `a second plan on the same tree must report Δ = 0: ${JSON.stringify(second.delta)}`);
    // …and a fresh cache is Δ = 5 again, so the zero above is the cache's doing.
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warm-cache-empty-'));
    stores.push(emptyDir);
    const third = warm.plan({ dir, root, prediction, planBase: base, jobTip: tips[0] }, { ...baseDeps, cacheDir: emptyDir, lookupDecision: undefined });
    assert.equal(third.delta.length, 5);
  });

  test('|Δ| = 201 (the default budget) and |Δ| = 0 both start nothing', async () => {
    const { repo, tips } = repoWithJobs(2);
    const wide = Array.from({ length: 201 }, (_, index) => ({ file: ctmTest(`w${index}.test.js`), disposition: 'run' }));
    for (const dispositions of [wide, []]) {
      const root = store();
      seedJob(root, { id: 'j1', branch: 'b1', tip: tips[0] });
      seedJob(root, { id: 'j2', branch: 'b2', tip: tips[1] });
      const { deps, calls } = sweepDeps({ plan: fakePlanner(dispositions) });
      await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, deps);
      await warm.runSettled();
      assert.equal(calls.length, 0, `|Δ| = ${dispositions.length} must start nothing`);
      assert.equal(warm.runInFlight(), false);
      assert.ok(queue.readJob(root, 'j2').warm, 'planning still wrote the record');
    }
  });

  test('one run in flight blocks a second start; the next eligible job starts once it settles', async () => {
    const { repo, tips } = repoWithJobs(3);
    const root = store();
    for (const [index, id] of ['j1', 'j2', 'j3'].entries()) seedJob(root, { id, branch: `b${index + 1}`, tip: tips[index] });
    const { deps, calls } = sweepDeps({ env: { LAND_WARM_RUN_POLL_MS: '50' } });
    const gate = deferredRunShell(calls);
    deps.runShell = gate.runShell;
    await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, deps);
    await waitFor(() => calls.length === 1, { timeoutMs: hangGuardMsFor(__filename), label: 'the warm run' });
    assert.equal(calls.length, 1, 'the first non-head job starts exactly one run');
    assert.equal(warm.runInFlight(), true);
    assert.equal(queue.readJob(root, 'j1').warmRun, undefined, 'the head job is never warmed');
    await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, deps);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 1, 'a second sweep does not start another run while one is in flight');
    gate.release();
    await warm.runSettled();
    assert.equal(warm.runInFlight(), false);
    assert.ok(queue.readJob(root, 'j2').warmRun, 'the run recorded its result');
    await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, deps);
    await waitFor(() => calls.length === 2, { timeoutMs: hangGuardMsFor(__filename), label: 'the warm run' });
    await warm.runSettled();
    assert.equal(calls.length, 2, 'the next eligible job starts once the first has settled');
  });

  test('a failing Δ writes warmRun.failing plus exactly one deterministic warm_failing notice', async () => {
    const { repo, tips } = repoWithJobs(2);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: tips[0] });
    seedJob(root, { id: 'j2', branch: 'b2', tip: tips[1] });
    const { deps } = sweepDeps({
      readResults: () => new Map([['tests/a.test.js', 'FAIL']]),
      env: { LAND_WARM_RUN_POLL_MS: '50' },
    });
    const before = queue.readJob(root, 'j2');
    await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, deps);
    await warm.runSettled();
    const job = queue.readJob(root, 'j2');
    assert.deepEqual(job.warmRun.failing, [ctmTest('a.test.js')]);
    assert.equal(job.warmRun.error, null);
    assert.equal(job.warmRun.ran, true);
    assert.equal(job.attention.reason, 'warm_failing');
    assert.equal(job.attention.source, 'landing');
    assert.equal(job.attention.item, 'j2');
    assert.equal(job.attention.session, 'session-warm');
    // The id is deterministic in (source, item, reason, cause): the tree plus the sorted failing set.
    const attentionLib = require('../lib/attention');
    const expectedId = attentionLib.attentionId({ source: 'landing', item: 'j2', reason: 'warm_failing', cause: `${job.warm.tree}|${ctmTest('a.test.js')}` });
    assert.equal(job.attention.id, expectedId, 'the notice id is the deterministic (source, item, reason, cause) id');
    const firstId = job.attention.id;
    // Nothing but `warm`, `warmRun` and `attention` moved.
    assert.equal(job.state, before.state);
    assert.equal(job.hold, undefined);
    assert.equal(job.batch, undefined);
    assert.equal(job.tip, before.tip);
    assert.equal(job.proof, undefined);
    // A second identical run produces the SAME id (CTM's delivery dedupes it).
    queue.updateJob(root, 'j2', { warmRun: null });
    await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, deps);
    await warm.runSettled();
    assert.equal(queue.readJob(root, 'j2').attention.id, firstId);
    // …and a second SWEEP with that run already recorded starts nothing new.
    const secondRun = queue.readJob(root, 'j2').warmRun.at;
    await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, deps);
    await warm.runSettled();
    assert.equal(queue.readJob(root, 'j2').warmRun.at, secondRun, 'an already-warmed tree is not re-run');
  });

  test('a run with no submitter session records the result and writes no notice', async () => {
    const { repo, tips } = repoWithJobs(2);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: tips[0] });
    seedJob(root, { id: 'j2', branch: 'b2', tip: tips[1], extra: { submittedBy: {} } });
    const { deps } = sweepDeps({ readResults: () => new Map([['tests/a.test.js', 'FAIL']]), env: { LAND_WARM_RUN_POLL_MS: '50' } });
    await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, deps);
    await warm.runSettled();
    const job = queue.readJob(root, 'j2');
    assert.equal(job.warmRun.failing.length, 1);
    assert.equal(job.attention, undefined);
  });

  test('an unattributable group records error and no notice', async () => {
    const { repo, tips } = repoWithJobs(2);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: tips[0] });
    seedJob(root, { id: 'j2', branch: 'b2', tip: tips[1] });
    const { deps } = sweepDeps({ readResults: () => null, env: { LAND_WARM_RUN_POLL_MS: '50' } });
    await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, deps);
    await warm.runSettled();
    const job = queue.readJob(root, 'j2');
    assert.equal(job.warmRun.error, `unattributable:ctm`);
    assert.deepEqual(job.warmRun.failing, []);
    assert.equal(job.attention, undefined);
  });

  test('a stale warm record (jobTip !== tip) is never warmed; the next job still is', async () => {
    const { repo, tips } = repoWithJobs(3);
    const root = store();
    for (const [index, id] of ['j1', 'j2', 'j3'].entries()) seedJob(root, { id, branch: `b${index + 1}`, tip: tips[index] });
    runWatch(root, 'j2', [ctmTest('stale.test.js')], { warm: undefined });
    queue.updateJob(root, 'j2', {
      warm: { base: 'a'.repeat(40), tree: 'd'.repeat(40), train: 'e'.repeat(40), jobTip: 'f'.repeat(40), selected: 1, delta: [ctmTest('stale.test.js')], ineligible: 0, impact: null },
    });
    let call = 0;
    const { deps, calls } = sweepDeps({
      env: { LAND_WARM_RUN_POLL_MS: '50' },
      plan: (args) => {
        call += 1;
        if (call === 2) throw new Error('planner exploded for j2');
        return { dispositions: [{ file: ctmTest('a.test.js'), disposition: 'run' }] };
      },
    });
    await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, deps);
    await waitFor(() => queue.readJob(root, 'j3').warmRun, { timeoutMs: hangGuardMsFor(__filename), label: 'the warm run' });
    await warm.runSettled();
    assert.equal(queue.readJob(root, 'j2').warmRun, undefined, 'a record bound to another tip is never warmed');
    assert.ok(queue.readJob(root, 'j3').warmRun, 'the job behind it still is');
    assert.equal(calls.length, 1);
  });

  test('LAND_WARM_RUN=0 starts nothing while planning still writes the records', async () => {
    const { repo, tips } = repoWithJobs(2);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: tips[0] });
    seedJob(root, { id: 'j2', branch: 'b2', tip: tips[1] });
    const { deps, calls } = sweepDeps({ env: { LAND_WARM_RUN: '0' } });
    assert.equal(warm.runEnabled({ LAND_WARM_RUN: '0' }), false);
    assert.equal(warm.runEnabled({}), true);
    await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, deps);
    await warm.runSettled();
    assert.equal(calls.length, 0);
    assert.ok(queue.readJob(root, 'j2').warm, 'planning is untouched by the run kill switch');
    assert.equal(queue.readJob(root, 'j2').warmRun, undefined);
  });

  test('abortRun() aborts the signal handed to runShell, and runSettled() resolves', async () => {
    const { repo, tips } = repoWithJobs(2);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: tips[0] });
    seedJob(root, { id: 'j2', branch: 'b2', tip: tips[1] });
    const { deps, calls } = sweepDeps({ env: { LAND_WARM_RUN_POLL_MS: '50' } });
    const gate = deferredRunShell(calls);
    deps.runShell = gate.runShell;
    await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, deps);
    await waitFor(() => calls.length === 1, { timeoutMs: hangGuardMsFor(__filename), label: 'the warm run' });
    assert.equal(calls[0].options.signal.aborted, false);
    warm.abortRun();
    assert.equal(calls[0].options.signal.aborted, true, 'abortRun reaches the runShell signal');
    gate.release();
    await warm.runSettled();
    assert.equal(warm.runInFlight(), false);
  });

  test('the poll aborts a run whose job left `queued`', async () => {
    const { repo, tips } = repoWithJobs(2);
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: tips[0] });
    seedJob(root, { id: 'j2', branch: 'b2', tip: tips[1] });
    const { deps, calls } = sweepDeps({ env: { LAND_WARM_RUN_POLL_MS: '50' } });
    const gate = deferredRunShell(calls);
    deps.runShell = gate.runShell;
    await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main' }, deps);
    await waitFor(() => calls.length === 1, { timeoutMs: hangGuardMsFor(__filename), label: 'the warm run' });
    queue.updateJob(root, 'j2', { state: 'cancelled' });
    await waitFor(() => calls[0].options.signal.aborted, { timeoutMs: hangGuardMsFor(__filename), label: 'the warm run' });
    assert.equal(calls[0].options.signal.aborted, true, 'a job that is no longer queued stops its warm run');
    gate.release();
    await warm.runSettled();
  });
});
