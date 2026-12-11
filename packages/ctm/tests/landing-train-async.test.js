'use strict';
// Acceptance: the gate-first train as a BACKGROUND, SINGLE-FLIGHT proof producer.
//
// Two layers, deliberately. `lib/landing/train-async.js` owns the lifecycle (the in-flight record, the
// `LAND_TRAIN_ASYNC` switch, the hold a draw respects, the proof-only settlement) and the train itself
// stays in `batch-runner.js`, handed in as a seam — so those cases drive it directly, with no runner.
// The last describe is the loop's meta-check and runs the REAL drain loop with the sentinel gate held open,
// which is the only way "the admission loop never awaits a gate" is asserted on the thing that could
// block: with `LAND_TRAIN_ASYNC=0` the loop sits inside that gate and the `release-count` assert fails.

const { test, describe, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const queue = require('../lib/landing/queue');
const proof = require('../lib/landing/proof');
const trainAsync = require('../lib/landing/train-async');
const verifierClaim = require('../lib/landing/verifier-claim'); // The in-flight verify run the draw must not stack on
const { loadTargetLandingConfig, gatesHash } = require('../lib/landing/config');
const { createWorldRegistry } = require('./helpers/landing-world');

const {
  mkWorld, branchWith, commitFile, addWorktree, treeOf, runOk, landingDir, metricLines, seedJob,
  recordProofFor, seedWindow, sentinelPath, readSentinel, gateCount, gateFields, releaseGates, jobById,
  waitAllTerminal, waitNoRunner, waitUntil, waitTerminal, startLand, landAsync, payloadOf,
  pidAlive, cleanup, killChildren,
} = createWorldRegistry();

// The async train is opt-in for now (`train-async.js` enabled()); this file tests the ON path, so it
// opts in for its own process and the runners it spawns, and restores the variable after.
let priorAsync;
before(() => { priorAsync = process.env.LAND_TRAIN_ASYNC; process.env.LAND_TRAIN_ASYNC = '1'; });
after(() => { if (priorAsync === undefined) delete process.env.LAND_TRAIN_ASYNC; else process.env.LAND_TRAIN_ASYNC = priorAsync; });

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

const rowsOf = (world, event) => metricLines(world).filter((row) => row.event === event);
const noop = () => {};

// A flag is read on every call, so a case sets and restores it itself — never the module top level.
async function withFlag(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

// A member as the drain loop hands it to a tick: an id, the tip the train proves and the branch it came
// from. The lifecycle reads only `id`/`tip` of a member.
const memberOf = (id, tip) => ({ id, tip, branch: id });

// ================================================================================================
// One train at a time, and the loop's exit owes it an await
// ================================================================================================

describe('the single-flight record', () => {
  test('start() is single-flight; idle/settled describe the one in flight', async () => {
    assert.strictEqual(trainAsync.busy(), false);
    assert.strictEqual(trainAsync.idle(), null, 'nothing in flight is not a reason to hold the lease');
    assert.strictEqual(trainAsync.settled(), null, 'nothing to await');
    assert.strictEqual(trainAsync.jobIds(), null);

    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const started = trainAsync.start({ trainId: 'train-one', jobIds: ['a', 'b'], run: async () => { await gate; return ['landed-a']; } });
    assert.strictEqual(started, true);
    assert.strictEqual(trainAsync.busy(), true);
    assert.strictEqual(trainAsync.jobIds().length, 2);
    assert.deepStrictEqual(trainAsync.inFlightRecord().jobIds, ['a', 'b']);
    assert.ok(trainAsync.idle().line.includes('gate-first train is in flight'), trainAsync.idle().line);
    assert.strictEqual(trainAsync.idle().tip, 'train-one', 'the loop announces a train once, by its id');

    // A second start is refused and changes nothing about the first.
    assert.strictEqual(trainAsync.start({ trainId: 'train-two', jobIds: ['c'], run: async () => [] }), false);
    assert.strictEqual(trainAsync.inFlightRecord().trainId, 'train-one');

    const settled = trainAsync.settled(); // What the drain loop's `finally` awaits
    release();
    assert.deepStrictEqual(await settled, ['landed-a']);
    assert.strictEqual(trainAsync.busy(), false, 'the record is cleared when the train settles');
    assert.strictEqual(trainAsync.idle(), null);
    assert.strictEqual(trainAsync.settled(), null);
    // ...and the next draw is free to start one.
    assert.strictEqual(trainAsync.start({ trainId: 'train-three', jobIds: [], run: async () => [] }), true);
    await trainAsync.settled();
  });

  test('a train that throws resolves as { error } — it never rejects the loop that awaits it', async () => {
    trainAsync.start({ trainId: 'train-throw', jobIds: ['a'], run: async () => { const error = new Error('gate exploded'); error.code = 'gate_failed'; throw error; } });
    const result = await trainAsync.settled();
    assert.deepStrictEqual(result, { error: { code: 'gate_failed', message: 'gate exploded' } });
    assert.strictEqual(trainAsync.busy(), false);
  });
});

// ================================================================================================
// The loop's tick
// ================================================================================================

describe('the tick the drain loop calls', () => {
  test('LAND_TRAIN_ASYNC=0 runs the gate HERE, awaited, and starts no train', async () => {
    const world = mkWorld();
    const ctx = { root: landingDir(world), cwd: world.repo };
    assert.strictEqual(trainAsync.enabled(), true, 'on in source: the flag is read as `!== "0"`');

    const order = [];
    await withFlag('LAND_TRAIN_ASYNC', '0', async () => {
      assert.strictEqual(trainAsync.enabled(), false);
      const result = await trainAsync.tick(ctx, [memberOf('ta1off000000001', world.base)], 'token', {}, {
        admitInline: async (c, members) => { order.push('admit'); return { settled: ['inline'], rest: members }; },
        runGateFirst: async (c, members) => { order.push('gate'); return [`gated-${members[0].id}`]; },
        progress: noop,
      });
      assert.strictEqual(result.started, true);
      assert.deepStrictEqual(result.settled, ['inline', 'gated-ta1off000000001']);
      assert.deepStrictEqual(order, ['admit', 'gate'], 'the gate is awaited inline, in this call');
      assert.strictEqual(trainAsync.busy(), false, 'the flag-off path holds no in-flight record');
    });
  });

  test('a --once pass awaits the gate too — its exit must never strand a proof-only PASS', async () => {
    const world = mkWorld();
    const ctx = { root: landingDir(world), cwd: world.repo };
    const order = [];
    const result = await trainAsync.tick(ctx, [memberOf('ta1once000000001', world.base)], 'token', { once: true }, {
      admitInline: async (c, members) => { order.push('admit'); return { settled: ['inline'], rest: members }; },
      runGateFirst: async (c, members) => { order.push('gate'); return [`gated-${members[0].id}`]; },
      progress: noop,
    });
    assert.deepStrictEqual(order, ['admit', 'gate'], 'the pass ends only once the gate has settled');
    assert.deepStrictEqual(result.settled, ['inline', 'gated-ta1once000000001']);
    assert.strictEqual(trainAsync.busy(), false, 'nothing is left in flight for the exit to await');
    // The same draw on an ordinary pass is a BACKGROUND train: the loop keeps drawing.
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const background = await trainAsync.tick(ctx, [memberOf('ta1once000000002', world.base)], 'token', {}, {
      admitInline: async (c, members) => ({ settled: [], rest: members }),
      runGateFirst: async () => { await gate; return []; },
      progress: noop,
    });
    assert.strictEqual(background.started, true);
    assert.deepStrictEqual(background.settled, []);
    assert.strictEqual(trainAsync.busy(), true);
    release();
    await trainAsync.settled();
  });

  test('the flag on starts the train and returns WITHOUT waiting for it', async () => {
    const world = mkWorld();
    const ctx = { root: landingDir(world), cwd: world.repo };
    let ran = false;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const result = await trainAsync.tick(ctx, [memberOf('ta1async00000001', world.base)], 'token', {}, {
      admitInline: async (c, members) => ({ settled: [], rest: members }),
      runGateFirst: async () => { ran = true; await gate; return []; },
      progress: noop,
    });
    assert.strictEqual(result.started, true);
    assert.strictEqual(result.trainId, 'train-ta1async00000001');
    assert.deepStrictEqual(result.settled, [], 'nothing was settled inline: the gate is still in flight');
    assert.strictEqual(trainAsync.busy(), true);

    release();
    await trainAsync.settled();
    assert.strictEqual(ran, true);
    assert.strictEqual(trainAsync.busy(), false);
  });

  test('a draw that arrives while a train is in flight WAITS — its members go back to the queue', async () => {
    const world = mkWorld();
    const ctx = { root: landingDir(world), cwd: world.repo };
    const first = seedJob(world, { id: 'ta1hold000000001', branch: 'b1', tip: world.base });
    const second = seedJob(world, { id: 'ta1hold000000002', branch: 'b2', tip: world.base });

    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    await trainAsync.tick(ctx, [first], 'token', {}, {
      admitInline: async (c, members) => ({ settled: [], rest: members }),
      runGateFirst: async () => { await gate; return []; },
      progress: noop,
    });
    assert.strictEqual(trainAsync.busy(), true);

    const lines = [];
    const waiting = await trainAsync.tick(ctx, [second], 'token', {}, {
      admitInline: async (c, members) => ({ settled: [], rest: members }),
      runGateFirst: async () => { throw new Error('a second train must never start'); },
      progress: (message) => lines.push(message),
    });
    assert.strictEqual(waiting.started, false, 'a second gate-first train waits');
    assert.strictEqual(waiting.trainId, null);
    assert.ok(lines.some((line) => line.includes('already in flight')), JSON.stringify(lines));
    const requeued = queue.readJob(ctx.root, second.id);
    assert.strictEqual(requeued.state, 'queued', 'a member of a draw that waited is not left in_progress');
    assert.ok(metricLines(world).some((row) => row.jobId === second.id && row.reason === 'train_busy'), 'and it is recorded');

    release();
    await trainAsync.settled();
  });
});

// ================================================================================================
// What a draw may not take while a train is in flight
// ================================================================================================

describe('the hold', () => {
  test('takeHold is null with no train, and otherwise names the members plus every unprovable runnable job', async () => {
    const world = mkWorld();
    const ctx = { root: landingDir(world), cwd: world.repo };
    const provable = seedJob(world, { id: 'ta1takeprov000001', branch: 'bp', tip: world.base });
    const unprovable = seedJob(world, { id: 'ta1takeunprov001', branch: 'bu', tip: world.base });
    const isProvable = (job) => job && job.id === provable.id;

    assert.strictEqual(trainAsync.takeHold(ctx, isProvable), null, 'no train, no hold — today’s take');

    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    trainAsync.start({ trainId: 'train-hold', jobIds: ['ta1member00000001'], run: async () => { await gate; return []; } });
    const hold = new Set(trainAsync.takeHold(ctx, isProvable));
    assert.ok(hold.has('ta1member00000001'), 'the train’s own members are never drawn');
    assert.ok(hold.has(unprovable.id), 'a job the train cannot admit waits instead of being drawn');
    assert.ok(!hold.has(provable.id), 'a provable job is drawn, which is the point');
    // With the proof-first flag off no predicate is injected, so only the members are held.
    const bare = new Set(trainAsync.takeHold(ctx, null));
    assert.ok(bare.has('ta1member00000001') && bare.has(provable.id) && bare.has(unprovable.id));

    release();
    await trainAsync.settled();
  });
});

// ================================================================================================
// A draw that arrives while a train is in flight: refunded, and not re-taken until it settles
// ================================================================================================

describe('the train_busy requeue', () => {
  test('the take’s start is refunded, the member is held out of every later draw, and it is taken once the train settles', async () => {
    const world = mkWorld();
    const ctx = { root: landingDir(world), cwd: world.repo };
    const job = seedJob(world, { id: 'ta1busy000000001', branch: 'bb', tip: world.base });
    const member = memberOf(job.id, job.tip);
    // A gate-first train is already in flight, and stays in flight for the whole case.
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    trainAsync.start({ trainId: 'train-busy', jobIds: ['ta1busytrain00001'], run: async () => { await gate; return []; } });
    assert.strictEqual(trainAsync.busy(), true);

    // The draw takes it — the incident's own start. It is PROVABLE, so the proof-first hold does not
    // keep it out of the draw in the first place; only the train's own refusal does.
    const provable = () => true;
    const taken = queue.takeNextBatch(ctx.root, { window: 1, exclude: trainAsync.takeHold(ctx, provable) });
    assert.strictEqual(taken.length, 1, 'the first draw takes the member');
    assert.strictEqual(queue.readJob(ctx.root, job.id).starts.count, 1, 'the take consumed one start');

    // The tick cannot start a second train, so it requeues the member `train_busy` — and the start comes
    // back with it: no gate ever judged this member, so its cap must not be spent.
    const waited = await trainAsync.tick(ctx, [member], 'token', {}, {
      admitInline: async (c, members) => ({ settled: [], rest: members }),
      runGateFirst: async () => { throw new Error('the in-flight train is the only one'); },
      progress: noop,
    });
    assert.strictEqual(waited.started, false, 'a second gate-first train waits');
    assert.strictEqual(waited.trainId, null);
    assert.strictEqual(queue.readJob(ctx.root, job.id).state, 'queued', 'the member goes straight back to the queue');
    assert.strictEqual(queue.readJob(ctx.root, job.id).starts.count, 0, 'the start is refunded');
    assert.ok(metricLines(world).some((row) => row.jobId === job.id && row.reason === 'train_busy'), 'and the requeue is recorded');
    assert.ok(!metricLines(world).some((row) => row.event === 'starts_capped'), 'nothing was capped');

    // ...and every later draw the loop makes while the train is still in flight comes back empty: the
    // member is HELD, not take-requeue-take'd once per poll (three takes in four seconds is what the
    // incident's cap was spent on).
    for (let round = 0; round < 5; round += 1) {
      const again = queue.takeNextBatch(ctx.root, { window: 1, exclude: trainAsync.takeHold(ctx, provable) });
      if (again.length) {
        // eslint-disable-next-line no-await-in-loop -- the loop the drain loop actually runs
        await trainAsync.tick(ctx, again, 'token', {}, {
          admitInline: async (c, members) => ({ settled: [], rest: members }),
          runGateFirst: async () => { throw new Error('the in-flight train is the only one'); },
          progress: noop,
        });
      }
      assert.deepStrictEqual(again, [], `round ${round}: the member is not re-taken while the train is in flight`);
      assert.strictEqual(queue.readJob(ctx.root, job.id).starts.count, 0, `round ${round}: no start was spent`);
    }
    assert.ok(!metricLines(world).some((row) => row.event === 'starts_capped'), 'the start cap is never reached');

    // The train settles: the hold is the train's own, so the next draw takes the member again.
    release();
    await trainAsync.settled();
    assert.strictEqual(trainAsync.busy(), false);
    const after = queue.takeNextBatch(ctx.root, { window: 1, exclude: trainAsync.takeHold(ctx, provable) });
    assert.strictEqual(after.length, 1, 'the member is taken again once the train has settled');
    assert.strictEqual(queue.readJob(ctx.root, job.id).starts.count, 1, 'and that take is a fresh start');
  });
});

// ================================================================================================
// The NEXT gate-first train does not stack on a verifier that is owed
// ================================================================================================
//
// The fix hands a due verifier the machine even while a train gate is in flight. That only helps if
// the loop does not immediately START the next train on top of it (the incident ran at load 43.6 on 20
// cores). So the draw refuses while a verify run is in flight — read from the verifier's OWN on-disk
// claim, so it is the same fact a successor reads — with a reason of its own (`verifier_owed`), never
// `busyLine`'s. `gateBusy` (train-vs-train) is untouched.

describe('the draw refuses while a verify run is in flight', () => {
  const memberOfJob = (job) => ({ id: job.id, tip: job.tip, branch: job.id });

  test('a verify run in flight refuses the draw with its OWN reason, and refunds the start', async () => {
    const world = mkWorld();
    const ctx = { root: landingDir(world), cwd: world.repo };
    const job = seedJob(world, { id: 'ta5verif00000001', branch: 'bv', tip: world.base });
    verifierClaim.acquire(ctx.root, { tip: world.base }); // a verify run IS in flight (this process)
    assert.strictEqual(trainAsync.verifierOwed(ctx.root), true, 'a live verifier claim = a run in flight');
    // The draw the loop makes has already consumed the member's start; the refusal below must hand it back
    const taken = queue.takeNextBatch(ctx.root, { window: 1, exclude: trainAsync.takeHold(ctx) });
    assert.strictEqual(taken.length, 1, 'the draw takes the member');
    assert.strictEqual(queue.readJob(ctx.root, job.id).starts.count, 1, 'the take consumed one start');
    const lines = [];
    const result = await trainAsync.tick(ctx, [memberOfJob(job)], 'token', {}, {
      admitInline: async (c, members) => ({ settled: [], rest: members }),
      runGateFirst: async () => { throw new Error('no gate may start while a verifier is owed'); },
      progress: (message) => lines.push(message),
    });
    assert.strictEqual(result.started, false, 'the draw does not stack a second full gate');
    assert.strictEqual(result.reason, 'verifier_owed', 'its OWN reason — never the busyLine wording');
    assert.ok(lines.some((line) => line.includes('a verifier is owed')), JSON.stringify(lines));
    assert.ok(!lines.some((line) => line.includes('already in flight')), 'distinguishable from train-vs-train');
    assert.strictEqual(queue.readJob(ctx.root, job.id).state, 'queued', 'the member goes straight back');
    assert.strictEqual(queue.readJob(ctx.root, job.id).starts.count, 0, 'the start is refunded');
    assert.ok(metricLines(world).some((row) => row.jobId === job.id && row.reason === 'verifier_owed'), 'and it is recorded');
    await verifierClaim.release(ctx.root);
  });

  test('`gateBusy` / train-vs-train exclusion is unchanged: no verifier claim → the busy refusal', async () => {
    const world = mkWorld();
    const ctx = { root: landingDir(world), cwd: world.repo };
    const job = seedJob(world, { id: 'ta5busy000000001', branch: 'bb2', tip: world.base });
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    trainAsync.start({ trainId: 'train-ta5-busy', jobIds: ['ta5trainmember01'], run: async () => { await held; return []; } });
    assert.strictEqual(trainAsync.gateBusy(ctx.root), true, 'a gate is running');
    assert.strictEqual(trainAsync.verifierOwed(ctx.root), false, 'no verifier claim → nothing owed');
    const lines = [];
    const waited = await trainAsync.tick(ctx, [memberOfJob(job)], 'token', {}, {
      admitInline: async (c, members) => ({ settled: [], rest: members }),
      runGateFirst: async () => { throw new Error('a second train must never start'); },
      progress: (message) => lines.push(message),
    });
    assert.strictEqual(waited.started, false);
    assert.strictEqual(waited.reason, undefined, 'the train-busy refusal is NOT labelled verifier_owed');
    assert.ok(lines.some((line) => line.includes('already in flight')), JSON.stringify(lines));
    release();
    await trainAsync.settled();
  });

  test('LAND_BROKER_PRIORITY=0 restores today’s draw exactly', async () => {
    const world = mkWorld();
    const ctx = { root: landingDir(world), cwd: world.repo };
    const job = seedJob(world, { id: 'ta5off0000000001', branch: 'bo', tip: world.base });
    verifierClaim.acquire(ctx.root, { tip: world.base });
    await withFlag('LAND_BROKER_PRIORITY', '0', async () => {
      assert.strictEqual(trainAsync.brokerPriority(), false);
      assert.strictEqual(trainAsync.verifierOwed(ctx.root), false, 'the draw never consults the claim with the switch off');
      const result = await trainAsync.tick(ctx, [memberOfJob(job)], 'token', {}, {
        admitInline: async (c, members) => ({ settled: [], rest: members }),
        runGateFirst: async (c, members) => [`gated-${members[0].id}`],
        progress: noop,
      });
      assert.strictEqual(result.started, true, 'today: the draw starts its train');
      await trainAsync.settled();
    });
    await verifierClaim.release(ctx.root);
  });
});

// ================================================================================================
// The proof-only settlement: a cover per member, and the queue
// ================================================================================================

describe('the PASS of a proof-only train', () => {
  test('every member gets a cover, goes back to `queued` as train_proven, and the cover is accepted by the chain', () => {
    const world = mkWorld();
    const root = landingDir(world);
    const config = loadTargetLandingConfig(world.repo);
    const gates = gatesHash(config.gates);
    const trainBase = world.base;
    const trainTip = commitFile(world.repo, 'train.txt', 'train\n', 'the train');
    const tips = [branchWith(world.repo, 'c1', 'c1.txt', 'one\n'), branchWith(world.repo, 'c2', 'c2.txt', 'two\n')];
    const ids = ['ta1cover000000001', 'ta1cover000000002'];
    const landingNow = ids.map((id, index) => {
      seedJob(world, { id, branch: `c${index + 1}`, tip: tips[index] });
      queue.updateJob(root, id, { state: 'in_progress' });
      return { id, tip: tips[index] };
    });
    const progress = [];
    const result = trainAsync.settleProofOnly(root, {
      batchId: 'train-ta1cover',
      workdir: world.repo,
      config,
      built: { base: trainBase, train: trainTip },
      landingNow,
      gateSeconds: 12,
      gateTelemetry: { mode: 'broad', executed: 3, selected: 3 },
      windowBefore: 1,
      progress: (message) => progress.push(message),
    });

    assert.deepStrictEqual(result, { jobs: [], bisect: null }, 'a proof-only train lands nothing itself');
    for (const [index, id] of ids.entries()) {
      const cover = proof.readCover(root, { jobId: id, tip: tips[index], gatesHash: gates });
      assert.ok(cover, `${id} has a cover`);
      assert.strictEqual(cover.source, 'train-cover');
      assert.strictEqual(cover.verdict, 'PASS');
      assert.strictEqual(cover.train, trainTip);
      assert.strictEqual(cover.base, trainBase);
      const job = queue.readJob(root, id);
      assert.strictEqual(job.state, 'queued', `${id} is back on the queue`);
      assert.strictEqual(job.reason, 'train_proven');
    }
    const [row] = rowsOf(world, 'batch');
    assert.ok(row, 'the gate DID run: the batch row is still written');
    assert.strictEqual(row.verdict, 'PASS');
    assert.strictEqual(row.reason, 'train_proven');
    assert.strictEqual(row.covers, 2);
    assert.strictEqual(row.gateSeconds, 12);
    assert.deepStrictEqual(row.members, ids);
    assert.ok(progress.some((line) => line.includes('2/2 member(s) covered')), JSON.stringify(progress));

    // The chain ACCEPTS the cover while it is still evidence about the base being admitted onto: the
    // cover's base is the train's base, so every descendant of it (main as it moves) is proved.
    const moved = commitFile(world.repo, 'moved.txt', 'moved\n', 'main moves on');
    const accepted = proof.proofChain(world.repo, root, { base: moved, tip: tips[0], gatesHash: gates, jobId: ids[0] });
    assert.deepStrictEqual({ ok: accepted.ok, via: accepted.via }, { ok: true, via: 'cover' });
    // ...and refuses it the moment it stops being: a base that does not descend from the cover's, and a
    // chain read under another gates hash.
    const orphan = runOk(world.repo, ['commit-tree', treeOf(world.repo, 'main'), '-m', 'orphan']).trim();
    const elsewhere = proof.proofChain(world.repo, root, { base: orphan, tip: tips[0], gatesHash: gates, jobId: ids[0] });
    assert.strictEqual(elsewhere.ok, false, 'a base the cover was not proved against proves nothing');
    assert.strictEqual(elsewhere.via, 'commits', 'the walk falls back to the per-commit chain');
    assert.ok(elsewhere.missing.includes(tips[0]), JSON.stringify(elsewhere));
    const otherGates = proof.proofChain(world.repo, root, { base: moved, tip: tips[0], gatesHash: `${'0'.repeat(40)}`, jobId: ids[0] });
    assert.strictEqual(otherGates.via, 'commits', 'a proof from another gate is not this gate’s');
    // The per-commit path is untouched: no jobId, no cover lookup.
    const perCommit = proof.proofChain(world.repo, root, { base: moved, tip: tips[0], gatesHash: gates });
    assert.deepStrictEqual({ ok: perCommit.ok, via: perCommit.via }, { ok: false, via: 'commits' });
  });

  test('a member that is already terminal is left alone — a canceled job is never resurrected', () => {
    const world = mkWorld();
    const root = landingDir(world);
    const config = loadTargetLandingConfig(world.repo);
    const trainBase = world.base;
    const trainTip = commitFile(world.repo, 'train2.txt', 'train\n', 'the train');
    const tip = branchWith(world.repo, 'c3', 'c3.txt', 'three\n');
    const id = 'ta1canceled000001';
    seedJob(world, { id, branch: 'c3', tip });
    queue.finishJob(root, id, { state: 'canceled', reason: null });

    trainAsync.settleProofOnly(root, {
      batchId: 'train-ta1cancel',
      workdir: world.repo,
      config,
      built: { base: trainBase, train: trainTip },
      landingNow: [{ id, tip }],
      gateSeconds: 1,
      gateTelemetry: null,
      windowBefore: 0,
      progress: noop,
    });
    const job = queue.readJob(root, id);
    assert.strictEqual(job.state, 'canceled', 'the run proves nothing about a job nobody wants');
    assert.strictEqual(job.reason, null);
    assert.strictEqual(proof.readCover(root, { jobId: id, tip, gatesHash: gatesHash(config.gates) }), null);
  });
});

// ================================================================================================
// Meta-check — the REAL drain loop, with the train's gate held open
// ================================================================================================

const rowsOfEvent = (world, event) => metricLines(world).filter((row) => row.event === event);

function waitUntilRows(world, event, count, timeoutMs = 60000) {
  return waitUntil(() => {
    const rows = rowsOfEvent(world, event);
    return rows.length >= count ? rows : null;
  }, timeoutMs, `${count} ${event} row(s)`);
}

// The sentinel records one line per gate invocation (`job= train= base= tip= cwd= gate=`), so "this job
// ran a gate of its own" is a fact about the fixture, never an inference from timing.
function gateRowsFor(world, jobId) {
  return readSentinel(world, 'gates.log').split('\n').filter(Boolean).filter((line) => line.includes(`job=${jobId}`));
}

describe('meta — a held train gate never blocks the admission loop', () => {
  test('a provable job lands while the train gates; the train’s PASS then covers its members', async () => {
    const world = mkWorld();
    seedWindow(world, 2);
    fs.writeFileSync(sentinelPath(world, 'hold'), '');
    fs.writeFileSync(sentinelPath(world, 'release-count'), '0\n');

    // Two unprovable jobs: one gate-first train, whose gate is held from the moment it starts.
    const unproven = [1, 2].map((index) => {
      const branch = `bu${index}`;
      const tip = branchWith(world.repo, branch, `${branch}.txt`, `${index}\n`);
      return seedJob(world, { id: `ta1worldunprov000${index}`, branch, tip });
    });

    // LAND_TARGET_DIRTY_POLL_MS is the loop's idle poll (lib/landing/target-dirty.js, 30 s by default:
    // a runner holding its lease for work that is merely IN FLIGHT must not spin). It is a test seam
    // here, not a behaviour under test — at 30 s this case would spend two minutes waiting for takes
    // that nothing else can wake. It changes how OFTEN the loop looks, never what it does.
    const runner = startLand(world, world.repo, ['run'], { LAND_TARGET_DIRTY_POLL_MS: '250' });
    try {
      // The train is in flight through the REAL drain loop, and its members were admitted as GATE_FIRST
      // with the row naming the commits nothing proved.
      const admissions = await waitUntilRows(world, 'admission', 2);
      for (const job of unproven) {
        const row = admissions.find((candidate) => candidate.jobId === job.id);
        assert.ok(row, `an admission row for ${job.id}`);
        assert.strictEqual(row.verdict, 'GATE_FIRST');
        assert.strictEqual(row.reason, 'unproven_commits');
        assert.deepStrictEqual(row.missing, [job.tip], JSON.stringify(row));
      }
      await waitUntil(() => gateCount(world) >= 1, 60000, 'the train’s gate to start and hold');

      // In the runner's OWN words: the real loop said a train was IN FLIGHT while it kept drawing.
      // That sentence is only reachable on the async path — with `LAND_TRAIN_ASYNC=0` the loop is sitting
      // inside `runGateFirst` and never gets back to its idle poll, so this line is never printed and the
      // `waitTerminal` below only resolves after the gate is released. The step the flag brackets is
      // therefore measured, not assumed.
      const announced = await waitUntil(
        () => (runner.sink.err.match(/gate-first train is in flight \(\d+ member\(s\)\)/) || [null])[0],
        60000,
        'the loop to announce the in-flight train',
      );
      assert.ok(announced, `the runner kept drawing while it gated:\n${runner.sink.err}`);

      // A PROVABLE job — its own commit gate recorded the proof — lands while that gate is open.
      const pTip = branchWith(world.repo, 'bp1', 'p1.txt', 'p\n');
      recordProofFor(world, pTip, `${pTip}^`);
      const wt = addWorktree(world.repo, path.join(world.dir, 'wt-p1'), 'bp1');
      const submit = await landAsync(world, wt, ['submit', '--json']);
      assert.strictEqual(submit.code, 0, submit.err);
      const provableId = payloadOf(submit).jobId;
      const landed = await waitTerminal(world, provableId, 60000);
      assert.strictEqual(landed.state, 'landed', JSON.stringify(landed));
      assert.strictEqual(readSentinel(world, 'release-count'), '0\n', 'the train’s gate was STILL held when it landed');
      assert.deepStrictEqual(gateRowsFor(world, provableId), [], 'and the provable job ran no gate of its own');
      // The gate-once path: the proof store answered, so no gate ran and the record says so.
      assert.strictEqual(landed.gate.mode, 'proven', JSON.stringify(landed.gate));

      // A second UNPROVABLE job is not drawn while the train is in flight — it waits, and it is
      // never handed to a second train.
      const vTip = branchWith(world.repo, 'bv1', 'v1.txt', 'v\n');
      const waiting = seedJob(world, { id: 'ta1worldwaiting001', branch: 'bv1', tip: vTip });
      await assert.rejects(
        waitUntil(() => jobById(world, waiting.id).state !== 'queued', 2000, 'the waiting job to be gated'),
        /timed out/,
        'a job the train cannot admit stays queued',
      );
      assert.deepStrictEqual(gateRowsFor(world, waiting.id), []);
      assert.deepStrictEqual(rowsOfEvent(world, 'admission').filter((row) => row.jobId === waiting.id), []);
      // Nothing was drawn under the train, so nothing was requeued under it either: the hold is what
      // keeps a second gate-first draw off the queue instead of one requeue per poll.
      for (const job of [...unproven, waiting]) {
        assert.ok(
          !metricLines(world).some((row) => row.jobId === job.id && row.reason === 'train_busy'),
          `${job.id} was never drawn while the train held the gate`,
        );
      }

      // Release the train’s gate: its PASS is a proof-only PASS, so each member gets a COVER and
      // goes back on the queue, and both then land through ONE merge-first admission on the moved target.
      releaseGates(world);
      const all = await waitAllTerminal(world, 120000);
      assert.strictEqual(all.length, 4, JSON.stringify(all.map((job) => [job.id, job.state])));
      for (const job of all) assert.strictEqual(job.state, 'landed', `${job.id} ended ${job.state}`);
      const trainRow = rowsOfEvent(world, 'batch').find((row) => row.reason === 'train_proven');
      assert.ok(trainRow, `the train’s PASS is one proof-only batch row: ${JSON.stringify(rowsOfEvent(world, 'batch'))}`);
      assert.strictEqual(trainRow.covers, 2, 'one cover per member');
      for (const job of unproven) {
        const final = jobById(world, job.id);
        assert.strictEqual(final.admission, 'merge_first', `${job.id} landed through admission`);
        assert.ok(
          proof.readCover(landingDir(world), { jobId: job.id, tip: job.tip, gatesHash: gatesHash(loadTargetLandingConfig(world.repo).gates) }),
          `${job.id}’s cover is on disk`,
        );
      }

      // The runner awaited its trains on the way out and left no orphaned gate process behind.
      const gatePids = readSentinel(world, 'gate-pids.txt').split('\n').filter(Boolean).map(Number);
      assert.ok(gatePids.length >= 2, `the held train and the waiting job each ran a gate: ${JSON.stringify(gatePids)}`);
      // ...and the gates the fixture recorded say the same thing the queue does: the provable job never
      // gated, and the job that WAITED gated only after the target had already moved under the train.
      const gates = readSentinel(world, 'gates.log').split('\n').filter(Boolean).map(gateFields);
      assert.ok(!gates.some((row) => row.job === provableId), `no gate ran for the provable job: ${JSON.stringify(gates)}`);
      const waitingGate = gates.find((row) => row.job === waiting.id);
      assert.ok(waitingGate, `the job that waited was gated when the train released: ${JSON.stringify(gates)}`);
      assert.notStrictEqual(waitingGate.base, world.base, 'the target had moved before it gated — the provable job landed while the train held');
      await waitNoRunner(world, 60000);
      await waitUntil(() => gatePids.every((pid) => !pidAlive(pid)), 60000, 'every gate process to exit');
    } finally {
      releaseGates(world);
      await runner.done;
    }
  });
});
