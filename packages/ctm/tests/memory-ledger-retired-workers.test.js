'use strict';

// A read-pool worker the pool has already
// retired (lib/read-pool-client.js close()/retireIdleWorkers) is a dead isolate -- its
// last-known telemetry must not be double-booked into the ledger's live worker sums, and the
// count of excluded rows must stay visible via `retiredListed`.
//
// Part A tests the pure ledger arithmetic in isolation (buildMemoryLedger given synthetic
// rows). Part B proves the same truth end-to-end through a real read-pool client: workers that
// are actually retired report zeroed memory via getStatus(), and getStatus().size counts only
// the live ones.

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildMemoryLedger } = require('../lib/memory-ledger');
const { createReadPoolClient } = require('../lib/read-pool-client');

test('buildMemoryLedger excludes retired worker rows from the live sums, and counts them in retiredListed', () => {
  const MB = 1024 * 1024;
  const retiredRows = Array.from({ length: 9 }, (_, i) => ({
    kind: 'thread',
    retired: true,
    retiredAt: Date.now() - i,
    heapUsed: 100 * MB,
    external: 0,
    arrayBuffers: 0,
  }));
  const liveRows = Array.from({ length: 3 }, () => ({
    kind: 'thread',
    retired: false,
    heapUsed: 20 * MB,
    external: 0,
    arrayBuffers: 0,
  }));

  const ledger = buildMemoryLedger({
    processMemory: { rss: 500 * MB, heapUsed: 10 * MB, external: 0, arrayBuffers: 0 },
    workers: { readPool: [...retiredRows, ...liveRows] },
  });

  assert.equal(ledger.workerHeapBytes, 3 * 20 * MB, 'only the 3 live rows are summed');
  assert.equal(ledger.retiredListed, 9, 'every retired row is counted');
  assert.equal(ledger.workers.length, 12, 'raw rows (incl. retired) stay visible for inspection');
});

test('buildMemoryLedger retiredListed is 0 when no row is retired (backward compatible default)', () => {
  const ledger = buildMemoryLedger({
    processMemory: { rss: 100, heapUsed: 10, external: 0, arrayBuffers: 0 },
    workers: { readPool: [{ kind: 'thread', heapUsed: 5, external: 0, arrayBuffers: 0 }] },
  });
  assert.equal(ledger.retiredListed, 0);
  assert.equal(ledger.workerHeapBytes, 5);
});

test('a retired read-pool worker reports zeroed memory and is excluded from getStatus().size', async () => {
  const pool = createReadPoolClient({ size: 12, requestTimeoutMs: 5000 });
  await pool.start();
  try {
    // Floors: age past the 5-min lifetime / 60-s idle floor (test-only)
    for (const w of pool._workers) { w.startedAt = Date.now() - 600_000; w.lastActiveAt = Date.now() - 90_000; }
    const result = await pool.retireIdleWorkers({ keep: 3, reason: 'g3-test' });
    assert.equal(result.retired, 9, 'sanity: exactly 9 workers were idle candidates to retire');

    const status = pool.getStatus();
    assert.equal(status.workers.length, 12, 'all worker slots stay listed');
    assert.equal(status.retiredListed, 9);
    assert.equal(status.size, 3, 'size counts only LIVE (non-retired) workers');

    const retiredWorkers = status.workers.filter((w) => w.retired);
    assert.equal(retiredWorkers.length, 9);
    for (const worker of retiredWorkers) {
      assert.deepEqual(worker.memory, { heapUsed: 0, heapTotal: 0, external: 0, arrayBuffers: 0, rss: 0 });
      assert.ok(Number.isFinite(worker.retiredAt) && worker.retiredAt > 0);
    }
    const liveWorkers = status.workers.filter((w) => !w.retired);
    assert.equal(liveWorkers.length, 3);

    // Feed the retired+live worker rows straight into the ledger to prove the whole path
    // (real pool -> getStatus() -> buildMemoryLedger) excludes retired isolates end to end.
    const ledger = buildMemoryLedger({
      processMemory: process.memoryUsage(),
      workers: { readPool: status.workers },
    });
    assert.equal(ledger.retiredListed, 9);
  } finally {
    await pool.close();
  }
});
