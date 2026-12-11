'use strict';

// Characterization ("lib/single-flight.js ⊂ lib/inflight-coalescer.js").
// The census claimed single-flight is a strict subset of the in-flight coalescer. It is NOT: the two
// primitives answer opposite questions for a concurrent second caller —
//   single-flight  : JOIN the run already in flight (one execution, everyone gets ITS result), plus a
//                    TTL result memo and a synchronous variant;
//   coalescer      : LATEST-WINS re-dispatch (the trailing request runs AGAIN after the current run
//                    settles, and its waiters get the SECOND result).
// Aliasing one onto the other would change which result concurrent callers observe and how many
// times the work runs. So single-flight stays its own kernel primitive (exported from lib/kernel
// alongside the coalescer) and this test pins the difference so the claim cannot be re-made silently.

const test = require('node:test');
const assert = require('node:assert/strict');

const kernel = require('../lib/kernel');
const { createSingleFlight } = require('../lib/single-flight');
const { createInflightCoalescer } = require('../lib/inflight-coalescer');

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

test('single-flight: N concurrent callers share ONE execution and all observe its result', async () => {
  const flight = createSingleFlight({ name: 'x' });
  const gate = deferred();
  let runs = 0;
  const fn = async () => { runs += 1; await gate.promise; return `run-${runs}`; };
  const p1 = flight.run('k', fn);
  const p2 = flight.run('k', fn);
  const p3 = flight.run('k', fn);
  assert.equal(flight.inFlightCount(), 1);
  gate.resolve();
  assert.deepEqual(await Promise.all([p1, p2, p3]), ['run-1', 'run-1', 'run-1']);
  assert.equal(runs, 1, 'joined, never re-run');
  assert.deepEqual(flight.stats(), { name: 'x', runs: 1, joins: 2, hits: 0, rejects: 0, inFlight: 0, recent: 0 });
});

test('coalescer: a concurrent second caller is re-dispatched after the first settles (latest wins, TWO runs)', async () => {
  const gates = [deferred(), deferred()];
  const dispatched = [];
  const coalescer = createInflightCoalescer({
    dispatch: async (key, payload) => {
      dispatched.push(payload);
      await gates[dispatched.length - 1].promise;
      return `run-${dispatched.length}:${payload}`;
    },
  });
  const p1 = coalescer.requestResult('k', 'a');
  const p2 = coalescer.requestResult('k', 'b');
  const p3 = coalescer.requestResult('k', 'c');
  assert.equal(coalescer.isInFlight('k'), true);
  assert.equal(coalescer.hasPending('k'), true, 'the trailing slot holds the newest payload');
  gates[0].resolve();
  assert.equal(await p1, 'run-1:a');
  // the trailing batch runs AGAIN with the latest payload; both later waiters get the SECOND result
  await new Promise((r) => setImmediate(r));
  gates[1].resolve();
  assert.deepEqual(await Promise.all([p2, p3]), ['run-2:c', 'run-2:c']);
  assert.deepEqual(dispatched, ['a', 'c'], 'two executions; the middle payload was superseded');
});

test('single-flight result memo + runSync have no coalescer counterpart (a cached value skips the run entirely)', async () => {
  let now = 1000;
  const flight = createSingleFlight({ ttlMs: 100, now: () => now });
  let runs = 0;
  const fn = () => { runs += 1; return 'v'; };
  assert.equal(await flight.run('k', fn), 'v');
  assert.equal(await flight.run('k', fn), 'v', 'served from the TTL memo');
  assert.equal(flight.runSync('k', fn), 'v', 'sync path shares the same memo');
  assert.equal(runs, 1);
  now += 101;
  assert.equal(flight.runSync('k', fn), 'v');
  assert.equal(runs, 2, 'memo expired -> one more run');
  // pinned edge: a null result is never served from the memo (fresh() treats null as a miss)
  let nullRuns = 0;
  const nullFn = () => { nullRuns += 1; return null; };
  assert.equal(flight.runSync('n', nullFn), null);
  assert.equal(flight.runSync('n', nullFn), null);
  assert.equal(nullRuns, 2, 'null is re-run, not memoized');
  // pinned edge: a rejection is counted and NOT memoized
  await assert.rejects(() => flight.run('r', () => Promise.reject(new Error('boom'))), /boom/);
  assert.equal(flight.stats().rejects, 1);
  const coalescer = createInflightCoalescer({ dispatch: async () => 'x' });
  assert.equal(typeof coalescer.runSync, 'undefined');
  assert.equal(typeof coalescer.stats, 'undefined');
});

test('kernel exports both primitives side by side (no alias)', () => {
  assert.equal(kernel.createSingleFlight, createSingleFlight);
  assert.equal(kernel.createInflightCoalescer, createInflightCoalescer);
  assert.notEqual(kernel.createSingleFlight, kernel.createInflightCoalescer);
});
