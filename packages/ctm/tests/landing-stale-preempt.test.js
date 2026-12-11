'use strict';
// Incident 01m0000000000000000: a `preempt` stop request that outlives the run it was
// written for must never strand a QUEUED job.
//
// The incident, read-only on the box-a integrator: job 01m0000000000000000 sat `state: "queued"` for
// hours with `preemptions: 0`, `timestamps: {queued}` only, while ~20 later jobs landed past it, and it
// carried `stopRequest {kind:"preempt", by:"land-verifier", reason:"auto_quarantine",
// forJob:"01m0000000000000000"}`. The preempt was written while the job was `in_progress`; the runner died
// before its own checkpoint could consume it, so the request stayed on the record — and
// `eventual-controller.js#isCandidate` refuses ANY job that carries a stopRequest, so the job was never
// selected again.
//
// The rule under test (`lib/landing/stop.js#isMootPreempt`): a `preempt` is a decision about a RUNNING
// job — "stop it and put it back" — so once the job is back on the queue it is MOOT. `cancel` ("never
// land") and `requeue` ("abort and run again") are standing intents and keep their meaning on any
// non-terminal job.
//
// The cases here are the ones the incident needs: the pure predicate; the runner DRAW (takeNextBatch)
// clearing a stale preempt in its own mutex hold; the integrator SELECTION (eventual-controller
// takeSnapshot) ignoring one; the admission throw path clearing one as it returns the job to `queued`;
// and the operator's `land requeue` door clearing one as well. Every case pins that `cancel`/`requeue`
// are left untouched.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');

const queue = require('../lib/landing/queue');
const stop = require('../lib/landing/stop');
const trainAsync = require('../lib/landing/train-async');
const eventual = require('../lib/landing/eventual-controller');
const { createWorldRegistry } = require('./helpers/landing-world');

const {
  mkWorld, seedJob, branchWith, landingDir, jobById, metricLines, cleanup, killChildren,
} = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

const PREEMPT = { kind: 'preempt', by: 'land-verifier', reason: 'auto_quarantine', forJob: '01m0000000000000', at: '2026-12-05T21:10:40.000Z' };
const CANCEL = { kind: 'cancel', by: { session: 'invented' }, reason: null, forJob: null, at: '2026-12-05T21:10:40.000Z' };
const REQUEUE = { kind: 'requeue', by: { session: 'invented' }, reason: 'stale_train', forJob: null, at: '2026-12-05T21:10:40.000Z' };

function ctxOf(world) {
  return { root: landingDir(world), cwd: world.repo };
}

// A queued job with one start already charged — the shape a runner leaves when it takes and its process
// then dies, which is how the incident's preempt came to sit on a `queued` record.
function queuedJob(world, name) {
  const tip = branchWith(world.repo, name, `${name}.txt`, `${name}\n`);
  const job = seedJob(world, { id: name, branch: name, tip });
  queue.updateJob(landingDir(world), name, { stopRequest: { ...PREEMPT } });
  return job;
}

describe('isMootPreempt: a preempt is state-scoped, cancel/requeue are not', () => {
  test('a preempt on a queued job is moot; on an in_progress job it is live', () => {
    assert.strictEqual(stop.isMootPreempt(PREEMPT, 'queued'), true);
    assert.strictEqual(stop.isMootPreempt(PREEMPT, 'in_progress'), false);
  });

  test('cancel and requeue are NEVER moot, whatever the state', () => {
    for (const state of ['queued', 'in_progress', 'blocked']) {
      assert.strictEqual(stop.isMootPreempt(CANCEL, state), false, `cancel/${state}`);
      assert.strictEqual(stop.isMootPreempt(REQUEUE, state), false, `requeue/${state}`);
    }
  });

  test('no request, and a null/undefined record, are never moot', () => {
    assert.strictEqual(stop.isMootPreempt(null, 'queued'), false);
    assert.strictEqual(stop.isMootPreempt(undefined, 'queued'), false);
    assert.strictEqual(stop.isMootPreempt(null, 'in_progress'), false);
  });
});

describe('the runner DRAW clears a stale preempt and runs the job', () => {
  test('a queued job carrying a stale preempt is DRAWN by takeNextBatch, and the preempt is cleared', () => {
    const world = mkWorld();
    const ctx = ctxOf(world);
    const job = queuedJob(world, 'stale00000000000');
    assert.strictEqual(jobById(world, job.id).stopRequest.kind, 'preempt', 'the incident record is in place');

    const taken = queue.takeNextBatch(ctx.root, { window: 1 });

    assert.deepStrictEqual(taken.map((entry) => entry.id), [job.id], 'the stranded job is drawn, not hidden');
    assert.strictEqual(queue.readJob(ctx.root, job.id).state, 'in_progress');
    assert.strictEqual(queue.readJob(ctx.root, job.id).stopRequest, undefined, 'the moot preempt is cleared on the take');
    assert.ok(
      metricLines(world).some((row) => row.jobId === job.id && row.event === 'stale_preempt_cleared'),
      'the clear is recorded as an event row',
    );
  });

  test('a queued job carrying a CANCEL is still drawn, and the cancel is left untouched', () => {
    const world = mkWorld();
    const ctx = ctxOf(world);
    const tip = branchWith(world.repo, 'cancelled00000', 'c.txt', 'c\n');
    const job = seedJob(world, { id: 'cancelled00000', branch: 'cancelled00000', tip });
    queue.updateJob(ctx.root, job.id, { stopRequest: { ...CANCEL } });

    queue.takeNextBatch(ctx.root, { window: 1 });

    // A cancel keeps its meaning: the runner consumes it at its own checkpoint, never here.
    assert.strictEqual(queue.readJob(ctx.root, job.id).stopRequest.kind, 'cancel');
  });
});

describe('the integrator SELECTION ignores a stale preempt', () => {
  // `takeSnapshot` is the integrator's selection read (`eventual-controller.js#isCandidate`); it takes
  // its whole dependency surface as a literal, so a fake queue is enough — no repository, no Git.
  function snapshotDeps(jobs, order) {
    const control = {
      controlVersion: 2,
      installationId: 'install-1',
      publisherId: 'publisher-1',
      publication: 'held',
      integration: { generation: 1, ref: 'refs/heads/main', validatedRef: 'refs/heads/main@v', mode: 'gate', intentId: null },
    };
    const progress = {
      installationId: 'install-1', publisherId: 'publisher-1', generation: 1,
      integrationRef: 'refs/heads/main', validatedRef: 'refs/heads/main@v', mode: 'gate',
      engineRevision: 'e'.repeat(40), revision: 1, integratedOid: 'a'.repeat(40), debtBatchIds: [],
    };
    const d = {
      publicationStore: { readControl: () => control },
      progressStore: { readProgress: () => progress },
      queue: {
        readQueue: () => ({ order: order.slice() }),
        readJob: (root, id) => jobs[id] || null,
        heldByTargetMove: () => false,
        heldByNotBefore: () => false,
      },
    };
    const expected = eventual.snapshotExpectation(control, progress, { maxDebtBatches: 2 });
    return { d, expected };
  }

  test('a queued job with a stale preempt IS a candidate; a cancel or a requeue is not', () => {
    const jobs = {
      pre: { id: 'pre', state: 'queued', tip: 'a'.repeat(40), stopRequest: { ...PREEMPT } },
      cancel: { id: 'cancel', state: 'queued', tip: 'b'.repeat(40), stopRequest: { ...CANCEL } },
      requeue: { id: 'requeue', state: 'queued', tip: 'c'.repeat(40), stopRequest: { ...REQUEUE } },
      plain: { id: 'plain', state: 'queued', tip: 'd'.repeat(40) },
    };
    const { d, expected } = snapshotDeps(jobs, ['pre', 'cancel', 'requeue', 'plain']);
    const snapshot = eventual.takeSnapshot(d, { root: '/nowhere', cwd: '/nowhere' }, expected);
    assert.deepStrictEqual(
      snapshot.candidates.map((job) => job.id),
      ['pre', 'plain'],
      'the stale preempt is moot; cancel and requeue keep their meaning',
    );
  });
});

describe('the admission throw path clears a stale preempt as it requeues', () => {
  test('settleThrown drops the preempt it would otherwise leave on a queued job', async () => {
    const world = mkWorld();
    const ctx = ctxOf(world);
    const tip = branchWith(world.repo, 'thrown000000000', 't.txt', 't\n');
    const job = seedJob(world, { id: 'thrown000000000', branch: 'thrown000000000', tip });
    const members = [{ id: job.id, tip, branch: job.branch }];
    queue.takeNextBatch(ctx.root, { window: 1 });
    queue.updateJob(ctx.root, job.id, { stopRequest: { ...PREEMPT } });
    assert.strictEqual(queue.readJob(ctx.root, job.id).state, 'in_progress');

    await trainAsync.tick(ctx, members, 'token', {}, {
      admitInline: async () => { throw Object.assign(new Error('boom'), { code: 'internal_error' }); },
      runGateFirst: async () => { throw new Error('no gate may run for a draw whose admission threw'); },
      progress: () => {},
    });

    const fresh = queue.readJob(ctx.root, job.id);
    assert.strictEqual(fresh.state, 'queued', 'the job is back in the queue');
    assert.strictEqual(fresh.reason, 'admission_error');
    assert.strictEqual(fresh.stopRequest, null, 'and the moot preempt does not survive it');
  });
});

describe('the operator door: `land requeue` clears a stale preempt on a queued job', () => {
  test('requestRequeue reports preempt_cleared, keeps the job queued, and counts nothing', () => {
    const world = mkWorld();
    const job = queuedJob(world, 'opdoor000000000');

    const result = queue.requestRequeue(landingDir(world), job.id, { by: null, reason: null });

    assert.strictEqual(result.outcome, 'preempt_cleared');
    assert.strictEqual(result.changed, true);
    const fresh = jobById(world, job.id);
    assert.strictEqual(fresh.state, 'queued', 'the job keeps its place');
    assert.strictEqual(fresh.stopRequest, undefined, 'the stale preempt is gone');
    assert.strictEqual(fresh.preemptions, 0, 'nothing was preempted — this is not that transition');
  });

  test('a queued job with no request is still the plain not_in_flight no-op', () => {
    const world = mkWorld();
    const tip = branchWith(world.repo, 'plain0000000000', 'p.txt', 'p\n');
    const job = seedJob(world, { id: 'plain0000000000', branch: 'plain0000000000', tip });
    const result = queue.requestRequeue(landingDir(world), job.id, { by: null, reason: null });
    assert.strictEqual(result.outcome, 'not_in_flight');
    assert.strictEqual(result.changed, false);
    assert.strictEqual(jobById(world, job.id).stopRequest, undefined);
  });

  test('a queued job with a cancel keeps it — a requeue never downgrades a cancel', () => {
    const world = mkWorld();
    const tip = branchWith(world.repo, 'keepcancel00000', 'k.txt', 'k\n');
    const job = seedJob(world, { id: 'keepcancel00000', branch: 'keepcancel00000', tip });
    queue.updateJob(landingDir(world), job.id, { stopRequest: { ...CANCEL } });
    const result = queue.requestRequeue(landingDir(world), job.id, { by: null, reason: null });
    assert.strictEqual(result.outcome, 'not_in_flight');
    assert.strictEqual(jobById(world, job.id).stopRequest.kind, 'cancel');
  });
});
