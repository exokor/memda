'use strict';
// Acceptance:
// A PASSed train refused because the target branch is checked out with LOCAL CHANGES is not
// stranded — the job is HELD with the PASS it already earned and lands by itself, with no new gate run
// and no resubmit, the moment those paths are clean.
//
// The measured damage this bounds: a job spent a long bounded span in a gate that
// PASSed, then `train.landTrain` refused `target_dirty` because a human had an edit in the way, and the
// job was finished TERMINAL `blocked/target_dirty` — a passing job thrown away over somebody's
// uncommitted file. The runner never cleans, stashes or resets that checkout, here or in production:
// the hold only WAITS, and the test proves the human's edit is still there while the runner waits.
//
// Scratch repositories under os.tmpdir() with the sentinel gate (never this repository's own suite),
// driven as real child processes; the only clock the cases depend on is the runner's own poll, which
// they lower to 200 ms through `LAND_TARGET_DIRTY_POLL_MS` (production default: 30 s).

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { createWorldRegistry } = require('../tests/helpers/landing-world');

const {
  mkWorld, makeBranch, addWorktree, runOk, gateCount, landingDir, jobs, jobsByArrival, queueOrder,
  metricLines, landAsync, payloadOf, waitUntil, waitTerminal, waitAllTerminal, waitNoRunner,
  seedJob, seedWindow, worktreeNames, killChildren, cleanup,
} = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// The runner re-takes every poll while a job is held; 200 ms keeps a case to a fraction of a second
// instead of waiting out the production 30 s between looks.
const POLL = { LAND_TARGET_DIRTY_POLL_MS: '200' };

function jobFile(world, id) {
  return jobs(world).find((job) => job.id === id) || null;
}

// A HELD job is `queued`, so `waitTerminal` cannot see it: the hold is its own observable state.
// The hold is complete only when BOTH halves exist: queue-requeue writes the job file first and
// appends its `target_dirty_hold` metrics row after, so polling the job file alone raced the row.
async function waitHeld(world, id, timeoutMs = 60000) {
  return waitUntil(() => {
    const job = jobFile(world, id);
    if (!job || job.retryAfterTargetClean !== true) return null;
    return metricLines(world).some((row) => row.event === 'target_dirty_hold' && row.jobId === id) ? job : null;
  }, timeoutMs, `job ${id} to be HELD on the dirty target checkout`);
}

// The detached runner's own progress lines (`landing/logs/runner-*.log`): the human-readable record of
// what the runner did while it waited.
function runnerLogText(world) {
  const dir = path.join(landingDir(world), 'logs');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.startsWith('runner-') && name.endsWith('.log'));
  } catch (error) {
    /* expected: no runner has been spawned in this world yet */
    return '';
  }
  return names.sort().map((name) => fs.readFileSync(path.join(dir, name), 'utf8')).join('\n');
}

function targetTip(world) {
  return runOk(world.repo, ['rev-parse', 'main']).trim();
}

describe('a dirty checkout holds a PASSed job instead of stranding it', () => {
  test('the job is HELD (not blocked) and then lands from its cached PASS: no new gate, no resubmit', async () => {
    const world = mkWorld();
    makeBranch(world.repo, 'b1', { 'count.txt': 'base\none\n' }, 'b1: append one');
    const wt1 = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

    // A human's uncommitted edit on the checked-out target, overlapping the train's own file.
    fs.appendFileSync(path.join(world.repo, 'count.txt'), 'local-edit\n');

    const submit = await landAsync(world, wt1, ['submit', '--json'], POLL);
    assert.strictEqual(submit.code, 0, submit.err);
    const id = payloadOf(submit).jobId;

    const held = await waitHeld(world, id);
    assert.strictEqual(held.state, 'queued', 'a held job is back in the queue, never terminal');
    assert.strictEqual(held.reason, null, 'a hold is not a failure');
    assert.strictEqual(held.holdReason, 'target_dirty');
    assert.deepStrictEqual(held.holdPaths, ['count.txt'], 'the paths git named are the ones to clean');
    assert.ok(Number.isFinite(Date.parse(held.heldSince)), `the hold is stamped: ${held.heldSince}`);
    assert.strictEqual(held.verdict, 'PASS', 'the gate PASSED; the landing is what refused');
    assert.strictEqual(held.starts.count, 0, 'a non-verdict requeue refunds the start it consumed');
    assert.ok(queueOrder(world).includes(id), 'the held job keeps its place in the queue');
    assert.ok(
      metricLines(world).some((row) => row.event === 'target_dirty_hold' && row.jobId === id),
      'the hold is one countable metrics row',
    );
    // The whole point: nothing about this job is terminal, and nobody was told it failed.
    assert.ok(!metricLines(world).some((row) => row.to === 'blocked'), 'no blocked transition was ever written');

    // Nothing landed, no second gate, and the human's edit is UNTOUCHED — the runner waits, it never
    // cleans, stashes or resets a checkout that is not its own.
    assert.strictEqual(targetTip(world), world.base, 'the target did not move');
    assert.strictEqual(gateCount(world), 1, 'the cached train PASS is the only gate');
    assert.strictEqual(fs.readFileSync(path.join(world.repo, 'count.txt'), 'utf8'), 'base\nlocal-edit\n');

    // The runner says what it is waiting for, and never says the job failed.
    await waitUntil(() => /held \(target_dirty\)/.test(runnerLogText(world)), 30000, 'the runner to report the hold');
    assert.match(runnerLogText(world), /job \S+: target worktree has local changes overlapping the train \(count\.txt\)/);
    assert.doesNotMatch(runnerLogText(world), /job \S+: blocked/);

    // Clean the checkout — the ONE thing that releases the hold — and the runner (already waiting, lease
    // in hand) lands the SAME job. `LAND_TARGET_DIRTY_HOLD` never required a resubmit.
    runOk(world.repo, ['checkout', '--', 'count.txt']);
    const job = await waitTerminal(world, id);
    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(jobsByArrival(world).length, 1, 'the same job landed — nothing was resubmitted');
    assert.strictEqual(gateCount(world), 1, 'the cached PASS landed it: no new gate run');
    assert.strictEqual(job.reason, null);
    assert.strictEqual(job.starts.count, 1, 'the re-attempt is a fresh start on the same tip');
    assert.strictEqual(targetTip(world), job.train, 'the target is the train the gate approved');
    assert.strictEqual(runOk(world.repo, ['show', 'main:count.txt']), 'base\none\n', 'the branch content landed');
    assert.deepStrictEqual(worktreeNames(world), ['repo', 'wt-b1'], 'no train worktree is left behind');
  });

  test('the checkout is only waited for: an UNRELATED local change never holds the job', async () => {
    const world = mkWorld();
    makeBranch(world.repo, 'b1', { 'b1.txt': 'one\n' }, 'b1: add b1');
    const wt1 = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    // A human edit in a file the train does not touch: git would fast-forward over it happily, so no
    // hold may be manufactured for it (the overlap test is git's own, not a guess).
    fs.appendFileSync(path.join(world.repo, 'count.txt'), 'local-edit\n');

    const submit = await landAsync(world, wt1, ['submit', '--json'], POLL);
    assert.strictEqual(submit.code, 0, submit.err);
    const job = await waitTerminal(world, payloadOf(submit).jobId);
    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.holdReason, undefined, 'no hold was written for a non-overlapping edit');
    assert.strictEqual(job.starts.count, 1, 'the job ran once, unheld');
  });

  test('LAND_TARGET_DIRTY_HOLD=0 restores the terminal blocked/target_dirty write', async () => {
    const world = mkWorld();
    makeBranch(world.repo, 'b1', { 'count.txt': 'base\none\n' }, 'b1: append one');
    const wt1 = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    fs.appendFileSync(path.join(world.repo, 'count.txt'), 'local-edit\n');

    const submit = await landAsync(world, wt1, ['submit', '--json'], { ...POLL, LAND_TARGET_DIRTY_HOLD: '0' });
    assert.strictEqual(submit.code, 0, submit.err);
    const blocked = await waitTerminal(world, payloadOf(submit).jobId);
    assert.strictEqual(blocked.state, 'blocked');
    assert.strictEqual(blocked.reason, 'target_dirty');
    assert.deepStrictEqual(blocked.paths, ['count.txt'], 'the earlier record names the paths it refused on');
    assert.strictEqual(blocked.verdict, 'PASS');
    assert.strictEqual(blocked.retryAfterTargetClean, undefined, 'the flag off means no hold marker at all');
    // `finishJobLocked` writes the job FILE and then `queue.json`, both under the queue mutex: the job
    // file reaching `blocked` is the terminal state, and the order write is the second half of it.
    await waitUntil(() => !queueOrder(world).includes(blocked.id), 30000, 'the blocked job to leave queue.json');
    assert.ok(!metricLines(world).some((row) => row.event === 'target_dirty_hold'), 'and no hold row is written');
    assert.strictEqual(targetTip(world), world.base);
  });
});

describe("the batch path holds every member of a refused train", () => {
  test('a train refused on a dirty checkout holds all members and lands them after cleanup with no new gate', async () => {
    const world = mkWorld();
    seedWindow(world, 2);
    // Member 1 (seeded, so both are in the queue before the runner's first look) edits `count.txt`;
    // member 2 is a real submit adding a file of its own. The train therefore CONTAINS `count.txt`,
    // which is exactly the path a human has modified on main.
    const tip1 = makeBranch(world.repo, 'b1', { 'count.txt': 'base\none\n' }, 'b1: append one');
    const first = seedJob(world, { branch: 'b1', tip: tip1, atMs: Date.now() - 60000 });
    makeBranch(world.repo, 'b2', { 'b2.txt': 'two\n' }, 'b2: add b2');
    const wt2 = addWorktree(world.repo, path.join(world.dir, 'wt-b2'), 'b2');

    fs.appendFileSync(path.join(world.repo, 'count.txt'), 'local-edit\n');
    const submit = await landAsync(world, wt2, ['submit', '--json'], POLL);
    assert.strictEqual(submit.code, 0, submit.err);
    const second = payloadOf(submit).jobId;

    // BOTH members of the refused train are held — the batch path holds the train, not just its head.
    const heldFirst = await waitHeld(world, first.id);
    const heldSecond = await waitHeld(world, second);
    for (const held of [heldFirst, heldSecond]) {
      assert.strictEqual(held.state, 'queued', `${held.id} is held, not terminal`);
      assert.strictEqual(held.holdReason, 'target_dirty');
      assert.deepStrictEqual(held.holdPaths, ['count.txt'], `${held.id} names the path to clean`);
      assert.strictEqual(held.verdict, 'PASS', `${held.id} keeps the train's PASS`);
      assert.strictEqual(held.starts.count, 0, `${held.id} did not spend a start on the hold`);
      assert.ok(queueOrder(world).includes(held.id), `${held.id} keeps its place in the queue`);
    }
    assert.strictEqual(gateCount(world), 1, 'one gate for the whole train, and the hold ran no second');
    assert.strictEqual(targetTip(world), world.base, 'nothing landed');
    assert.strictEqual(fs.readFileSync(path.join(world.repo, 'count.txt'), 'utf8'), 'base\nlocal-edit\n');
    assert.ok(
      metricLines(world).filter((row) => row.event === 'target_dirty_hold').length === 2,
      'one hold row per member, so the metrics stream counts both',
    );

    runOk(world.repo, ['checkout', '--', 'count.txt']);
    const all = await waitAllTerminal(world);
    assert.strictEqual(all.length, 2, 'both members landed as themselves — no resubmit minted a job');
    for (const job of all) {
      assert.strictEqual(job.state, 'landed', `${job.id}: ${JSON.stringify(job)}`);
      assert.strictEqual(job.reason, null);
    }
    assert.strictEqual(gateCount(world), 1, 'the cached train PASS landed both: no new gate run');
    assert.strictEqual(new Set(all.map((job) => job.train)).size, 1, 'both members landed the same train');
    assert.strictEqual(targetTip(world), all[0].train);
    assert.strictEqual(runOk(world.repo, ['show', 'main:count.txt']), 'base\none\n');
    assert.strictEqual(runOk(world.repo, ['show', 'main:b2.txt']), 'two\n');
    await waitNoRunner(world);
  });
});
