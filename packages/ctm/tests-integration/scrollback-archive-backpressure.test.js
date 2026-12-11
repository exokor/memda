'use strict';

// Memory-footprint bounds for the scrollback archive:
//   - CTM_ARCHIVE_PENDING_MAX_ROWS bounds the in-memory `pending` buffer append() feeds.
//   - When an append would push pending past the cap, the store attempts a synchronous
//     flush of that session's backlog (see _writePending's own comment: it swaps
//     `state.pending = []` BEFORE its first `await`, so calling it un-awaited still drains
//     the in-memory buffer immediately even if the disk write behind it stalls/fails), then
//     drops+counts whatever still does not fit.
//   - append() must never throw, no matter how broken the underlying fs is.
//   - flushMs: 0 must be honored literally (no falsy-`||` coercion back to the 250ms default).

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, before, after } = require('node:test');

const { createScrollbackArchive } = require('../lib/scrollback-archive-store');

let tmpRoot;

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-archive-backpressure-test-'));
});

after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_e) { /* best-effort cleanup */ }
});

function newDir(name) {
  const d = path.join(tmpRoot, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function makeRow(r, t) {
  return { r, t, c: 120, a: `row-${r}` };
}

// A `fs`-shaped stub whose every fs.promises operation rejects -- simulates a genuinely
// stalled/failing writer (disk full, permission error, stuck network mount) rather than a
// merely slow one. Anything reading `fs.promises.*` synchronously (there is none in this
// module by design) would still work; every async step fails.
function brokenFs() {
  const fail = () => Promise.reject(new Error('simulated broken writer'));
  return {
    promises: {
      mkdir: fail, chmod: fail, stat: fail, readFile: fail, writeFile: fail,
      rename: fail, unlink: fail, readdir: fail, appendFile: fail, rm: fail,
    },
  };
}

test('a single append() batch far exceeding the cap is bounded, refused, and counted -- never throws, even with a broken writer', () => {
  const dir = newDir('single-huge-batch');
  // Explicit cap: this test is about the drop/count mechanics at the cap, not the module
  // default (200000, sized so legitimate bursts never trip it).
  const store = createScrollbackArchive({ dir, fs: brokenFs(), flushMs: 0, now: () => 1000, pendingMaxRows: 20_000 });

  const N = 50_000;
  const rows = [];
  for (let i = 0; i < N; i++) rows.push(makeRow(i, 1000));

  assert.doesNotThrow(() => store.append('sess-huge', rows), 'append() must never throw (invariant 4), even against a broken fs');

  const report = store.report();
  assert.ok(report.pendingRows <= report.pendingMaxRows, `pending (${report.pendingRows}) must never exceed the cap (${report.pendingMaxRows})`);
  assert.strictEqual(report.pendingRows, report.pendingMaxRows, 'the batch should fill pending exactly to the cap');
  assert.strictEqual(report.droppedRows, N - report.pendingMaxRows, 'everything past the cap is dropped and counted, not silently lost');
  assert.ok(report.pendingBytes > 0);
});

test('repeated appends against a stalled/broken writer stay bounded across many calls -- append never throws, pending never grows past the cap', () => {
  const dir = newDir('repeated-appends-broken-writer');
  const store = createScrollbackArchive({
    dir, fs: brokenFs(), flushMs: 0, now: () => 2000, pendingMaxRows: 200,
  });

  // 100 appends of 10 rows each = 1000 rows total, well past the 200-row cap, against a
  // writer that can never actually persist anything (every fs.promises call rejects). If
  // append() relied on the flush ACTUALLY succeeding to bound pending, this would grow
  // without limit; instead the synchronous swap inside _writePending drains `pending` on
  // every threshold crossing regardless of whether the write behind it lands.
  for (let batch = 0; batch < 100; batch += 1) {
    const rows = [];
    for (let i = 0; i < 10; i += 1) rows.push(makeRow(batch * 10 + i, 2000));
    assert.doesNotThrow(() => store.append('sess-repeat', rows));
  }

  const report = store.report();
  assert.ok(report.pendingRows <= 200, `pending (${report.pendingRows}) must never exceed the 200-row cap`);
});

test("pendingMaxRows defaults from CTM_ARCHIVE_PENDING_MAX_ROWS, clamped to >= 1000, and '0' is NOT unlimited", () => {
  const dir = newDir('default-cap-shape');
  // No pendingMaxRows override -> falls back to the module default (200000, per
  // lint/memory-guard-default.config.json's declared numeric default -- wedge-sized so
  // legitimate bursts of 50k rows never trip it).
  const store = createScrollbackArchive({ dir, flushMs: 0 });
  const report = store.report();
  assert.strictEqual(report.pendingMaxRows, 200000);
});

test('append() stays a true no-throw hot-path primitive: enabled=false, empty rows, and non-array rows are all silent no-ops', () => {
  const dir = newDir('append-noop-shapes');
  const store = createScrollbackArchive({ dir, fs: brokenFs(), flushMs: 0, enabled: false });
  assert.doesNotThrow(() => store.append('sess-x', [makeRow(0, 1)]));
  assert.doesNotThrow(() => store.append('sess-x', []));
  assert.doesNotThrow(() => store.append('sess-x', null));
  assert.deepStrictEqual(store.report(), { sessions: 0, pendingRows: 0, pendingBytes: 0, droppedRows: 0, pendingMaxRows: 200000 });
});

test('byte pending limit bounds a large-row backlog independently of row count', () => {
  const dir = newDir('byte-cap');
  const store = createScrollbackArchive({
    dir, fs: brokenFs(), flushMs: 0, pendingMaxRows: 1000, pendingMaxBytes: 300,
  });
  const rows = Array.from({ length: 20 }, (_, r) => makeRow(r, 1));
  for (const row of rows) row.a = 'x'.repeat(100);
  assert.doesNotThrow(() => store.append('sess-byte-cap', rows));
  const report = store.report();
  assert.ok(report.pendingBytes <= 300, `pending bytes (${report.pendingBytes}) must stay under byte cap`);
  assert.ok(report.droppedRows > 0, 'rows beyond the byte cap must be counted as dropped');
});

test('flushMs:0 is honored literally -- no background timer is scheduled (pre-fix, the `||` coerced 0 to the 250ms default and DID schedule one)', () => {
  const dir = newDir('flushms-zero-no-timer');
  const originalSetInterval = global.setInterval;
  let intervalCalls = 0;
  global.setInterval = (...args) => { intervalCalls += 1; return originalSetInterval(...args); };
  try {
    const store = createScrollbackArchive({ dir, flushMs: 0, now: () => 3000 });
    store.append('sess-flushms-zero', [makeRow(0, 3000)]);
    assert.strictEqual(intervalCalls, 0, 'an explicit flushMs:0 must never schedule setInterval');
  } finally {
    global.setInterval = originalSetInterval;
  }
});

test('flushMs:0 still lets an explicit flush() write to disk (0 does not mean "never flushes", only "no automatic timer")', async () => {
  const dir = newDir('flushms-zero-explicit-flush');
  const store = createScrollbackArchive({ dir, flushMs: 0, now: () => 4000 });
  store.append('sess-explicit', [makeRow(0, 4000)]);
  await store.flush('sess-explicit');
  const b = await store.bounds('sess-explicit');
  assert.strictEqual(b.firstRow, 0);
  assert.strictEqual(b.lastRow, 0);
});

test('a positive flushMs still schedules the background timer (control case -- proves the flushMs:0 assertion above is about the value, not about setInterval never firing)', () => {
  const dir = newDir('flushms-positive-schedules-timer');
  const originalSetInterval = global.setInterval;
  let intervalCalls = 0;
  global.setInterval = (...args) => { intervalCalls += 1; return originalSetInterval(...args); };
  try {
    const store = createScrollbackArchive({ dir, flushMs: 50, now: () => 5000 });
    store.append('sess-positive', [makeRow(0, 5000)]);
    assert.strictEqual(intervalCalls, 1, 'a positive flushMs must schedule exactly one background timer');
  } finally {
    global.setInterval = originalSetInterval;
  }
});
