'use strict';

// A read-pool request that won its class slot
// is not expired by its caller's main-loop stall before dispatch. Modelled on an earlier probe: a
// synchronous main-thread block right after request() — the client has already been admitted
// (the slot is free, so _acquireClassSlot resolves synchronously) and has not yet dispatched.

const test = require('node:test');
const assert = require('node:assert/strict');

// Per-test expectedMs for 'ping' without touching the frozen registry: the client destructures
// getReadPoolOp at require time, so wrap the registry's exports before the client loads.
const registryPath = require.resolve('../lib/read-pool-op-registry');
const registry = require('../lib/read-pool-op-registry');
const expectedOverrides = new Map();
require.cache[registryPath].exports = {
  ...registry,
  getReadPoolOp(op, ...rest) {
    const declaration = registry.getReadPoolOp(op, ...rest);
    if (!declaration || !expectedOverrides.has(op)) return declaration;
    return Object.freeze({ ...declaration, expectedMs: expectedOverrides.get(op) });
  },
};
const { createReadPoolClient } = require('../lib/read-pool-client');

const { waitFor } = require('../../../tools/wait-for');

// A synchronous, off-CPU main-thread stall: nothing on this event loop runs for ms.
const block = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

function captureLogger() {
  const lines = [];
  const push = (line) => lines.push(String(line));
  return { lines, logger: { log: push, info: push, warn: push, error: push, debug() {} } };
}

async function withPool(options, fn) {
  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 1000, closeTimeoutMs: 1000, ...options });
  await pool.start();
  try {
    await fn(pool);
  } finally {
    expectedOverrides.clear();
    await pool.close();
  }
}

test('a main-loop stall past the deadline after admission does not expire a request with a declared expectedMs', async () => {
  const { lines, logger } = captureLogger();
  await withPool({ logger }, async (pool) => {
    expectedOverrides.set('ping', 2000);
    const pending = pool.request('ping', { ts: 7 }, { timeoutMs: 200 });
    block(500);
    const result = await pending;
    assert.equal(result.ts, 7, 'the worker ran the request after the stall');
    const dispatchLines = lines.filter((line) => line.includes('[read-pool] dispatch past caller deadline'));
    assert.equal(dispatchLines.length, 1, 'logged once per request');
    const match = /op=ping class=interactive stalledMs=(\d+)/.exec(dispatchLines[0]);
    assert.ok(match, dispatchLines[0]);
    assert.ok(Number(match[1]) >= 250, `stalledMs reflects the overrun past the 200 ms deadline: ${match[1]}`);
  });
});

test('no stall, no dispatch-past-deadline line', async () => {
  const { lines, logger } = captureLogger();
  await withPool({ logger }, async (pool) => {
    expectedOverrides.set('ping', 25);
    assert.equal((await pool.request('ping', { ts: 8 }, { timeoutMs: 2000 })).ts, 8);
    assert.equal(lines.filter((line) => line.includes('dispatch past caller deadline')).length, 0);
  });
});

test('a request that cannot get a class slot before its deadline still fails with the wait-budget error', async () => {
  await withPool({}, async (pool) => {
    expectedOverrides.set('ping', 50);
    let blockerSettled = false;
    const blocker = pool.request('ping', { ts: 1, sleepMs: 1500 }, { timeoutMs: 5000 });
    blocker.finally(() => { blockerSettled = true; }).catch(() => { /* expected: asserted below via await blocker */ });
    await waitFor(() => pool.getStatus().workers.reduce((sum, w) => sum + w.inFlight, 0) > 0, { label: 'blocker admitted' });
    const inputBefore = pool.getStatus().inputCount;
    await assert.rejects(
      pool.request('ping', { ts: 2 }, { timeoutMs: 150 }),
      (error) => error?.code === 'CTM_READ_POOL_WAIT_BUDGET_EXCEEDED' && /wait budget exceeded: ping/.test(error.message),
    );
    assert.equal(blockerSettled, false, 'refused while the slot holder still runs: the admission wait is not extended by expectedMs');
    assert.equal(pool.getStatus().inputCount, inputBefore, 'the refused request never reached a worker');
    assert.equal((await blocker).ts, 1);
  });
});

test('an op with expectedMs 0 keeps the pre-dispatch expiry, now carrying stalledMs', async () => {
  await withPool({}, async (pool) => {
    expectedOverrides.set('ping', 0);
    const inputBefore = pool.getStatus().inputCount;
    const pending = pool.request('ping', { ts: 3 }, { timeoutMs: 200 });
    block(500);
    await assert.rejects(pending, (error) => {
      assert.equal(error.code, 'CTM_READ_POOL_REQUEST_EXPIRED');
      assert.match(error.message, /read-pool request timed out: ping/);
      assert.ok(error.stalledMs >= 250, `stalledMs=${error.stalledMs}`);
      return true;
    });
    assert.equal(pool.getStatus().inputCount, inputBefore, 'the expired request never reached a worker');
    const refusal = pool.getStatus().lastRefusals.at(-1);
    assert.equal(refusal.reason, 'expired');
    assert.ok(refusal.stalledMs >= 250, `refusal stalledMs=${refusal.stalledMs}`);
    assert.equal((await pool.request('ping', { ts: 4 }, { timeoutMs: 2000 })).ts, 4, 'the class slot was released and is reusable');
  });
});
