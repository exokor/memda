'use strict';

// Per-op CPU and heap
// attribution for the read pool. The pool is real and so is the worker
// (workers/read-pool-worker.js) — every number asserted here is the production one, measured in
// the thread that ran the op, not a fake worker's invention.
//
//   *      cpuByOp[op].count === responseByOp[op].count, and userMs + systemMs > 0
//   *      an op that allocates >= 50 MB leads heapTopDeltas
//   *      heapTopDeltas never exceeds 20 entries
//   *      CTM_PERF_ATTRIBUTION=0 records nothing and exposes empty objects/arrays

const test = require('node:test');
const { before, after } = test;
const assert = require('node:assert/strict');
const { createReadPoolClient } = require('../lib/read-pool-client');

const MB = 1024 * 1024;
const ATTRIBUTION_FLAG = 'CTM_PERF_ATTRIBUTION';
const TEST_OPS_FLAG = 'CTM_READ_POOL_TEST_OPS';
// A payload big enough that the round trip costs real (non-zero-to-0.1ms) CPU in the worker.
const PADDING = 'x'.repeat(100 * 1024);

let savedAttribution;
let savedTestOps;

before(() => {
  savedAttribution = process.env[ATTRIBUTION_FLAG];
  savedTestOps = process.env[TEST_OPS_FLAG];
  delete process.env[ATTRIBUTION_FLAG]; // attribution is ON by default in source
  // The handle spawns the native worker with {...process.env}, so this must be set before
  // pool.start() for the `ping` allocation hook to be armed in the worker.
  process.env[TEST_OPS_FLAG] = '1';
});

after(() => {
  if (savedAttribution === undefined) delete process.env[ATTRIBUTION_FLAG];
  else process.env[ATTRIBUTION_FLAG] = savedAttribution;
  if (savedTestOps === undefined) delete process.env[TEST_OPS_FLAG];
  else process.env[TEST_OPS_FLAG] = savedTestOps;
});

async function withPool(fn) {
  const pool = createReadPoolClient({ size: 2, requestTimeoutMs: 5000, closeTimeoutMs: 2000 });
  await pool.start();
  try {
    return await fn(pool);
  } finally {
    await pool.close();
  }
}

test('cpuByOp counts the same responses responseByOp does, and charges real CPU', async () => {
  await withPool(async (pool) => {
    const calls = 20;
    for (let i = 0; i < calls; i += 1) {
      const result = await pool.request('ping', { ts: i, padding: PADDING }, { timeoutMs: 5000 });
      assert.equal(result.ts, i);
    }
    const status = pool.getStatus();
    assert.ok(status.cpuByOp.ping, 'cpuByOp reports the op that ran');
    assert.equal(status.cpuByOp.ping.count, calls);
    assert.equal(
      status.cpuByOp.ping.count,
      status.responseByOp.ping.count,
      'same increment point as responseByOp (modulo in-flight)',
    );
    assert.ok(
      status.cpuByOp.ping.userMs + status.cpuByOp.ping.systemMs > 0,
      `20 real ops cost real CPU: ${JSON.stringify(status.cpuByOp.ping)}`,
    );
  });
});

test('a TRANSFERRED response (resultBuffer path) is attributed too, per op', async () => {
  await withPool(async (pool) => {
    // ~20 × 100 KB: comfortably inside the op's 8 MiB input bound, and enough serialisation work
    // that the CPU total cannot round to zero at 0.1 ms precision.
    const sessions = Array.from({ length: 20 }, (_, i) => ({ id: `s${i}`, name: `session ${i}`, padding: PADDING }));
    for (let i = 0; i < 3; i += 1) {
      await pool.request('serializeSessionListPayload', { type: 'sessions', restoring: false, sessions }, { timeoutMs: 5000 });
    }
    const status = pool.getStatus();
    assert.equal(status.cpuByOp.serializeSessionListPayload.count, 3);
    assert.equal(
      status.cpuByOp.serializeSessionListPayload.count,
      status.responseByOp.serializeSessionListPayload.count,
    );
    assert.ok(
      status.cpuByOp.serializeSessionListPayload.userMs + status.cpuByOp.serializeSessionListPayload.systemMs > 0,
      `serialising ~400 sessions costs real CPU: ${JSON.stringify(status.cpuByOp.serializeSessionListPayload)}`,
    );
    assert.equal(status.cpuByOp.ping, undefined, 'ops are keyed separately');
  });
});

test('the op that allocates >= 50 MB leads heapTopDeltas', async () => {
  await withPool(async (pool) => {
    // `allocMb` is the worker-side test hook on the already-declared `ping` op, inert unless
    // CTM_READ_POOL_TEST_OPS=1. The buffer is retained until the op returns, so the delta the
    // worker measures at response time is the allocation itself.
    await pool.request('ping', { ts: 1 }, { timeoutMs: 5000 });
    await pool.request('ping', { ts: 2, allocMb: 64 }, { timeoutMs: 5000 });
    const top = pool.getStatus().heapTopDeltas[0];
    assert.ok(top, 'a heap delta was recorded');
    assert.equal(top.op, 'ping');
    const total = top.heapDeltaBytes + top.externalDeltaBytes;
    assert.ok(total >= 50 * MB, `64 MB retained allocation must lead: ${total} bytes`);
    assert.ok(Number.isFinite(top.at) && top.at > 0, 'each row carries the time it was measured');
  });
});

test('negative control: with CTM_READ_POOL_TEST_OPS off the allocation hook is inert', async () => {
  process.env[TEST_OPS_FLAG] = '0';
  try {
    await withPool(async (pool) => {
      await pool.request('ping', { ts: 1, allocMb: 64 }, { timeoutMs: 5000 });
      const rows = pool.getStatus().heapTopDeltas;
      const total = rows.length > 0 ? rows[0].heapDeltaBytes + rows[0].externalDeltaBytes : 0;
      assert.ok(total < 50 * MB, `no 64 MB allocation may happen without the test-op gate: ${total}`);
    });
  } finally {
    process.env[TEST_OPS_FLAG] = '1';
  }
});

test('heapTopDeltas is bounded to 20 entries, largest heap+external delta first', async () => {
  await withPool(async (pool) => {
    for (let i = 0; i < 30; i += 1) {
      pool._pushHeapDelta({ op: `op${i}`, heapDeltaBytes: i * MB, externalDeltaBytes: 0, at: Date.now() });
    }
    const rows = pool.getStatus().heapTopDeltas;
    assert.equal(rows.length, 20, 'exactly the bounded ring size');
    assert.equal(rows[0].heapDeltaBytes, 29 * MB, 'largest first');
    assert.equal(rows[19].heapDeltaBytes, 10 * MB, 'the smallest survivor is the 20th largest');
    // A row that cannot beat the smallest is dropped without shifting the list.
    pool._pushHeapDelta({ op: 'too-small', heapDeltaBytes: 1, externalDeltaBytes: 0, at: Date.now() });
    assert.equal(pool.getStatus().heapTopDeltas.length, 20);
    assert.equal(pool.getStatus().heapTopDeltas[19].heapDeltaBytes, 10 * MB);
  });
});

test('CTM_PERF_ATTRIBUTION=0: the op still runs, nothing is recorded and nothing new is exposed', async () => {
  process.env[ATTRIBUTION_FLAG] = '0';
  try {
    await withPool(async (pool) => {
      const result = await pool.request('ping', { ts: 9, allocMb: 64 }, { timeoutMs: 5000 });
      assert.equal(result.ts, 9, 'the measurement gate never changes what an op does');
      const status = pool.getStatus();
      assert.deepEqual(status.cpuByOp, {});
      assert.deepEqual(status.heapTopDeltas, []);
      // The pre-existing counters are untouched by the gate.
      assert.equal(status.responseByOp.ping.count, 1);
    });
  } finally {
    delete process.env[ATTRIBUTION_FLAG];
  }
});
