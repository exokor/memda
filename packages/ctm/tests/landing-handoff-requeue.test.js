'use strict';
// The UNIT half of the `requeue` stop kind.
//
//   * `stop.shouldAbortTrain` — a `requeue` on ANY in-flight member voids a train of two or more, and a
//     singleton satisfies the pre-existing "every member asked" rule (the serial runner is unchanged);
//   * the writer (`queue.requestRequeue`) — a terminal job is REFUSED (`job_terminal`), an existing
//     `cancel` is KEPT (a requeue never downgrades it), a queued (not in-flight) job is a no-op success,
//     and an `in_progress` job gets `{ kind: 'requeue' }` written under the queue mutex;
//   * the handing-off runner's decision (`handoff-requeue.js#maybeRequeueStaleTrain`) — the skip reasons
//     in order, and the one write.
//
// `handoff-requeue.js` is driven with an explicit `env` (the module's test seam), so no case mutates
// `process.env` for the flag; the two cases that must move `LAND_FIRST` do it through a save/restore
// helper (never at module top level).

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const queue = require('../lib/landing/queue');
const stop = require('../lib/landing/stop');
const { maybeRequeueStaleTrain, handoffRequeueEnabled } = require('../lib/landing/handoff-requeue');
const { createWorldRegistry } = require('./helpers/landing-world');

const {
  mkWorld, seedJob, branchWith, landingDir, jobById, cleanup, killChildren,
} = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// A switch read from the environment on every call is saved and restored around the case that
// needs it — never set at module top level.
function withEnv(name, value) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  return () => { if (saved === null) delete process.env[name]; else process.env[name] = saved; };
}

function ctxOf(world) {
  return { cwd: world.repo, top: world.repo, common: path.join(world.repo, '.git'), root: landingDir(world) };
}

// A member as the runner's own take leaves it: `in_progress`, one start charged for its tip.
function inFlightMember(world, name, index) {
  const tip = branchWith(world.repo, name, `${name}.txt`, `${name}\n`);
  const job = seedJob(world, { id: name, branch: name, tip, atMs: Date.now() - 20000 + index });
  queue.updateJob(landingDir(world), name, { state: 'in_progress', starts: { tip, count: 1 } });
  return job;
}

const CANCEL = { kind: 'cancel', by: null, reason: null, forJob: null, at: '2026-11-14T00:00:00.000Z' };
const PREEMPT = { ...CANCEL, kind: 'preempt' };
const REQUEUE = { ...CANCEL, kind: 'requeue', forJob: undefined };

function jobRecord(id, stopRequest = null, state = 'in_progress') {
  return { id, state, stopRequest };
}

describe('shouldAbortTrain: a requeue member voids a multi-member train, exactly as a cancel does', () => {
  test('two members: one requeue aborts; no request does not; a lone preempt still does not', () => {
    assert.strictEqual(stop.shouldAbortTrain([jobRecord('a', REQUEUE), jobRecord('b')]), true);
    assert.strictEqual(stop.shouldAbortTrain([jobRecord('a'), jobRecord('b', REQUEUE)]), true);
    assert.strictEqual(stop.shouldAbortTrain([jobRecord('a'), jobRecord('b')]), false);
    assert.strictEqual(stop.shouldAbortTrain([jobRecord('a', PREEMPT), jobRecord('b')]), false);
  });

  test('a requeued-away half is `queued`, not in flight — the running singleton half still aborts', () => {
    assert.strictEqual(stop.shouldAbortTrain([jobRecord('a', REQUEUE), jobRecord('b', null, 'queued')]), true);
    assert.strictEqual(stop.shouldAbortTrain([jobRecord('a'), jobRecord('b', REQUEUE, 'queued')]), false);
  });

  test('a singleton behaves as today: its one member satisfies the all-members rule whatever the kind', () => {
    assert.strictEqual(stop.shouldAbortTrain([jobRecord('a', REQUEUE)]), true);
    assert.strictEqual(stop.shouldAbortTrain([jobRecord('a')]), false);
  });

  test('three members: one requeue is enough; two preempts are still not', () => {
    assert.strictEqual(stop.shouldAbortTrain([jobRecord('a'), jobRecord('b'), jobRecord('c', REQUEUE)]), true);
    assert.strictEqual(stop.shouldAbortTrain([jobRecord('a', PREEMPT), jobRecord('b', PREEMPT), jobRecord('c')]), false);
  });
});

describe('the writer: queue.requestRequeue', () => {
  test('a terminal job is refused with job_terminal, the same refusal every stop writer keeps', () => {
    const world = mkWorld();
    const tip = branchWith(world.repo, 'w1', 'w1.txt', 'w1\n');
    const job = seedJob(world, { id: 'w1', branch: 'w1', tip });
    queue.updateJob(landingDir(world), 'w1', { state: 'landed' });
    assert.throws(
      () => queue.requestRequeue(landingDir(world), 'w1', { by: null, reason: null }),
      (error) => error.code === 'job_terminal',
      `job ${job.id} is terminal and must refuse`,
    );
  });

  test('a queued (not in flight) job is a no-op success that says so', () => {
    const world = mkWorld();
    const tip = branchWith(world.repo, 'w2', 'w2.txt', 'w2\n');
    seedJob(world, { id: 'w2', branch: 'w2', tip });
    const result = queue.requestRequeue(landingDir(world), 'w2', { by: null, reason: null });
    assert.strictEqual(result.changed, false);
    assert.strictEqual(result.outcome, 'not_in_flight');
    assert.strictEqual(jobById(world, 'w2').stopRequest, undefined);
  });

  test('an existing cancel is KEPT — a requeue never downgrades it', () => {
    const world = mkWorld();
    const member = inFlightMember(world, 'w3', 0);
    queue.requestStop(landingDir(world), member.id, { kind: 'cancel', by: null, reason: null });
    const result = queue.requestRequeue(landingDir(world), member.id, { by: null, reason: null });
    assert.strictEqual(result.changed, false);
    assert.strictEqual(result.outcome, 'cancel_kept');
    assert.strictEqual(jobById(world, member.id).stopRequest.kind, 'cancel');
  });

  test('an in-flight job gets { kind: requeue } written under the mutex, and a second call is idempotent', () => {
    const world = mkWorld();
    const member = inFlightMember(world, 'w4', 0);
    const first = queue.requestRequeue(landingDir(world), member.id, { by: { pid: 42 }, reason: 'operator' });
    assert.strictEqual(first.changed, true);
    assert.strictEqual(first.outcome, 'requested');
    const written = jobById(world, member.id).stopRequest;
    assert.strictEqual(written.kind, 'requeue');
    assert.strictEqual(written.reason, 'operator');
    assert.strictEqual(written.by.pid, 42);
    assert.strictEqual(typeof written.at, 'string');
    const second = queue.requestRequeue(landingDir(world), member.id, { by: null, reason: null });
    assert.strictEqual(second.outcome, 'requested', 'a requeue over a requeue is still a request, not a refusal');
    assert.strictEqual(jobById(world, member.id).state, 'in_progress', 'the writer never moves the job itself');
  });

  test('an unknown job is refused with job_not_found', () => {
    const world = mkWorld();
    assert.throws(
      () => queue.requestRequeue(landingDir(world), 'nope', { by: null, reason: null }),
      (error) => error.code === 'job_not_found',
    );
  });
});

describe('maybeRequeueStaleTrain: the handoff decision', () => {
  test('no in-flight train is the first skip — nothing is gating to abort', () => {
    const world = mkWorld();
    assert.deepStrictEqual(
      maybeRequeueStaleTrain(ctxOf(world), { trainBase: 'a'.repeat(40), targetTip: 'b'.repeat(40), memberIds: [] }),
      { skipped: 'no_train_in_flight' },
    );
  });

  test('LAND_HANDOFF_REQUEUE_STALE=0 turns the automatic write off', () => {
    const world = mkWorld();
    const member = inFlightMember(world, 'h1', 0);
    assert.strictEqual(handoffRequeueEnabled({ LAND_HANDOFF_REQUEUE_STALE: '0' }), false);
    assert.strictEqual(handoffRequeueEnabled({ LAND_HANDOFF_REQUEUE_STALE: 'true' }), true);
    assert.strictEqual(handoffRequeueEnabled({}), true, 'unset reads as the source default, ON');
    const result = maybeRequeueStaleTrain(ctxOf(world), {
      trainBase: 'a'.repeat(40), targetTip: 'b'.repeat(40), memberIds: [member.id], env: { LAND_HANDOFF_REQUEUE_STALE: '0' },
    });
    assert.deepStrictEqual(result, { skipped: 'flag_off' });
    assert.strictEqual(jobById(world, member.id).stopRequest, undefined);
  });

  test('outside land-first the rule does not apply — a stale base is the ordinary gate-first case', (t) => {
    const world = mkWorld();
    const member = inFlightMember(world, 'h2', 0);
    const restore = withEnv('LAND_FIRST', '0');
    t.after(() => restore());
    const result = maybeRequeueStaleTrain(ctxOf(world), {
      trainBase: 'a'.repeat(40), targetTip: 'b'.repeat(40), memberIds: [member.id], env: null,
    });
    assert.deepStrictEqual(result, { skipped: 'not_land_first' });
    assert.strictEqual(jobById(world, member.id).stopRequest, undefined);
  });

  test('an unknown base is never a guess', () => {
    const world = mkWorld();
    const member = inFlightMember(world, 'h3', 0);
    assert.deepStrictEqual(
      maybeRequeueStaleTrain(ctxOf(world), { trainBase: null, targetTip: 'b'.repeat(40), memberIds: [member.id] }),
      { skipped: 'unknown_base' },
    );
    assert.strictEqual(jobById(world, member.id).stopRequest, undefined);
  });

  test('base === target tip means the train is CURRENT — a PASS there lands, it does not re-gate', () => {
    const world = mkWorld();
    const member = inFlightMember(world, 'h4', 0);
    const tip = 'c'.repeat(40);
    assert.deepStrictEqual(
      maybeRequeueStaleTrain(ctxOf(world), { trainBase: tip, targetTip: tip, memberIds: [member.id] }),
      { skipped: 'train_current' },
    );
    assert.strictEqual(jobById(world, member.id).stopRequest, undefined);
  });

  test('base != target tip writes `requeue` to every member of the train', () => {
    const world = mkWorld();
    const first = inFlightMember(world, 'h5a', 0);
    const second = inFlightMember(world, 'h5b', 1);
    const result = maybeRequeueStaleTrain(ctxOf(world), {
      trainBase: 'a'.repeat(40), targetTip: 'b'.repeat(40), memberIds: [first.id, second.id], reason: 'stale_train',
    });
    assert.deepStrictEqual(result, { requeued: [first.id, second.id] });
    for (const member of [first, second]) {
      const written = jobById(world, member.id).stopRequest;
      assert.strictEqual(written.kind, 'requeue', JSON.stringify(written));
      assert.strictEqual(written.reason, 'stale_train');
    }
  });

  test('a train whose members all settled under us writes nothing and says so', () => {
    const world = mkWorld();
    const member = inFlightMember(world, 'h6', 0);
    queue.updateJob(landingDir(world), member.id, { state: 'landed' });
    assert.deepStrictEqual(
      maybeRequeueStaleTrain(ctxOf(world), { trainBase: 'a'.repeat(40), targetTip: 'b'.repeat(40), memberIds: [member.id] }),
      { skipped: 'nothing_to_requeue' },
    );
  });
});
