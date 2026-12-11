'use strict';
// The drain loop's stop decisions, pinned by what `land run` DOES.
// tests/landing-runner-exclusive.test.js and tests/landing-verifier-nonblocking.test.js
// used to count `if (opts.once` in bin/land.js's text ("one `--once` stop"). A later refactor made the
// idle exit `if (opts.once || !queue.hasRepoTrustHolds(ctx.root)) break;` — the same stop decision, now
// spelled with `opts.once` — and both counts went red on main with no behaviour changed. These cases pin
// the behaviour the count stood for, so the next refactor of those lines is free to spell them differently:
//
//  `--once` with two queued jobs (window of one) runs exactly ONE train and exits: one job
//             landed, the other still queued and never started — no further stop and no further take.
//  `--once` on an empty queue stops AT the empty draw, gating nothing (not one idle poll later
//             through "lease lost", which is how a loop that skipped the stop would still end).
//  Without `--once` the runner drains every train and then exits by itself on the empty draw
//             (no trust hold waits) — the idle stop is still a stop.
//
// The deferral half (a `--once` pass that waits on its own verifier) stays in
// tests/landing-verifier-nonblocking.test.js, against drain-settle's real `observe()`.
//
// Scratch repositories only (tests/helpers/landing-world.js): no live repo, no live landing state, no CTM.

const { test, describe, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');

const { createWorldRegistry } = require('../tests/helpers/landing-world');
const {
  mkWorld, seedJob, branchWith, gateCount, jobById, startLand, landSync, waitTerminal, killChildren, cleanup,
} = createWorldRegistry();

// One window of one: two jobs are two trains, so "one train per `--once`" is observable.
const SERIAL_BATCH = { max: 1, waitSeconds: 0 };
const TERMINAL = new Set(['landed', 'failed', 'blocked', 'canceled']);

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

function twoJobs(world) {
  const a = seedJob(world, { branch: 'feat-a', tip: branchWith(world.repo, 'feat-a', 'a.txt', 'a\n') });
  const b = seedJob(world, { branch: 'feat-b', tip: branchWith(world.repo, 'feat-b', 'b.txt', 'b\n') });
  return [a, b];
}

describe('the drain loop stops where its contract says, whatever the lines are spelled like', () => {
  test('D-once-1: `land run --once` runs exactly one train, then stops — the second job is never started', async () => {
    const world = mkWorld({ batch: SERIAL_BATCH });
    const [first, second] = twoJobs(world);

    const run = landSync(world, world.repo, ['run', '--once']);
    assert.equal(run.status, 0, run.stderr);
    const landed = await waitTerminal(world, first.id);
    assert.equal(landed.state, 'landed', JSON.stringify(landed));

    const rest = jobById(world, second.id);
    assert.equal(rest.state, 'queued', `the --once pass took no second train: ${JSON.stringify(rest)}`);
    assert.equal(Boolean(rest.timestamps && rest.timestamps.started), false, 'and never started it');
  });

  test('D-once-2: `land run --once` on an empty queue exits at once and gates nothing', () => {
    const world = mkWorld({ batch: SERIAL_BATCH });
    const run = landSync(world, world.repo, ['run', '--once']);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(gateCount(world), 0, 'no gate ran');
    // The empty draw is the stop. A loop that skipped it would still end, one idle poll later, through
    // "lease lost" (onEmpty released the lease) — the wrong exit, and the one this case tells apart.
    assert.match(run.stderr, /queue is empty/, run.stderr);
    assert.doesNotMatch(run.stderr, /lease lost/, 'it stopped at the empty draw, not one poll later on a released lease');
  });

  test('D-once-3: `land run` without --once drains every train, then exits on its own at the empty draw', async () => {
    const world = mkWorld({ batch: SERIAL_BATCH });
    const jobs = twoJobs(world);

    const { done } = startLand(world, world.repo, ['run']);
    let timer;
    const bound = new Promise((resolve) => { timer = setTimeout(() => resolve(null), 120000); });
    const exit = await Promise.race([done, bound]);
    clearTimeout(timer);
    assert.ok(exit, 'the runner exited by itself once the queue was empty (no trust hold to wait for)');
    assert.equal(exit.code, 0, exit.err);
    assert.doesNotMatch(exit.err, /lease lost/, 'it stopped at the empty draw, not on a released lease');

    for (const job of jobs) {
      const settled = await waitTerminal(world, job.id);
      assert.ok(TERMINAL.has(settled.state), JSON.stringify(settled));
      assert.equal(settled.state, 'landed', `${job.id} landed in the one run: ${JSON.stringify(settled)}`);
    }
  });
});
