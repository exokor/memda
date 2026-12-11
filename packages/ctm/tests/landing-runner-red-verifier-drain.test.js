'use strict';
// Regression: a runner must not stop and
// report "queue is empty" while a runnable job is still queued, merely because a verifier run SETTLED
// while its own on-disk claim (`verifier-claim.json`, naming THIS process's live pid) was still present.
//
// The two readers of "is a verifier in flight" disagree about our OWN pid ON PURPOSE, and the bug is the
// window between them:
//
//   * `bin/land.js` takes with `batchRunner.takeOptions(ctx)` → `train-async.js#takeHold(ctx, …)`.
//     `takeHold` KEEPS `verifierHeld` while `verifierOwed(root)` is true, and `verifierOwed`
//     (`train-async.js:332-336`) is "the on-disk claim names a LIVE pid" — it does NOT exclude this
//     process's own pid. When the set is non-empty and nothing is provable, every runnable job is
//     excluded, so the take is EMPTY.
//   * `bin/land.js` then asks `batchRunner.idleWait(root)` = `train-async.js#idle(root)` ||
//     `merge-first.js#idleWait(root)`. The verifier half of that is `verifierInFlight()` (this process's
//     in-process `verifier.running`) and then `verifierClaim.foreignLive(root)`, which EXCLUDES this
//     process's own pid — so it answers NULL.
//   * `if (!idle) { … break; }` then exits the loop and prints `queue is empty` (`processed === 0`).
//
// `merge-first.js#verifierTick`'s settle chain must therefore RELEASE the claim before (or atomically
// with) clearing `verifier.running`/`verifier.tip`, so no take can observe "owed" while `idleWait` says
// "nothing to wait for". It must NOT be fixed by making `verifierOwed` ignore our own pid: that would let
// a draw start a gate-first train while our own verifier still gates.
//
// This file drives the REAL settle path (`verifierTick` → stubbed gate → `verifierSettled`) on a scratch
// repository, and samples the drain loop's own two reads at the instant the settle hands the claim back,
// rather than hand-building the window as the earlier draft did.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const queue = require('../lib/landing/queue');
const batchRunner = require('../lib/landing/batch-runner');
const mergeFirst = require('../lib/landing/merge-first');
const trainAsync = require('../lib/landing/train-async');
const verifierClaim = require('../lib/landing/verifier-claim');
const gate = require('../lib/landing/gate');
const { createWorldRegistry } = require('./helpers/landing-world');

const { mkWorld, seedJob, branchWith, advanceTarget, landingDir, runOk, cleanup, killChildren } = createWorldRegistry();

afterEach(async () => {
  mergeFirst.verifierReset();
  await killChildren();
});

after(async () => {
  await cleanup();
});

// A switch is read from the environment on every call, so a case saves and restores it itself.
function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

function ctxFor(world) {
  const root = landingDir(world);
  fs.mkdirSync(root, { recursive: true });
  return { cwd: world.repo, root, common: path.join(world.repo, '.git') };
}

// A repository whose fence is behind its tip: exactly the state that makes a verifier run due.
function dueWorld() {
  mergeFirst.verifierReset();
  const world = mkWorld();
  const ctx = ctxFor(world);
  runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
  const moved = advanceTarget(world, 'verified.txt', 'moved\n', 'main: the tip nobody has verified');
  return { world, ctx, moved };
}

// The gate, stubbed for the lifetime of one test only — its lifecycle is the subject here and a real
// landing gate is an hour.
function stubGate(t, runGate) {
  const saved = gate.runGate;
  t.after(() => { gate.runGate = saved; });
  gate.runGate = runGate;
}

function passingGate(gateCtx) {
  fs.writeFileSync(gateCtx.logFile, '[gate] fixture: not a real gate\n');
  return { verdict: 'PASS', reason: null, seconds: 1, dirtyPaths: [], logPath: gateCtx.logFile, hash: 'gates-hash', selection: null, shadow: null };
}

describe('a red verifier must not starve the drain loop', () => {
  test('the drain loop never sees "verifier owed" with "nothing to wait for" while a real verifier settles', async (t) => {
    const { world, ctx, moved } = dueWorld();
    const job = seedJob(world, { branch: 'feat-fix', tip: branchWith(world.repo, 'feat-fix', 'fix.txt', 'fix\n') });
    assert.deepStrictEqual(queue.peekRunnable(ctx.root, {}), [job.id], 'a runnable job is queued');

    // A gate we hold open: it makes the run deterministically IN FLIGHT (claim on disk, `verifier.running`
    // true) while the drain-loop reads below happen, so the sample is never a scheduling accident.
    let openGate;
    const gateOpened = new Promise((resolve) => { openGate = resolve; });
    let markGateReached;
    const gateReached = new Promise((resolve) => { markGateReached = resolve; });
    stubGate(t, async (gateCtx) => {
      fs.writeFileSync(gateCtx.logFile, '[gate] fixture: not a real gate\n');
      markGateReached();
      await gateOpened;
      return passingGate(gateCtx);
    });

    // The drain loop's two reads, exactly as `bin/land.js#drain` makes them (LAND_PROVEN_FIRST=0 is the
    // fixture default: the runnable job is unprovable, which is the incident's shape).
    function drainDecisions() {
      return withEnv('LAND_PROVEN_FIRST', '0', () => {
        const options = batchRunner.takeOptions(ctx);
        const drawn = queue.takeNextBatch(ctx.root, { ...options, targetTip: 'main', window: 8 });
        const idle = batchRunner.idleWait(ctx.root);
        return {
          owed: trainAsync.verifierOwed(ctx.root),
          options,
          drawn: drawn.map((member) => member.id),
          idle,
          wouldStop: drawn.length === 0 && !idle,
        };
      });
    }

    // Sample the drain loop's decisions at the instant the REAL settle chain hands the claim back — the
    // await `bin/land.js`'s next iteration would run through. This is the window: the old
    // order cleared `verifier.running` and only THEN awaited this release.
    const samples = [];
    const realRelease = verifierClaim.release;
    verifierClaim.release = async (root, pid) => {
      samples.push(drainDecisions());
      return realRelease.call(verifierClaim, root, pid);
    };
    t.after(() => { verifierClaim.release = realRelease; });

    // The REAL run: `verifierTick` acquires the claim and marks the run in flight synchronously, then
    // gates asynchronously (held open above).
    assert.strictEqual(mergeFirst.verifierTick(ctx, null), moved, 'the tick starts a run for the moved tip');
    const settled = mergeFirst.verifierSettled();
    assert.ok(settled, 'the run is in flight');

    await gateReached;
    assert.strictEqual(mergeFirst.verifierInFlight(), moved, 'this runner knows its own run is in flight');
    assert.strictEqual(verifierClaim.read(ctx.root).pid, process.pid, 'and its own claim is on disk');

    // While the run is in flight, a draw is refused `verifier_owed` — the REAL path (`train-async.js#tick`
    // → `refuseForVerifier`) that puts the member into `verifierHeld`, which is what makes the post-settle
    // take come back empty.
    const refused = await trainAsync.tick(ctx, [queue.readJob(ctx.root, job.id)], null, { once: true }, {
      admitInline: async () => ({ rest: [queue.readJob(ctx.root, job.id)], settled: [] }),
      runGateFirst: async () => { throw new Error('a verifier is owed: no gate may start'); },
      progress: () => {},
    });
    assert.strictEqual(refused.reason, 'verifier_owed', 'the draw was refused for the verifier');
    assert.strictEqual(queue.readJob(ctx.root, job.id).state, 'queued', 'the refusal requeued the member');
    assert.deepStrictEqual(queue.peekRunnable(ctx.root, {}), [job.id], 'and it is runnable again');

    // Let the run settle through the real chain (`… → streamRed.finishRun → verifierClaim.release → clear`).
    openGate();
    await settled;

    // At EVERY point the settle released our own claim, the drain loop still had a verifier to wait
    // for — it never saw "owed" with "nothing to wait for", so it never stopped with the job queued.
    const ownPidSamples = samples.filter((sample) => sample.owed);
    assert.ok(ownPidSamples.length >= 1, 'the settle released our own claim at least once');
    for (const sample of ownPidSamples) {
      assert.ok(sample.idle,
        `a runnable job (${job.id}) is queued: the settle must not clear the in-flight state before releasing `
        + `the claim. takeOptions.exclude=${JSON.stringify([...(sample.options.exclude || [])])} `
        + `drawn=${JSON.stringify(sample.drawn)} idleWait=${JSON.stringify(sample.idle)}`);
      assert.strictEqual(sample.wouldStop, false,
        `a runnable job (${job.id}) is queued: the runner must not stop and print "queue is empty". `
        + `takeOptions.exclude=${JSON.stringify([...(sample.options.exclude || [])])} `
        + `drawn=${JSON.stringify(sample.drawn)} idleWait=${JSON.stringify(sample.idle)}`);
    }

    // And once the settle is over, both readers agree there is nothing left in flight.
    assert.strictEqual(mergeFirst.verifierInFlight(), null, 'the run is over');
    assert.strictEqual(verifierClaim.read(ctx.root), null, 'and the claim is released');
  });
});
