'use strict';

// Before allocating a read window,
// readMemdaIncrementalDelta must shrink the window toward a floor when heapUsed already exceeds
// the configured budget, rather than allocating a full 2MB window into the ceiling. Forward
// progress must still be made (bytesRead > 0, cursor still advances) — it's just smaller.
//
// heapUsed of the real test process is ambient/nondeterministic (GC timing, module count), so
// these tests stub process.memoryUsage for exact, deterministic control instead of trying to
// guess a real threshold.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readMemdaIncrementalDelta, _clampMaxBytesForHeapHeadroomForTests } = require('../lib/memda-incremental-import');

function stubHeapUsedMb(mb) {
  const original = process.memoryUsage;
  process.memoryUsage = () => ({ ...original.call(process), heapUsed: mb * 1024 * 1024 });
  return () => { process.memoryUsage = original; };
}

function withEnv(vars, fn) {
  const previous = {};
  for (const key of Object.keys(vars)) previous[key] = process.env[key];
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const key of Object.keys(previous)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
}

function makeJsonlLine(uuid, index) {
  return JSON.stringify({
    type: 'user',
    uuid,
    parentUuid: null,
    timestamp: 1700000000000 + index,
    message: { role: 'user', content: `hello ${index}` },
  });
}

test('_clampMaxBytesForHeapHeadroomForTests: under budget leaves maxBytes untouched', async () => {
  const restoreHeap = stubHeapUsedMb(10);
  try {
    await withEnv({ CTM_IMPORT_HEAP_BUDGET_MB: '384', CTM_IMPORT_HEAP_GUARD: undefined }, () => {
      const result = _clampMaxBytesForHeapHeadroomForTests(2 * 1024 * 1024);
      assert.equal(result.clamped, false);
      assert.equal(result.maxBytes, 2 * 1024 * 1024);
    });
  } finally {
    restoreHeap();
  }
});

test('_clampMaxBytesForHeapHeadroomForTests: over budget clamps toward the floor', async () => {
  const restoreHeap = stubHeapUsedMb(500);
  try {
    await withEnv({ CTM_IMPORT_HEAP_BUDGET_MB: '384', CTM_IMPORT_HEAP_GUARD: undefined }, () => {
      const result = _clampMaxBytesForHeapHeadroomForTests(2 * 1024 * 1024);
      assert.equal(result.clamped, true);
      assert.equal(result.maxBytes, 256 * 1024);
    });
  } finally {
    restoreHeap();
  }
});

test('_clampMaxBytesForHeapHeadroomForTests: never clamps ABOVE the requested size', async () => {
  const restoreHeap = stubHeapUsedMb(500);
  try {
    await withEnv({ CTM_IMPORT_HEAP_BUDGET_MB: '384', CTM_IMPORT_HEAP_GUARD: undefined }, () => {
      const result = _clampMaxBytesForHeapHeadroomForTests(1024); // smaller than the floor already
      assert.equal(result.maxBytes, 1024);
    });
  } finally {
    restoreHeap();
  }
});

test('_clampMaxBytesForHeapHeadroomForTests: CTM_IMPORT_HEAP_GUARD=0 disables clamping entirely', async () => {
  const restoreHeap = stubHeapUsedMb(500);
  try {
    await withEnv({ CTM_IMPORT_HEAP_BUDGET_MB: '384', CTM_IMPORT_HEAP_GUARD: '0' }, () => {
      const result = _clampMaxBytesForHeapHeadroomForTests(2 * 1024 * 1024);
      assert.equal(result.clamped, false);
      assert.equal(result.maxBytes, 2 * 1024 * 1024);
    });
  } finally {
    restoreHeap();
  }
});

test('_clampMaxBytesForHeapHeadroomForTests: honors CTM_IMPORT_HEAP_BUDGET_MB override', async () => {
  const restoreHeap = stubHeapUsedMb(50);
  try {
    await withEnv({ CTM_IMPORT_HEAP_BUDGET_MB: '40', CTM_IMPORT_HEAP_GUARD: undefined }, () => {
      const result = _clampMaxBytesForHeapHeadroomForTests(2 * 1024 * 1024);
      assert.equal(result.clamped, true, 'heapUsed(50MB) > budget(40MB) must clamp');
    });
  } finally {
    restoreHeap();
  }
});

test('readMemdaIncrementalDelta: a heap-over-budget window shrinks the actual read and still makes forward progress', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-heap-guard-'));
  const filePath = path.join(dir, 'transcript.jsonl');
  // Build a file well over both the floor (256KB) and the default 2MB window request, so the
  // clamp is observable: without the guard bytesRead would head toward min(2MB, fileSize).
  const lines = [];
  let bytes = 0;
  let i = 0;
  while (bytes < 600 * 1024) {
    const line = makeJsonlLine(`u-${i}`, i);
    lines.push(line);
    bytes += Buffer.byteLength(line) + 1;
    i += 1;
  }
  fs.writeFileSync(filePath, lines.join('\n') + '\n');

  const restoreHeap = stubHeapUsedMb(500);
  try {
    await withEnv({ CTM_IMPORT_HEAP_BUDGET_MB: '384', CTM_IMPORT_HEAP_GUARD: undefined }, async () => {
      const result = await readMemdaIncrementalDelta({ filePath, maxBytes: 2 * 1024 * 1024 });
      assert.equal(result.status, 'delta');
      assert.ok(result.bytesRead > 0, 'must still make forward progress');
      assert.ok(result.bytesRead <= 256 * 1024, `expected a clamped <=256KB window, got ${result.bytesRead}`);
      assert.equal(result.metrics.heapGuardClamped, true);
      assert.ok(result.hasMore, 'a clamped window over a larger file should report hasMore');
    });
  } finally {
    restoreHeap();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaIncrementalDelta: heap under budget leaves the window unclamped', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-heap-guard-'));
  const filePath = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(filePath, makeJsonlLine('u-0', 0) + '\n');

  const restoreHeap = stubHeapUsedMb(10);
  try {
    await withEnv({ CTM_IMPORT_HEAP_BUDGET_MB: '384', CTM_IMPORT_HEAP_GUARD: undefined }, async () => {
      const result = await readMemdaIncrementalDelta({ filePath, maxBytes: 2 * 1024 * 1024 });
      assert.equal(result.status, 'delta');
      assert.equal(result.metrics.heapGuardClamped, false);
      assert.equal(result.hasMore, false);
    });
  } finally {
    restoreHeap();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
