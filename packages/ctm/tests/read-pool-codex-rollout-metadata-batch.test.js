'use strict';

// The codexRolloutMetadataBatch read-pool op resolves
// codex rollout metadata (statSync + 512KB openSync/readSync prefix + JSON.parse) OFF the
// main thread, in chunks of <=64 paths, for the main-thread session-file walk.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createReadPoolClient } = require('../lib/read-pool-client');
// Reuses the helper's mkdtemp wrapper (tests/helpers/ is exempt from
// tools/classify-test-tier.js's unit-vs-integration scan) rather than calling
// fs.mkdtempSync directly in this file.
const { makeTmpCorpusRoot } = require('./helpers/main-sync-io-units');

function writeFixtureRollout(dir, id) {
  const filePath = path.join(dir, `rollout-${id}.jsonl`);
  const lines = [
    JSON.stringify({
      type: 'session_meta',
      payload: { id, cwd: `/Users/example-fixture/ws/${id}`, timestamp: '2026-09-11T10:00:00.000Z', model: 'gpt-5' },
    }),
    JSON.stringify({
      type: 'event_msg',
      payload: { type: 'user_message', message: `Fixture prompt ${id}` },
      timestamp: '2026-09-11T10:00:01.000Z',
    }),
  ];
  fs.writeFileSync(filePath, lines.join('\n') + '\n');
  return filePath;
}

test('codexRolloutMetadataBatch: 5 fixture rollouts resolve, a missing path returns meta: null', async (t) => {
  const dir = makeTmpCorpusRoot();
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const paths = [];
  for (let i = 0; i < 5; i++) {
    paths.push(writeFixtureRollout(dir, `fixture-${i}`));
  }
  const missingPath = path.join(dir, 'does-not-exist.jsonl');
  paths.push(missingPath);

  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 5000, closeTimeoutMs: 2000 });
  await pool.start();
  try {
    const res = await pool.request('codexRolloutMetadataBatch', { paths }, { timeoutMs: 5000 });
    assert.equal(res.results.length, 6);
    for (let i = 0; i < 5; i++) {
      const row = res.results.find((r) => r.path === paths[i]);
      assert.ok(row, `missing result row for ${paths[i]}`);
      assert.ok(row.meta, `expected non-null meta for ${paths[i]}`);
      assert.equal(row.meta.id, `fixture-${i}`);
    }
    const missingRow = res.results.find((r) => r.path === missingPath);
    assert.ok(missingRow, 'missing path must still get a result row');
    assert.equal(missingRow.meta, null);
  } finally {
    await pool.close();
  }
});

test('codexRolloutMetadataBatch: rejects a batch of more than 64 paths', async (t) => {
  const dir = makeTmpCorpusRoot();
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const paths = Array.from({ length: 65 }, (_, i) => path.join(dir, `rollout-${i}.jsonl`));

  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 5000, closeTimeoutMs: 2000 });
  await pool.start();
  try {
    await assert.rejects(
      pool.request('codexRolloutMetadataBatch', { paths }, { timeoutMs: 5000 }),
      /at most 64 paths|64/,
    );
  } finally {
    await pool.close();
  }
});

// The worker batch resolves metadata from a
// BOUNDED prefix and must not materialize a full-frame cache file for a compressed rollout, while
// the legacy synchronous export still fully decodes (its memo/exact-size path is unchanged).
const zlib = require('node:zlib');

function writeCompressedRollout(dir, id) {
  const logical = path.join(dir, `rollout-${id}.jsonl`);
  // > 512 KiB so the 512 KiB metadata prefix is strictly bounded and does not cover the whole file.
  const lines = [
    JSON.stringify({
      type: 'session_meta',
      payload: { id, cwd: `/Users/example-fixture/ws/${id}`, timestamp: '2026-09-11T10:00:00.000Z', model: 'gpt-5' },
    }),
    JSON.stringify({
      type: 'event_msg',
      payload: { type: 'user_message', message: `Compressed fixture prompt ${id}` },
      timestamp: '2026-09-11T10:00:01.000Z',
    }),
  ];
  const filler = JSON.stringify({ type: 'event_msg', payload: { type: 'agent_reasoning', text: 'x'.repeat(1024) } });
  for (let i = 0; i < 700; i++) lines.push(filler);
  const content = Buffer.from(lines.join('\n') + '\n');
  // A genuinely HEADERLESS zstd frame: zstdCompressSync with ZSTD_c_contentSizeFlag = 0 writes no
  // Frame_Content_Size (the same shape the streaming compressor produces). The legacy exact-size path
  // must fully decode this to learn its length; the bounded prefix path must not.
  const compressed = zlib.zstdCompressSync(content, { params: { [zlib.constants.ZSTD_c_contentSizeFlag]: 0 } });
  assert.equal(require('../lib/transcript-source').zstdContentSize(compressed), null, 'fixture is headerless');
  fs.writeFileSync(`${logical}.zst`, compressed);
  return logical;
}

// A SMALL (<512 KiB) headerless rollout: a single streaming-compressed frame with no
// Frame_Content_Size, so the metadata prefix (512 KiB) is longer than the whole logical file. This is
// the shape that regressed when an unknown-length frame was length-verified against Infinity.
function writeShortHeaderlessRollout(dir, id, message) {
  const logical = path.join(dir, `rollout-${id}.jsonl`);
  const content = Buffer.from([
    JSON.stringify({ type: 'session_meta', payload: { id, cwd: `/Users/example-fixture/ws/${id}`, timestamp: '2026-09-11T10:00:00.000Z', model: 'gpt-5' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message }, timestamp: '2026-09-11T10:00:01.000Z' }),
  ].join('\n') + '\n');
  const compressed = zlib.zstdCompressSync(content, { params: { [zlib.constants.ZSTD_c_contentSizeFlag]: 0 } });
  assert.equal(require('../lib/transcript-source').zstdContentSize(compressed), null, 'fixture is headerless');
  fs.writeFileSync(`${logical}.zst`, compressed);
  return logical;
}

// ANY cache artifact counts -- a published `.bin` or an in-flight `.bin.tmp-*` temp file.
function cacheBinFiles(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(root);
  return out;
}

test('codexRolloutMetadataBatch (worker): compressed rollout resolves from a bounded prefix and writes no frame cache', async (t) => {
  const dir = makeTmpCorpusRoot();
  const dataDir = path.join(dir, 'data');
  const prevDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const logical = writeCompressedRollout(dir, 'compressed-0');
  const cacheRoot = path.join(dataDir, 'transcript-archive-cache');

  // The legacy synchronous export still fully decodes and populates the frame cache (its path is unchanged).
  const { readCodexRolloutMetadata } = require('../lib/session-history');
  const syncRow = readCodexRolloutMetadata(logical);
  assert.equal(syncRow.id, 'compressed-0');
  assert.ok(cacheBinFiles(cacheRoot).length > 0, 'the sync path materializes a frame cache file');
  for (const f of cacheBinFiles(cacheRoot)) fs.rmSync(f, { force: true });

  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 5000, closeTimeoutMs: 2000 });
  await pool.start();
  try {
    const res = await pool.request('codexRolloutMetadataBatch', { paths: [logical] }, { timeoutMs: 5000 });
    assert.equal(res.results.length, 1);
    assert.ok(res.results[0].meta, 'compressed rollout metadata resolved');
    assert.equal(res.results[0].meta.id, 'compressed-0');
    assert.equal(res.results[0].meta.first_user_message, 'Compressed fixture prompt compressed-0');
    assert.deepEqual(cacheBinFiles(cacheRoot), [], 'the worker batch writes no full-frame cache file');
  } finally {
    await pool.close();
  }
});

// A task cancelled DURING an awaited metadata read must surface, not be swallowed
// by the try/catch that maps a decode failure to meta:null.
test('runCodexRolloutMetadataBatchAsync: a task cancelled mid-read rejects instead of returning a silent partial batch', async () => {
  const { runCodexRolloutMetadataBatchAsync } = require('../lib/codex-rollout-metadata-batch-op');
  const dir = makeTmpCorpusRoot();
  try {
    const paths = [writeFixtureRollout(dir, 'cancel-0'), writeFixtureRollout(dir, 'cancel-1')];
    const createCancelCadence = () => ({ observe() {} });
    let live = true;
    const assertTaskLive = () => { if (!live) { const e = new Error('cancelled'); e.code = 'CTM_READ_POOL_REQUEST_CANCELLED'; throw e; } };
    const promise = runCodexRolloutMetadataBatchAsync({ paths }, {}, createCancelCadence, assertTaskLive);
    live = false; // cancel while the first awaited read is in flight
    await assert.rejects(promise, { code: 'CTM_READ_POOL_REQUEST_CANCELLED' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A SHORT or EMPTY headerless rollout (<512 KiB, so the metadata prefix exceeds the
// whole logical file) must return its real metadata / no error, not ARCHIVE_VERIFY_FAILED.
test('codexRolloutMetadataBatch (worker): a short headerless rollout resolves metadata and writes no frame cache', async (t) => {
  const dir = makeTmpCorpusRoot();
  const dataDir = path.join(dir, 'data');
  const prevDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const logical = writeShortHeaderlessRollout(dir, 'short-headerless', 'Short headerless prompt');
  assert.ok(fs.statSync(`${logical}.zst`).size < 512 * 1024, 'fixture is smaller than the metadata prefix');

  const cacheRoot = path.join(dataDir, 'transcript-archive-cache');
  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 5000, closeTimeoutMs: 2000 });
  await pool.start();
  try {
    const res = await pool.request('codexRolloutMetadataBatch', { paths: [logical] }, { timeoutMs: 5000 });
    assert.equal(res.results.length, 1);
    assert.ok(res.results[0].meta, 'a short headerless rollout still resolves metadata');
    assert.equal(res.results[0].meta.id, 'short-headerless');
    assert.equal(res.results[0].meta.first_user_message, 'Short headerless prompt');
    assert.deepEqual(cacheBinFiles(cacheRoot), [], 'no full-frame cache file is written');
  } finally {
    await pool.close();
  }
});
