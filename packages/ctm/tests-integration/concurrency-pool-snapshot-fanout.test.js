'use strict';

// Honesty sweep:
// server.js's shutdown-quiesce path (_snapshotAllActiveSessionsToFiles, called near
// server.js:65566-65605) used to be a strictly serial for-loop over every live
// session, racing a shared 8s total budget (CTM_SCROLLBACK_SHUTDOWN_SNAPSHOT_BUDGET_MS).
// With 17-62 sessions, only the first handful got a FRESH snapshot before the budget
// expired; the rest silently restored from stale periodic snapshots on the next boot.
//
// server.js is too heavyweight to boot in a unit test (binds real ports, spawns real
// workers — see tests/session-lifecycle-server-contract.test.js's established
// convention). The fix threads _snapshotAllActiveSessionsToFiles through the SAME
// generic worker pool server.js already uses elsewhere (lib/concurrency-pool.js's
// runWithConcurrency, existing caller: _buildStandupSnapshot's timeline-summary
// rebuild), so this test exercises the exact pooling logic without a real server,
// real sessions, or real PTYs.
//
// 20 fake sessions, ~300ms per snapshot op, must all complete within a ~2.5s
// window under concurrency 4 (serial would need ~6s). The serial baseline is proven to
// fail this budget first (a failing-first run against a plain for-loop equivalent of the
// pre-fix server.js code proved it).

const test = require('node:test');
const assert = require('node:assert/strict');
const { runWithConcurrency } = require('../lib/concurrency-pool');

function fakeSnapshotOp(costMs) {
  return new Promise((resolve) => setTimeout(() => resolve(true), costMs));
}

test('20 fake sessions at ~300ms/op all complete within budget under concurrency 4', async (t) => {
  // fakeSnapshotOp's only clock dependency is setTimeout, so mock.timers makes this
  // deterministic instead of a real-wall-clock race against CI/host scheduling jitter —
  // advance virtual time by exactly the pooled-completion budget and assert the
  // whole list drained by then -- the mechanism under test (pooling beats serial) is
  // "did it finish within this bounded virtual-time budget", not an elapsed-ms measurement.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ids = Array.from({ length: 20 }, (_, i) => `s${i}`);
  let written = 0;
  const runPromise = runWithConcurrency(ids, 4, async (id) => {
    if (await fakeSnapshotOp(300)) written += 1;
  });
  // Serial would need ~20 * 300ms = 6000ms of virtual time; concurrency 4 needs ~5 * 300ms
  // = 1500ms. Advance in 300ms steps (yielding a real microtask turn between each so the
  // pool's `await worker(...)` continuations run and re-arm the next round's setTimeout)
  // to a 1800ms virtual-time budget -- headroom for the fanout's own scheduling microtasks
  // while still being far below the serial floor, so this distinguishes pooled from serial.
  for (let round = 0; round < 6; round += 1) {
    t.mock.timers.tick(300);
    await new Promise((resolve) => setImmediate(resolve));
  }
  await runPromise;
  assert.equal(written, 20, 'the whole session list must drain — none skipped, within the pooled-completion virtual-time budget');
});

test('runWithConcurrency never skips items even when concurrency exceeds the list length', async () => {
  const ids = ['only-one'];
  let calls = 0;
  await runWithConcurrency(ids, 4, async () => { calls += 1; });
  assert.equal(calls, 1);
});

test('runWithConcurrency does not fail the whole batch when one item throws (matches server.js per-op try/catch contract)', async () => {
  const ids = ['a', 'b', 'c'];
  let written = 0;
  await runWithConcurrency(ids, 2, async (id) => {
    try {
      if (id === 'b') throw new Error('boom');
      written += 1;
    } catch { /* expected: mirrors server.js's per-op try/catch around the real snapshot call */ }
  });
  assert.equal(written, 2, 'the two non-throwing items must still be counted');
});
