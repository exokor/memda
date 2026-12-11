'use strict';
// Acceptance — this file drives the `land` CLI as a serial queue: FIFO order, `runner: 'other'`, the train
// gate, the verdict cache, regenerate-vs-block, and the two refusals.
// A second block of cases lives on its own fixture world, so the sentinel gate above is
// untouched.
//
// Everything here runs on SCRATCH repositories under os.tmpdir() with their own identity and with the
// host's global/system git config switched off; the gate is `fixtures/landing/gate-sentinel.sh`,
// never this repository's own suite. The cases that need real lease/process semantics
// drive `node bin/land.js` as CHILD PROCESSES and coordinate through files in a sentinel directory, so
// nothing depends on wall-clock timing except the two bounds the doc states explicitly
// ("within 1 s", "landed in < 2 s").
//
// Split (mechanical, no test changes, no assertion changes) out of one large file that was reaching
// the 300 s integration-tier file timeout. This file carries the member
// withdraw (at the train boundary and mid-gate), preempt, singleton-refusal, stop-request and
// blocked-job retirement cases. Its siblings carry the policy/IPC, refresh and land-init
// cases (tests-integration/landing-queue.test.js) and the gate-timeout, telemetry, runner-exit,
// Diagnosis, event-row and batch/bisection/window cases
// (tests-integration/landing-queue-runner.test.js).

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const train = require('../lib/landing/train');
const gate = require('../lib/landing/gate');
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');
const batchRunner = require('../lib/landing/batch-runner');
const intake = require('../lib/landing/intake');
const forward = require('../lib/landing/forward');
const { loadTargetLandingConfig } = require('../lib/landing/config');
const { createWorldRegistry } = require('../tests/helpers/landing-world');

// The scratch world, the git/env helpers, the sentinel readers, the queue-state readers and the CLI
// drivers live in tests/helpers/landing-world.js, shared with tests-integration/landing-retip.test.js
// (the re-tip cases). This file owns only its own registry, so its temp dirs and children are
// cleaned up by ITS hooks and nothing the sibling file created is touched.
const {
  SENTINEL,
  mkTmp, gitEnv, waitUntil, mkWorld, makeBranch, addWorktree,
  sentinelPath, readSentinel, gateCount, gateLines, releaseGates,
  landingDir, jobs, jobById, queueOrder,
  landEnv, startLand, landAsync, landSync, payloadOf, pidAlive,
  waitAllTerminal, leasePathOf, waitNoRunner, seedWindow, readWindowSize,
  batchRows, seedJob, branchWith, escapeRe,
  mkFreshRepo, runOk, holdLease, refusalRows, metricLines, advanceTarget,
  killChildren, cleanup,
} = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// --- Member withdraw (rows 1-2) --------------------------------------------
//
// A stop request is honoured at the TRAIN BOUNDARY today ("Stop requests"), and the first test
// pins that. The second pins the hole beside it: `dropStoppedMembers`
// (lib/landing/batch-runner.js:140-164) settles the withdrawn member and drops it from the landing
// list, but the chain that is landed was built from EVERY member (lib/landing/train.js), so the
// withdrawn member's commits land anyway while its job reads `canceled`.
function isAncestor(repo, ancestor, descendant) {
  const res = spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
    cwd: repo, env: sanitizedGitEnv(gitEnv()), encoding: 'utf8',
  });
  if (res.status === 0) return true;
  if (res.status === 1) return false;
  throw new Error(`git merge-base --is-ancestor ${ancestor} ${descendant} in ${repo}: ${res.stderr}`);
}

// Row 2: the member's own gate writes its `stopRequest` as its LAST act and exits 0 — the window
// between the gate's end and the runner's next heartbeat, which nothing today closes. The job file is
// replaced by a rename, so the runner's reader never sees a torn record. Idempotent: a later gate in
// the same world must not resurrect a request the runner has already read.
function writeWithdrawScript(world, jobId, kind = 'cancel') {
  const file = path.join(landingDir(world), 'jobs', `${jobId}.json`);
  const script = path.join(world.sentinelDir, 'withdraw-member.js');
  fs.writeFileSync(script, [
    "'use strict';",
    "const fs = require('fs');",
    `const file = ${JSON.stringify(file)};`,
    "const job = JSON.parse(fs.readFileSync(file, 'utf8'));",
    "if (job.stopRequest || ['landed', 'failed', 'canceled', 'blocked'].includes(job.state)) process.exit(0);",
    `job.stopRequest = { kind: ${JSON.stringify(kind)}, by: null, reason: null, forJob: null, at: new Date().toISOString() };`,
    'const tmp = `${file}.withdraw`;',
    'fs.writeFileSync(tmp, `${JSON.stringify(job, null, 2)}\\n`);',
    'fs.renameSync(tmp, file);',
    '',
  ].join('\n'));
  return script;
}

// One gate entry, two commands: the sentinel (which records the invocation) and then the withdraw
// script the case wrote. `$LAND_SENTINEL_DIR` is what `landEnv` hands the whole world.
function withdrawGateRun() {
  return `/bin/sh ${SENTINEL}; "${process.execPath}" "$LAND_SENTINEL_DIR/withdraw-member.js"`;
}

// Every `[gate] <name>: stopped` line any train of this world wrote — the runner's record that an
// aborted controller really reached the gate's process group (lib/landing/gate.js:186-189).
function stoppedGateLines(world) {
  const dir = path.join(landingDir(world), 'logs');
  let names = [];
  try {
    names = fs.readdirSync(dir).sort();
  } catch (error) {
    /* expected: no train has run a gate in this world yet */
    return [];
  }
  const out = [];
  for (const name of names) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n')) {
      if (/^\[gate\] .+: stopped$/.test(line)) out.push(`${name}: ${line}`);
    }
  }
  return out;
}

// A 2-member batch with its gate held open: seed one member, submit the second, and wait until the
// TRAIN (not a singleton) is the thing in flight. The window is seeded so the batch is deterministic —
// there is no way to ask for "a window of 2" through the CLI (seedWindow).
async function twoMemberTrain(world, opts = {}) {
  seedWindow(world, 2);
  if (opts.hold !== false) {
    fs.writeFileSync(sentinelPath(world, 'hold'), '');
    fs.writeFileSync(sentinelPath(world, 'release-count'), '0\n');
  }
  const tip1 = branchWith(world.repo, 'b1', 'b1.txt', 'one\n');
  const j1 = seedJob(world, { branch: 'b1', tip: tip1, atMs: Date.now() - 20000 });
  makeBranch(world.repo, 'b2', { 'b2.txt': 'two\n' }, 'b2: add b2');
  const wt = addWorktree(world.repo, path.join(world.dir, 'wt-b2'), 'b2');

  const submit = await landAsync(world, wt, ['submit', '--json'], {});
  assert.strictEqual(submit.code, 0, submit.err);
  const j2 = payloadOf(submit).jobId;
  await waitUntil(() => {
    const a = jobById(world, j1.id);
    const b = jobById(world, j2);
    return a && b && a.state === 'in_progress' && b.state === 'in_progress'
      && a.batch && Array.isArray(a.batch.members) && a.batch.members.length === 2
      && b.batch && b.batch.members.length === 2;
  }, 60000, 'a 2-member train in flight');
  // The members are marked `in_progress` by the take, a moment before the gate is spawned: wait for
  // the gate itself so its recorded pid (and the sentinel's counters) are on disk.
  await waitUntil(() => gateCount(world) >= 1, 30000, 'the train gate to be spawned');
  return { j1: j1.id, j2, batchId: jobById(world, j1.id).batch.id };
}

describe('a member withdraw is honoured at the train boundary', () => {
  test('cancel of one member of a running 2-member batch is honoured at the train boundary', async () => {
    const world = mkWorld();
    const { j1, j2 } = await twoMemberTrain(world);

    // The member asks to be withdrawn — the exact record `land cancel` writes (queue.requestStop).
    queue.requestStop(landingDir(world), j1, { kind: 'cancel', by: null, reason: null });
    releaseGates(world);

    const all = await waitAllTerminal(world);
    assert.strictEqual(all.length, 2, JSON.stringify(all.map((job) => [job.id, job.state])));
    const canceled = jobById(world, j1);
    const other = jobById(world, j2);
    assert.strictEqual(canceled.state, 'canceled', JSON.stringify(canceled));
    assert.strictEqual(canceled.reason, 'stopped');
    assert.strictEqual(canceled.batch.members.length, 2, 'the withdrawn member was one of two');
    assert.strictEqual(other.state, 'landed', JSON.stringify(other));
    assert.ok(isAncestor(world.repo, other.tip, 'main'), 'the member that did not withdraw lands');
    await waitNoRunner(world);
  });
});

describe('a cancelled member can still land', () => {
  // RED on the pre-change runner (recorded in the report): `git merge-base --is-ancestor <tip>
  // main` answered 0 for the withdrawn member. The checkpoint is what turns it green.
  test('a cancelled member’s commits are not landed', async () => {
    const world = mkWorld({ gateRun: withdrawGateRun() });
    seedWindow(world, 2);
    const tip1 = branchWith(world.repo, 'b1', 'b1.txt', 'one\n');
    const seeded = seedJob(world, { branch: 'b1', tip: tip1, atMs: Date.now() - 20000 });
    writeWithdrawScript(world, seeded.id);
    makeBranch(world.repo, 'b2', { 'b2.txt': 'two\n' }, 'b2: add b2');
    const wt = addWorktree(world.repo, path.join(world.dir, 'wt-b2'), 'b2');

    const submit = await landAsync(world, wt, ['submit', '--json'], {});
    assert.strictEqual(submit.code, 0, submit.err);
    const other = payloadOf(submit).jobId;

    const all = await waitAllTerminal(world);
    assert.strictEqual(all.length, 2, JSON.stringify(all.map((job) => [job.id, job.state])));
    const canceled = jobById(world, seeded.id);
    assert.strictEqual(canceled.state, 'canceled', JSON.stringify(canceled));
    assert.strictEqual(canceled.batch.members.length, 2, 'the member withdrew from a 2-member train');
    const landed = jobById(world, other);
    assert.strictEqual(landed.state, 'landed', JSON.stringify(landed));
    // The gate PASSed on a tree that carried the withdrawn member, so its commits must not be on
    // the target — and the member that did land must not be sitting on a train that carried it.
    assert.strictEqual(isAncestor(world.repo, canceled.tip, 'main'), false,
      `the withdrawn member’s tip is on main: ${canceled.tip}`);
    assert.strictEqual(isAncestor(world.repo, canceled.tip, landed.train), false,
      `the train ${landed.train} that landed carries the withdrawn member ${canceled.tip}`);
    await waitNoRunner(world);
  });
});

// --- Member withdraw (rows 1/3 + meta) ---
describe('a member withdraws mid-gate', () => {
  test('`land cancel` on a batch member needs no --force: exit 0, the cancel line, the gate’s process group gone, the other member requeued at the SAME attempt and landed alone, no FAIL row and no halving', async () => {
    const world = mkWorld();
    const { j1, j2, batchId } = await twoMemberTrain(world);
    const attempt = jobById(world, j1).batch.attempt;
    assert.strictEqual(attempt, 1);
    const trainGatePid = Number(readSentinel(world, 'gate-pids.txt').split('\n').filter(Boolean)[0]);
    assert.ok(Number.isInteger(trainGatePid) && trainGatePid > 0, 'the sentinel recorded the train gate’s pid');
    const windowBefore = readWindowSize(world);

    // The withdraw path is advertised by the LEASE (`jobIds`), which the runner refreshes on
    // its 10 s heartbeat — so wait for the advertisement rather than racing the first tick. Until then
    // `cmdCancel` cannot tell a batch member from a singleton and keeps today's refusal.
    await waitUntil(() => {
      const record = JSON.parse(fs.readFileSync(leasePathOf(world), 'utf8'));
      return Array.isArray(record.jobIds) && record.jobIds.includes(j1);
    }, 30000, 'the lease to advertise the train (jobIds)');

    // No `--force`: the earlier runner refused this with job_in_progress.
    const run = startLand(world, world.repo, ['cancel', j1]);
    let result = null;
    run.done.then((value) => { result = value; });
    await waitUntil(() => result, 30000, 'land cancel to exit inside its 30 s window');
    assert.strictEqual(result.code, 0, `${result.out}${result.err}`);
    assert.match(result.out,
      new RegExp(`job ${escapeRe(j1)} withdrawn from batch ${escapeRe(batchId)}; 1 other member\\(s\\) requeued`),
      result.out);

    // The abort reached the gate's PROCESS GROUP, not just the job file.
    await waitUntil(() => !pidAlive(trainGatePid), 15000, 'the withdrawn train’s gate process group to be gone');

    releaseGates(world);
    const all = await waitAllTerminal(world);
    assert.strictEqual(all.length, 2, JSON.stringify(all.map((job) => [job.id, job.state])));
    const canceled = jobById(world, j1);
    const other = jobById(world, j2);
    assert.strictEqual(canceled.state, 'canceled', JSON.stringify(canceled));
    assert.strictEqual(canceled.batch.members.length, 2, 'the withdrawn member names the train it left');
    assert.strictEqual(other.state, 'landed', JSON.stringify(other));
    // The survivor keeps its batch id and its attempt (a withdrawal is not a bisection round) and
    // it was rebuilt WITHOUT the withdrawn member, then gated alone.
    assert.strictEqual(other.batch.id, batchId);
    assert.strictEqual(other.batch.attempt, attempt, 'the same attempt, never attempt + 1');
    assert.deepStrictEqual(other.batch.members, [j2], 'the train was rebuilt without the withdrawn member');
    assert.strictEqual(gateCount(world), 2, JSON.stringify(gateLines(world)));
    // A voided train records no verdict row and never halves the window. (The requeue row the
    // survivors get is `queue.requeueHalf`'s, whose `reason` is the hardcoded `bisected` — a telemetry
    // label, not a bisection: the attempt below is unchanged, which is what the rule forbids changing.)
    assert.deepStrictEqual(batchRows(world), [], JSON.stringify(batchRows(world)));
    assert.ok(readWindowSize(world) >= windowBefore, `${windowBefore} -> ${readWindowSize(world)}`);
    await waitNoRunner(world);
  });
});

// The refusal `--force` exists for is the SINGLETON's — cancelling it stops the
// caller's own gate, and nobody else is gated by it. A job taken alone carries no `batch` at all
// (`queue.takeNextBatch` writes one only for >= 2 members), so `stop.isBatchMemberInFlight` is false
// whatever the lease advertises and today's `job_in_progress` refusal must survive.
describe('a singleton in_progress job still refuses without --force', () => {
  test('land cancel on a singleton in_progress job exits 1 with job_in_progress and changes nothing', async () => {
    const world = mkWorld();
    fs.writeFileSync(sentinelPath(world, 'hold'), '');
    fs.writeFileSync(sentinelPath(world, 'release-count'), '0\n');
    const tip = branchWith(world.repo, 'b1', 'b1.txt', 'one\n');
    const seeded = seedJob(world, { branch: 'b1', tip, atMs: Date.now() - 20000 });
    // ONE runnable job: the runner takes it alone (`takeNextBatch` has nothing to add), which is the
    // serial path every singleton goes through — no second job, so nothing else can be gated here.
    const runner = startLand(world, world.repo, ['run', '--once']);

    await waitUntil(() => {
      const job = jobById(world, seeded.id);
      return job && job.state === 'in_progress';
    }, 60000, 'the singleton job to be in_progress');
    await waitUntil(() => gateCount(world) >= 1, 30000, 'the singleton’s gate to be spawned');
    assert.strictEqual(jobById(world, seeded.id).batch, undefined, 'a singleton is not a batch member');
    // The runner advertises its train through the lease; here that is the one job, and it is still a
    // singleton — the lease cannot turn it into a withdraw.
    await waitUntil(() => {
      const record = JSON.parse(fs.readFileSync(leasePathOf(world), 'utf8'));
      return Array.isArray(record.jobIds) && record.jobIds.includes(seeded.id);
    }, 30000, 'the lease to advertise the singleton');

    const refused = await landAsync(world, world.repo, ['cancel', seeded.id], {});
    assert.strictEqual(refused.code, 1, `${refused.out}${refused.err}`);
    assert.match(refused.err, /job_in_progress: .*is in_progress; rerun with --force to cancel a running job/);
    // The refusal is inert: no request was written, and the job is still the one in flight.
    assert.ok(!jobById(world, seeded.id).stopRequest, JSON.stringify(jobById(world, seeded.id).stopRequest));

    releaseGates(world);
    const all = await waitAllTerminal(world);
    assert.strictEqual(all.length, 1, JSON.stringify(all.map((job) => [job.id, job.state])));
    assert.strictEqual(jobById(world, seeded.id).state, 'landed', JSON.stringify(jobById(world, seeded.id)));
    const drained = await runner.done;
    assert.strictEqual(drained.code, 0, `${drained.out}${drained.err}`);
    await waitNoRunner(world);
  });
});

describe('a preempt of one member does not abort the gate', () => {
  test('a preempt during the gate is moot once it PASSes: no gate is stopped, ONE train lands both members', async () => {
    const world = mkWorld();
    const { j1, j2, batchId } = await twoMemberTrain(world);

    // A PREEMPT is not a withdraw: the boundary rule still holds for it, so the held gate runs to its
    // verdict. A preempt that arrived during the gate is then MOOT — the work it would have preempted is
    // done — exactly as the singleton path rules at its own last checkpoints, so the PASS is used and
    // both members land on this train: a preempt that arrives mid-gate is moot and must not discard
    // and rebuild the train.
    queue.requestStop(landingDir(world), j1, { kind: 'preempt', by: null, reason: null, forJob: null });
    releaseGates(world);

    const all = await waitAllTerminal(world);
    assert.strictEqual(all.length, 2, JSON.stringify(all.map((job) => [job.id, job.state])));
    const preempted = jobById(world, j1);
    const other = jobById(world, j2);
    assert.strictEqual(preempted.state, 'landed', JSON.stringify(preempted));
    assert.strictEqual(other.state, 'landed', JSON.stringify(other));
    // ONE gate, one train: the preempt voided nothing and bought no second train.
    assert.strictEqual(gateCount(world), 1, JSON.stringify(gateLines(world)));
    assert.strictEqual(preempted.batch.id, batchId, JSON.stringify(preempted.batch));
    assert.strictEqual(other.batch.id, batchId, JSON.stringify(other.batch));
    assert.strictEqual(preempted.train, other.train, 'both members landed on the same train');
    assert.strictEqual(preempted.tree, other.tree, 'and on the same tree');
    // The moot request is cleared on the record, and nothing was requeued, so no preemption was counted.
    assert.strictEqual(preempted.stopRequest, null, JSON.stringify(preempted.stopRequest));
    assert.strictEqual(preempted.preemptions, 0, JSON.stringify(preempted));
    assert.ok(isAncestor(world.repo, preempted.tip, 'main'), 'the preempted member lands');
    assert.ok(isAncestor(world.repo, other.tip, 'main'), 'and so does its batch-mate');
    assert.deepStrictEqual(stoppedGateLines(world), [], 'a preempt must never abort a gate');
    await waitNoRunner(world);
  });
});

// The compare-and-clear itself, in process, on real job records and without a runner.
// The one refusal that matters is here — a clear that raced a CANCEL must never swallow it, or a member
// that asked to be withdrawn would land anyway.
describe('a passed gate clears only a still-current preempt', () => {
  test('a passed gate clears a preempt, still withdraws a cancel, and counts no preemption', () => {
    batchRunner.configure({ progress: () => {} });
    const root = mkTmp('landing-moot-preempt-');
    for (const id of ['job-preempt', 'job-cancel', 'job-idle']) {
      queue.enqueue(root, {
        contract: 1, id, repo: path.join(root, 'repo'), branch: id, tip: 'tip-1', title: `${id}: seeded`,
        state: 'queued', reason: null, priority: 'normal', priorityHistory: [], preemptions: 0,
        base: null, train: null, tree: null, verdict: null, conflictPreview: null, overlapWithTarget: [],
        gateLog: null, timestamps: { queued: queue.nowIso() },
      });
    }
    queue.requestStop(root, 'job-preempt', { kind: 'preempt', forJob: 'job-urgent' });
    queue.requestStop(root, 'job-cancel', { kind: 'cancel', by: 'owner', reason: 'not needed' });

    // A preempt seen BEFORE the gate ran (no `gatePassed`) keeps the old rule: back to the queue.
    const requeued = batchRunner.dropStoppedMembers({ root }, [{ id: 'job-preempt' }]);
    assert.deepStrictEqual(requeued, [], 'without a PASS the preempt still leaves the train');
    assert.strictEqual(queue.readJob(root, 'job-preempt').state, 'queued');
    assert.strictEqual(queue.readJob(root, 'job-preempt').preemptions, 1, 'the boundary path counted it');
    queue.requestStop(root, 'job-preempt', { kind: 'preempt', forJob: 'job-urgent' });

    const kept = batchRunner.dropStoppedMembers({ root },
      ['job-preempt', 'job-cancel', 'job-idle', 'job-missing'].map((id) => ({ id })), { gatePassed: true });

    assert.deepStrictEqual(kept.map((job) => job.id), ['job-preempt', 'job-idle'],
      'the preempted member lands with the train; a vanished member is skipped, never re-created');
    assert.strictEqual(queue.readJob(root, 'job-preempt').stopRequest, null, 'the moot preempt is cleared');
    assert.strictEqual(queue.readJob(root, 'job-preempt').preemptions, 1, 'the clear adds no further preemption');
    assert.strictEqual(queue.readJob(root, 'job-preempt').state, 'queued', 'and it changes no state');
    // The cancel is NOT cleared and NOT kept: the member is withdrawn, exactly as before.
    assert.strictEqual(queue.readJob(root, 'job-cancel').state, 'canceled', 'a cancel is never swallowed');
    assert.strictEqual(queue.readJob(root, 'job-cancel').reason, 'stopped');
    assert.strictEqual(queue.readJob(root, 'job-idle').stopRequest, undefined, 'a member with no request is untouched');
    assert.ok(!fs.existsSync(path.join(queue.jobsDir(root), 'job-missing.json')), 'no synthetic job');
  });

  test('a cancel that races the clear survives it, and a member that vanishes under the lock is never requeued', () => {
    const lines = [];
    batchRunner.configure({ progress: (line) => lines.push(line) });
    const root = mkTmp('landing-moot-race-');
    for (const id of ['job-raced', 'job-vanished']) {
      queue.enqueue(root, {
        contract: 1, id, repo: path.join(root, 'repo'), branch: id, tip: 'tip-1', title: `${id}: seeded`,
        state: 'queued', reason: null, priority: 'normal', priorityHistory: [], preemptions: 0,
        base: null, train: null, tree: null, verdict: null, conflictPreview: null, overlapWithTarget: [],
        gateLog: null, timestamps: { queued: queue.nowIso() },
      });
    }
    queue.requestStop(root, 'job-raced', { kind: 'preempt', forJob: 'job-urgent' });
    queue.requestStop(root, 'job-vanished', { kind: 'preempt', forJob: 'job-urgent' });

    // Two interleavings, each one hold apart, both invisible to the outer read: while job-raced's own
    // hold is being entered its preempt has been replaced by a cancel (a cancel is never swallowed),
    // and once job-raced is settled the same happens to job-vanished — the row is gone entirely (a row
    // that no longer exists is never settled from the stale outer read: no requeue, no re-created job
    // file, not even a "back to the queue" line). Each side effect is keyed on the state the hold would
    // read, not on a call count, so `finishJob`'s own hold (job-raced is still `queued` inside it)
    // cannot consume one. The wrapper restores the real mutex around the write, so it never recurses
    // into the hold it is racing.
    const realWithMutex = state.withMutex;
    let cancelWritten = false;
    let vanishedRemoved = false;
    const wrapper = (dir, fn) => {
      const raced = queue.readJob(dir, 'job-raced');
      const vanished = queue.readJob(dir, 'job-vanished');
      let side = null;
      if (!cancelWritten && raced && raced.stopRequest && raced.stopRequest.kind === 'preempt') {
        cancelWritten = true;
        side = () => queue.requestStop(dir, 'job-raced', { kind: 'cancel', by: 'owner', reason: 'raced the clear' });
      } else if (!vanishedRemoved && vanished && raced && raced.state === 'canceled') {
        vanishedRemoved = true;
        side = () => fs.rmSync(path.join(queue.jobsDir(dir), 'job-vanished.json'), { force: true });
      }
      if (side) {
        state.withMutex = realWithMutex;
        try { side(); } finally { state.withMutex = wrapper; }
      }
      return realWithMutex(dir, fn);
    };
    state.withMutex = wrapper;
    let kept;
    try {
      kept = batchRunner.dropStoppedMembers({ root }, [{ id: 'job-raced' }, { id: 'job-vanished' }], { gatePassed: true });
    } finally {
      state.withMutex = realWithMutex;
    }

    assert.ok(cancelWritten && vanishedRemoved, 'both interleavings really happened');
    assert.deepStrictEqual(kept, [], 'neither a cancel nor a vanished member is retained for landing');
    const raced = queue.readJob(root, 'job-raced');
    assert.strictEqual(raced.state, 'canceled', JSON.stringify(raced));
    assert.strictEqual(raced.canceledBy, 'owner');
    assert.ok(!fs.existsSync(path.join(queue.jobsDir(root), 'job-vanished.json')),
      'a member that vanished under the lock is never re-created');
    assert.deepStrictEqual(lines.filter((line) => line.includes('job-vanished')), [],
      'a row that no longer exists is not even announced as requeued');
  });
});

describe('meta: rapid mixed stop requests abort the train exactly once', () => {
  test('20 alternating cancel/preempt requests on a 3-member blocking train: one abort, no member lost, no orphan gate process', async () => {
    const world = mkWorld();
    seedWindow(world, 3);
    fs.writeFileSync(sentinelPath(world, 'hold'), '');
    fs.writeFileSync(sentinelPath(world, 'release-count'), '0\n');

    const seeded = [];
    for (let index = 1; index <= 2; index += 1) {
      const name = `b${index}`;
      const tip = branchWith(world.repo, name, `${name}.txt`, `${index}\n`);
      seeded.push(seedJob(world, { branch: name, tip, atMs: Date.now() - (20 - index) * 1000 }));
    }
    makeBranch(world.repo, 'b3', { 'b3.txt': 'three\n' }, 'b3: add b3');
    const wt = addWorktree(world.repo, path.join(world.dir, 'wt-b3'), 'b3');
    const submit = await landAsync(world, wt, ['submit', '--json'], {});
    assert.strictEqual(submit.code, 0, submit.err);
    const ids = [...seeded.map((job) => job.id), payloadOf(submit).jobId];

    await waitUntil(() => ids.every((id) => {
      const job = jobById(world, id);
      return job && job.state === 'in_progress';
    }), 60000, 'the 3-member train to start');
    // The sentinel publishes gate-count before it appends its PID, so count alone is not readiness.
    const trainGatePid = await waitUntil(() => {
      if (gateCount(world) < 1) return null;
      const pid = Number(readSentinel(world, 'gate-pids.txt').split('\n').filter(Boolean)[0]);
      return Number.isInteger(pid) && pid > 0 ? pid : null;
    }, 30000, 'the train gate to publish its pid');
    assert.strictEqual(jobById(world, ids[0]).batch.members.length, 3);
    assert.ok(Number.isInteger(trainGatePid) && trainGatePid > 0, 'the sentinel recorded the train gate’s pid');

    // One synchronous burst: no `await`, so no heartbeat can interleave and the train sees a single,
    // coherent set of requests (the race the meta-test exists for).
    let issued = 0;
    for (let index = 0; index < 20; index += 1) {
      const id = ids[index % ids.length];
      const kind = index % 2 === 0 ? 'cancel' : 'preempt';
      try {
        queue.requestStop(landingDir(world), id, { kind, by: null, reason: null });
        issued += 1;
      } catch (error) {
        /* expected: a member the runner settled between two requests has nothing left to stop */
        assert.ok(['job_terminal', 'job_not_found'].includes(error.code), `unexpected ${error.code}: ${error.message}`);
      }
    }
    assert.strictEqual(issued, 20, `only ${issued}/20 stop requests were accepted`);

    // The gate is held, so nothing can settle the requests except the heartbeat: wait for the ONE abort
    // (<= 10 s away) to reach the gate's process group before freeing the gates.
    await waitUntil(() => !pidAlive(trainGatePid), 30000, 'the train’s gate to be aborted by the heartbeat');

    releaseGates(world);
    const all = await waitAllTerminal(world, 180000);
    assert.strictEqual(all.length, 3, JSON.stringify(all.map((job) => [job.id, job.state])));
    for (const job of all) {
      assert.ok(['canceled', 'landed'].includes(job.state), `${job.id} was lost in ${job.state}`);
    }
    // The train aborted ONCE: its gate was killed once, and no later train of this world was.
    assert.strictEqual(stoppedGateLines(world).length, 1, JSON.stringify(stoppedGateLines(world)));
    // …and no gate process outlived its verdict.
    const pids = readSentinel(world, 'gate-pids.txt').split('\n').filter(Boolean).map(Number);
    assert.ok(pids.length >= 1, 'at least the train’s gate ran');
    await waitUntil(() => pids.every((pid) => !pidAlive(pid)), 15000, 'every gate process to exit');
    await waitNoRunner(world);
  });
});

// --- Blocked jobs are retirable; `land status` is bounded ---------------------------------
// These cases drive the real CLI, which is where the acceptance criteria live: `land cancel` is a
// recorded transition (never a delete), and `land status --json` must stay inside the host's result
// cap on a store carrying the residue a target move leaves behind.
describe('blocked jobs are retirable and `land status` is bounded', () => {
  test('`land cancel <blocked>` exits 0, records the retirement and leaves the verdict alone', () => {
    const world = mkWorld();
    const tip = makeBranch(world.repo, 'wp4-blocked', { 'wp4.txt': 'wp4\n' }, 'wp4-blocked: add wp4');
    const seeded = seedJob(world, { id: 'wp4blocked00000001', branch: 'wp4-blocked', tip });
    queue.finishJob(landingDir(world), seeded.id, { state: 'blocked', reason: null, verdict: { state: 'FAIL' } });
    assert.strictEqual(jobById(world, seeded.id).state, 'blocked');

    const res = landSync(world, world.repo, ['cancel', seeded.id]);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, new RegExp(`job ${seeded.id} canceled`));

    const job = jobById(world, seeded.id);
    assert.strictEqual(job.state, 'canceled');
    assert.strictEqual(job.retiredBy.kind, 'operator');
    assert.strictEqual(job.retiredBy.jobId, null);
    assert.strictEqual(job.retiredBy.priorState, 'blocked');
    assert.deepStrictEqual(job.verdict, { state: 'FAIL' }, 'retiring judges nothing');
    assert.ok(fs.existsSync(path.join(landingDir(world), 'jobs', `${seeded.id}.json`)), 'no job file is deleted');
    assert.deepStrictEqual(queueOrder(world), []);
  });

  test('`land cancel` still returns job_terminal for landed, failed and canceled jobs', () => {
    const world = mkWorld();
    const tip = makeBranch(world.repo, 'wp4-terminal', { 'wp4t.txt': 'wp4t\n' }, 'wp4-terminal: add wp4t');
    for (const [id, jobState] of [['wp4landed000000001', 'landed'], ['wp4failed000000001', 'failed'], ['wp4canceled0000001', 'canceled']]) {
      seedJob(world, { id, branch: 'wp4-terminal', tip });
      queue.finishJob(landingDir(world), id, { state: jobState, reason: null });
      const res = landSync(world, world.repo, ['cancel', id]);
      assert.strictEqual(res.status, 1, `${jobState} must stay non-cancellable: ${res.stdout}`);
      assert.match(res.stderr, /job_terminal/);
      assert.strictEqual(jobById(world, id).state, jobState, 'a refused cancel writes nothing');
      assert.strictEqual(jobById(world, id).retiredBy, undefined);
    }
  });

  test('a 400-job store stays under 32 KB and drops retired/settled history', () => {
    const world = mkWorld();
    makeBranch(world.repo, 'wp4-size', { 'wp4s.txt': 'wp4s\n' }, 'wp4-size: add wp4s');
    const HOUR = 60 * 60 * 1000;
    const at = (ms) => new Date(Date.now() - ms).toISOString();
    const jobsDir = path.join(landingDir(world), 'jobs');
    state.ensureDirs(landingDir(world));
    const write = (id, overrides) => fs.writeFileSync(path.join(jobsDir, `${id}.json`), JSON.stringify({
      contract: 1,
      id,
      repo: path.join(world.repo, '.git'),
      branch: 'wp4-size',
      tip: 'f'.repeat(40),
      title: `${id}: fixture`,
      submittedBy: { session: null, pid: process.pid, cwd: world.repo },
      state: 'landed',
      reason: null,
      priority: 'normal',
      priorityHistory: [],
      preemptions: 0,
      base: null, train: null, tree: null,
      verdict: 'PASS',
      conflictPaths: [], conflictPreview: null, overlapWithTarget: [],
      policySource: 'refs/heads/main',
      runnerPid: null,
      timestamps: { queued: at(40 * HOUR), landed: at(40 * HOUR) },
      gateLog: null,
      ...overrides,
    }));
    // 400 records of the shape a store accumulates: a long tail of old terminal residue (landed
    // trains, and the blocked records a target move leaves behind) plus four live jobs.
    for (let index = 0; index < 396; index += 1) {
      const id = queue.newJobId(Date.now() - (600 - index) * 1000);
      write(id, index % 4 === 3 ? { state: 'blocked', verdict: null, timestamps: { queued: at(40 * HOUR) } } : {});
    }
    // …plus the two retirement marks, fresh and old: neither is news, so neither is listed.
    write('wp4retiredold000001', { state: 'canceled', verdict: null, timestamps: { canceled: at(40 * HOUR) }, retiredBy: { kind: 'operator', jobId: null, actor: null, at: at(40 * HOUR), priorState: 'blocked' } });
    write('wp4settledold000001', { landedBy: { kind: 'already_in_target', proof: 'ancestor-proven', priorState: 'blocked' }, timestamps: { queued: at(40 * HOUR), landed: at(40 * HOUR) } });
    write('wp4retiredfresh0001', { state: 'canceled', verdict: null, timestamps: { canceled: at(1 * HOUR) }, retiredBy: { kind: 'superseded', jobId: 'x', actor: null, at: at(1 * HOUR), priorState: 'blocked' } });
    write('wp4settledfresh0001', { landedBy: { kind: 'already_in_target', proof: 'ancestor-proven', priorState: 'blocked' }, timestamps: { queued: at(1 * HOUR), landed: at(1 * HOUR) } });
    const live = [];
    for (let index = 0; index < 4; index += 1) {
      const id = queue.newJobId(Date.now() - (4 - index) * 1000);
      live.push(id);
      write(id, { state: index === 0 ? 'in_progress' : 'queued', verdict: null, timestamps: { queued: at(1 * HOUR) } });
    }

    const res = landSync(world, world.repo, ['status', '--json']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(Buffer.byteLength(res.stdout) <= 32768, `land status --json wrote ${Buffer.byteLength(res.stdout)} bytes`);
    const payload = payloadOf(res);
    const ids = payload.jobs.map((job) => job.id);
    assert.deepStrictEqual(ids.slice().sort(), live.slice().sort(), 'only the live jobs are listed');
    for (const retired of ['wp4retiredold000001', 'wp4settledold000001', 'wp4retiredfresh0001', 'wp4settledfresh0001']) {
      assert.ok(!ids.includes(retired), `${retired} is history, not news`);
    }
  });
});

// --- sync claims vs. the resolver ---------------------------------------------------------------
//
// On a loaded host, one origin tip drew THREE raw `kind:"sync"` jobs. The first two were
// cancelled and replaced by `kind:"resolve"` jobs (each carrying `resolves:<sync job id>`), and a later
// `land sync` then enqueued the third raw sync — conflicting on 14 files — while the resolve job for
// that SAME origin tip was already gating. The claim rule only ever looked at `job.kind === 'sync'`.
describe('sync claims: an unlanded resolve job covers the origin tip it resolves', () => {
  // A bare scratch root — no git at all: the claim's identity rules are paths and strings, and the
  // resolve link is read from the SAME job store, which is exactly the shape `land resolve` writes.
  const claimWorld = () => {
    const common = fs.realpathSync(mkTmp('landing-queue-claim-'));
    const root = path.join(common, 'landing');
    const identity = {
      common, target: 'main', remote: 'origin', remoteBranch: 'main',
      tip: 'a'.repeat(40), syncAttempt: 1, policyDigest: 'b'.repeat(64),
    };
    const candidate = (key = identity) => ({
      contract: 1, id: queue.newJobId(), kind: 'sync', repo: key.common, branch: 'sync-origin',
      tip: key.tip, syncAttempt: key.syncAttempt, state: 'queued', priority: 'normal',
      timestamps: { queued: queue.nowIso() },
    });
    // The sync job that died (cancelled by the resolver) and the resolve job that replaced it.
    const resolveOf = (source, overrides = {}) => ({
      contract: 1, id: queue.newJobId(), kind: 'resolve', resolves: source.id, gateLane: 'fast',
      repo: source.repo, branch: 'sync/origin-aaaaaaaa', tip: source.tip, title: `resolve ${source.id}`,
      submittedBy: { session: null, pid: process.pid, cwd: root }, state: 'queued', reason: null,
      priority: 'normal', priorityHistory: [], preemptions: 0, base: null, train: null, tree: null,
      verdict: null, conflictPaths: [], conflictPreview: null, overlapWithTarget: [],
      policySource: null, runnerPid: null, timestamps: { queued: queue.nowIso() }, gateLog: null,
      ...overrides,
    });
    // The dead sync job is terminal, so the queue order holds only the resolve job.
    const seedResolve = (sourceTip) => {
      const dead = { ...candidate(), tip: sourceTip, state: 'canceled' };
      queue.enqueue(root, dead);
      const resolve = resolveOf(dead);
      queue.enqueue(root, resolve);
      return resolve;
    };
    return { root, identity, candidate, seedResolve };
  };

  for (const state of ['queued', 'in_progress']) {
    test(`a ${state} resolve job whose sync job carries the origin tip covers the claim`, () => {
      const { root, identity, candidate, seedResolve } = claimWorld();
      const resolve = seedResolve(identity.tip);
      if (state !== 'queued') queue.updateJob(root, resolve.id, { state });
      const before = queue.listJobs(root).map((job) => job.id).sort();
      assert.deepStrictEqual(queue.claimSyncJob(root, candidate(), identity),
        { jobId: resolve.id, created: false, position: 1, coveredBy: 'resolve' });
      assert.deepStrictEqual(queue.listJobs(root).map((job) => job.id).sort(), before, 'no job file was added');
      assert.strictEqual(queue.readJob(root, resolve.id).kind, 'resolve');
    });
  }

  test('a resolve job whose source sync carries a DIFFERENT tip does not cover the claim', () => {
    const { root, identity, candidate, seedResolve } = claimWorld();
    const resolve = seedResolve('c'.repeat(40));
    const claim = queue.claimSyncJob(root, candidate(), identity);
    assert.strictEqual(claim.created, true, 'a different origin tip is a different claim');
    assert.notStrictEqual(claim.jobId, resolve.id);
    assert.strictEqual(claim.coveredBy, undefined);
    assert.strictEqual(queue.readJob(root, claim.jobId).kind, 'sync');
    assert.strictEqual(fs.existsSync(queue.jobFile(root, claim.jobId)), true);
  });

  for (const state of ['landed', 'canceled']) {
    test(`a ${state} resolve job is not reused`, () => {
      const { root, identity, candidate, seedResolve } = claimWorld();
      const resolve = seedResolve(identity.tip);
      queue.updateJob(root, resolve.id, { state, ...(state === 'canceled' ? { reason: 'superseded' } : {}) });
      const claim = queue.claimSyncJob(root, candidate(), identity);
      assert.strictEqual(claim.created, true, 'only an UNLANDED resolve job covers the tip');
      assert.notStrictEqual(claim.jobId, resolve.id);
      assert.strictEqual(claim.coveredBy, undefined);
      assert.strictEqual(queue.readJob(root, resolve.id).state, state);
    });
  }
});

// Acceptance, integration tier ("a queue intake closed switch for a landing queue",
// the four cases below): the switch as the RUNNING queue reads it — `readIntake` against a scratch
// repository's git config, a CLOSED queue refusing `land submit` and `land import` at their ONE shared
// seam (`lib/landing/submit.js#resolveOwnJob`), the runner's admission refusing a job queued after the
// switch while an older one still lands, and `land status` printing the switch.
//
// Moved verbatim out of the (now-deleted) `tests-integration/landing-intake.test.js` under the
// test-file-count ratchet, onto this file's own scratch-world registry. Everything runs on SCRATCH
// repositories under os.tmpdir() (tests/helpers/landing-world.js), with the host's global/system git
// config switched off and the sentinel gate fixture, never this repo's own suite. Nothing here sets git
// config on a real repository, and no case talks to CTM's ports.

describe('readIntake reads the switch from the queue repository’s git config', () => {
  test('unset is OPEN; closed/message/allow are read; `--get-all` and comma lists both split; `since` is persisted then cleared on reopen', () => {
    const repo = mkFreshRepo('landing-intake-config-');

    // Nothing configured is today's behaviour — open, no message, no allow list, no since.
    assert.deepStrictEqual(intake.readIntake(repo), { closed: false, message: null, allow: [], since: null }, 'unset intake is open');

    runOk(repo, ['config', 'landing.intake', 'closed']);
    runOk(repo, ['config', 'landing.intakemessage', 'Frozen for maintenance.']);
    runOk(repo, ['config', 'landing.intakeallow', 'export/* land-quarantine*']);
    runOk(repo, ['config', '--add', 'landing.intakeallow', 'release/*,hotfix/*']);

    const closed = intake.readIntake(repo);
    assert.strictEqual(closed.closed, true, 'landing.intake=closed closes it');
    assert.strictEqual(closed.message, 'Frozen for maintenance.');
    assert.deepStrictEqual(closed.allow, ['export/*', 'land-quarantine*', 'release/*', 'hotfix/*'], 'space-, comma-separated and --get-all values all split');
    assert.ok(closed.since && !Number.isNaN(Date.parse(closed.since)), `a first-observed-closed since is recorded: ${closed.since}`);

    // "since": persisted in the QUEUE'S OWN state dir (`<git-common-dir>/landing`), mtime-free, stable.
    const sinceFile = path.join(repo, '.git', 'landing', 'intake-since.json');
    assert.ok(fs.existsSync(sinceFile), `the observation is persisted at ${sinceFile}`);
    assert.strictEqual(intake.readIntake(repo).since, closed.since, 'a later read reuses the recorded time');

    // Prefer `landing.intakesince` (ISO) when the operator set it.
    runOk(repo, ['config', 'landing.intakesince', '2026-01-02T03:04:05.000Z']);
    assert.strictEqual(intake.readIntake(repo).since, '2026-01-02T03:04:05.000Z');
    runOk(repo, ['config', '--unset', 'landing.intakesince']);

    // Reopening clears the recorded observation, so the NEXT closure starts a fresh window.
    runOk(repo, ['config', '--unset', 'landing.intake']);
    const reopened = intake.readIntake(repo);
    assert.strictEqual(reopened.closed, false);
    assert.strictEqual(reopened.since, null);
    assert.strictEqual(fs.existsSync(sinceFile), false, 'reopening clears the since file');

    // `landing.intake` set to anything but `closed` is still open.
    runOk(repo, ['config', 'landing.intake', 'open']);
    assert.strictEqual(intake.readIntake(repo).closed, false);
  });
});

describe('a closed queue refuses a submit (CLI, MCP and forward import share this seam)', () => {
  test('`land submit` is refused intake_closed, writes no job, and records one refusal row', async () => {
    const world = mkWorld();
    const tip = makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    const wt1 = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    holdLease(world); // a live lease: the submit is a producer, and no runner drains the queue

    runOk(world.repo, ['config', 'landing.intake', 'closed']);
    runOk(world.repo, ['config', 'landing.intakemessage', 'Frozen for maintenance.']);

    const res = await landAsync(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-intake' });
    assert.strictEqual(res.code, 1, `a typed refusal exits 1: ${res.out}${res.err}`);
    const payload = payloadOf(res);
    assert.strictEqual(payload.ok, false);
    assert.strictEqual(payload.error.code, 'intake_closed');
    assert.match(payload.error.message, /Frozen for maintenance\./, 'the operator message is included');
    assert.match(payload.error.message, /land in the open-source repository instead/, 'the redirect is always present');

    assert.strictEqual(jobs(world).length, 0, 'a refused submit creates NO job file');
    assert.deepStrictEqual(queueOrder(world), [], 'nothing is enqueued');

    const refusals = refusalRows(world);
    assert.strictEqual(refusals.length, 1, JSON.stringify(metricLines(world)));
    assert.strictEqual(refusals[0].reason, 'intake_closed');
    assert.strictEqual(refusals[0].branch, 'b1');
    assert.strictEqual(refusals[0].session, 'session-intake');

    // The allowed branch is still taken while the same queue is closed.
    makeBranch(world.repo, 'export/keep', { 'k.txt': 'k\n' }, 'export: keep');
    const wtKeep = addWorktree(world.repo, path.join(world.dir, 'wt-keep'), 'export/keep');
    runOk(world.repo, ['config', 'landing.intakeallow', 'export/* land-quarantine*']);
    const allowed = await landAsync(world, wtKeep, ['submit', '--json'], { CTM_SESSION_ID: 'session-sync' });
    assert.strictEqual(allowed.code, 0, `an allowed glob is admitted: ${allowed.out}${allowed.err}`);
    const kept = payloadOf(allowed);
    assert.ok(kept.jobId, 'the allowed branch really queues');
    assert.strictEqual(jobs(world).length, 1);
    assert.strictEqual(refusalRows(world).length, 1, 'an admitted branch records no refusal');
    assert.strictEqual(jobById(world, kept.jobId).branch, 'export/keep');
  });

  test('an idempotent same-tip re-submit of a job created before the close still answers with that job', async () => {
    const world = mkWorld();
    const tip = makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    const wt1 = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    holdLease(world);

    const first = await landAsync(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-early' });
    assert.strictEqual(first.code, 0, first.err);
    const jobId = payloadOf(first).jobId;
    assert.strictEqual(jobById(world, jobId).tip, tip);

    // The switch flips AFTER the job exists — the job must keep answering for itself.
    runOk(world.repo, ['config', 'landing.intake', 'closed']);

    const again = await landAsync(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-early' });
    assert.strictEqual(again.code, 0, `a same-tip re-submit is not a refusal: ${again.out}${again.err}`);
    assert.strictEqual(payloadOf(again).jobId, jobId, 'the existing job is returned, not a new one');
    assert.strictEqual(jobs(world).length, 1, 'no second job is created');
    assert.strictEqual(refusalRows(world).length, 0, 'the idempotent path records no refusal');
  });

  test('the forward import path (`land import` → cmdImport → the same submit seam) refuses too', () => {
    const world = mkWorld();
    const tip = makeBranch(world.repo, 'fwd', { 'f.txt': 'f\n' }, 'fwd: add f');
    const config = loadTargetLandingConfig(world.repo);
    const packet = forward.buildPacket(world.repo, config, { jobId: 'fwd-job-1', base: world.base, tip, branch: 'fwd', session: 'session-fwd', boxId: 'box-b' });
    try {
      runOk(world.repo, ['config', 'landing.intake', 'closed']);
      runOk(world.repo, ['config', 'landing.intakemessage', 'Frozen for maintenance.']);

      const res = landSync(world, world.repo, ['import', '--repo', world.repo, '--bundle', packet.bundlePath, '--proofs', packet.packetPath, '--from', 'box-b', '--json']);
      assert.strictEqual(res.status, 1, `a refused import exits 1: ${res.stdout}${res.stderr}`);
      const payload = payloadOf(res);
      assert.strictEqual(payload.ok, false);
      assert.strictEqual(payload.error.code, 'intake_closed');
      assert.match(payload.error.message, /Frozen for maintenance\./);
      assert.match(payload.error.message, /land in the open-source repository instead/);

      assert.strictEqual(jobs(world).length, 0, 'a refused import creates NO job file');
      assert.strictEqual(refusalRows(world).filter((row) => row.reason === 'intake_closed').length, 1);
      // The transient inbox ref is cleaned up by the import's own `finally`.
      const refs = runOk(world.repo, ['for-each-ref', '--format=%(refname)', 'refs/landing/inbox/box-b']).trim();
      assert.strictEqual(refs, '', `no inbox ref survives a refusal: ${refs}`);
    } finally {
      for (const file of [packet.bundlePath, packet.packetPath]) fs.rmSync(file, { force: true });
    }
  });
});

describe('the runner refuses work queued after the switch and still lands older work', () => {
  test('takeNextBatch cancels a job queued after `since` on a non-allowed branch, drawing an older job first', () => {
    const world = mkWorld();
    const oldTip = makeBranch(world.repo, 'b-old', { 'old.txt': 'o\n' }, 'b-old: add old');
    const newTip = makeBranch(world.repo, 'b-new', { 'new.txt': 'n\n' }, 'b-new: add new');

    runOk(world.repo, ['config', 'landing.intake', 'closed']);
    // `since` ten minutes ago: the older job predates it, the newer one does not.
    runOk(world.repo, ['config', 'landing.intakesince', new Date(Date.now() - 600000).toISOString()]);
    const oldJob = seedJob(world, { branch: 'b-old', tip: oldTip, atMs: Date.now() - 3600000 });
    const lateJob = seedJob(world, { branch: 'b-new', tip: newTip, atMs: Date.now() });

    const taken = queue.takeNextBatch(landingDir(world), { targetTip: world.base, window: 1 });
    assert.deepStrictEqual(taken.map((job) => job.id), [oldJob.id], 'the older job is drawn and lands');

    const late = jobById(world, lateJob.id);
    assert.strictEqual(late.state, 'canceled', 'a late job is settled terminal, through the queue’s own API');
    assert.strictEqual(late.reason, 'intake_closed');
    assert.strictEqual(late.error.code, 'intake_closed');
    assert.match(late.error.message, /land in the open-source repository instead/);
    assert.strictEqual(jobs(world).length, 2, 'the late job is settled, never deleted');

    const row = metricLines(world).find((line) => line.event === 'intake_refused');
    assert.ok(row, `an intake_refused row is written: ${JSON.stringify(metricLines(world))}`);
    assert.strictEqual(row.jobId, lateJob.id);
    assert.strictEqual(row.branch, 'b-new');
    assert.deepStrictEqual(queueOrder(world), [oldJob.id], 'the terminal job is gone from the queue order');
  });

  test('with no `since`, only work queued after the runner first observed the close is late', () => {
    const world = mkWorld();
    const aTip = makeBranch(world.repo, 'b-a', { 'a.txt': 'a\n' }, 'b-a: add a');
    const bTip = makeBranch(world.repo, 'b-b', { 'b.txt': 'b\n' }, 'b-b: add b');

    runOk(world.repo, ['config', 'landing.intake', 'closed']); // no landing.intakesince, no recorded since yet
    const earlier = seedJob(world, { branch: 'b-a', tip: aTip, atMs: Date.now() - 60000 });

    // The FIRST read observes the close and records `since`; the earlier job predates that observation.
    const first = queue.takeNextBatch(landingDir(world), { targetTip: world.base, window: 1 });
    assert.deepStrictEqual(first.map((job) => job.id), [earlier.id], 'a job queued before the observation is not late');
    assert.ok(fs.existsSync(path.join(world.repo, '.git', 'landing', 'intake-since.json')), 'the observation is recorded');

    const late = seedJob(world, { branch: 'b-b', tip: bTip, atMs: Date.now() + 5000 });
    queue.takeNextBatch(landingDir(world), { targetTip: world.base, window: 1 });
    assert.strictEqual(jobById(world, late.id).state, 'canceled');
    assert.notStrictEqual(jobById(world, earlier.id).state, 'canceled', 'the earlier job is still landing');
  });
});

describe('`land status` shows the switch (text and --json), and nothing new while open', () => {
  test('a closed queue prints `intake: closed (since …)` and the allow globs; an open one prints neither', () => {
    const world = mkWorld();
    runOk(world.repo, ['config', 'landing.intake', 'closed']);
    runOk(world.repo, ['config', 'landing.intakesince', '2026-01-02T03:04:05.000Z']);
    runOk(world.repo, ['config', 'landing.intakeallow', 'export/*']);

    const text = landSync(world, world.repo, ['status']);
    assert.strictEqual(text.status, 0, text.stderr);
    assert.match(text.stdout, /^intake: closed \(since 2026-01-02T03:04:05\.000Z\)$/m);
    assert.match(text.stdout, /^intake allow: export\/\*$/m);

    const json = payloadOf(landSync(world, world.repo, ['status', '--json']));
    assert.strictEqual(json.intake.closed, true);
    assert.strictEqual(json.intake.since, '2026-01-02T03:04:05.000Z');
    assert.deepStrictEqual(json.intake.allow, ['export/*']);

    // Reopen: the payload gains no `intake` key and the text gains no line — byte-identical to before.
    runOk(world.repo, ['config', '--unset', 'landing.intake']);
    const openJson = payloadOf(landSync(world, world.repo, ['status', '--json']));
    assert.strictEqual(Object.hasOwn(openJson, 'intake'), false, 'an open queue carries no intake field');
    const openText = landSync(world, world.repo, ['status']);
    assert.strictEqual(/^intake/.test(openText.stdout), false, `an open queue prints no intake line:\n${openText.stdout}`);
    // The allow list is reported only while closed.
    runOk(world.repo, ['config', 'landing.intake', 'closed']);
    assert.strictEqual(/^intake allow/m.test(landSync(world, world.repo, ['status']).stdout), true);
  });
});

// --- The end-to-end half ------------------------------------------------------------
//
// A clean member can be starved by a conflicting sibling in the same draw: the draw goes down the
// gate-first path, where the land-first singleton fallback (`batch-runner/parts/02-fail-memo.js`) keeps
// the first member and requeues the rest (`singleton_fallback`), even though that member's own
// admission was clean.
//
// A member is handed to the gate-first path only when ITS OWN admission said so — never because a
// sibling did. The clean member must land in the SAME tick, and must never be a `singleton_fallback`
// casualty.
describe('a clean member is not starved by a conflicting sibling in one draw', () => {
  test('the clean member lands; the conflicting sibling is the only one gated', async () => {
    const world = mkWorld();
    // A moves `count.txt`; main then moves `count.txt` too, so A conflicts with the target — the
    // sibling that needs the gate-first path.
    const aTip = branchWith(world.repo, 'wp1-a', 'count.txt', 'A\n');
    advanceTarget(world, 'count.txt', 'M\n', 'main: move count');
    // B touches a brand-new file: clean against the target, merge-admissible.
    const bTip = branchWith(world.repo, 'wp1-b', 'wp1-b.txt', 'B\n');
    // Ids sort A before B, so the conflicting sibling is drawn first — the order the incident saw.
    seedJob(world, { id: '01wp1aaaaaaaaaaaaaaaaaa', branch: 'wp1-a', tip: aTip });
    const b = seedJob(world, { id: '01wp1bbbbbbbbbbbbbbbbbb', branch: 'wp1-b', tip: bTip });
    seedWindow(world, 8);

    const exit = await startLand(world, world.repo, ['run', '--once'], { LAND_TARGET_DIRTY_POLL_MS: '100' }).done;
    const rows = metricLines(world);
    const bRows = rows.filter((row) => row.jobId === b.id);

    assert.strictEqual(exit.code, 0, `land run --once must exit 0: ${exit.err && exit.err.slice(0, 800)}`);
    // The regression: B is not a singleton-fallback casualty of A's conflict.
    assert.ok(!bRows.some((row) => row.reason === 'singleton_fallback'),
      `the clean member must not be requeued behind its conflicting sibling: ${JSON.stringify(bRows)}`);
    // The outcome: B lands in this same tick.
    assert.strictEqual(jobById(world, b.id).state, 'landed',
      `the clean member must land: ${JSON.stringify(jobById(world, b.id))}`);
  });
});
