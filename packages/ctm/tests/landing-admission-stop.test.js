'use strict';
// (queue stall): a throw out of a train's ADMISSION half is settled by `tick` itself and
// never reaches the drain loop, whose exit `finally` waits out a running post-merge verifier.
//
// The incident's shape is AS-1: a merge-first admission whose refresh entry was stopped by an urgent
// preempt. On main, `tick` rejected with `stopped`, the job stayed `in_progress` with its stop request
// unread, and the runner sat behind the verifier for the length of its run.

const { test, describe, afterEach, after } = require('node:test');
const assert = require('node:assert');

const queue = require('../lib/landing/queue');
const trainAsync = require('../lib/landing/train-async');
const stop = require('../lib/landing/stop');
const { createWorldRegistry } = require('./helpers/landing-world');

const { mkWorld, landingDir, metricLines, seedJob, cleanup, killChildren } = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

const memberOf = (id, tip) => ({ id, tip, branch: id });
const stoppedError = () => Object.assign(new Error('refresh entry "node bin/rebind.js" stopped'), { code: 'stopped' });

/** A world with `count` jobs, all TAKEN (in_progress, one start each), and the members a tick is handed. */
function takenWorld(prefix, count) {
  const world = mkWorld();
  const ctx = { root: landingDir(world), cwd: world.repo };
  const jobs = [];
  for (let index = 0; index < count; index += 1) {
    jobs.push(seedJob(world, { id: `${prefix}${String(index).padStart(2, '0')}`, branch: `${prefix}-b${index}`, tip: world.base }));
  }
  const taken = queue.takeNextBatch(ctx.root, { window: count });
  assert.strictEqual(taken.length, count, 'the draw takes every member');
  for (const job of jobs) assert.strictEqual(queue.readJob(ctx.root, job.id).state, 'in_progress');
  return { world, ctx, jobs, members: jobs.map((job) => memberOf(job.id, job.tip)) };
}

/** `tick` with an admission that throws `error` — the call the drain loop awaits. */
async function tickThrowing(ctx, members, error, lines = []) {
  return trainAsync.tick(ctx, members, 'token', {}, {
    admitInline: async () => { throw error; },
    runGateFirst: async () => { throw new Error('no gate may run for a draw whose admission threw'); },
    progress: (line) => lines.push(line),
  });
}

describe('admission never hands a throw to the drain loop', () => {
  test('AS-1: an urgent preempt that stops a merge-first refresh requeues the job; tick resolves', async () => {
    const { ctx, jobs, members } = takenWorld('preempt0000', 1);
    queue.updateJob(ctx.root, jobs[0].id, { stopRequest: { kind: 'preempt', forJob: 'urgent000001', by: { session: 'invented-session' }, at: queue.nowIso() } });
    const lines = [];
    const result = await tickThrowing(ctx, members, stoppedError(), lines);
    assert.deepStrictEqual({ started: result.started, trainId: result.trainId }, { started: false, trainId: null }, 'nothing starts');
    const fresh = queue.readJob(ctx.root, jobs[0].id);
    assert.strictEqual(fresh.state, 'queued', 'back to the queue, as the gate-first route does');
    assert.strictEqual(fresh.preemptions, 1);
    assert.strictEqual(fresh.stopRequest, undefined, 'the stop request is consumed');
    assert.ok(queue.readQueue(ctx.root).order.includes(jobs[0].id), 'and it keeps its place in the order');
    assert.ok(lines.some((line) => line.includes('stopped') && line.includes(`${jobs[0].id}->queued`)), lines.join('\n'));
  });

  test('AS-2: a cancel that stops admission cancels the job (terminal, out of the order)', async () => {
    const { ctx, jobs, members } = takenWorld('cancel00000', 1);
    queue.updateJob(ctx.root, jobs[0].id, { stopRequest: { kind: 'cancel', by: { session: 'invented-session' }, at: queue.nowIso() } });
    const result = await tickThrowing(ctx, members, stoppedError());
    const fresh = queue.readJob(ctx.root, jobs[0].id);
    assert.strictEqual(fresh.state, 'canceled');
    assert.strictEqual(fresh.reason, 'stopped');
    assert.strictEqual(fresh.stopRequest, null);
    assert.ok(!queue.readQueue(ctx.root).order.includes(jobs[0].id));
    assert.deepStrictEqual(result.settled.map((job) => job.id), [jobs[0].id], 'the cancel is reported as settled');
  });

  test('AS-3: a member stopped by ANOTHER member\'s request goes back with its start refunded', async () => {
    const { ctx, jobs, members } = takenWorld('bystand0000', 2);
    queue.updateJob(ctx.root, jobs[0].id, { stopRequest: { kind: 'cancel', by: { session: 'invented-session' }, at: queue.nowIso() } });
    await tickThrowing(ctx, members, stoppedError());
    assert.strictEqual(queue.readJob(ctx.root, jobs[0].id).state, 'canceled');
    const bystander = queue.readJob(ctx.root, jobs[1].id);
    assert.strictEqual(bystander.state, 'queued');
    assert.strictEqual(bystander.starts.count, 0, 'nothing judged its code, so the take is refunded');
  });

  test('AS-4: any other admission throw requeues the members with the start KEPT (the cap bounds a repeat)', async () => {
    const { world, ctx, jobs, members } = takenWorld('throw000000', 1);
    const lines = [];
    const error = Object.assign(new Error('merged-tree lint worktree vanished'), { code: 'internal_error' });
    await tickThrowing(ctx, members, error, lines);
    const fresh = queue.readJob(ctx.root, jobs[0].id);
    assert.strictEqual(fresh.state, 'queued');
    assert.strictEqual(fresh.reason, 'admission_error');
    assert.strictEqual(fresh.starts.count, 1, 'the start this take consumed is not refunded');
    assert.ok(metricLines(world).some((row) => row.jobId === jobs[0].id && row.reason === 'admission_error'), 'the transition is recorded');
    assert.ok(lines.some((line) => line.includes('internal_error: merged-tree lint worktree vanished')), lines.join('\n'));
  });

  test('AS-5: a member already settled earlier in the draw is left exactly as it is', async () => {
    const { ctx, jobs, members } = takenWorld('settled0000', 2);
    queue.finishJob(ctx.root, jobs[0].id, { state: 'landed', reason: 'merge_first' });
    queue.updateJob(ctx.root, jobs[1].id, { stopRequest: { kind: 'preempt', forJob: 'urgent000002', by: {}, at: queue.nowIso() } });
    await tickThrowing(ctx, members, stoppedError());
    assert.strictEqual(queue.readJob(ctx.root, jobs[0].id).state, 'landed', 'a landed member is never resurrected');
    assert.strictEqual(queue.readJob(ctx.root, jobs[1].id).state, 'queued');
  });

  test('AS-6: an ADMITTING draw ignores a preempt, never a cancel or a requeue', async () => {
    const job = (id, kind) => ({ id, state: 'in_progress', stopRequest: kind ? { kind } : null });
    try {
      stop.setAdmitting(['case-a', 'case-b']);
      assert.strictEqual(stop.shouldAbortTrain([job('case-a', 'preempt')]), false, 'a preempt waits for the admission to finish');
      assert.strictEqual(stop.shouldAbortTrain([job('case-a', 'cancel')]), true, 'a cancel still stops it');
      assert.strictEqual(stop.shouldAbortTrain([job('case-a', 'requeue')]), true, 'a requeue still stops it');
      assert.strictEqual(stop.shouldAbortTrain([job('case-a', 'preempt'), job('case-b', 'requeue')]), true, 'one member\'s requeue voids the draw');
      assert.strictEqual(stop.shouldAbortTrain([job('case-z', 'preempt')]), true, 'a draw that is NOT admitting keeps today\'s rule');
    } finally {
      stop.setAdmitting(null);
    }
    assert.strictEqual(stop.shouldAbortTrain([job('case-a', 'preempt')]), true, 'out of admission (a gate-first gate) a preempt stops it, as before');

    // tick marks the draw as admitting for exactly as long as admission runs, and clears it on a throw too.
    const { ctx, members } = takenWorld('cadmit00000', 1);
    const seen = [];
    await trainAsync.tick(ctx, members, 'token', {}, {
      admitInline: async () => { seen.push(stop.shouldAbortTrain([{ id: members[0].id, state: 'in_progress', stopRequest: { kind: 'preempt' } }])); throw stoppedError(); },
      runGateFirst: async () => [],
      progress: () => {},
    });
    assert.deepStrictEqual(seen, [false], 'during admission the preempt is ignored');
    assert.strictEqual(stop.shouldAbortTrain([{ id: members[0].id, state: 'in_progress', stopRequest: { kind: 'preempt' } }]), true, 'and the mark is gone after it');
  });
});
