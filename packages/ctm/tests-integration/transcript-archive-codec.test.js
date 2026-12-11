'use strict';

// Archive codec round-trip property test: seeded inputs,
// per-frame decode equals the source, frames start on line boundaries, zstd CLI + Node interop,
// verifyArchive rejects truncation and bit flips, and a 3 GiB sparse file streams in bounded memory.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const zlib = require('node:zlib');

const codec = require('../lib/transcript-archive-codec');
const { createPeakMemorySampler } = require('../tests/helpers/process-footprint');

const MIB = 1 << 20;
const GIB = 1 << 30;
const RSS_SAMPLE_MS = 50;
function resolveZstdBin() {
  if (process.env.ZSTD_BIN) return process.env.ZSTD_BIN;
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, 'zstd');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // expected: no executable zstd in this PATH entry
    }
  }
  return '/opt/homebrew/bin/zstd';
}
const ZSTD_BIN = resolveZstdBin();

let tmp;
before(async () => {
  tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'archive-codec-'));
});
after(async () => {
  await fs.promises.rm(tmp, { recursive: true, force: true });
});

// mulberry32: deterministic across runs and Node versions.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function textBytes(rand, n) {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = 97 + Math.floor(rand() * 26);
  return b;
}

function manyShortLines(rand, total) {
  const parts = [];
  let len = 0;
  while (len < total) {
    const line = Buffer.concat([textBytes(rand, 1 + Math.floor(rand() * 200)), Buffer.from('\n')]);
    parts.push(line);
    len += line.length;
  }
  return Buffer.concat(parts);
}

function linesOf(buf) {
  const out = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) { out.push([buf.subarray(start, i), start]); start = i + 1; }
  }
  if (start < buf.length) out.push([buf.subarray(start), start]);
  return out;
}

async function decodeAll(archivePath, frame) {
  const chunks = [];
  for await (const c of codec.decodeFrame(archivePath, frame)) chunks.push(c);
  return Buffer.concat(chunks);
}

async function roundTrip(name, source, frameInputBytes) {
  const src = path.join(tmp, `${name}.jsonl`);
  const arc = path.join(tmp, `${name}.zst`);
  await fs.promises.writeFile(src, source);
  const seen = [];
  const res = await codec.compressToFrames(src, arc, source.length, (line, off) => seen.push([Buffer.from(line), off]), { frameInputBytes });
  assert.equal(res.size, source.length);
  assert.equal(res.sha256, crypto.createHash('sha256').update(source).digest('hex'));
  assert.equal(res.archiveBytes, (await fs.promises.stat(arc)).size);
  assert.equal(res.archiveSha256, crypto.createHash('sha256').update(await fs.promises.readFile(arc)).digest('hex'));

  let expectOff = 0;
  for (const frame of res.frames) {
    const [uOff, uLen] = frame;
    assert.equal(uOff, expectOff, `${name}: frames are contiguous`);
    assert.ok(uOff === 0 || source[uOff - 1] === 0x0a, `${name}: frame at ${uOff} starts after a newline`);
    const got = await decodeAll(arc, frame);
    assert.ok(got.equals(source.subarray(uOff, uOff + uLen)), `${name}: frame at ${uOff} decodes to the source bytes`);
    expectOff += uLen;
  }
  assert.equal(expectOff, source.length);
  await codec.verifyArchive(arc, res.frames, source.length, res.sha256);

  const want = linesOf(source);
  assert.equal(seen.length, want.length, `${name}: onLine call count`);
  want.forEach(([line, off], i) => {
    assert.equal(seen[i][1], off);
    assert.ok(seen[i][0].equals(line));
  });
  return res;
}

test('round trip: empty file has no frames and verifies', async () => {
  const res = await roundTrip('empty', Buffer.alloc(0), MIB);
  assert.deepEqual(res.frames, []);
  assert.equal(res.size, 0);
});

test('round trip: one line with no trailing newline is one frame', async () => {
  const res = await roundTrip('oneline', Buffer.from('{"a":1}'), MIB);
  assert.equal(res.frames.length, 1);
});

test('round trip: many short lines cut into several 1 MiB-target frames on newlines', async () => {
  const rand = rng(20260929);
  const res = await roundTrip('short', manyShortLines(rand, 5 * MIB + 123), MIB);
  assert.ok(res.frames.length >= 5, `expected >= 5 frames, got ${res.frames.length}`);
  for (const [, uLen] of res.frames.slice(0, -1)) assert.ok(uLen >= MIB, 'every non-final frame reached the target');
});

test('round trip: a line longer than the frame target stretches its frame; starts stay line-aligned', async () => {
  const rand = rng(7);
  const source = Buffer.concat([
    manyShortLines(rand, 200 * 1024),
    textBytes(rand, 3 * MIB), Buffer.from('\n'),
    manyShortLines(rand, 2 * MIB),
    textBytes(rand, 10), // final line, no newline
  ]);
  const res = await roundTrip('longline', source, MIB);
  assert.ok(res.frames.some(([, uLen]) => uLen > 3 * MIB), 'the long line lives whole inside one frame');
});

test('round trip: exact frame-size multiples and newline exactly on the boundary', async () => {
  const oneMiBLine = Buffer.concat([Buffer.alloc(MIB - 1, 0x61), Buffer.from('\n')]);
  await roundTrip('exact', Buffer.concat([oneMiBLine, oneMiBLine, oneMiBLine]), MIB);
});

test('production frame size constant is 1 GiB, window 27, level 3', () => {
  assert.equal(codec.FRAME_INPUT_BYTES, GIB);
  assert.equal(codec.WINDOW_LOG, 27);
  assert.equal(codec.LEVEL, 3);
});

test('SOURCE_CHANGED when the byte count differs from expectSize; the partial tmp is removed', async () => {
  const src = path.join(tmp, 'changed.jsonl');
  await fs.promises.writeFile(src, 'hello\nworld\n');
  for (const expect of [5, 999]) {
    const arc = path.join(tmp, `changed-${expect}.zst`);
    await assert.rejects(codec.compressToFrames(src, arc, expect), { code: 'SOURCE_CHANGED' });
    await assert.rejects(fs.promises.stat(arc), { code: 'ENOENT' });
  }
});

test('tmpPath is opened wx: an existing file is never overwritten', async () => {
  const src = path.join(tmp, 'wx.jsonl');
  const arc = path.join(tmp, 'wx.zst');
  await fs.promises.writeFile(src, 'a\n');
  await fs.promises.writeFile(arc, 'precious');
  await assert.rejects(codec.compressToFrames(src, arc, 2), { code: 'EEXIST' });
  assert.equal(await fs.promises.readFile(arc, 'utf8'), 'precious');
});

test('zstd CLI accepts the archive (-t) and reports a 128 MiB window; Node decodes a single frame', async (t) => {
  const rand = rng(99);
  const source = manyShortLines(rand, 300 * 1024);
  const src = path.join(tmp, 'cli.jsonl');
  const arc = path.join(tmp, 'cli.zst');
  await fs.promises.writeFile(src, source);
  const res = await codec.compressToFrames(src, arc, source.length);
  assert.equal(res.frames.length, 1);
  assert.ok(zlib.zstdDecompressSync(await fs.promises.readFile(arc)).equals(source), 'Codex-compatible: plain zlib.zstdDecompressSync');
  if (!fs.existsSync(ZSTD_BIN)) { t.skip(`${ZSTD_BIN} not installed on this host`); return; }
  const test1 = spawnSync(ZSTD_BIN, ['-t', arc], { encoding: 'utf8' });
  assert.equal(test1.status, 0, test1.stderr);
  const list = spawnSync(ZSTD_BIN, ['-lv', arc], { encoding: 'utf8' });
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout + list.stderr, /128\s*MiB/, 'window size is 2^27');
});

test('verifyArchive throws ARCHIVE_VERIFY_FAILED on a truncated archive and on a flipped byte', async () => {
  const rand = rng(5);
  const source = manyShortLines(rand, 3 * MIB);
  const src = path.join(tmp, 'bad.jsonl');
  const arc = path.join(tmp, 'bad.zst');
  await fs.promises.writeFile(src, source);
  const res = await codec.compressToFrames(src, arc, source.length, undefined, { frameInputBytes: MIB });
  await codec.verifyArchive(arc, res.frames, res.size, res.sha256);
  const bytes = await fs.promises.readFile(arc);

  const truncated = path.join(tmp, 'bad-truncated.zst');
  await fs.promises.writeFile(truncated, bytes.subarray(0, bytes.length - 1));
  await assert.rejects(codec.verifyArchive(truncated, res.frames, res.size, res.sha256), { code: 'ARCHIVE_VERIFY_FAILED' });

  const flipped = Buffer.from(bytes);
  flipped[Math.floor(flipped.length / 2)] ^= 0xff;
  const flippedPath = path.join(tmp, 'bad-flipped.zst');
  await fs.promises.writeFile(flippedPath, flipped);
  await assert.rejects(codec.verifyArchive(flippedPath, res.frames, res.size, res.sha256), { code: 'ARCHIVE_VERIFY_FAILED' });

  await assert.rejects(codec.verifyArchive(arc, res.frames, res.size, '0'.repeat(64)), { code: 'ARCHIVE_VERIFY_FAILED' });
  await assert.rejects(codec.verifyArchive(arc, res.frames, res.size + 1, res.sha256), { code: 'ARCHIVE_VERIFY_FAILED' });
});

// A 3 GiB sparse file: a '\n' every MIB so lines are 1 MiB and the default 1 GiB frames cut on them.
// Only runs when the host has room for the worst case (the file is sparse, but a non-sparse fs is possible).
test('3 GiB sparse file streams through 1 GiB frames in bounded memory', { timeout: 280000 }, async (t) => {
  const stat = await fs.promises.statfs(os.tmpdir());
  const freeBytes = Number(stat.bavail) * Number(stat.bsize);
  if (freeBytes < 12 * GIB) { t.skip(`only ${(freeBytes / GIB).toFixed(1)} GiB free in ${os.tmpdir()}, need 12 GiB`); return; }
  const total = 3 * GIB;
  const src = path.join(tmp, 'sparse3g.jsonl');
  const arc = path.join(tmp, 'sparse3g.zst');
  const fh = await fs.promises.open(src, 'w');
  try {
    await fh.truncate(total);
    const nl = Buffer.from('\n');
    for (let off = MIB - 1; off < total; off += MIB) await fh.write(nl, 0, 1, off);
  } finally {
    await fh.close();
  }
  global.gc?.();
  // Assert on the metric macOS actually charges
  // -- phys_footprint -- on Darwin (rss elsewhere), parsed from `/usr/bin/footprint --noCategories -j`.
  // The rss peak beside it is a DIAGNOSTIC only: on macOS rss can run well above footprint for
  // the same run (freed/reusable pages), which is what made an rss-based assertion flaky.
  const sampler = createPeakMemorySampler();
  const rssBaseline = process.memoryUsage().rss;
  let rssPeak = rssBaseline;
  const rssTimer = setInterval(() => { rssPeak = Math.max(rssPeak, process.memoryUsage().rss); }, RSS_SAMPLE_MS);
  const started = Date.now();
  let res;
  try {
    await sampler.start();
    res = await codec.compressToFrames(src, arc, total);
    await codec.verifyArchive(arc, res.frames, total, res.sha256);
  } finally {
    clearInterval(rssTimer);
    await fs.promises.rm(src, { force: true });
  }
  // Outside the finally so a real codec failure keeps its own error; a sampler that cannot read
  // footprint fails the test here with 'footprint unavailable' instead of silently falling back to RSS.
  const measurement = await sampler.stop();
  const metric = sampler.metric;
  const seconds = (Date.now() - started) / 1000;
  const growth = measurement.growthBytes;
  const rssGrowth = rssPeak - rssBaseline;
  t.diagnostic(`3 GiB sparse: ${seconds.toFixed(1)}s compress+verify, ${res.frames.length} frames, archive ${res.archiveBytes} B, ${metric} growth ${(growth / MIB).toFixed(1)} MiB (rss peak ${(rssGrowth / MIB).toFixed(1)} MiB, ${measurement.samples} samples)`);
  console.log(`archive-3GIB seconds=${seconds.toFixed(1)} metric=${metric} growthMiB=${(growth / MIB).toFixed(1)} rssPeakGrowthMiB=${(rssGrowth / MIB).toFixed(1)} samples=${measurement.samples} frames=${res.frames.length}`);
  assert.equal(res.size, total);
  assert.equal(res.frames.length, 3);
  assert.ok(res.frames.every((f, i) => f[0] === i * GIB && f[1] === GIB));
  assert.ok(growth < 512 * MIB, `${metric} grew ${(growth / MIB).toFixed(0)} MiB, limit 512`);
});
