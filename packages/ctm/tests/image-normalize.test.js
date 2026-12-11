'use strict';

// Unit tests for the client image normalizer (public/js/image-normalize.js).
// It's browser code (canvas/createImageBitmap), so we stub that layer and drive
// the decision logic: resize to <=1568px long edge, and compress anything over
// the ~1MB soft target via the WebP->JPEG ladder while leaving small/line-art
// PNGs lossless.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

// Per-test encoder behaviour: given (type, quality) return the encoded size/type.
let SIZER = () => ({ size: 100, type: 'image/png' });

function makeCanvas() {
  const canvas = {
    width: 0,
    height: 0,
    getContext() {
      return { imageSmoothingEnabled: false, imageSmoothingQuality: '', drawImage() {} };
    },
    toBlob(cb, type, quality) {
      const r = SIZER(type, quality, canvas.width, canvas.height);
      cb(r ? { size: r.size, type: r.type || type } : null);
    },
  };
  return canvas;
}

// Stub the browser globals the module reaches for, then load the IIFE.
global.window = global.window || {};
global.document = { createElement: (t) => (t === 'canvas' ? makeCanvas() : {}) };
global.createImageBitmap = async (blob) => ({ width: blob._w || 0, height: blob._h || 0, close() {} });
global.URL = { createObjectURL: () => 'blob:mock', revokeObjectURL() {} };

require(path.join(__dirname, '..', 'public', 'js', 'image-normalize.js'));
const { normalizeForProvider } = global.window.CTMImage;

const MB = 1024 * 1024;
const png = (size, w, h) => ({ size, type: 'image/png', _w: w, _h: h, name: 'shot.png' });

test('large screenshot PNG over target is re-encoded to a compact format (WebP)', async () => {
  SIZER = (type) => {
    if (type === 'image/png') return { size: 1.6 * MB, type };
    if (type === 'image/webp') return { size: 300 * 1024, type };
    if (type === 'image/jpeg') return { size: 280 * 1024, type };
  };
  const r = await normalizeForProvider(png(1.6 * MB, 1568, 870), { filename: 'shot.png' });
  assert.equal(r.resized, true);
  assert.equal(r.mimeType, 'image/webp');
  assert.ok(r.blob.size <= MB, 'compressed under the ~1MB target');
  assert.match(r.filename, /\.webp$/);
});

test('small PNG under target is kept as-is (no lossy re-encode)', async () => {
  SIZER = () => ({ size: 999, type: 'image/png' });
  const original = png(200 * 1024, 800, 600);
  const r = await normalizeForProvider(original, { filename: 'small.png' });
  assert.equal(r.resized, false);
  assert.equal(r.mimeType, 'image/png');
  assert.equal(r.blob, original, 'original blob passed through untouched');
});

test('a large-DIMENSION PNG that fits the target after resize stays lossless PNG', async () => {
  SIZER = (type) => (type === 'image/png' ? { size: 700 * 1024, type } : { size: 250 * 1024, type });
  const r = await normalizeForProvider(png(5 * MB, 3000, 2000), { filename: 'big.png' });
  assert.equal(r.resized, true);
  assert.equal(r.reason, 'dimensions');
  assert.equal(r.mimeType, 'image/png', 'no lossy conversion when the resized PNG already fits');
  assert.equal(r.width, 1568);
});

test('falls back to JPEG when the browser cannot encode WebP', async () => {
  // toBlob returns PNG when asked for webp (encode unsupported) -> skipped.
  SIZER = (type) => {
    if (type === 'image/png') return { size: 1.6 * MB, type: 'image/png' };
    if (type === 'image/webp') return { size: 500 * 1024, type: 'image/png' };
    if (type === 'image/jpeg') return { size: 320 * 1024, type: 'image/jpeg' };
  };
  const r = await normalizeForProvider(png(1.6 * MB, 1568, 870), { filename: 'shot.png' });
  assert.equal(r.mimeType, 'image/jpeg');
  assert.match(r.filename, /\.jpe?g$/);
});

test('non-image blobs pass through untouched', async () => {
  const r = await normalizeForProvider({ size: 10, type: 'application/pdf', name: 'x.pdf' }, {});
  assert.equal(r.resized, false);
  assert.equal(r.mimeType, 'application/pdf');
});
