'use strict';

// buildSlicedPayloads maps a builder over a session list in wall-clock-bounded slices that yield the
// event loop between them, so a large broadcast build never blocks the main loop for the whole map.
// These tests assert the contract _doBroadcastSessionList relies on: every item is built exactly once
// in order; the result is identical to a plain map; a slice yields once its time budget is spent; at
// least one item is built per slice even if a single build overruns the budget; and empty input is a
// no-op that never yields.

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildSlicedPayloads, sessionIdsMissingFromSnapshot } = require('../lib/session-payload-slice');

test('builds every item exactly once, in order, identical to a plain map', async () => {
  const items = Array.from({ length: 50 }, (_, i) => i);
  const calls = [];
  const out = await buildSlicedPayloads(items, (it, idx) => {
    calls.push(idx);
    return { it, idx, tag: `p${it}` };
  }, { now: () => 0, yieldTick: async () => {} }); // now()===0 → never exceeds budget → single slice
  assert.deepEqual(calls, items, 'built each index once, in order');
  assert.deepEqual(out, items.map((it, idx) => ({ it, idx, tag: `p${it}` })));
});

test('yields between slices when the slice budget is exceeded', async () => {
  const items = Array.from({ length: 12 }, (_, i) => i);
  // Fake clock that advances 10ms per now() read. With sliceMs=24, each slice builds ~3 items
  // (the do/while checks now()-start after each build) before yielding.
  let clock = 0;
  const now = () => (clock += 10);
  let yields = 0;
  const sliceSizes = [];
  let builtThisSlice = 0;
  const out = await buildSlicedPayloads(items, (it) => { builtThisSlice++; return it; }, {
    sliceMs: 24,
    now,
    yieldTick: async () => { yields++; sliceSizes.push(builtThisSlice); builtThisSlice = 0; },
  });
  assert.deepEqual(out, items, 'all items built despite yielding');
  assert.ok(yields >= 2, `expected multiple yields for a budget-exceeding build (got ${yields})`);
  // Reconstruct the final (unyielded) slice.
  sliceSizes.push(builtThisSlice);
  assert.equal(sliceSizes.reduce((a, b) => a + b, 0), items.length, 'every item accounted for across slices');
});

test('always builds at least one item per slice even if a single build overruns the budget', async () => {
  const items = [0, 1, 2];
  // now() jumps far past the budget on the very first read inside each slice, so the do/while
  // condition is false immediately — but the do-body must still have run once.
  let big = 0;
  const now = () => (big += 1000); // every read is +1000ms, sliceMs=24 → always over budget
  let yields = 0;
  const out = await buildSlicedPayloads(items, (it) => it * 2, {
    sliceMs: 24, now, yieldTick: async () => { yields++; },
  });
  assert.deepEqual(out, [0, 2, 4], 'progress is made one item per slice, never stalls');
  assert.equal(yields, items.length - 1, 'yields once between each single-item slice');
});

test('empty input is a no-op and never yields', async () => {
  let yields = 0;
  const out = await buildSlicedPayloads([], () => { throw new Error('should not build'); }, {
    yieldTick: async () => { yields++; },
  });
  assert.deepEqual(out, []);
  assert.equal(yields, 0);
});

test('the whole build completes within a single slice when every build is cheap (memo-hit hot path)', async () => {
  // Real timer: 40 trivial builders should finish well under the 24ms budget → no yields.
  const items = Array.from({ length: 40 }, (_, i) => i);
  let yields = 0;
  const out = await buildSlicedPayloads(items, (it) => it, {
    sliceMs: 24,
    yieldTick: async () => { yields++; },
  });
  assert.equal(out.length, 40);
  assert.equal(yields, 0, 'cheap builds (the memo-hit common case) never yield');
});

const ids = (...a) => a.map(id => ({ id }));

test('sessionIdsMissingFromSnapshot: [] when live equals snapshot', () => {
  assert.deepEqual(sessionIdsMissingFromSnapshot(ids('a', 'b'), ids('a', 'b')), []);
});

test('sessionIdsMissingFromSnapshot: returns created ids in live order, ignoring removals', () => {
  const snap = ids('a', 'gone', 'b');
  const live = ids('x', 'a', 'b', 'y');
  assert.deepEqual(sessionIdsMissingFromSnapshot(snap, live), ['x', 'y']);
});

test('sessionIdsMissingFromSnapshot: skips null/undefined entries', () => {
  assert.deepEqual(sessionIdsMissingFromSnapshot([null, { id: 'a' }, undefined], [undefined, { id: 'a' }, null, { id: 'n' }]), ['n']);
});

test('a create during a build yield is detected after the build resolves (WP-9an)', async () => {
  const snapshot = Array.from({ length: 6 }, (_, i) => ({ id: 's' + (i + 1) }));
  const live = snapshot.slice();
  let first = true;
  const built = await buildSlicedPayloads(snapshot, s => ({ id: s.id }), {
    sliceMs: 0,
    yieldTick: async () => { if (first) { first = false; live.push({ id: 's7' }); } },
  });
  assert.equal(built.length, 6);
  assert.deepEqual(sessionIdsMissingFromSnapshot(snapshot, live), ['s7']);
});
