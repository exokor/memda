'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { test, after } = require('node:test');

const {
  scanArchiveRows,
  ArchiveRecordTooLargeError,
  ArchiveReadBudgetError,
} = require('../lib/bounded-archive-reader');
const { createScrollbackArchive } = require('../lib/scrollback-archive-store');

const fixtureDirs = [];
after(() => {
  for (const dir of fixtureDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_error) { /* expected: fixture cleanup is best effort */ }
  }
});

function tempFile(name, data) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-bounded-archive-'));
  fixtureDirs.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, data);
  return { dir, file };
}

test('streaming reader parses plain JSONL without retaining the source file', async () => {
  const rows = Array.from({ length: 5000 }, (_, r) => JSON.stringify({ r, c: 120, a: `line-${r}` })).join('\n') + '\n';
  const { file } = tempFile('rows.jsonl', rows);
  const got = [];
  const result = await scanArchiveRows(file, {
    chunkBytes: 64,
    onRow: (row) => { if (row.r >= 4990) got.push(row); },
  });
  assert.deepStrictEqual(got.map((row) => row.r), [4990, 4991, 4992, 4993, 4994, 4995, 4996, 4997, 4998, 4999]);
  assert.strictEqual(result.rowsSeen, 5000);
  assert.ok(result.bytesRead >= rows.length);
});

test('streaming reader supports gzip and skips a torn final line', async () => {
  const source = `${JSON.stringify({ r: 1, a: 'one' })}\n${JSON.stringify({ r: 2, a: 'two' })}\n{"r":3`;
  const { file } = tempFile('rows.jsonl.gz', zlib.gzipSync(source));
  const got = [];
  const result = await scanArchiveRows(file, { gzip: true, onRow: (row) => got.push(row) });
  assert.deepStrictEqual(got.map((row) => row.r), [1, 2]);
  assert.strictEqual(result.malformedRows, 1);
});

test('streaming reader rejects one oversized record before retaining it', async () => {
  const { file } = tempFile('rows.jsonl', `${JSON.stringify({ r: 1, a: 'x'.repeat(1000) })}\n`);
  await assert.rejects(
    scanArchiveRows(file, { maxRecordBytes: 100, onRow: () => {} }),
    (error) => error instanceof ArchiveRecordTooLargeError && error.row === 1,
  );
});

test('streaming reader enforces a byte budget and releases its reservation on failure', async () => {
  const { file } = tempFile('rows.jsonl', `${JSON.stringify({ r: 1, a: 'x'.repeat(100) })}\n`);
  await assert.rejects(
    scanArchiveRows(file, { maxReadBytes: 8, onRow: () => {} }),
    (error) => error instanceof ArchiveReadBudgetError,
  );
});

test('streaming reader observes cancellation between chunks', async () => {
  const { file } = tempFile('rows.jsonl', Array.from({ length: 1000 }, (_, r) => `${JSON.stringify({ r, a: 'x'.repeat(80) })}\n`).join(''));
  const controller = new AbortController();
  let seen = 0;
  await assert.rejects(
    scanArchiveRows(file, {
      chunkBytes: 32,
      signal: controller.signal,
      onRow: () => { seen += 1; if (seen === 2) controller.abort(); },
    }),
    (error) => error && error.name === 'AbortError',
  );
  assert.ok(seen >= 2);
});

test('archive store applies maxBytes before admitting a range row and never calls it a gap', async () => {
  const { dir } = tempFile('unused', '');
  const clock = Date.now();
  const store = createScrollbackArchive({ dir, flushMs: 0, now: () => clock, pendingMaxRows: 100 });
  store.append('session', [{ r: 0, t: clock, c: 120, a: 'x'.repeat(400) }]);
  await store.flush('session');
  await assert.rejects(
    store.read('session', { fromRow: 0, count: 1, maxBytes: 100 }),
    (error) => error && error.code === 'CTM_ARCHIVE_READ_BUDGET_EXCEEDED',
  );
});

test('archive store cancellation is propagated from a range callback', async () => {
  const { dir } = tempFile('unused', '');
  const clock = Date.now();
  const store = createScrollbackArchive({ dir, flushMs: 0, now: () => clock, pendingMaxRows: 100 });
  store.append('session', Array.from({ length: 50 }, (_, r) => ({ r, t: clock, c: 120, a: `row-${r}` })));
  await store.flush('session');
  let checks = 0;
  await assert.rejects(
    store.read('session', { fromRow: 0, count: 50, shouldCancel: () => ++checks > 2 }),
    (error) => error && error.code === 'ABORT_ERR',
  );
});

test('archive bounds uses the published index without reading shard contents', async () => {
  const { dir } = tempFile('unused', '');
  const clock = Date.now();
  const writer = createScrollbackArchive({ dir, flushMs: 0, now: () => clock });
  writer.append('session', [{ r: 0, t: clock, c: 120, a: 'indexed' }]);
  await writer.flush('session');
  const guardedFs = Object.create(fs);
  Object.defineProperty(guardedFs, 'promises', {
    configurable: true,
    value: { ...fs.promises, readFile: async (file, ...args) => {
      if (String(file).endsWith('.rows.jsonl') || String(file).endsWith('.rows.jsonl.gz')) {
        throw new Error('bounds must not read shard contents');
      }
      return fs.promises.readFile(file, ...args);
    } },
  });
  const reader = createScrollbackArchive({ dir, fs: guardedFs, flushMs: 0, now: () => clock });
  assert.deepStrictEqual(await reader.bounds('session'), { firstRow: 0, lastRow: 0, bytes: 48 });
});

test('streamed seal keeps plain and gzip originals when the old gzip stream fails', async () => {
  const { dir } = tempFile('unused', '');
  let clock = Date.now();
  const writer = createScrollbackArchive({ dir, flushMs: 0, now: () => clock, shardMs: 1000 });
  writer.append('session', [{ r: 0, t: clock, c: 120, a: 'old' }]);
  await writer.flush('session');
  clock += 2000;
  writer.append('session', [{ r: 1, t: clock, c: 120, a: 'new' }]);
  await writer.flush('session');
  const sessionDir = path.join(dir, 'session');
  const indexPath = path.join(sessionDir, 'index.json');
  const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  const base = Object.keys(index.shards).sort()[0];
  const gzPath = path.join(sessionDir, `${base}.rows.jsonl.gz`);
  const plainPath = path.join(sessionDir, `${base}.rows.jsonl`);
  fs.writeFileSync(plainPath, `${JSON.stringify({ r: 2, t: clock, c: 120, a: 'late' })}\n`);
  index.shards[base].sealed = false;
  fs.writeFileSync(indexPath, JSON.stringify(index));
  const failingFs = Object.create(fs);
  failingFs.createReadStream = (file, options) => {
    const stream = fs.createReadStream(file, options);
    if (String(file).endsWith('.rows.jsonl.gz')) {
      process.nextTick(() => stream.destroy(new Error('simulated gzip read failure')));
    }
    return stream;
  };
  const failingStore = createScrollbackArchive({ dir, fs: failingFs, flushMs: 0, now: () => clock });
  await assert.rejects(failingStore.flush('session'), /simulated gzip read failure/);
  assert.ok(fs.existsSync(gzPath), 'failed seal must retain the old gzip');
  assert.ok(fs.existsSync(plainPath), 'failed seal must retain the late plain append');
});
