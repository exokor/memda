'use strict';
// Integration-tier acceptance for the landing queue: the meta-test that the caps hold under abuse.
//
// One test file, two bounds, both driven through the REAL take path (`queue.takeNextBatch`) with fakes:
//  * under a 50-job burst, with a broker configured for N slots and a fake gate that records
//     how many gates are in flight, never more than N gates run at once, and every job is gated exactly
//     once. The gate is a promise, never a process: no real test execution, no real broker.
//  * with the flags at their source default (`LAND_SPECULATIVE_DEPTH` unset = 0) the burst is
//     SERIAL: one gate at a time, which is the byte-identical behaviour the default asks for.
//  * every `batch-selection` metrics row the takes write carries a NUMERIC `capacity`.
//
// Why the limiter is the thing the bound is asserted through: it is the one object that counts slots
// (`lib/landing/speculation.js#createLimiter`), so "at most N in flight" is its arithmetic and not a
// timing observation. What this file does NOT do — and cannot, in the files it owns — is run N
// CHAINED trains: train i built on the merged result of trains 1..i-1, landed strictly in order, with a
// FAIL of train i cancelling i+1..N. That base chaining lives in `lib/landing/batch-runner.js`, whose
// train build owns the base; the rest is out of scope for this file.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');

const queue = require('../lib/landing/queue');
const speculation = require('../lib/landing/speculation');
const { createWorldRegistry } = require('../tests/helpers/landing-world');

const { mkTmp, cleanup, killChildren } = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

function mkRoot() {
  return mkTmp('landing-admission-load-');
}

// A queued job through the real enqueue path, so the order the take reads is the canonical one. The id
// is zero padded and increasing (arrival order to `sortOrder`).
function seedJob(root, index) {
  const id = String(index).padStart(6, '0');
  queue.enqueue(root, {
    id,
    branch: `burst-${index}`,
    tip: `tip${index}`,
    state: 'queued',
    title: `burst ${index}`,
    priority: 'normal',
    submittedBy: { session: 'admission-load', kind: 'admission-load' },
    timestamps: { queued: queue.nowIso() },
  });
  return id;
}

function metricRows(root) {
  const dir = require('node:path').join(root, 'metrics');
  const fs = require('node:fs');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    /* expected: the first take has not written anything yet */
    return [];
  }
  const rows = [];
  for (const name of names.slice().sort()) {
    for (const line of fs.readFileSync(require('node:path').join(dir, name), 'utf8').split('\n')) {
      if (line.trim()) rows.push(JSON.parse(line));
    }
  }
  return rows;
}

// A fake broker: N slots, and a fake gate that records the concurrency it saw. `gate()` is the caller's
// stand-in for the real gate child — an async function, never a process.
function fakeBroker(slots) {
  const limiter = speculation.createLimiter(slots);
  const state = { peak: 0, inFlight: 0, gated: [], refused: 0 };
  return {
    capacity: slots,
    peak: () => state.peak,
    gated: () => state.gated.slice(),
    refused: () => state.refused,
    // Returns the gate's own value, or null when every slot is held ("this gate waits").
    async run(id, gate) {
      const release = limiter.acquire();
      if (!release) {
        state.refused += 1;
        return null;
      }
      state.inFlight += 1;
      state.peak = Math.max(state.peak, state.inFlight);
      try {
        const value = await gate(id);
        state.gated.push(id);
        return value;
      } finally {
        state.inFlight -= 1;
        release();
      }
    },
  };
}

// The runner's own loop, in miniature: draw through the real take, hand every member to the gate
// through the broker, settle the ones that ran, requeue the ones that waited, and go round again. Bounded
// so a bug cannot spin forever.
async function burst(root, { jobs, slots, window = slots, maxRounds = 200 }) {
  const broker = fakeBroker(slots);
  const pending = new Set(jobs);
  let rounds = 0;
  while (pending.size) {
    rounds += 1;
    assert.ok(rounds <= maxRounds, `the burst must drain in <= ${maxRounds} rounds (drained ${jobs.length - pending.size}/${jobs.length})`);
    const members = queue.takeNextBatch(root, { targetTip: 'main-tip', window, admitMax: window });
    assert.ok(members.length <= window, 'a take never exceeds its window');
    if (!members.length) break;
    const results = await Promise.all(members.map((member) => broker.run(member.id, async () => {
      // Yield between acquire and release so two gates really do overlap when they can.
      await new Promise((resolve) => setImmediate(resolve));
      return member.id;
    })));
    members.forEach((member, index) => {
      if (results[index] === null) {
        queue.requeueHalf(root, [member], { reason: 'train_busy' });
        return;
      }
      pending.delete(member.id);
      queue.finishJob(root, member.id, {
        state: 'landed',
        reason: null,
        timestamps: { ...(member.timestamps || {}), landed: queue.nowIso() },
      });
    });
  }
  return { broker, rounds };
}

describe('meta-test — the caps hold under a 50-job burst', () => {
  test('with N slots, no more than N gates are ever in flight', async () => {
    const root = mkRoot();
    const jobs = [];
    for (let index = 0; index < 50; index += 1) jobs.push(seedJob(root, index));
    const { broker } = await burst(root, { jobs, slots: 4 });
    assert.strictEqual(broker.peak() <= 4, true, `peak ${broker.peak()} must not exceed the 4 slots`);
    assert.strictEqual(broker.gated().length, 50, 'every job was gated exactly once');
    assert.strictEqual(new Set(broker.gated()).size, 50, 'and no job was gated twice');
    assert.deepStrictEqual(jobs.filter((id) => queue.readJob(root, id).state !== 'landed'), [], 'the burst drained');
  });

  test('at one slot the same burst is strictly serial', async () => {
    const root = mkRoot();
    const jobs = [];
    for (let index = 0; index < 50; index += 1) jobs.push(seedJob(root, index));
    const { broker } = await burst(root, { jobs, slots: 1 });
    assert.strictEqual(broker.peak(), 1, 'one slot is one gate at a time');
    assert.strictEqual(broker.refused(), 0, 'a window of one never draws a second member to refuse');
    assert.strictEqual(broker.gated().length, 50);
  });

  test('an over-wide take waits on the broker instead of running a gate it has no slot for', async () => {
    const root = mkRoot();
    const jobs = [];
    for (let index = 0; index < 6; index += 1) jobs.push(seedJob(root, index));
    // A window wider than the broker: the draw hands over 6 members, 2 slots run at a time, and the
    // ones that could not get a slot are handed back — never run out of order.
    const { broker } = await burst(root, { jobs, slots: 2, window: 6 });
    assert.strictEqual(broker.peak() <= 2, true, `peak ${broker.peak()} must not exceed the 2 slots`);
    assert.ok(broker.refused() > 0, 'a take wider than the broker really did wait');
    assert.strictEqual(broker.gated().length, 6);
  });

  test('with the flags at their source default the burst is serial (depth 0)', async () => {
    const root = mkRoot();
    const jobs = [];
    for (let index = 0; index < 50; index += 1) jobs.push(seedJob(root, index));
    await withEnv('LAND_SPECULATIVE_DEPTH', null, async () => {
      assert.strictEqual(speculation.configuredDepth(), 0, 'off in source, by design');
      const depth = await speculation.depthFor(root, { now: Date.now() });
      assert.strictEqual(depth, 0, 'nothing measured, nothing enabled');
      const limit = Math.max(1, depth);
      const { broker } = await burst(root, { jobs, slots: limit, window: limit });
      assert.strictEqual(broker.peak(), 1, 'depth 0 runs one gate at a time — byte-identical behaviour');
      assert.strictEqual(broker.gated().length, 50);
    });
  });
});

describe('the batch-selection row publishes its capacity', () => {
  test('every row the takes write carries a numeric capacity at least its member count', () => {
    const root = mkRoot();
    for (let index = 0; index < 5; index += 1) seedJob(root, index);
    const drawings = [
      queue.takeNextBatch(root, { targetTip: 'main-tip', window: 3 }),
      queue.takeNextBatch(root, { targetTip: 'main-tip', window: 3 }),
    ];
    const rows = metricRows(root).filter((row) => row.event === 'batch-selection');
    assert.ok(rows.length >= 1, 'a take writes a selection row');
    assert.strictEqual(rows.length, drawings.filter((members) => members.length > 0).length, 'one row per non-empty take');
    for (const row of rows) {
      assert.strictEqual(Number.isSafeInteger(row.capacity), true, `capacity must be a safe integer, got ${JSON.stringify(row.capacity)}`);
      assert.ok(row.capacity > 0, 'a capacity of zero would mean a take that can never run');
      assert.ok(row.capacity >= row.candidates.filter((candidate) => candidate.disposition === 'selected').length,
        'the published capacity bounds the members the row selected');
    }
  });
});
