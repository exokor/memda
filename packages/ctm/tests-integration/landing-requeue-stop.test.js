'use strict';
// Acceptance:
//   Incident — an old-code runner kept gating job 01m0job000000000000 on base d1e2f3a4b5c6 for
// 77+ minutes after main had moved, and a PASS on a moved target only re-gates.
//
// Adds a THIRD stop kind — `requeue` — whose settlement is "every member of the aborted train goes
// back to `queued` at the SAME attempt, its start REFUNDED, no preemption counted, no failed row", and
// the handing-off runner's automatic stale-train requeue (`lib/landing/handoff-requeue.js`).
//
// Where each case is driven, and why:
//   * deterministic half: `batchRunner.runTrain` IN PROCESS on a scratch world with the sentinel
//     gate (the pattern tests-integration/landing-batch-withdraw.test.js uses — `configure` for the
//     runner's own helpers, a real repository for the train build, the runner's own abort signal fired by
//     the case). This is where "same attempt / starts refunded / no preemption / no failed row" is
//     asserted without racing a live runner.
//   * CLI half: the real `land requeue <job>` against a real 2-member train driven as a child
//     process — the request is written under the queue mutex, the runner's heartbeat aborts the gate, and
//     the durable metrics stream carries `reason: 'requeued'` for the requested member.
//   * The handoff decision is exercised through `maybeRequeueStaleTrain` on real queue
//     files (the integration write), with the flag read from the injected `env` (no `process.env`
//     mutation, no shrunk production timeout).
//
// Everything runs on SCRATCH repositories under os.tmpdir() with their own identity and the host's
// global/system git config switched off; the gate is `fixtures/landing/gate-sentinel.sh`, never this
// repository's own suite.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const queue = require('../lib/landing/queue');
const batchRunner = require('../lib/landing/batch-runner');
const stop = require('../lib/landing/stop');
const { maybeRequeueStaleTrain } = require('../lib/landing/handoff-requeue');
const { createWorldRegistry } = require('../tests/helpers/landing-world');

const {
  mkWorld, makeBranch, addWorktree, waitUntil, seedWindow, sentinelPath, releaseGates, gateCount,
  landAsync, startLand, payloadOf, waitAllTerminal, waitNoRunner, leasePathOf,
  seedJob, branchWith, killChildren, cleanup,
} = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// --- helpers -------------------------------------------------------------------------------------

// The sentinel gate reads `$LAND_SENTINEL_DIR`, which `landEnv` exports to CLI CHILDREN only, and the
// land-first admission is ON in source — so a case that drives the runner IN PROCESS sets both here for
// its own length and restores them after.
function sentinelEnvForProcess(world) {
  const saved = { sentinelDir: process.env.LAND_SENTINEL_DIR, landFirst: process.env.LAND_FIRST };
  process.env.LAND_SENTINEL_DIR = world.sentinelDir;
  process.env.LAND_FIRST = '0';
  return () => {
    if (saved.sentinelDir === undefined) delete process.env.LAND_SENTINEL_DIR;
    else process.env.LAND_SENTINEL_DIR = saved.sentinelDir;
    if (saved.landFirst === undefined) delete process.env.LAND_FIRST;
    else process.env.LAND_FIRST = saved.landFirst;
  };
}

function runnerCtx(world) {
  return { cwd: world.repo, top: world.repo, common: path.join(world.repo, '.git'), root: landingDir(world) };
}

function landingDir(world) {
  return path.join(world.repo, '.git', 'landing');
}

function jobById(world, id) {
  return queue.readJob(landingDir(world), id);
}

// The runner's own helpers, as bin/land.js hands them over (the pattern landing-batch-withdraw.test.js
// uses). `runJob` (the SINGLETON tail of a bisection) requeues through the real `queue.requeueHalf`, so a
// draw that reached it comes back to the queue instead of hanging; none of the cases below reach it.
function configureTrainRunner(progress) {
  batchRunner.configure({
    progress: (line) => progress.push(String(line)),
    submitterWorkdir: (ctx, job) => (job && job.submittedBy && job.submittedBy.cwd) || ctx.cwd,
    runJob: async (ctx, job) => {
      progress.push(`stub runJob ${job.id}`);
      queue.requeueHalf(ctx.root, [job], {
        batchId: (job.batch && job.batch.id) || job.id,
        attempt: (job.batch && job.batch.attempt) || 1,
        reason: 'withdrawn',
      });
      return null;
    },
    gateSelectionTelemetry: () => null,
    sweepConflictPreviews: () => 0,
    branchRef: (name) => `refs/heads/${name}`,
    delay: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    afterTrainLanded: async () => {},
  });
}

// A world with two queued members and its window seeded to 2, so the next draw is a TRAIN. `hold` keeps
// the gate open until the case releases it, which is what leaves the requeue a window to land in.
function twoMemberWorld() {
  const world = mkWorld();
  seedWindow(world, 2);
  fs.writeFileSync(sentinelPath(world, 'hold'), '');
  fs.writeFileSync(sentinelPath(world, 'release-count'), '0\n');
  const ids = ['r13a', 'r13b'].map((name, index) => {
    const tip = branchWith(world.repo, name, `${name}.txt`, `${name}\n`);
    return seedJob(world, { branch: name, tip, atMs: Date.now() - 20000 + index * 1000 }).id;
  });
  return { world, ids };
}

// Take the draw and start the train, returning as soon as its gate is really spawned (the sentinel's
// counter is the witness). The controller is the runner's own abort signal, which its heartbeat fires
// once `shouldAbortTrain` sees the requeue; the case fires it itself so the assertion is deterministic.
async function startTrainWithHeldGate(world, ctx) {
  const members = queue.takeNextBatch(ctx.root, { targetTip: world.base, window: 2 });
  assert.strictEqual(members.length, 2, 'a 2-member train was drawn');
  const controller = new AbortController();
  const run = batchRunner.runTrain(ctx, members, 'test-token', controller.signal);
  await waitUntil(() => gateCount(world) >= 1, 30000, 'the train gate to be spawned');
  return { members, controller, run };
}

// The requeue rows a member got, by the reason the caller labelled them with. `from: 'in_progress'` is
// what says "this row is a requeue".
function requeueReasons(world, id) {
  return metricLines(world)
    .filter((row) => row.jobId === id && row.from === 'in_progress' && row.to === 'queued')
    .map((row) => row.reason);
}

function metricLines(world) {
  const dir = path.join(landingDir(world), 'metrics');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    /* expected: no transition has been recorded yet in this world */
    return [];
  }
  const out = [];
  for (const name of names.slice().sort()) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean)) {
      out.push(JSON.parse(line));
    }
  }
  return out;
}

// --- deterministic half ------------------------------------------------------------------

describe('`requeue` aborts the in-flight train: every member queued, same attempt, starts refunded', () => {
  test('the requeue request voids the run; J and its co-member come back at the SAME attempt unharmed', async () => {
    const { world, ids } = twoMemberWorld();
    const restore = sentinelEnvForProcess(world);
    try {
      const ctx = runnerCtx(world);
      const progress = [];
      configureTrainRunner(progress);
      const { members, controller, run } = await startTrainWithHeldGate(world, ctx);
      assert.deepStrictEqual(members.map((member) => member.id).slice().sort(), ids.slice().sort(),
        'the drawn train is the two seeded members');
      const requeuedMember = members[0];
      const coMember = members[1];
      assert.strictEqual(jobById(world, requeuedMember.id).starts.count, 1, 'the take charged one start');
      assert.strictEqual(jobById(world, coMember.id).starts.count, 1, 'the take charged the co-member one start');

      // The operator asks for the gate to be aborted and every member put back — the exact record
      // `land requeue <job>` writes — and the runner's heartbeat would now abort the gate's process group.
      const requested = queue.requestRequeue(ctx.root, requeuedMember.id, { by: { pid: process.pid }, reason: null });
      assert.strictEqual(requested.changed, true, JSON.stringify(requested));
      assert.strictEqual(jobById(world, requeuedMember.id).stopRequest.kind, 'requeue');
      // The heartbeat's own predicate: ANY in-flight member with a requeue request voids the train.
      assert.strictEqual(
        stop.shouldAbortTrain(members.map((member) => jobById(world, member.id))),
        true,
        'the runner heartbeat can now stop this train',
      );
      controller.abort();
      releaseGates(world);

      assert.deepStrictEqual(await run, [], 'a voided run returns no finished job');

      for (const member of [requeuedMember, coMember]) {
        const job = jobById(world, member.id);
        assert.strictEqual(job.state, 'queued', JSON.stringify(job));
        assert.strictEqual(job.batch.attempt, 1, `${member.id}: the SAME attempt — a requeue is not a bisection round`);
        assert.deepStrictEqual(job.starts, { tip: member.tip, count: 0 },
          `${member.id}: the gate judged nothing — its start is refunded, not charged to the cap`);
        assert.strictEqual(job.preemptions, 0, `${member.id}: no preemption is counted`);
        assert.strictEqual(job.preemptedBy, undefined, `${member.id}: nothing preempted it`);
        assert.strictEqual(job.stopRequest, undefined, `${member.id}: the settled member carries no request`);
      }
      // The requested member's row names the requeue; the co-member was put back by the same voided run.
      assert.deepStrictEqual(requeueReasons(world, requeuedMember.id), ['requeued']);
      assert.deepStrictEqual(requeueReasons(world, coMember.id), ['withdrawn']);
      assert.ok(
        metricLines(world).every((row) => row.to !== 'failed'),
        'no member carries a failed row',
      );
      assert.ok(progress.some((line) => /requeue requested; back to the queue at the same attempt/.test(line)),
        progress.join(' | '));
    } finally {
      restore();
    }
  });
});

// --- CLI half ----------------------------------------------------------------------------

// A 2-member batch with its gate held open: seed one member, submit the second, and wait until the TRAIN
// (not a singleton) is the thing in flight, then for the gate itself so its counters are on disk.
async function twoMemberTrain(world) {
  seedWindow(world, 2);
  fs.writeFileSync(sentinelPath(world, 'hold'), '');
  fs.writeFileSync(sentinelPath(world, 'release-count'), '0\n');
  const tip1 = branchWith(world.repo, 'c1', 'c1.txt', 'one\n');
  const j1 = seedJob(world, { branch: 'c1', tip: tip1, atMs: Date.now() - 20000 });
  makeBranch(world.repo, 'c2', { 'c2.txt': 'two\n' }, 'c2: add c2');
  const wt = addWorktree(world.repo, path.join(world.dir, 'wt-c2'), 'c2');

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
  await waitUntil(() => gateCount(world) >= 1, 30000, 'the train gate to be spawned');
  return { j1: j1.id, j2, batchId: jobById(world, j1.id).batch.id };
}

describe('(CLI) `land requeue J` aborts a real in-flight train within one heartbeat', () => {
  test('the request is written, the gate aborts, and every member returns to the queue at the same attempt', async () => {
    const world = mkWorld();
    const { j1, j2, batchId } = await twoMemberTrain(world);
    const attempt = jobById(world, j1).batch.attempt;
    assert.strictEqual(attempt, 1);

    // The lease advertises the train (`jobIds`), which the runner refreshes on its 10 s
    // heartbeat — wait for the advertisement rather than racing the first tick.
    await waitUntil(() => {
      const record = JSON.parse(fs.readFileSync(leasePathOf(world), 'utf8'));
      return Array.isArray(record.jobIds) && record.jobIds.includes(j1);
    }, 30000, 'the lease to advertise the train (jobIds)');

    const run = startLand(world, world.repo, ['requeue', j1]);
    let result = null;
    run.done.then((value) => { result = value; });
    await waitUntil(() => result, 30000, 'land requeue to exit');
    assert.strictEqual(result.code, 0, `${result.out}${result.err}`);
    assert.match(result.out, /requeue requested/, result.out);

    // The runner's heartbeat (10 s) reads the request and aborts the gate; the settlement then writes the
    // requeue rows — the requested member first, then the co-member the voided run puts back. Wait for
    // BOTH (the settlement is two sequential writes, so one row can be on disk a moment before the other).
    await waitUntil(
      () => requeueReasons(world, j1).includes('requeued') && requeueReasons(world, j2).includes('withdrawn'),
      30000,
      'the requeue rows for both members',
    );
    assert.strictEqual(requeueReasons(world, j1)[0], 'requeued', 'the requested member is back at the same attempt');
    assert.strictEqual(requeueReasons(world, j2)[0], 'withdrawn', 'and the co-member of the voided run too');
    assert.strictEqual(jobById(world, j1).batch.attempt, attempt, 'the same attempt');
    assert.strictEqual(jobById(world, j2).batch.attempt, attempt, 'the same attempt');
    assert.strictEqual(jobById(world, j1).preemptions, 0, 'no preemption counted for the requeued member');
    assert.strictEqual(jobById(world, j2).preemptions, 0, 'no preemption counted for the co-member');
    assert.strictEqual(batchId, jobById(world, j1).batch.id, 'the train keeps its id across the requeue');

    releaseGates(world);
    const all = await waitAllTerminal(world);
    assert.ok(!all.some((job) => job.state === 'failed'), `no member is failed: ${JSON.stringify(all.map((job) => [job.id, job.state]))}`);
    assert.ok(all.some((job) => job.id === j1 && job.state === 'landed'), JSON.stringify(all.map((job) => [job.id, job.state])));
    await waitNoRunner(world);
  });
});

// --- the singleton path: `stopBeforeLanding` (bin/land.js) honours a requeue too -----------------

describe('(singleton) `land requeue J` on a one-member gate puts the job straight back', () => {
  test('the singleton gate is aborted, the job is `queued` again with its start refunded, and it re-lands', async () => {
    const world = mkWorld();
    seedWindow(world, 1);
    fs.writeFileSync(sentinelPath(world, 'hold'), '');
    fs.writeFileSync(sentinelPath(world, 'release-count'), '0\n');
    makeBranch(world.repo, 's1', { 's1.txt': 's\n' }, 's1: add s1');
    const wt = addWorktree(world.repo, path.join(world.dir, 'wt-s1'), 's1');
    const submit = await landAsync(world, wt, ['submit', '--json'], {});
    assert.strictEqual(submit.code, 0, submit.err);
    const id = payloadOf(submit).jobId;
    await waitUntil(() => {
      const job = jobById(world, id);
      return job && job.state === 'in_progress';
    }, 60000, 'the singleton gate to start');
    await waitUntil(() => gateCount(world) >= 1, 30000, 'the singleton gate to be spawned');
    assert.strictEqual(jobById(world, id).starts.count, 1, 'the take charged one start');

    const run = startLand(world, world.repo, ['requeue', id]);
    let result = null;
    run.done.then((value) => { result = value; });
    await waitUntil(() => result, 30000, 'land requeue to exit');
    assert.strictEqual(result.code, 0, `${result.out}${result.err}`);

    await waitUntil(() => requeueReasons(world, id).includes('requeued'), 30000, 'the singleton requeue row');
    // A singleton satisfies the pre-existing "every member asked" rule, so the heartbeat aborts it and the
    // journal shows a requeue — never a `failed` row, and never a preemption.
    assert.strictEqual(requeueReasons(world, id)[0], 'requeued');
    assert.strictEqual(jobById(world, id).preemptions, 0, 'no preemption is counted for a requeue');

    releaseGates(world);
    const all = await waitAllTerminal(world);
    assert.ok(!all.some((job) => job.state === 'failed'), JSON.stringify(all.map((job) => [job.id, job.state])));
    assert.strictEqual(jobById(world, id).state, 'landed', JSON.stringify(jobById(world, id)));
    await waitNoRunner(world);
  });
});

// --- The handing-off runner's automatic stale-train requeue ----------------------

describe('the handoff requeue is written only for a STALE train, and the switch turns it off', () => {
  test('base != target tip writes `requeue` to the train; base == target tip does not', () => {
    const world = mkWorld();
    const ctx = runnerCtx(world);
    const tip = branchWith(world.repo, 'hb', 'hb.txt', 'hb\n');
    const member = seedJob(world, { id: 'hb', branch: 'hb', tip });
    queue.updateJob(ctx.root, 'hb', { state: 'in_progress', starts: { tip, count: 1 } });
    const trainBase = 'a'.repeat(40);
    const targetTip = 'b'.repeat(40);

    // base == target tip: the train is current, a PASS lands — nothing is written.
    assert.deepStrictEqual(
      maybeRequeueStaleTrain(ctx, { trainBase, targetTip: trainBase, memberIds: [member.id] }),
      { skipped: 'train_current' },
    );
    assert.strictEqual(jobById(world, 'hb').stopRequest, undefined);

    // base != target tip: main has moved under the train, so its gate is spent — write the requeue.
    assert.deepStrictEqual(
      maybeRequeueStaleTrain(ctx, { trainBase, targetTip, memberIds: [member.id] }),
      { requeued: [member.id] },
    );
    const written = jobById(world, 'hb').stopRequest;
    assert.strictEqual(written.kind, 'requeue');
    assert.strictEqual(jobById(world, 'hb').state, 'in_progress', 'the request is only written here; the runner settles it');
  });

  test('LAND_HANDOFF_REQUEUE_STALE=0 writes nothing at all', () => {
    const world = mkWorld();
    const ctx = runnerCtx(world);
    const tip = branchWith(world.repo, 'hc', 'hc.txt', 'hc\n');
    const member = seedJob(world, { id: 'hc', branch: 'hc', tip });
    queue.updateJob(ctx.root, 'hc', { state: 'in_progress', starts: { tip, count: 1 } });
    const result = maybeRequeueStaleTrain(ctx, {
      trainBase: 'a'.repeat(40), targetTip: 'b'.repeat(40), memberIds: [member.id], env: { LAND_HANDOFF_REQUEUE_STALE: '0' },
    });
    assert.deepStrictEqual(result, { skipped: 'flag_off' });
    assert.strictEqual(jobById(world, 'hc').stopRequest, undefined);
  });
});
