'use strict';

// The worker-backed normalize path in
// public/js/image-normalize.js. Stubs a fake Worker/OffscreenCanvas so the
// worker branch is reachable in Node, and asserts:
//  - the public contract (normalizeForProvider's return shape) is identical
//    whether the worker or the main-thread ladder produced the result
//    ("worker/main-thread parity" from the test plan);
//  - graceful fallback to the main-thread path on worker error/timeout/
//    unavailability -- the worker must never be a hard dependency.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

let SIZER = () => ({ size: 100, type: 'image/png' });

function makeCanvas() {
  const canvas = {
    width: 0,
    height: 0,
    getContext() { return { imageSmoothingEnabled: false, imageSmoothingQuality: '', drawImage() {} }; },
    toBlob(cb, type, quality) {
      const r = SIZER(type, quality, canvas.width, canvas.height);
      cb(r ? { size: r.size, type: r.type || type } : null);
    },
  };
  return canvas;
}

// A fake Worker whose behavior each test controls via `global.__fakeWorkerReply`
// (a function returning the message payload to reply with, or throwing/hanging
// to simulate failure/timeout).
class FakeWorker {
  constructor() {
    this.onmessage = null;
    this.onerror = null;
    FakeWorker.instances.push(this);
  }
  postMessage(data) {
    const reply = global.__fakeWorkerReply;
    if (!reply) return;
    const result = reply(data);
    if (result === 'HANG') return; // never replies -> exercises the timeout path
    if (result === 'THROW') {
      setTimeout(() => { if (this.onerror) this.onerror(new Error('worker crashed')); }, 0);
      return;
    }
    setTimeout(() => { if (this.onmessage) this.onmessage({ data: { id: data.id, ...result } }); }, 0);
  }
}
FakeWorker.instances = [];

global.window = global.window || {};
global.document = { createElement: (t) => (t === 'canvas' ? makeCanvas() : {}) };
global.createImageBitmap = async (blob) => ({ width: blob._w || 0, height: blob._h || 0, close() {} });
global.URL = { createObjectURL: () => 'blob:mock', revokeObjectURL() {} };
global.Worker = FakeWorker;
global.OffscreenCanvas = function() {}; // presence-only check in this module

require(path.join(__dirname, '..', 'public', 'js', 'image-normalize.js'));
const { normalizeForProvider, _workerNormalizeAvailableForTest } = global.window.CTMImage;

const MB = 1024 * 1024;
const png = (size, w, h) => ({ size, type: 'image/png', _w: w, _h: h, name: 'shot.png' });

test('worker is reported available once Worker + OffscreenCanvas exist', () => {
  assert.equal(_workerNormalizeAvailableForTest(), true);
});

test('useWorker=false (default) never touches the worker, even when available', async () => {
  global.__fakeWorkerReply = () => { throw new Error('should not be called'); };
  SIZER = () => ({ size: 999, type: 'image/png' });
  const original = png(200 * 1024, 800, 600);
  const r = await normalizeForProvider(original, { filename: 'small.png' });
  assert.equal(r.blob, original);
  assert.equal(FakeWorker.instances.length, 0);
});

test('worker skip reply matches the main-thread skip contract (byte-identical original)', async () => {
  global.__fakeWorkerReply = () => ({ ok: true, skip: true, width: 800, height: 600 });
  const original = png(200 * 1024, 800, 600);
  const r = await normalizeForProvider(original, { filename: 'small.png', useWorker: true });
  assert.equal(r.resized, false);
  assert.equal(r.blob, original, 'skip path returns the ORIGINAL blob untouched');
  assert.equal(r.resizedVia, 'worker-skip');
});

test('worker resize reply shape matches the main-thread resize contract', async () => {
  const workerBlob = { size: 280 * 1024, type: 'image/webp' };
  global.__fakeWorkerReply = () => ({
    ok: true, skip: false, blob: workerBlob, mimeType: 'image/webp',
    width: 1568, height: 1014, originalWidth: 3456, originalHeight: 2234,
  });
  const r = await normalizeForProvider(png(26.5 * MB, 3456, 2234), { filename: 'shot.png', useWorker: true });
  assert.equal(r.resized, true);
  assert.equal(r.resizedVia, 'worker');
  assert.equal(r.mimeType, 'image/webp');
  assert.equal(r.blob, workerBlob);
  assert.equal(r.width, 1568);
  assert.equal(r.height, 1014);
  assert.match(r.filename, /\.webp$/);
  // Same shape keys as the main-thread path's return (see image-normalize.test.js).
  for (const key of ['blob', 'filename', 'mimeType', 'width', 'height', 'resized', 'reason']) {
    assert.ok(key in r, `result has "${key}"`);
  }
});

test('worker error falls back to the main-thread ladder with an equivalent result', async () => {
  global.__fakeWorkerReply = () => 'THROW';
  SIZER = (type) => {
    if (type === 'image/png') return { size: 1.6 * MB, type };
    if (type === 'image/webp') return { size: 300 * 1024, type };
    if (type === 'image/jpeg') return { size: 280 * 1024, type };
  };
  const r = await normalizeForProvider(png(1.6 * MB, 1568, 870), { filename: 'shot.png', useWorker: true });
  assert.equal(r.resized, true);
  assert.equal(r.resizedVia, 'main-thread');
  assert.equal(r.mimeType, 'image/webp');
  assert.ok(r.blob.size <= MB);
});

test('worker timeout falls back to the main-thread ladder (never hangs the caller)', async () => {
  global.__fakeWorkerReply = () => 'HANG';
  SIZER = (type) => {
    if (type === 'image/png') return { size: 1.6 * MB, type };
    if (type === 'image/webp') return { size: 300 * 1024, type };
    if (type === 'image/jpeg') return { size: 280 * 1024, type };
  };
  const r = await normalizeForProvider(png(1.6 * MB, 1568, 870), {
    filename: 'shot.png', useWorker: true, workerTimeoutMs: 20,
  });
  assert.equal(r.resized, true);
  assert.equal(r.resizedVia, 'main-thread');
}, { timeout: 5000 });
