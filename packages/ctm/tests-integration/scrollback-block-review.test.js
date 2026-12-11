'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createScrollbackBlockStore } = require('../lib/scrollback-block-store');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-block-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('reopening a block writer never overwrites its previous published block', async (t) => {
  const dir = fixture(t);
  const first = createScrollbackBlockStore({ dir });
  await first.append([{ r: 0, t: 1, c: 80, a: 'original' }]);
  await first.flush();
  const reopened = createScrollbackBlockStore({ dir });
  await reopened.append([{ r: 1, t: 2, c: 80, a: 'next' }]);
  await reopened.flush();
  const reader = createScrollbackBlockStore({ dir });
  const result = await reader.read({ fromRow: 0, count: 2 });
  assert.deepEqual(result.rows.map((row) => [row.r, row.a]), [[0, 'original'], [1, 'next']]);
});

test('a changed block cannot be returned as checksum-verified complete history', async (t) => {
  const dir = fixture(t);
  const writer = createScrollbackBlockStore({ dir });
  await writer.append([{ r: 0, t: 1, c: 80, a: 'original' }]);
  await writer.flush();
  fs.writeFileSync(path.join(dir, 'block-00000000.rows.jsonl'), JSON.stringify({ r: 0, t: 1, c: 80, a: 'altered' }) + '\n');
  const reader = createScrollbackBlockStore({ dir });
  await assert.rejects(reader.read({ fromRow: 0, count: 1 }),
    (error) => /CHECKSUM|INTEGRITY|CORRUPT/.test(String(error.code)));
});

test('legacy conversion preserves the late plain row over an older gzip copy', async (t) => {
  const dir = fixture(t);
  const gzipPath = path.join(dir, 'legacy.rows.jsonl.gz');
  const plainPath = path.join(dir, 'legacy.rows.jsonl');
  fs.writeFileSync(gzipPath, zlib.gzipSync(JSON.stringify({ r: 0, t: 1, c: 80, a: 'old' }) + '\n'));
  fs.writeFileSync(plainPath, JSON.stringify({ r: 0, t: 2, c: 80, a: 'late' }) + '\n');
  const store = createScrollbackBlockStore({ dir: path.join(dir, 'blocks'), maxBlockRows: 1 });
  await store.migrateLegacy({ gzipPath, plainPath });
  const result = await store.read({ fromRow: 0, count: 1 });
  assert.deepEqual(result.rows.map((row) => row.a), ['late']);
});

test('interrupted migration resumes without appending its published prefix again', async (t) => {
  const dir = fixture(t);
  const plainPath = path.join(dir, 'legacy.rows.jsonl');
  fs.writeFileSync(plainPath, Array.from({ length: 4 }, (_, r) => JSON.stringify({ r, t: 1, c: 80, a: 'row-' + r })).join('\n') + '\n');
  const blocksDir = path.join(dir, 'blocks');
  const interrupted = createScrollbackBlockStore({ dir: blocksDir, maxBlockRows: 2 });
  const controller = new AbortController();
  await assert.rejects(interrupted.migrateLegacy({ plainPath, signal: controller.signal,
    onProgress: ({ rowsSeen }) => { if (rowsSeen === 2) controller.abort(); },
  }), (error) => error.name === 'AbortError');
  const resumed = createScrollbackBlockStore({ dir: blocksDir, maxBlockRows: 2 });
  await resumed.migrateLegacy({ plainPath });
  const manifest = await resumed.loadManifest();
  assert.equal(manifest.blocks.reduce((count, block) => count + block.rows, 0), 4);
  const result = await resumed.read({ fromRow: 0, count: 4 });
  assert.deepEqual(result.rows.map((row) => row.r), [0, 1, 2, 3]);
});
