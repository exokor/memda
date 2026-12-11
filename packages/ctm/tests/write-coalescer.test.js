'use strict';

// Generic write-coalescer: buffers individual enqueues and flushes them as ONE batch, so a
// high-frequency per-event write (e.g. ~20k/day approval observations) becomes a few batched
// DB ops instead of one worker round-trip + transaction + write-lock acquire per event. Pure +
// dependency-injected (injectable timers) so it tests without booting the server or touching a DB.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createWriteCoalescer } = require('../lib/write-coalescer');

// A controllable fake timer so tests are deterministic (no real setTimeout).
function fakeTimers() {
  let seq = 0;
  const pending = new Map();
  return {
    setTimer: (cb, ms) => { const id = ++seq; pending.set(id, { cb, ms }); return id; },
    clearTimer: (id) => { pending.delete(id); },
    // Fire every armed timer once (simulates the flush window elapsing).
    tick: () => { const cbs = [...pending.values()].map((t) => t.cb); pending.clear(); cbs.forEach((cb) => cb()); },
    armedCount: () => pending.size,
  };
}

test('coalesces multiple enqueues into ONE flush batch', () => {
  const t = fakeTimers();
  const batches = [];
  const c = createWriteCoalescer({
    flush: (batch) => batches.push(batch),
    setTimer: t.setTimer, clearTimer: t.clearTimer, flushMs: 1500, batchMax: 500,
  });
  c.enqueue({ id: 'a' });
  c.enqueue({ id: 'b' });
  c.enqueue({ id: 'c' });
  assert.equal(batches.length, 0, 'nothing flushed before the window elapses');
  assert.equal(c.pendingCount(), 3);
  t.tick(); // flush window elapses
  assert.equal(batches.length, 1, 'exactly one flush');
  assert.deepEqual(batches[0], [{ id: 'a' }, { id: 'b' }, { id: 'c' }], 'all three in one batch, in order');
  assert.equal(c.pendingCount(), 0);
});

test('flushes immediately when batchMax is reached (no wait for the timer)', () => {
  const t = fakeTimers();
  const batches = [];
  const c = createWriteCoalescer({
    flush: (batch) => batches.push(batch),
    setTimer: t.setTimer, clearTimer: t.clearTimer, flushMs: 1500, batchMax: 2,
  });
  c.enqueue({ id: 'a' });
  c.enqueue({ id: 'b' }); // hits batchMax → flush now
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 2);
  assert.equal(t.armedCount(), 0, 'timer disarmed after an immediate flush');
});

test('skips flush while the writer is degraded, keeps buffering, flushes on recovery', () => {
  const t = fakeTimers();
  const batches = [];
  let degraded = true;
  const c = createWriteCoalescer({
    flush: (batch) => batches.push(batch),
    isDegraded: () => degraded,
    setTimer: t.setTimer, clearTimer: t.clearTimer, flushMs: 1500, batchMax: 500,
  });
  c.enqueue({ id: 'a' });
  t.tick(); // window elapses but degraded → must NOT flush, must re-arm
  assert.equal(batches.length, 0, 'no flush while degraded');
  assert.equal(c.pendingCount(), 1, 'still buffered');
  assert.ok(t.armedCount() >= 1, 're-armed to retry');
  degraded = false;
  t.tick(); // recovered
  assert.equal(batches.length, 1, 'flushes once recovered');
  assert.equal(c.pendingCount(), 0);
});

test('flushForExit flushes synchronously and ignores the degraded gate', () => {
  const t = fakeTimers();
  const exitBatches = [];
  const c = createWriteCoalescer({
    flush: () => { throw new Error('periodic flush must not be used at exit'); },
    flushExit: (batch) => exitBatches.push(batch),
    isDegraded: () => true, // even though degraded, exit must still persist
    setTimer: t.setTimer, clearTimer: t.clearTimer, flushMs: 1500, batchMax: 500,
  });
  c.enqueue({ id: 'a' });
  c.enqueue({ id: 'b' });
  c.flushForExit();
  assert.equal(exitBatches.length, 1, 'one last-chance flush');
  assert.deepEqual(exitBatches[0], [{ id: 'a' }, { id: 'b' }]);
  assert.equal(c.pendingCount(), 0);
});

test('drops oldest beyond maxBuffer during a long degradation (bounded memory)', () => {
  const t = fakeTimers();
  let dropped = 0;
  const c = createWriteCoalescer({
    flush: () => {},
    isDegraded: () => true, // never drains → buffer grows
    onDrop: (n) => { dropped += n; },
    setTimer: t.setTimer, clearTimer: t.clearTimer, flushMs: 1500, batchMax: 2, maxBuffer: 3,
  });
  c.enqueue({ id: 1 });
  c.enqueue({ id: 2 });
  c.enqueue({ id: 3 });
  c.enqueue({ id: 4 }); // exceeds maxBuffer(3) → oldest dropped
  assert.equal(dropped, 1, 'one oldest item dropped');
  assert.equal(c.pendingCount(), 3, 'buffer bounded at maxBuffer');
});

test('sync mode writes each item synchronously (kill switch, no batching)', () => {
  const t = fakeTimers();
  const written = [];
  const batches = [];
  const c = createWriteCoalescer({
    flush: (batch) => batches.push(batch),
    writeSync: (item) => written.push(item),
    sync: true,
    setTimer: t.setTimer, clearTimer: t.clearTimer,
  });
  c.enqueue({ id: 'a' });
  c.enqueue({ id: 'b' });
  assert.deepEqual(written, [{ id: 'a' }, { id: 'b' }], 'each written synchronously');
  assert.equal(batches.length, 0, 'no batched flush in sync mode');
  assert.equal(c.pendingCount(), 0);
});
