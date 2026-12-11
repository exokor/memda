'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createScrollbackArchive } = require('../lib/scrollback-archive-store');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-history-coverage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('rebuilding a large legacy archive keeps its last retained row reachable', async (t) => {
  const dir = fixture(t);
  const sessionDir = path.join(dir, 'test-session');
  fs.mkdirSync(sessionDir);
  const shard = path.join(sessionDir, '20260909T10.rows.jsonl');
  // Fewer rows, wider padding -- one writeFileSync of a
  // pre-joined buffer instead of 35,000 individual fs.writeSync() syscalls, while still
  // exceeding the 16 MB "large legacy archive" threshold this test exists to cover. The
  // per-row padding is kept well under the single-row `maxBytes: 2048` read below, so
  // fewer/bigger rows can't trip the archive's read-budget guard on the last-row read.
  const count = 9200;
  const lines = new Array(count);
  for (let r = 0; r < count; r += 1) {
    lines[r] = JSON.stringify({ r, t: 1, c: 600, a: 'x'.repeat(1900) });
  }
  fs.writeFileSync(shard, lines.join('\n') + '\n');
  assert.ok(fs.statSync(shard).size > 16 * 1024 * 1024);
  const store = createScrollbackArchive({ dir, flushMs: 0 });
  const bounds = await store.bounds('test-session');
  assert.equal(bounds.firstRow, 0);
  assert.equal(bounds.lastRow, count - 1);
  const result = await store.read('test-session', { fromRow: count - 1, count: 1, maxBytes: 2048 });
  assert.deepEqual(result.rows.map((row) => row.r), [count - 1]);
  assert.equal(result.complete, true);
});

test('range response never silently exceeds its requested byte budget', async (t) => {
  const dir = fixture(t);
  const store = createScrollbackArchive({ dir, flushMs: 0, now: () => 1 });
  store.append('test-session', Array.from({ length: 20 }, (_, r) => ({ r, t: 1, c: 200, a: 'x'.repeat(100) })));
  await store.flush('test-session');
  let result;
  try {
    result = await store.read('test-session', { fromRow: 0, count: 20, maxBytes: 256 });
  } catch (error) {
    assert.match(String(error.code), /BUDGET|TOO_LARGE/, 'only an explicit resource refusal may replace a partial response');
    return;
  }
  assert.ok(Buffer.byteLength(JSON.stringify(result.rows)) <= 256);
  assert.equal(result.complete, false, 'budget-trimmed coverage cannot claim complete');
  assert.ok(result.nextRow != null || result.continuation, 'partial data needs an addressable continuation');
});

test('cancellation cannot publish a partial reconstructed archive index', async (t) => {
  const dir = fixture(t);
  const sessionDir = path.join(dir, 'test-session');
  fs.mkdirSync(sessionDir);
  fs.writeFileSync(path.join(sessionDir, '20260909T10.rows.jsonl'),
    Array.from({ length: 100 }, (_, r) => JSON.stringify({ r, t: 1, c: 80, a: 'row' })).join('\n') + '\n');
  const store = createScrollbackArchive({ dir, flushMs: 0 });
  await assert.rejects(store.read('test-session', { fromRow: 0, count: 10, shouldCancel: () => true }),
    (error) => error.name === 'AbortError' || /CANCEL|ABORT/.test(String(error.code)));
  const indexFile = path.join(sessionDir, 'index.json');
  if (fs.existsSync(indexFile)) {
    const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    assert.equal(index.shards['20260909T10'].lastRow, 99, 'only a complete rebuilt index may be published');
  }
});
