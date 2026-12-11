'use strict';

// @test-inputs: ../lib/landing/sync-cli.js ../lib/landing/batch-runner.js ../lib/landing/batch-runner/ ../lib/landing/runner-launch.js ../lib/landing/runner-start-failure.js ../lib/landing/sync.js ../lib/landing/lease.js

// Acceptance: a CLEAN sync merge takes the merge-first route.
//
// A `kind: 'sync'` job's work is the PUSH and its `tip` is origin's own commit, so it carries no proof
// chain of its own — `merge-first.js#admissionFacts` has always refused it (`no_proof`) and it paid a
// full gate for a merge that is usually trivial. The fast path gives it the route its evidence supports: when
// local `main` and origin's tip merge cleanly, the merged tree is linted and CASed like any other
// merge-first landing, and the verifier gates the merged tip as it does for every merge-first land.
//
// Tier: unit, on scratch repositories. The origin is not a network remote: the job's tip is read from
// `refs/remotes/origin/<branch>`, which the fixture writes with `update-ref` exactly as a fetch would, and
// the validated fence is a local ref. No gate is spawned (`deps.runJob` THROWS: a clean sync landing that
// reached a gate would fail this file loudly), no runner is started, no port is touched.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const batchRunner = require('../lib/landing/batch-runner');
const lease = require('../lib/landing/lease');
const mergeFirst = require('../lib/landing/merge-first');
const queue = require('../lib/landing/queue');
const runnerLaunch = require('../lib/landing/runner-launch');
const runnerStart = require('../lib/landing/runner-start-failure');
const sync = require('../lib/landing/sync');
const syncCli = require('../lib/landing/sync-cli');
const train = require('../lib/landing/train');
const window = require('../lib/landing/window');
const { loadTargetLandingConfig } = require('../lib/landing/config');
const { createWorldRegistry } = require('./helpers/landing-world');

const { mkTmp, initRepo, runOk, cleanup } = createWorldRegistry();

after(async () => {
  await cleanup();
});

// A switch is read from the environment on every call, so a case saves and restores it itself.
async function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

const CTM_JSON = `${JSON.stringify({
  landing: { target: 'main', mode: 'serial', guard: false, publish: { remote: 'origin', branch: 'main' } },
}, null, 2)}\n`;

// A repository whose local `main` and origin's tip have DIVERGED, with origin's tip materialised as the
// remote-tracking ref a fetch leaves behind and the validated fence at `main`.
//   `originFile`: the file origin's commit adds — a clean merge when it is not `count.txt`
//                 (a conflicting one when it is).
function mkWorld({ originTouchesCount = false } = {}) {
  const repo = mkTmp('landing-sync-fast-');
  initRepo(repo);
  fs.writeFileSync(path.join(repo, '.ctm.json'), CTM_JSON);
  fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);
  const base = runOk(repo, ['rev-parse', 'main']).trim();

  // origin moved on, off the same base.
  runOk(repo, ['checkout', '-q', '-b', 'landing/origin-main']);
  fs.writeFileSync(path.join(repo, originTouchesCount ? 'count.txt' : 'origin.txt'), 'origin\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'origin: move on']);
  const originTip = runOk(repo, ['rev-parse', 'HEAD']).trim();
  runOk(repo, ['checkout', '-q', 'main']);

  // …and LOCAL main moved too, so the two have diverged.
  fs.writeFileSync(path.join(repo, 'count.txt'), originTouchesCount ? 'local\n' : 'local-base\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'main: local work']);
  const mainTip = runOk(repo, ['rev-parse', 'main']).trim();

  runOk(repo, ['update-ref', 'refs/remotes/origin/main', originTip]);
  runOk(repo, ['update-ref', 'refs/landing/validated/main', mainTip]);

  return { repo, base, mainTip, originTip };
}

// The sync job exactly as `sync-cli.syncJobRecord` writes it (the fields the landing path reads).
function syncJob(ctx, tip, id = 'j-sync-1') {
  return {
    contract: 1,
    id,
    kind: 'sync',
    syncAttempt: 1,
    repo: ctx.common,
    branch: 'landing/origin-main',
    tip,
    title: 'origin/main sync (attempt 1)',
    submittedBy: { session: null, pid: process.pid, cwd: ctx.cwd },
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
    policySource: null,
    runnerPid: null,
    timestamps: { queued: queue.nowIso() },
    gateLog: null,
  };
}

function ctxFor(repo, job) {
  const root = path.join(repo, '.git', 'landing');
  queue.enqueue(root, job);
  queue.updateJob(root, job.id, { state: 'in_progress' });
  return { root, cwd: repo, common: path.join(repo, '.git') };
}

// The runner's own deps for this route, with the gate made FATAL: `runJob` is what a gate-first train
// starts, so a clean sync job that reached it would abort the test rather than pass quietly.
function depsFor(repo) {
  const calls = { runJob: 0, landed: [] };
  return {
    calls,
    deps: {
      runJob: () => { calls.runJob += 1; throw new Error('a gate was spawned for a clean sync job'); },
      progress: () => {},
      submitterWorkdir: () => repo,
      branchRef: (target) => `refs/heads/${target}`,
      afterTrainLanded: async (ctxArg, records) => { calls.landed.push(...records); },
    },
  };
}

// ================================================================================================
// A clean sync merge lands via merge-first, with no gate spawned
// ================================================================================================

describe('a clean sync job lands through the merge-first route', () => {
  test('the predicate says yes, the take draws it, and the landing runs no gate', async () => {
    const { repo, mainTip, originTip } = mkWorld();
    const config = loadTargetLandingConfig(repo);
    const job = syncJob({ cwd: repo, common: path.join(repo, '.git') }, originTip);
    const ctx = ctxFor(repo, job);
    const { calls, deps } = depsFor(repo);

    assert.strictEqual(syncCli.syncFastPathEnabled(), true, 'on in source');
    assert.strictEqual(syncCli.cleanSyncApplies({ cwd: repo, config, job, branchRef: deps.branchRef }), true);
    assert.strictEqual(batchRunner.syncFastPathApplies(ctx, config, job), true, 'the draw asks the same question');

    const step = await syncCli.settleCleanSyncJobs(ctx, [job], 'tok', undefined, deps);
    assert.strictEqual(step.settled.length, 1, 'the job is settled here');
    assert.deepStrictEqual(step.rest, [], 'and nothing is left for the gate-first path');
    assert.strictEqual(calls.runJob, 0, 'no gate was spawned');

    const record = queue.readJob(ctx.root, job.id);
    assert.strictEqual(record.state, 'landed');
    assert.strictEqual(record.reason, 'merge_first');
    assert.strictEqual(record.admission, 'merge_first');
    assert.strictEqual(record.verdict, 'ADMITTED');
    assert.strictEqual(record.proof, null, 'a publish job proves nothing — that is why it needed this route');
    assert.strictEqual(record.gate, null, 'and no gate produced it');
    assert.strictEqual(record.base, mainTip, 'the CAS base is the target main was at');
    // The two tips had diverged, so the landing is the MERGED commit — both parents, both files — and
    // not a fast-forward of origin's tip.
    const landed = runOk(repo, ['rev-parse', 'main']).trim();
    assert.notStrictEqual(landed, mainTip);
    assert.notStrictEqual(landed, originTip);
    assert.deepStrictEqual(runOk(repo, ['rev-list', '--parents', '-n', '1', landed]).trim().split(' '), [landed, mainTip, originTip]);
    assert.strictEqual(record.train, landed);
    assert.strictEqual(runOk(repo, ['show', `${landed}:origin.txt`]), 'origin\n', 'origin’s work is in the merged tree');
    assert.strictEqual(runOk(repo, ['show', `${landed}:count.txt`]), 'local-base\n', 'and so is local main’s');
    assert.strictEqual(calls.landed.length, 1, 'the after-land hook runs (the publish half)');
    assert.strictEqual(window.readWindowVerdict(ctx.root), 'PASS', 'a landing moves the window, exactly as a PASS does');
    assert.strictEqual(window.readWindow(ctx.root).size, 2);
  });

  test('LAND_SYNC_FAST_PATH=0 leaves every sync job on the gate-first path', async () => {
    const { repo, originTip } = mkWorld();
    const config = loadTargetLandingConfig(repo);
    const job = syncJob({ cwd: repo, common: path.join(repo, '.git') }, originTip);
    const ctx = ctxFor(repo, job);
    const { calls, deps } = depsFor(repo);

    await withEnv('LAND_SYNC_FAST_PATH', '0', async () => {
      assert.strictEqual(syncCli.syncFastPathEnabled(), false);
      assert.strictEqual(syncCli.cleanSyncApplies({ cwd: repo, config, job, branchRef: deps.branchRef }), false);
      const step = await syncCli.settleCleanSyncJobs(ctx, [job], 'tok', undefined, deps);
      assert.deepStrictEqual(step.settled, []);
      assert.deepStrictEqual(step.rest.map((member) => member.id), [job.id], 'untouched, for the caller’s own path');
      assert.strictEqual(queue.readJob(ctx.root, job.id).state, 'in_progress', 'the job is not settled by this route');
      assert.strictEqual(calls.runJob, 0);
    });
  });

  test('a job another writer settled, or one carrying a stop request, is never landed here', async () => {
    const { repo, originTip } = mkWorld();
    const job = syncJob({ cwd: repo, common: path.join(repo, '.git') }, originTip);
    const ctx = ctxFor(repo, job);
    const { deps } = depsFor(repo);
    queue.updateJob(ctx.root, job.id, { stopRequest: true });

    const step = await syncCli.settleCleanSyncJobs(ctx, [job], 'tok', undefined, deps);
    assert.deepStrictEqual(step.settled, [], 'a stopped job is not landed by the fast path');
    assert.strictEqual(queue.readJob(ctx.root, job.id).state, 'in_progress', 'the train boundary keeps its stop');
  });
});

// ================================================================================================
// A conflicting sync job is unchanged (blocked/conflict, the resolver's job)
// ================================================================================================

describe('a conflicting sync job keeps the gate-first path', () => {
  test('the predicate says no and the job is untouched, so `buildTrain` still reports the conflict', async () => {
    const { repo, originTip } = mkWorld({ originTouchesCount: true });
    const config = loadTargetLandingConfig(repo);
    const job = syncJob({ cwd: repo, common: path.join(repo, '.git') }, originTip);
    const ctx = ctxFor(repo, job);
    const { calls, deps } = depsFor(repo);

    assert.strictEqual(syncCli.cleanSyncApplies({ cwd: repo, config, job, branchRef: deps.branchRef }), false);
    assert.strictEqual(batchRunner.syncFastPathApplies(ctx, config, job), false, 'the take does not draw it either');

    const step = await syncCli.settleCleanSyncJobs(ctx, [job], 'tok', undefined, deps);
    assert.deepStrictEqual(step.settled, []);
    assert.deepStrictEqual(step.rest.map((member) => member.id), [job.id]);
    assert.strictEqual(queue.readJob(ctx.root, job.id).state, 'in_progress', 'the pre-existing path owns it');
    assert.strictEqual(calls.runJob, 0, 'this route ran no gate — the caller’s own path still does');

    // The unchanged conflict handling, on the same job: the merge is what would be reported, and
    // `buildBatchTrain`'s `onSkip` is what turns it into the queue's `blocked/conflict`.
    const built = train.buildTrain(repo, config.target, job);
    assert.strictEqual(built.kind, 'conflict');
    assert.deepStrictEqual(built.conflicts, ['count.txt']);
  });

  test('a sync job whose tip the fetch did not observe is not clean either', async () => {
    const { repo, originTip, mainTip } = mkWorld();
    const config = loadTargetLandingConfig(repo);
    const deps = depsFor(repo).deps;
    // origin moved again and this process has not fetched: the tracking ref is behind the job's tip.
    const stale = { ...syncJob({ cwd: repo, common: path.join(repo, '.git') }, mainTip) };
    assert.strictEqual(syncCli.cleanSyncApplies({ cwd: repo, config, job: stale, branchRef: deps.branchRef }), false);
    const fresh = { ...stale, tip: originTip };
    assert.strictEqual(syncCli.cleanSyncApplies({ cwd: repo, config, job: fresh, branchRef: deps.branchRef }), true);
  });

  test('a fence that does not cover main — or no fence at all — never fast-paths a sync job', async () => {
    const { repo, originTip, mainTip } = mkWorld();
    const config = loadTargetLandingConfig(repo);
    const deps = depsFor(repo).deps;
    const job = syncJob({ cwd: repo, common: path.join(repo, '.git') }, originTip);
    const ask = () => syncCli.cleanSyncApplies({ cwd: repo, config, job, branchRef: deps.branchRef });

    assert.strictEqual(ask(), true, 'the fence at main is the clean case');
    // A fence naming a tip main does NOT contain (a stale ref from another box, or one that was rewound):
    // `isAncestor(validated, main)` is false, so the merge is not admitted.
    runOk(repo, ['update-ref', 'refs/landing/validated/main', originTip]);
    assert.strictEqual(ask(), false);
    // And a box that never ran a verifier has no fence to be behind — bootstrap is not a licence.
    runOk(repo, ['update-ref', '-d', 'refs/landing/validated/main']);
    assert.strictEqual(ask(), false);
    assert.strictEqual(mergeFirst.validatedTip(repo, config.target), null);
    // With the fence back at main it is clean again.
    runOk(repo, ['update-ref', 'refs/landing/validated/main', mainTip]);
    assert.strictEqual(ask(), true);
  });
});

// ================================================================================================
// The publish after it is fenced as today
// ================================================================================================

describe('nothing is published unverified', () => {
  test('the fence still refuses the landed tip until the verifier advances it', async () => {
    const { repo, originTip, mainTip } = mkWorld();
    const config = loadTargetLandingConfig(repo);
    const job = syncJob({ cwd: repo, common: path.join(repo, '.git') }, originTip);
    const ctx = ctxFor(repo, job);
    const { deps } = depsFor(repo);

    await syncCli.settleCleanSyncJobs(ctx, [job], 'tok', undefined, deps);
    const landed = runOk(repo, ['rev-parse', 'main']).trim();
    assert.strictEqual(queue.readJob(ctx.root, job.id).state, 'landed', 'the merge-first landing moved main');
    assert.notStrictEqual(landed, mainTip);

    // The FAST PATH did not validate anything: the fence is where it was before the landing, and the
    // tip it landed is NOT at or behind it.
    assert.strictEqual(runOk(repo, ['rev-parse', 'refs/landing/validated/main']).trim(), mainTip);

    // …so the publish is refused, exactly as every other unverified tip is (the ONE publish primitive).
    await withEnv('LAND_VALIDATED_FENCE', null, async () => {
      await withEnv('LAND_MERGE_FIRST', null, async () => {
        const push = syncCli.fencedPush(ctx, config, landed);
        assert.strictEqual(push.outcome, 'unvalidated_tip');
        assert.strictEqual(push.code, 'unvalidated_tip');
        // The verifier's PASS is the only thing that moves it.
        runOk(repo, ['update-ref', 'refs/landing/validated/main', landed]);
        const after = mergeFirst.fenceTip({ workdir: repo, root: ctx.root, config, sha: landed });
        assert.strictEqual(after.ok, true);
        assert.strictEqual(after.mode, 'validated');
      });
    });
  });
});

// ================================================================================================
// Second half — the publish AFTER a fast-path landing is FENCED, not retrained
// ================================================================================================

// A world with a REAL origin (so the publish runs a real `git push`) whose tip has DIVERGED from
// local main: the two forked at the seed, origin took one side and main the other. `mkWorld` above
// only writes the remote-tracking ref; this one needs the remote itself, because the bug this block
// pins down lives in the push (a refusal this path used to read as "origin moved under us").
//   local main = mainTip, origin/main = originTip, fence at mainTip, and `merged` = merge(main, origin).
function mkPushWorld() {
  const dir = mkTmp('landing-sync-push-');
  const origin = path.join(dir, 'origin.git');
  runOk(dir, ['init', '-q', '--bare', '-b', 'main', origin]);
  const repo = path.join(dir, 'b');
  runOk(dir, ['clone', '-q', origin, repo]);
  fs.writeFileSync(path.join(repo, '.ctm.json'), CTM_JSON);
  fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'seed']);
  runOk(repo, ['push', '-q', 'origin', 'main']);

  runOk(repo, ['checkout', '-q', '-b', 'origin-work']);
  fs.writeFileSync(path.join(repo, 'origin.txt'), 'origin\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'origin: one']);
  const originTip = runOk(repo, ['rev-parse', 'HEAD']).trim();
  runOk(repo, ['push', '-q', 'origin', 'origin-work:main']);

  runOk(repo, ['checkout', '-q', 'main']);
  fs.writeFileSync(path.join(repo, 'count.txt'), 'local\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'main: local work']);
  const mainTip = runOk(repo, ['rev-parse', 'main']).trim();

  runOk(repo, ['update-ref', 'refs/remotes/origin/main', originTip]);
  runOk(repo, ['update-ref', 'refs/landing/validated/main', mainTip]);
  // The clean sync landing: main := merge(main, origin) — what `settleCleanSyncMember` CASes.
  runOk(repo, ['merge', '-q', '--no-edit', originTip]);
  const merged = runOk(repo, ['rev-parse', 'main']).trim();
  return { repo, origin, originTip, mainTip, merged };
}

// The landed sync job exactly as the runner leaves it (a `kind:'sync'` record in `landed`), which is
// what `afterTrainLanded` dispatches on.
function landedSyncJob(ctx, tip, id = 'j-sync-landed') {
  const job = { ...syncJob(ctx, tip, id), state: 'landed' };
  queue.enqueue(ctx.root, job);
  queue.updateJob(ctx.root, job.id, { state: 'landed' });
  return job;
}

// Every job the landing dir holds, by id — the queue file itself lists only what is still pending, and
// the whole point of the case below is the job that must NOT appear.
function jobIdsOf(ctx) {
  return fs.readdirSync(path.join(ctx.root, 'jobs')).map((name) => name.replace(/\.json$/, '')).sort();
}

// `afterTrainLanded`/`finishSyncJob` are the runner's own half: they read the process-level bindings
// bin/land.js injects once at load (`syncCli.configure`). A test that drives them injects the same
// shape — `branchRef` is the one this path really needs. `progress` is the SAME binding the route's own
// lines go through (never the per-call `deps`), so a case that pins what a refusal was CALLED passes its
// own collector; the default is silent, which is all the other cases want.
function configureSyncCli(progress = () => {}) {
  syncCli.configure({
    progress,
    emitLine: () => {},
    emitJson: () => {},
    emitJsonOrLine: () => {},
    delay: () => Promise.resolve(),
    context: (cwd) => ({ root: path.join(cwd, '.git', 'landing'), cwd, common: path.join(cwd, '.git') }),
    branchRef: (target) => `refs/heads/${target}`,
    spawnRunner: () => {},
    readGuardState: () => null,
    CONTRACT: 1,
    WAIT_TIMEOUT_MS: 60000,
    POLL_MS: 5,
  });
}

describe('a fence refusal is bounded-retried, and still never a CAS miss', () => {
  test('attempt 1 retrains on the re-read origin tip; the budget\'s end is a terminal publish_failed', async () => {
    configureSyncCli();
    {
      // A fence refusal is a RETRYABLE condition with a bounded backoff, not the
      // permanent hold the route wrote — so attempt 1 enqueues exactly one attempt-2 job.
      const { repo, originTip, merged } = mkPushWorld();
      const ctx = { root: path.join(repo, '.git', 'landing'), cwd: repo, common: path.join(repo, '.git') };
      const job = landedSyncJob(ctx, originTip);
      queue.writeQueue(ctx.root, []); // the queue then holds only what THIS attempt enqueues

      // main is the MERGE and the fence is still at its first parent: nothing about this tip is validated.
      assert.strictEqual(runOk(repo, ['rev-parse', 'main']).trim(), merged);
      assert.strictEqual(runOk(repo, ['rev-parse', 'refs/remotes/origin/main']).trim(), originTip);

      await syncCli.afterTrainLanded(ctx, [queue.readJob(ctx.root, job.id)]);

      const record = queue.readJob(ctx.root, job.id).sync;
      assert.strictEqual(record.verdict, 'retraining', 'below the cap a fence refusal retries');
      assert.notStrictEqual(record.verdict, 'publish_contended', 'a held tip is never the CAS miss');
      assert.ok(record.retryJobId, 'the retry names the job it claimed');
      assert.strictEqual(record.refused.code, 'unvalidated_tip', 'the refusal names the tip that was held');
      assert.strictEqual(record.refused.sha, merged);
      const pending = queue.readQueue(ctx.root).order;
      assert.deepStrictEqual(pending, [record.retryJobId], 'the queue holds exactly the attempt-2 job');
      const retry = queue.readJob(ctx.root, record.retryJobId);
      assert.strictEqual(retry.syncAttempt, 2, 'the bound advances one attempt at a time');
      assert.strictEqual(retry.tip, originTip, 'the retry train is claimed on the RE-READ ORIGIN tip, never the refused sha');
      // Origin is untouched: the substituted validated tip was not published over the divergence either.
      assert.strictEqual(
        runOk(repo, ['ls-remote', 'origin', 'refs/heads/main']).trim().split('\t')[0], originTip,
        'the refusal pushed nothing',
      );
    }
    {
      // Past the cap the verdict is TERMINAL, in the refusal's OWN class (`publish_failed`) and carrying
      // the refusal — never the CAS-miss word, and never a silent hold.
      const { repo, originTip, merged } = mkPushWorld();
      const ctx = { root: path.join(repo, '.git', 'landing'), cwd: repo, common: path.join(repo, '.git') };
      const config = loadTargetLandingConfig(repo);
      const job = landedSyncJob(ctx, originTip, 'j-sync-exhausted');
      queue.updateJob(ctx.root, job.id, { syncAttempt: config.publish.maxRetrains + 1 });
      queue.writeQueue(ctx.root, []);

      await syncCli.afterTrainLanded(ctx, [queue.readJob(ctx.root, job.id)]);

      const record = queue.readJob(ctx.root, job.id).sync;
      assert.strictEqual(record.verdict, 'publish_failed', 'the budget is spent: terminal');
      assert.notStrictEqual(record.verdict, 'publish_contended', 'a held tip must never read as a CAS miss');
      assert.strictEqual(record.error.code, 'unvalidated_tip');
      assert.strictEqual(record.retryable, false, 'nothing is left to retry');
      assert.strictEqual(record.refused.code, 'unvalidated_tip', 'the terminal verdict carries the refusal');
      assert.strictEqual(record.refused.sha, merged);
      assert.deepStrictEqual(queue.readQueue(ctx.root).order, [], 'a terminal verdict enqueues nothing');
      assert.strictEqual(
        runOk(repo, ['ls-remote', 'origin', 'refs/heads/main']).trim().split('\t')[0], originTip,
        'origin never moved, on either attempt',
      );
      // The runner's own verdict store carries the same answer (`land sync` / the UI read this).
      const syncState = JSON.parse(fs.readFileSync(path.join(ctx.root, 'sync-state.json'), 'utf8'));
      assert.strictEqual(syncState.lastSync.verdict, 'publish_failed');
    }
  });

  test('a tip the fence already covers is published, and only then', async () => {
    configureSyncCli();
    const { repo, originTip, merged } = mkPushWorld();
    const ctx = { root: path.join(repo, '.git', 'landing'), cwd: repo, common: path.join(repo, '.git') };
    const job = landedSyncJob(ctx, originTip);
    const { deps } = depsFor(repo);
    // The verifier's PASS for the merged tip, which is the only thing that may publish it.
    runOk(repo, ['update-ref', 'refs/landing/validated/main', merged]);

    await syncCli.afterTrainLanded(ctx, [queue.readJob(ctx.root, job.id)]);

    assert.deepStrictEqual(jobIdsOf(ctx), [job.id], 'a publish is never retrained either');
    const record = queue.readJob(ctx.root, job.id);
    assert.strictEqual(record.sync.verdict, 'published');
    assert.strictEqual(record.sync.refused, null, 'the fence refused nothing');
    assert.strictEqual(runOk(repo, ['ls-remote', 'origin', 'refs/heads/main']).trim().split('\t')[0], merged);
  });
});

// ================================================================================================
// The clean-sync fast path runs `.ctm.json#landing.refresh` BEFORE it lands
// ================================================================================================

// The other landing paths already ran the pass (merge-first admission, every gated
// train since this route was added). This route did not, so a fleet-convergence merge could land a tree no
// generator had ever seen: origin's own tip moves a SOURCE, the merge is clean, and every derived pin the
// source feeds (the docs INDEX, the broker manifest, the closure policy's digests, the route golden) lands
// staler than main's own generators would have made it. These cases pin the two decisions the
// pass can reach on this route, on a scratch world whose committed `landing.refresh` entry DERIVES
// `derived.txt` from `src.txt`.

const REFRESH_SOURCE = 'src.txt';
const REFRESH_DERIVED = 'derived.txt';
const REFRESH_RUN = `cp ${REFRESH_SOURCE} ${REFRESH_DERIVED}`;

// `mkWorld`'s divergent world (origin and local main fork at the seed, the fence sits at main), plus the
// one thing these cases are about: the committed refresh entry above, and an ORIGIN commit that the entry
// derives from. At the base the two files agree, so the merged tree this route builds carries a STALE
// `derived.txt` — only the refresh pass can put it right. `run` is the entry's command (the case's world
// declares one that exits non-zero).
function mkRefreshWorld({ run = REFRESH_RUN } = {}) {
  const repo = mkTmp('landing-sync-refresh-');
  initRepo(repo);
  const ctm = JSON.parse(CTM_JSON);
  ctm.landing.refresh = [{ paths: [REFRESH_DERIVED], run }];
  fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify(ctm, null, 2)}\n`);
  fs.writeFileSync(path.join(repo, REFRESH_SOURCE), 'source-base\n');
  fs.writeFileSync(path.join(repo, REFRESH_DERIVED), 'source-base\n');
  fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);
  const base = runOk(repo, ['rev-parse', 'main']).trim();

  // origin moved on, off the same base, and its edit is the SOURCE the derived file is computed from.
  runOk(repo, ['checkout', '-q', '-b', 'landing/origin-main']);
  fs.writeFileSync(path.join(repo, REFRESH_SOURCE), 'source-origin\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'origin: moves the source']);
  const originTip = runOk(repo, ['rev-parse', 'HEAD']).trim();
  runOk(repo, ['checkout', '-q', 'main']);

  // …and LOCAL main moved on the file origin never touched, so the merge is clean.
  fs.writeFileSync(path.join(repo, 'count.txt'), 'local-base\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'main: local work']);
  const mainTip = runOk(repo, ['rev-parse', 'main']).trim();

  runOk(repo, ['update-ref', 'refs/remotes/origin/main', originTip]);
  runOk(repo, ['update-ref', 'refs/landing/validated/main', mainTip]);
  return { repo, base, mainTip, originTip };
}

// Every admission row this landing wrote (`<root>/metrics/<date>.jsonl`, oldest first).
function admissionRows(ctx) {
  const dir = path.join(ctx.root, 'metrics');
  if (!fs.existsSync(dir)) return [];
  const rows = [];
  for (const name of fs.readdirSync(dir).sort()) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (row.event === 'admission') rows.push(row);
    }
  }
  return rows;
}

describe('the clean sync route lands the REFRESHED train, never a stale derived pin', () => {
  test('the pass runs before the lint pass and the CAS, and the admission row carries refreshPaths', async () => {
    const { repo, originTip } = mkRefreshWorld();
    const config = loadTargetLandingConfig(repo);
    const job = syncJob({ cwd: repo, common: path.join(repo, '.git') }, originTip);
    const ctx = ctxFor(repo, job);
    const { calls, deps } = depsFor(repo);
    const lines = [];
    configureSyncCli((line) => lines.push(line));

    assert.strictEqual(syncCli.cleanSyncApplies({ cwd: repo, config, job, branchRef: deps.branchRef }), true);
    // The tree this route used to land: clean, and STALE — origin moved the source and no generator has
    // run on the merge.
    const merged = train.buildTrain(repo, config.target, job);
    assert.strictEqual(merged.kind, 'train');
    assert.strictEqual(runOk(repo, ['show', `${merged.train}:${REFRESH_SOURCE}`]), 'source-origin\n');
    assert.strictEqual(runOk(repo, ['show', `${merged.train}:${REFRESH_DERIVED}`]), 'source-base\n');

    const step = await syncCli.settleCleanSyncJobs(ctx, [job], 'tok', undefined, deps);
    assert.strictEqual(step.settled.length, 1, 'the job is settled here');
    assert.deepStrictEqual(step.rest, [], 'and nothing is left for the gate-first path');
    assert.strictEqual(calls.runJob, 0, 'no gate was spawned');

    const record = queue.readJob(ctx.root, job.id);
    const landed = runOk(repo, ['rev-parse', 'main']).trim();
    assert.strictEqual(record.state, 'landed');
    assert.strictEqual(record.train, landed);
    assert.notStrictEqual(landed, merged.train, 'the merge-tree commit did not land — the refreshed train did');
    assert.strictEqual(runOk(repo, ['show', `${landed}:${REFRESH_SOURCE}`]), 'source-origin\n', 'origin’s source edit is in the landed tree');
    assert.strictEqual(runOk(repo, ['show', `${landed}:${REFRESH_DERIVED}`]), 'source-origin\n', 'and the derived file landed REGENERATED, not stale');
    // The refreshed commit is the merge remade: the same base and the same tip as parents.
    assert.deepStrictEqual(
      runOk(repo, ['rev-list', '--parents', '-n', '1', landed]).trim().split(' '),
      [landed, merged.base, originTip],
    );

    const rows = admissionRows(ctx);
    assert.strictEqual(rows.length, 1, 'one admission row for the landing');
    assert.strictEqual(rows[0].verdict, 'ADMITTED');
    assert.strictEqual(rows[0].train, landed);
    assert.deepStrictEqual(rows[0].refreshPaths, [REFRESH_DERIVED], 'the row names the path this landing regenerated');
    assert.ok(
      lines.some((line) => line.includes(`(refreshed ${REFRESH_DERIVED})`)),
      `the admitted line names the refreshed path: ${lines.join(' | ')}`,
    );
    assert.strictEqual(calls.landed.length, 1, 'the after-land hook still runs (the publish half)');
  });
});

describe('a refresh entry that exits non-zero sends the job to the gate-first path', () => {
  test('nothing lands, the job keeps its gate-first path, and the line names the refusal reason', async () => {
    const { repo, mainTip, originTip } = mkRefreshWorld({ run: 'exit 1' });
    const config = loadTargetLandingConfig(repo);
    const job = syncJob({ cwd: repo, common: path.join(repo, '.git') }, originTip);
    const ctx = ctxFor(repo, job);
    const { calls, deps } = depsFor(repo);
    const lines = [];
    configureSyncCli((line) => lines.push(line));

    assert.strictEqual(syncCli.cleanSyncApplies({ cwd: repo, config, job, branchRef: deps.branchRef }), true, 'the merge itself is clean — only the generator is red');

    const step = await syncCli.settleCleanSyncJobs(ctx, [job], 'tok', undefined, deps);
    assert.deepStrictEqual(step.settled, [], 'a refused refresh lands nothing');
    assert.deepStrictEqual(step.rest.map((member) => member.id), [job.id], 'the caller’s own path owns it');
    assert.strictEqual(queue.readJob(ctx.root, job.id).state, 'in_progress', 'the job is not settled by this route');
    assert.strictEqual(runOk(repo, ['rev-parse', 'main']).trim(), mainTip, 'the target did not move');
    assert.strictEqual(calls.runJob, 0, 'and this route spawned no gate — the caller’s path still does');

    const refusal = lines.find((line) => line.includes('refresh pass refused'));
    assert.ok(refusal, `the refusal is what was said: ${lines.join(' | ')}`);
    assert.match(refusal, /refresh_failed/, 'and it names the reason');
    assert.match(refusal, /gate-first$/);
    assert.deepStrictEqual(admissionRows(ctx), [], 'a refusal is not an admission');
  });
});

// ================================================================================================
// A runner `spawn` that fails ASYNCHRONOUSLY settles `land sync` at once
// ================================================================================================
//
// EAGAIN on a starved host: `runner-launch.js`'s direct shape reported the asynchronous `spawn`
// `error` only through `progress`, and the returned handle looked identical to a successful launch. So
// `land sync` (runSyncTrain -> ensureRunner -> waitForSyncJob) could not tell "runner started" from
// "runner never started": it waited out SYNC_ORPHAN_GRACE_MS (120 s) and then
// reported `gate_failed` with exit code 0 while the job was still `queued`.
//
// The fix makes the spawn outcome OBSERVABLE (`launchRunner().started`, a promise that never rejects)
// and has the sync path settle AT ONCE with a typed, honest failure: `runner_start_failed`, non-zero
// through `sync.exitCodeForVerdict`, the job left `queued` for the next sync or runner. The failure
// helpers now live in `lib/landing/runner-start-failure.js`.
//
// Tier: unit. The launch is driven by an injected spawn stub (a bare EventEmitter) — no process is
// spawned, no `ps` is shelled out, no git runs and no port is touched. "Promptly" is asserted with an
// injected `delay` spy (the wait loop's only await) and never with wall time: if the fix regressed to
// the old behaviour, `waitForSyncJob` would call `delay` and this file would fail on that count long
// before any 120 s elapsed.

const W9_TIP = 'a'.repeat(40); // a sync identity tip is a 40-hex sha
const w9TmpDirs = [];

after(() => {
  for (const dir of w9TmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* expected: a fixture directory already removed — the OS tmp dir is swept regardless */
    }
  }
});

// A scratch "repository": `<dir>/.git` exists (the sync claim identity realpaths it), the landing
// store is `<dir>/.git/landing`, and nothing here is a real git repository.
function w9Ctx(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `landing-spawn-failure-${name}-`));
  w9TmpDirs.push(dir);
  const common = path.join(dir, '.git');
  fs.mkdirSync(path.join(common, 'logs'), { recursive: true });
  return { root: path.join(common, 'landing'), cwd: dir, common, logDir: path.join(common, 'logs') };
}

const syncConfig = () => ({
  target: 'main',
  publish: { remote: 'origin', branch: 'main', maxRetrains: 2 },
  gates: [],
  refresh: [],
  configDir: 'scratch',
});

// An error shaped like the one `spawn` emits for EAGAIN on a loaded host.
function eagain() {
  const error = new Error('spawn land.js EAGAIN');
  error.code = 'EAGAIN';
  return error;
}

// The spawn stub. `null` error => the child reports `'spawn'` (started); an error => `'error'` on the
// next tick, exactly as `child_process` delivers it (launchRunner's own listeners are attached first).
function stubChild(error, { pid = 4321 } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.unrefCalls = 0;
  child.unref = () => { child.unrefCalls += 1; };
  process.nextTick(() => {
    if (error) child.emit('error', error);
    else child.emit('spawn');
  });
  return child;
}

// A launcher whose spawn is the stub: this is the real `launchRunner`, so the observable verdict under
// test is the production one.
function launcherStub(ctx, { error = null, platform = 'linux', env = {}, progress = () => {}, childOptions = {} } = {}) {
  return runnerLaunch.launchRunner({
    cwd: ctx.cwd,
    script: path.join(ctx.cwd, 'land.js'),
    logPath: path.join(ctx.logDir, 'runner-stub.log'),
    nodePath: '/usr/bin/node-stub',
    platform,
    env,
    spawn: () => stubChild(error, childOptions),
    progress,
  });
}

function lineSink() {
  const out = [];
  return { out, push: (line) => out.push(line) };
}

// Every binding `bin/land.js` installs, with the two seams this block drives: `spawnRunner` and the
// `delay` the wait loop awaits.
function configureSyncStub({ spawnRunnerImpl, delayCalls, progress = () => {} }) {
  syncCli.configure({
    progress,
    emitLine: () => {},
    emitJson: () => {},
    emitJsonOrLine: () => {},
    delay: () => { delayCalls.n += 1; return Promise.resolve(); },
    context: (cwd) => ({ root: path.join(cwd, '.git', 'landing'), cwd, common: path.join(cwd, '.git') }),
    branchRef: (target) => `refs/heads/${target}`,
    spawnRunner: spawnRunnerImpl,
    readGuardState: () => null,
    replayAllPendingForwards: () => {},
    CONTRACT: 1,
    WAIT_TIMEOUT_MS: 60000,
    POLL_MS: 5,
  });
}

describe('launchRunner exposes the spawn outcome', () => {
  test('a successful spawn resolves `started` ok, and keeps the legacy sync result shape', async () => {
    const ctx = w9Ctx('started-ok');
    const progress = lineSink();
    const result = launcherStub(ctx, { progress: progress.push });
    assert.strictEqual(result.failed, false, 'nothing is known to have failed at return');
    assert.strictEqual(result.pid, 4321, 'the direct shape still reports the child pid');
    assert.deepStrictEqual(await result.started, { ok: true, reason: null });
    assert.ok(
      progress.out.includes(`runner 4321 started (log: ${path.join(ctx.logDir, 'runner-stub.log')})`),
      'the legacy synchronous progress line is unchanged',
    );
  });

  test('an asynchronous spawn error resolves `started` not-ok with the safe CODE, never rejects', async () => {
    const ctx = w9Ctx('started-error');
    const progress = lineSink();
    const result = launcherStub(ctx, { error: eagain(), progress: progress.push });
    assert.strictEqual(result.failed, false, 'the async failure is not known at return time — that is the defect');
    const outcome = await result.started;
    assert.deepStrictEqual(outcome, { ok: false, reason: 'EAGAIN' }, 'the raw message never reaches a caller');
    assert.ok(progress.out.some((line) => line.includes('runner failed to start')), JSON.stringify(progress.out));
  });

  test('the scope shape carries `started` too, and a synchronous throw resolves it not-ok', async () => {
    const ctx = w9Ctx('scope');
    const ok = launcherStub(ctx, { env: { INVOCATION_ID: 'abc' } });
    assert.strictEqual(ok.mode, 'scope', 'the transient-scope shape is chosen from the inherited env');
    assert.strictEqual(ok.pid, null, 'the launcher pid is never reported as the runner pid');
    assert.deepStrictEqual(await ok.started, { ok: true, reason: null });
    assert.strictEqual(ok.launchPid, 4321, 'the launcher pid is still available for diagnostics');

    const thrown = runnerLaunch.launchRunner({
      cwd: ctx.cwd,
      script: path.join(ctx.cwd, 'land.js'),
      logPath: path.join(ctx.logDir, 'runner-throw.log'),
      platform: 'linux',
      env: { INVOCATION_ID: 'abc' },
      spawn: () => { throw Object.assign(new Error('bad args'), { code: 'EINVAL' }); },
      progress: () => {},
    });
    assert.strictEqual(thrown.failed, true, 'a synchronous launcher throw is a known-failed launch');
    assert.strictEqual(thrown.reason, 'EINVAL');
    assert.deepStrictEqual(await thrown.started, { ok: false, reason: 'EINVAL' }, 'and it is observable the same way');
  });
});

describe('`land sync` settles at once on a runner that never started', () => {
  test('a forced spawn error rejects runner_start_failed WITHOUT entering the orphan wait', async () => {
    const ctx = w9Ctx('rejects');
    const delayCalls = { n: 0 };
    const progress = lineSink();
    configureSyncStub({ spawnRunnerImpl: (c) => launcherStub(c, { error: eagain(), progress: progress.push }), delayCalls, progress: progress.push });

    await assert.rejects(
      syncCli.runSyncTrain(ctx, syncConfig(), { tip: W9_TIP, attempt: 1 }),
      (error) => {
        assert.strictEqual(error.code, 'runner_start_failed', 'a distinct code names the failed runner start');
        assert.strictEqual(error.reason, 'EAGAIN', 'and the launcher’s safe code rides along');
        assert.strictEqual(typeof error.jobId, 'string', 'the job it left behind is named');
        return true;
      },
      'the sync caller is told at once instead of after 120 s',
    );
    // The promptness proof: `waitForSyncJob`'s only await is `delay`, and the orphan grace is only
    // compared INSIDE that loop. Zero calls means the loop was never entered — no 120 s, no polling.
    assert.strictEqual(delayCalls.n, 0, 'the wait loop was never entered (no wall-time assertion needed)');
    // The launcher still reports the failure through the progress stream, exactly as before; the
    // difference is that the CALLER no longer has to infer it from the stream to settle.
    assert.ok(progress.out.some((line) => line.includes('runner failed to start')), JSON.stringify(progress.out));
  });

  test('the job is left queued, undamaged, and the NEXT sync reuses it', async () => {
    const ctx = w9Ctx('requeued');
    const delayCalls = { n: 0 };
    configureSyncStub({ spawnRunnerImpl: (c) => launcherStub(c, { error: eagain() }), delayCalls });

    let jobId = null;
    await assert.rejects(syncCli.runSyncTrain(ctx, syncConfig(), { tip: W9_TIP, attempt: 1 }), (error) => { jobId = error.jobId; return true; });
    const job = queue.readJob(ctx.root, jobId);
    assert.ok(job, 'the claimed job exists');
    assert.strictEqual(job.state, 'queued', 'never silently orphaned — the next sync/runner can pick it up');
    assert.strictEqual(job.sync, undefined, 'and no verdict was fabricated');
    assert.deepStrictEqual(queue.readQueue(ctx.root).order, [jobId], 'it is still the queue’s only work');

    // A later sync for the same tip finds the same queued job rather than piling up a second one.
    const claim = syncCli.claimSyncTrain(ctx, syncConfig(), { tip: W9_TIP, attempt: 1 });
    assert.strictEqual(claim.created, false, 'the second sync reuses the queued job');
    assert.strictEqual(claim.jobId, jobId);
    assert.deepStrictEqual(queue.readQueue(ctx.root).order, [jobId]);
  });

  test('a launcher that throws synchronously settles the same way, not as a stack trace', async () => {
    const ctx = w9Ctx('sync-throw');
    const delayCalls = { n: 0 };
    configureSyncStub({
      spawnRunnerImpl: () => { throw Object.assign(new Error('spawn is not a function'), { code: 'ERR_INVALID_ARG_TYPE' }); },
      delayCalls,
    });
    await assert.rejects(syncCli.runSyncTrain(ctx, syncConfig(), { tip: W9_TIP, attempt: 1 }), (error) => {
      assert.strictEqual(error.code, 'runner_start_failed');
      assert.strictEqual(error.reason, 'ERR_INVALID_ARG_TYPE', 'the launcher’s own safe-reason rule is reused');
      return true;
    });
    assert.strictEqual(delayCalls.n, 0);
  });

  test('a launcher already known to have failed (the scope shape) settles the same way', async () => {
    const ctx = w9Ctx('scope-failed');
    const delayCalls = { n: 0 };
    configureSyncStub({ spawnRunnerImpl: () => ({ runner: 'self', pid: null, failed: true, reason: 'EACCES', started: null }), delayCalls });
    await assert.rejects(syncCli.runSyncTrain(ctx, syncConfig(), { tip: W9_TIP, attempt: 1 }), (error) => {
      assert.strictEqual(error.code, 'runner_start_failed');
      assert.strictEqual(error.reason, 'EACCES');
      return true;
    });
    assert.strictEqual(delayCalls.n, 0);
  });

  test('a `spawnRunner` that returns nothing at all is an unknown failure, not a silent success', async () => {
    const ctx = w9Ctx('no-result');
    const delayCalls = { n: 0 };
    configureSyncStub({ spawnRunnerImpl: () => undefined, delayCalls });
    await assert.rejects(syncCli.runSyncTrain(ctx, syncConfig(), { tip: W9_TIP, attempt: 1 }), (error) => {
      assert.strictEqual(error.code, 'runner_start_failed');
      assert.strictEqual(error.reason, 'unknown');
      return true;
    });
    assert.strictEqual(delayCalls.n, 0);
  });

  test('a runner another process already holds is NOT judged — no false failure', async () => {
    const ctx = w9Ctx('foreign-holder');
    const delayCalls = { n: 0 };
    let spawnCalls = 0;
    configureSyncStub({ spawnRunnerImpl: () => { spawnCalls += 1; return launcherStub(ctx, {}); }, delayCalls });

    // This test process holds a live lease, so `ensureRunner` finds an existing runner and starts nothing.
    const held = lease.claim(ctx.root, { jobId: 'foreign' });
    assert.ok(held, 'the lease is taken');
    const runner = syncCli.ensureRunner(ctx);
    assert.strictEqual(runner.runner, 'other', 'a live holder is respected');
    assert.strictEqual(spawnCalls, 0, 'and nothing is spawned');
    assert.strictEqual(await runnerStart.runnerStartFailure(runner), null, 'an unlaunched runner is never a failure');
    // The wait it hands off to is the bounded one: a fresh heartbeat keeps it polling (as before), so
    // `runnerStartFailure` returning null is what lets the caller reach it.
    assert.strictEqual(lease.isResponsive(held, { now: Date.now() }), true);
    lease.release(ctx.root, held.token);
  });
});

describe('the failure is honest at the CLI boundary', () => {
  test('the payload names the verdict, the job and the queued attempt, and exits non-zero', () => {
    const error = Object.assign(new Error('the landing runner never started (EAGAIN)'), {
      code: 'runner_start_failed', reason: 'EAGAIN', jobId: 'job-w9-1', attempt: 2,
    });
    const payload = runnerStart.runnerStartFailurePayload(error, syncConfig());
    assert.strictEqual(payload.contract, sync.CONTRACT);
    assert.strictEqual(payload.verdict, 'runner_start_failed');
    assert.strictEqual(payload.jobId, 'job-w9-1');
    assert.strictEqual(payload.reason, 'EAGAIN');
    assert.strictEqual(payload.remote, 'origin');
    assert.strictEqual(payload.branch, 'main');
    assert.strictEqual(payload.attempts, 2);
    assert.deepStrictEqual(payload.attemptsDetail, [{ attempt: 2, jobId: 'job-w9-1', state: 'queued', verdict: null }]);
    assert.strictEqual(payload.error.code, 'runner_start_failed');
    assert.match(payload.error.message, /EAGAIN/);
    assert.strictEqual(sync.exitCodeForVerdict(payload.verdict), 1, 'the CLI exits non-zero, never the old 0');
    assert.strictEqual(syncCli.syncHumanLine(payload), 'sync: runner_start_failed (origin/main) after 2 attempts [job job-w9-1]');
  });

  test('the payload degrades safely when the error carries nothing', () => {
    const payload = runnerStart.runnerStartFailurePayload(new Error('bare'), {});
    assert.strictEqual(payload.verdict, 'runner_start_failed');
    assert.strictEqual(payload.jobId, null);
    assert.strictEqual(payload.reason, null);
    assert.strictEqual(payload.attempts, 1);
    assert.strictEqual(sync.exitCodeForVerdict(payload.verdict), 1);
  });
});

describe('the launcher without `started` is the defect this replaces', () => {
  test('the launcher result is indistinguishable from a success without `started` (why the wait was needed)', async () => {
    // The observable symptom: the handle looks like a launch (`failed: false`,
    // a numeric pid) and the failure only ever reached the progress stream — so the sync path had
    // nothing to branch on and waited out the grace.
    const ctx = w9Ctx('indistinguishable');
    const result = launcherStub(ctx, { error: eagain() });
    assert.strictEqual(result.failed, false);
    assert.strictEqual(result.reason, null);
    assert.strictEqual(typeof result.pid, 'number');
    // `started` is the whole difference: it is the one field that says what actually happened.
    assert.deepStrictEqual(await result.started, { ok: false, reason: 'EAGAIN' });
  });
});
