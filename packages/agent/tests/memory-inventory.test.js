'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const inventory = require('../lib/memory-inventory');

// The unit tier bundles many test files into one process; production modules
// required by OTHER files in the bundle (brain, scheduler, embeddings, etc.)
// self-register real caches into this module's process-global singleton on
// require/init, and never call resetForTests(). An afterEach alone only
// cleans up what THIS file registered -- it does nothing about caches that
// were already sitting in the registry from earlier-run files by the time
// this file's first test takes its baseline snapshot. Reset before every
// test too, so `before.cache_count === 1` measures only what this test
// itself registers, not whatever the rest of the bundled process left behind.
beforeEach(() => inventory.resetForTests());
afterEach(() => inventory.resetForTests());

test('memory inventory byte-accounts caches and clears pressure-sensitive entries', () => {
  const cache = new Map([['image', Buffer.alloc(1024)]]);
  inventory.registerCache('test.cache', {
    owner: 'test',
    maxBytes: 2048,
    pressurePolicy: 'clear',
    getStats: () => ({ entries: cache.size, currentBytes: inventory.estimateBytes(cache), hits: 2, misses: 1, evictions: 0 }),
    clear: () => cache.clear(),
  });
  const before = inventory.snapshot();
  assert.equal(before.cache_count, 1);
  assert.ok(before.current_bytes >= 1024);
  assert.equal(before.caches[0].max_bytes, 2048);
  const after = inventory.applyPressure('hard-rss');
  assert.equal(after.caches[0].entries, 0);
  assert.equal(after.pressure.cleared, 1);
});

test('memory inventory rejects caches without enforceable ownership and byte bounds', () => {
  assert.throws(() => inventory.registerCache('missing.owner', {
    maxBytes: 1,
    getStats: () => ({}),
  }), /requires owner/);
  assert.throws(() => inventory.registerCache('missing.limit', {
    owner: 'test',
    getStats: () => ({}),
  }), /positive maxBytes/);
  assert.throws(() => inventory.registerCache('missing.clear', {
    owner: 'test',
    maxBytes: 1,
    pressurePolicy: 'clear',
    getStats: () => ({}),
  }), /requires clear/);
});

test('compact memory inventory keeps byte totals without cache descriptors', () => {
  inventory.registerCache('test.compact', {
    owner: 'test',
    maxBytes: 4096,
    pressurePolicy: 'retain',
    getStats: () => ({ entries: 1, currentBytes: 128 }),
  });
  const compact = inventory.snapshot({ compact: true });
  assert.equal(compact.cache_count, 1);
  assert.equal(compact.current_bytes, 128);
  assert.equal(compact.max_bytes, 4096);
  assert.equal('caches' in compact, false);
});

// The pragma win is
// invisible to its own inventory -- processes[] previously carried no rssMB at all.
// snapshotWithProcessRss() is the async sibling used by the diagnostics endpoint
// (api-memda.js /api/memda/diagnostics/memory); snapshotWithProcesses() itself stays
// synchronous and unchanged for its other/legacy callers.

test('snapshotWithProcessRss: adds rssMB to every processes[] entry via one ps spawn, using the real live pid', async () => {
  const result = await inventory.snapshotWithProcessRss();
  assert.ok(Array.isArray(result.processes) && result.processes.length >= 1);
  const mainEntry = result.processes.find((p) => p.pid === process.pid);
  assert.ok(mainEntry, 'the main memda process itself is always in processes[]');
  assert.ok(Number.isFinite(mainEntry.rssMB) && mainEntry.rssMB > 0, `expected positive rssMB, got ${mainEntry.rssMB}`);
  // base snapshotWithProcesses() shape is preserved (additive only).
  assert.equal(result.process_count, result.processes.length);
  assert.ok('caches_by_process' in result);
});

test('snapshotWithProcessRss: tolerant of a dead pid -- rssMB falls back to null, never throws', async () => {
  const fakeExec = (_cmd, _args, _opts, cb) => cb(null, '');
  const result = await inventory.snapshotWithProcessRss({ execFn: fakeExec });
  assert.ok(result.processes.length >= 1);
  for (const p of result.processes) {
    assert.equal(p.rssMB, null, `dead/unmatched pid ${p.pid} must yield rssMB: null, not throw or omit the field`);
  }
});

test('snapshotWithProcessRss: one ps spawn covers every process, not one spawn per process', async () => {
  let execCalls = 0;
  const fakeExec = (_cmd, _args, _opts, cb) => {
    execCalls += 1;
    cb(null, `${process.pid} 2048\n`);
  };
  const result = await inventory.snapshotWithProcessRss({ execFn: fakeExec });
  assert.equal(execCalls, 1, 'exactly one ps spawn regardless of processes[] length');
  const mainEntry = result.processes.find((p) => p.pid === process.pid);
  assert.equal(mainEntry.rssMB, 2);
});

test('runtime process inventory is supplied by an explicit owner bridge', () => {
  const restore = inventory.configureRuntimeWorkerPoolBridge({
    getStatus: () => ({
      workers: [{ role: 'fixture-worker', pid: 123, memoryInventory: { caches: [] } }],
      dbProcesses: {
        io: { pid: 456, memoryInventory: { caches: [] } },
      },
      toolProcess: null,
    }),
    applyPressure: () => Promise.resolve([]),
  });
  try {
    const result = inventory.snapshotWithProcesses();
    assert.ok(result.processes.some(row => row.role === 'runtime:fixture-worker'));
    assert.ok(result.processes.some(row => row.role === 'runtime:db-process:io' && row.pid === 456), 'one inventory entry per db-process child');
  } finally {
    restore();
  }
});
