'use strict';
// Acceptance:
// A newer commit on the same branch from the same CTM session is not a second job — it re-tips
// the session's own QUEUED job in place, chains a NEW job behind its RUNNING one, or is
// refused with `tip_not_descendant` when the branch was rewritten. `duplicate_submitter` is
// retired. The refusal events go through the same `{event:'refused'}` writer as before.
//
// The scratch world, the sentinel readers, the queue-state readers and the CLI drivers come from
// tests/helpers/landing-world.js; this file owns its own registry, so its temp dirs and spawned
// children are cleaned up by ITS hooks only.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const queue = require('../lib/landing/queue');
const { createWorldRegistry } = require('../tests/helpers/landing-world');
const { waitFor: waitForCondition } = require('../../../tools/wait-for');
const { sampleProcessBirth } = require('../lib/process-birth');

const {
  mkWorld, makeBranch, commitFile, addWorktree, runOk,
  sentinelPath, gateCount, waitUntil, releaseGates, waitAllTerminal,
  landingDir, jobs, jobById, queueOrder, metricLines, refusalRows,
  landAsync, payloadOf, holdLease, advanceTarget, seedJob,
  killChildren, cleanup,
} = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

describe('a newer tip of the same branch joins the session’s own job', () => {
  test('a newer tip re-tips the session’s own QUEUED job (same id, same place, one retipped row)', async () => {
    const world = mkWorld();
    const X = makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    const wt1 = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    holdLease(world);

    const first = await landAsync(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-retip' });
    assert.strictEqual(first.code, 0, first.err);
    const jobId = payloadOf(first).jobId;
    assert.strictEqual(jobById(world, jobId).state, 'queued');
    const orderBefore = queueOrder(world).slice();

    const Y = commitFile(wt1, 'b.txt', 'two\n', 'b1: move the tip');

    const second = await landAsync(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-retip' });
    assert.strictEqual(second.code, 0, `a re-tip must succeed: ${second.out}${second.err}`);
    const payload = payloadOf(second);
    assert.strictEqual(payload.jobId, jobId, 'a re-tip keeps the job id');
    assert.deepStrictEqual(payload.retipped, { from: X, to: Y });
    assert.strictEqual(typeof payload.next_step, 'string');
    assert.ok(payload.next_step.length > 0, 'every successful submit states the next step');

    const job = jobById(world, jobId);
    assert.strictEqual(job.tip, Y, 'the job file carries the new tip');
    assert.strictEqual(job.tipHistory.length, 1, JSON.stringify(job.tipHistory));
    assert.strictEqual(job.tipHistory[0].tip, X, 'the superseded tip is recorded');
    assert.deepStrictEqual(queueOrder(world), orderBefore, 'the re-tip keeps the queue order');
    assert.strictEqual(jobs(world).length, 1, 'a re-tip writes no second job');

    const retips = metricLines(world).filter((row) => row.event === 'retipped');
    assert.strictEqual(retips.length, 1, JSON.stringify(metricLines(world)));
    assert.strictEqual(retips[0].contract, 2);
    assert.strictEqual(retips[0].jobId, jobId);
    assert.strictEqual(retips[0].from, X);
    assert.strictEqual(retips[0].to, Y);
    assert.strictEqual(retips[0].session, 'session-retip');
    assert.strictEqual(typeof retips[0].at, 'string');
    assert.deepStrictEqual(refusalRows(world), [], 'a re-tip is not a refusal');
  });

  test('a newer tip while the job is IN PROGRESS chains a new job behind it, and the pair lands as a fast-forward', async () => {
    const world = mkWorld();
    const X = makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    const wt1 = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

    fs.writeFileSync(sentinelPath(world, 'hold'), '');
    fs.writeFileSync(sentinelPath(world, 'release-count'), '0\n');
    const first = await landAsync(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-chain' });
    assert.strictEqual(first.code, 0, first.err);
    const jobId = payloadOf(first).jobId;
    await waitUntil(() => gateCount(world) >= 1, 60000, 'gate 1');
    assert.strictEqual(jobById(world, jobId).state, 'in_progress');

    const Y = commitFile(wt1, 'b.txt', 'two\n', 'b1: move the tip while gating');

    const second = await landAsync(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-chain' });
    assert.strictEqual(second.code, 0, `a chain must succeed: ${second.out}${second.err}`);
    const payload = payloadOf(second);
    assert.notStrictEqual(payload.jobId, jobId, 'a chain is a NEW job, never a mutated in-progress one');
    assert.strictEqual(payload.chainedAfter, jobId);
    assert.strictEqual(jobById(world, jobId).tip, X, 'an in-progress job’s tip is never mutated');

    const chained = metricLines(world).filter((row) => row.event === 'chained');
    assert.strictEqual(chained.length, 1, JSON.stringify(metricLines(world)));
    assert.strictEqual(chained[0].jobId, payload.jobId);
    assert.strictEqual(chained[0].after, jobId);
    assert.strictEqual(chained[0].session, 'session-chain');

    releaseGates(world);
    const all = await waitAllTerminal(world);
    assert.strictEqual(all.length, 2, JSON.stringify(all.map((job) => [job.id, job.state])));
    for (const job of all) assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'refs/heads/main']).trim(), Y, 'the target is at the chained tip');
    assert.strictEqual(
      runOk(world.repo, ['log', '--merges', '--format=%H', `${X}..${Y}`]).trim(),
      '',
      'the chained job lands as a fast-forward — no merge commit between X and Y',
    );
  });

  test('a rewritten (non-descendant) tip is refused tip_not_descendant with the exact next step', async () => {
    const world = mkWorld();
    const X = makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    const wt1 = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    holdLease(world);

    const first = await landAsync(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-amend' });
    assert.strictEqual(first.code, 0, first.err);
    const jobId = payloadOf(first).jobId;

    // Amend X to X′: X′ has the same parent as X, so X is NOT an ancestor of the new tip.
    runOk(wt1, ['commit', '--amend', '-q', '-m', 'b1: amended under the queue']);
    assert.notStrictEqual(runOk(wt1, ['rev-parse', 'HEAD']).trim(), X);

    const second = await landAsync(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-amend' });
    assert.strictEqual(second.code, 1, `expected exit 1: ${second.out}${second.err}`);
    const payload = payloadOf(second);
    assert.strictEqual(payload.ok, false);
    assert.strictEqual(payload.error.code, 'tip_not_descendant');
    assert.strictEqual(payload.error.jobId, jobId);
    assert.strictEqual(payload.error.state, 'queued');
    assert.strictEqual(payload.error.tip, X);
    assert.ok(payload.error.next_step.includes(`land cancel ${jobId}`), payload.error.next_step);
    assert.match(payload.error.next_step, /submit a commit built on /);

    assert.strictEqual(jobs(world).length, 1, 'the refused submit enqueues nothing');
    assert.strictEqual(jobById(world, jobId).tip, X, 'the queued job is untouched');

    const refusals = refusalRows(world);
    assert.strictEqual(refusals.length, 1, JSON.stringify(metricLines(world)));
    assert.strictEqual(refusals[0].reason, 'tip_not_descendant');
    assert.strictEqual(refusals[0].session, 'session-amend');
    assert.strictEqual(refusals[0].branch, 'b1');
  });

  test('retipQueuedJob declines a job that is no longer queued and writes nothing', () => {
    const world = mkWorld();
    const job = seedJob(world, { branch: 'b1', tip: 'a'.repeat(40) });
    queue.updateJob(landingDir(world), job.id, { state: 'in_progress' });

    const file = queue.jobFile(landingDir(world), job.id);
    const before = fs.readFileSync(file, 'utf8');
    const result = queue.retipQueuedJob(landingDir(world), job.id, {
      newTip: 'b'.repeat(40), title: 're-tip', conflictPreview: null,
    });

    assert.deepStrictEqual(result, { ok: false, state: 'in_progress' });
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before, 'the in-progress job file is byte-identical');
    assert.deepStrictEqual(metricLines(world).filter((row) => row.event === 'retipped'), []);
  });

  test('a DIFFERENT session submitting the same branch queues its own job (no re-tip)', async () => {
    const world = mkWorld();
    makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    const wt1 = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    holdLease(world);

    const first = await landAsync(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-own' });
    assert.strictEqual(first.code, 0, first.err);
    const ownJobId = payloadOf(first).jobId;
    const X = jobById(world, ownJobId).tip;

    const Y = commitFile(wt1, 'b.txt', 'two\n', 'b1: another commit');
    const second = await landAsync(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-other' });
    assert.strictEqual(second.code, 0, second.err);
    const payload = payloadOf(second);
    assert.notStrictEqual(payload.jobId, ownJobId, 'another session’s job is never re-tipped');
    assert.strictEqual(payload.retipped, undefined);
    assert.strictEqual(payload.chainedAfter, undefined);
    assert.strictEqual(jobs(world).length, 2);
    assert.strictEqual(jobById(world, ownJobId).tip, X, 'the first session’s job is untouched');
    assert.strictEqual(jobById(world, payload.jobId).tip, Y);
    assert.deepStrictEqual(
      metricLines(world).filter((row) => row.event === 'retipped' || row.event === 'chained'),
      [],
    );
  });

  test('a re-tip that conflicts with the target on an uncovered path is refused and leaves the queued job alone', async () => {
    const world = mkWorld();
    const X = makeBranch(world.repo, 'b1', { 'c.txt': 'one\n' }, 'b1: add c');
    const wt1 = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    holdLease(world);

    const first = await landAsync(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-conflict' });
    assert.strictEqual(first.code, 0, first.err);
    const jobId = payloadOf(first).jobId;

    // Move the target under the queued job, then change count.txt on the branch: the re-tip now
    // conflicts with main on count.txt, which no regenerate/refresh entry covers.
    advanceTarget(world, 'count.txt', 'main moved\n', 'main: move count');
    commitFile(wt1, 'count.txt', 'branch\n', 'b1: change count');

    const second = await landAsync(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-conflict' });
    assert.strictEqual(second.code, 3, `expected the conflict refusal: ${second.out}${second.err}`);
    const payload = payloadOf(second);
    assert.strictEqual(payload.ok, false);
    assert.strictEqual(payload.error, 'conflict_at_submit');
    assert.deepStrictEqual(payload.uncovered, ['count.txt']);

    const job = jobById(world, jobId);
    assert.strictEqual(job.tip, X, 'the refused re-tip does not move the queued job');
    assert.strictEqual(job.tipHistory, undefined);
    assert.strictEqual(jobs(world).length, 1);
    const refusals = refusalRows(world);
    assert.strictEqual(refusals.length, 1, JSON.stringify(metricLines(world)));
    assert.strictEqual(refusals[0].reason, 'conflict_at_submit');
  });

  test('ten sequential descendant submits stay one job; the tip history records every supersession', async () => {
    const world = mkWorld();
    makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    const wt1 = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    holdLease(world);

    const first = await landAsync(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-many' });
    assert.strictEqual(first.code, 0, first.err);
    const jobId = payloadOf(first).jobId;

    let last = jobById(world, jobId).tip;
    for (let index = 1; index <= 9; index += 1) {
      last = commitFile(wt1, 'm.txt', `v${index}\n`, `b1: move ${index}`);
      const res = await landAsync(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-many' });
      assert.strictEqual(res.code, 0, `submit ${index}: ${res.out}${res.err}`);
      assert.strictEqual(payloadOf(res).jobId, jobId, `submit ${index} keeps the job id`);
    }

    assert.strictEqual(jobs(world).length, 1, 'ten submits, one job');
    const job = jobById(world, jobId);
    assert.strictEqual(job.tip, last, 'the job carries the last tip');
    assert.strictEqual(job.tipHistory.length, 9, JSON.stringify(job.tipHistory.map((entry) => entry.tip)));
    assert.deepStrictEqual(queueOrder(world), [jobId], 'one job, one queue entry');
  });

  test('a third submit that descends a chained job re-tips THAT job, not the running one', async () => {
    const world = mkWorld();
    makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    const wt1 = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

    // Hold the gate so the first job stays `in_progress` for the whole scenario.
    fs.writeFileSync(sentinelPath(world, 'hold'), '');
    fs.writeFileSync(sentinelPath(world, 'release-count'), '0\n');
    const first = await landAsync(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-ac0h' });
    assert.strictEqual(first.code, 0, first.err);
    const A = payloadOf(first).jobId;
    await waitUntil(() => gateCount(world) >= 1, 60000, 'gate 1');
    assert.strictEqual(jobById(world, A).state, 'in_progress');

    // Y on top of A's tip: the session's job A is already running, so this CHAINS job B behind it.
    const Y = commitFile(wt1, 'b.txt', 'two\n', 'b1: move the tip while gating');
    const second = await landAsync(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-ac0h' });
    assert.strictEqual(second.code, 0, `a chain must succeed: ${second.out}${second.err}`);
    const chained = payloadOf(second);
    const B = chained.jobId;
    assert.notStrictEqual(B, A, 'the chain is a NEW job');
    assert.strictEqual(chained.chainedAfter, A, 'B chains after the running job A');

    // Z on top of Y: `ownActiveJob` returns the session's NEWEST job — B — so B is re-tipped in place.
    const Z = commitFile(wt1, 'c.txt', 'three\n', 'b1: move again');
    const third = await landAsync(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-ac0h' });
    assert.strictEqual(third.code, 0, `a re-tip of the chained job must succeed: ${third.out}${third.err}`);
    const payload = payloadOf(third);
    assert.strictEqual(payload.jobId, B, 'the chained job is re-tipped, never a third job behind A');
    assert.deepStrictEqual(payload.retipped, { from: Y, to: Z });

    const jobB = jobById(world, B);
    assert.strictEqual(jobB.tip, Z, 'B carries the new tip');
    assert.strictEqual(jobB.tipHistory.length, 1, JSON.stringify(jobB.tipHistory));
    assert.strictEqual(jobB.tipHistory[0].tip, Y, 'the superseded Y is recorded');
    assert.strictEqual(jobById(world, A).state, 'in_progress', 'A is still the running job');
    assert.strictEqual(jobs(world).length, 2, JSON.stringify(jobs(world).map((job) => [job.id, job.state])));

    releaseGates(world);
    const all = await waitAllTerminal(world);
    assert.strictEqual(all.length, 2, JSON.stringify(all.map((job) => [job.id, job.state])));
    for (const job of all) assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'refs/heads/main']).trim(), Z, 'the target ends at Z');
  });

  test('fixture teardown joins its recorded runner before removing the scratch world', async (t) => {
    const owned = createWorldRegistry();
    const world = owned.mkWorld();
    let pids = [];
    const allDead = async () => {
      for (const pid of pids) if ((await sampleProcessBirth(pid)).state !== 'dead') return false;
      return true;
    };
    t.after(async () => {
      if (fs.existsSync(world.sentinelDir)) owned.releaseGates(world);
      await waitForCondition(allDead, { label: 'the regression fixture runner to exit' });
      await owned.cleanup();
    });
    owned.makeBranch(world.repo, 'cleanup-branch', { 'cleanup.txt': 'owned\n' }, 'owned cleanup work');
    const worktree = owned.addWorktree(world.repo, path.join(world.dir, 'cleanup-worktree'), 'cleanup-branch');
    fs.writeFileSync(owned.sentinelPath(world, 'hold'), '');
    fs.writeFileSync(owned.sentinelPath(world, 'release-count'), '0\n');
    const submitted = await owned.landAsync(world, worktree, ['submit', '--json'], { CTM_SESSION_ID: 'cleanup-regression' });
    assert.strictEqual(submitted.code, 0, submitted.err);
    await waitForCondition(() => owned.gateCount(world) >= 1 && owned.runnerPids(world).length > 0,
      { label: 'the held gate and its recorded runner' });
    pids = owned.runnerPids(world).map(Number);
    assert.ok(pids.length > 0);
    const closing = owned.cleanup();
    assert.strictEqual(fs.existsSync(world.dir), true, 'owned work keeps the directory until the exit barrier');
    await closing;
    assert.strictEqual(await allDead(), true, 'native death is established before directory removal');
    assert.strictEqual(fs.existsSync(world.dir), false);
  });

});
