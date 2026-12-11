'use strict';

// The archive codec's
// live zstd context counter. Every createZstdCompress/createZstdDecompress is counted, every
// 'close' balances it exactly once (including the empty-frame early destroy), and a finished
// decode leaves liveDecoderCount() back at 0 -- so the server-memory row can attribute the native
// memory the main isolate's process.memoryUsage() cannot see.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  compressToFrames,
  decodeFrame,
  waitForDecodedFrameClose,
  verifyArchive,
  liveDecoderCount,
  decoderCounters,
} = require('../lib/transcript-archive-codec');

// 'close' is emitted on its own tick after a destroy(); a checkImmediate() drains that tick so the
// assertion is about the counter, not about scheduling.
const checkImmediate = () => new Promise((resolve) => setImmediate(resolve));

function makeTmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a frame decoded through decodeFrame() returns liveDecoderCount() to 0 with created === closed', async (t) => {
  const dir = makeTmpDir(t, 'ctm-codec-decode-');
  const src = path.join(dir, 'src.txt');
  const arc = path.join(dir, 'arc.zst');
  const content = Buffer.from('alpha\nbeta\ngamma\ndelta\n');
  fs.writeFileSync(src, content);

  const before = decoderCounters();
  const result = await compressToFrames(src, arc, content.length, null, { frameInputBytes: 1024 });
  assert.equal(result.size, content.length);
  assert.equal(result.frames.length, 1, 'the small source must fit one frame');

  const z = decodeFrame(arc, result.frames[0]);
  const chunks = [];
  z.on('data', (chunk) => chunks.push(chunk));
  await waitForDecodedFrameClose(z);
  await checkImmediate();

  assert.equal(Buffer.concat(chunks).toString(), content.toString(), 'decoded bytes must round-trip');
  assert.equal(liveDecoderCount(), 0, 'a finished decode must leave no live zstd context');
  assert.equal(decoderCounters().created, decoderCounters().closed);
  // One compressor (compressToFrames) + one decompressor (decodeFrame) created since `before`.
  assert.equal(decoderCounters().created - before.created, 2);
});

test('the empty-frame early-destroy path still counts as closed (no leak)', async (t) => {
  const dir = makeTmpDir(t, 'ctm-codec-empty-');
  const before = decoderCounters();

  const error = await new Promise((resolve) => {
    // cLen === 0 -> decodeFrame() destroys the decoder immediately, before any fs read.
    const z = decodeFrame(path.join(dir, 'missing.zst'), [0, 0, 0, 0]);
    z.once('error', resolve);
  });
  assert.equal(error.code, 'ARCHIVE_VERIFY_FAILED');
  await checkImmediate();

  assert.equal(decoderCounters().created - before.created, 1, 'the decoder was created');
  assert.equal(decoderCounters().closed - before.closed, 1, 'and it closed via the early destroy path');
  assert.equal(liveDecoderCount(), 0);
});

test('verifyArchive() (the shared _verifyFrames decoder) also balances created === closed', async (t) => {
  const dir = makeTmpDir(t, 'ctm-codec-verify-');
  const src = path.join(dir, 'src.txt');
  const arc = path.join(dir, 'arc.zst');
  const content = Buffer.from('one\ntwo\nthree\n');
  fs.writeFileSync(src, content);

  const result = await compressToFrames(src, arc, content.length, null, { frameInputBytes: 1024 });
  const before = decoderCounters();

  await verifyArchive(arc, result.frames, result.size, result.sha256);
  await checkImmediate();

  assert.ok(decoderCounters().created - before.created >= 1, 'verifyArchive created a decoder');
  assert.equal(decoderCounters().created, decoderCounters().closed);
  assert.equal(liveDecoderCount(), 0);
});
