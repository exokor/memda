'use strict';

// The shared skip/ladder decision table used by BOTH
// public/js/image-normalize.js (main thread) and public/js/image-normalize-worker.js
// (worker). Testing this module in isolation is what makes "worker output === main-thread
// output for the same input" a structural property rather than a hope --
// both callers literally invoke the same function.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  shouldSkipNormalize,
  resizedDimensions,
  pickLadderCandidate,
  DEFAULT_MAX_LONG_EDGE,
  DEFAULT_TARGET_BYTES,
  WORKER_COMPRESSION_LADDER,
} = require('../public/js/image-normalize-decision');

const MB = 1024 * 1024;

test('decision table: size x dimensions', async (t) => {
  const cases = [
    // [label, size, width, height, expectedSkip]
    ['small + small dims -> skip', 200 * 1024, 800, 600, true],
    ['exactly at both thresholds -> skip (boundary is inclusive)', MB, 1568, 1000, true],
    ['small bytes but oversized long edge -> normalize', 200 * 1024, 3000, 2000, false],
    ['under long edge but over byte target -> normalize', 1.5 * MB, 1200, 800, false],
    ['over both -> normalize', 5 * MB, 3456, 2234, false],
    ['portrait long edge (height dominates) over budget -> normalize', 300 * 1024, 900, 2000, false],
    ['tiny image just under both -> skip', 50 * 1024, 100, 100, true],
  ];
  for (const [label, size, width, height, expected] of cases) {
    await t.test(label, () => {
      assert.equal(shouldSkipNormalize({ size, width, height }), expected);
    });
  }
});

test('shouldSkipNormalize never skips when dimensions are unknown (safe default)', () => {
  assert.equal(shouldSkipNormalize({ size: 10, width: 0, height: 0 }), false);
  assert.equal(shouldSkipNormalize({ size: 10 }), false);
  assert.equal(shouldSkipNormalize({ size: 10, width: 100 }), false);
});

test('shouldSkipNormalize honors custom maxLongEdge/targetBytes overrides', () => {
  assert.equal(shouldSkipNormalize({ size: 2 * MB, width: 500, height: 500, targetBytes: 3 * MB }), true);
  assert.equal(shouldSkipNormalize({ size: 100, width: 2000, height: 2000, maxLongEdge: 3000 }), true);
  assert.equal(shouldSkipNormalize({ size: 100, width: 2000, height: 2000, maxLongEdge: 1000 }), false);
});

test('defaults match the documented budget (1568px / 1MB)', () => {
  assert.equal(DEFAULT_MAX_LONG_EDGE, 1568);
  assert.equal(DEFAULT_TARGET_BYTES, MB);
});

test('worker ladder is capped at 2 candidates: WebP 0.85 -> JPEG 0.85', () => {
  assert.deepEqual(WORKER_COMPRESSION_LADDER, [['image/webp', 0.85], ['image/jpeg', 0.85]]);
});

test('resizedDimensions scales the long edge down to the budget, preserving aspect ratio', () => {
  const dims = resizedDimensions(3456, 2234, 1568);
  assert.equal(dims.width, 1568);
  assert.equal(dims.height, Math.round(2234 * (1568 / 3456)));
  assert.ok(dims.scale < 1);
});

test('resizedDimensions never upscales (scale caps at 1)', () => {
  const dims = resizedDimensions(400, 300, 1568);
  assert.equal(dims.width, 400);
  assert.equal(dims.height, 300);
  assert.equal(dims.scale, 1);
});

test('pickLadderCandidate returns the first candidate at/under target in ladder order', () => {
  const candidates = [
    { type: 'image/webp', size: 900 * 1024 },
    { type: 'image/jpeg', size: 700 * 1024 },
  ];
  const picked = pickLadderCandidate(candidates, MB);
  assert.equal(picked.type, 'image/webp'); // first candidate already under target
});

test('pickLadderCandidate falls through to the smallest candidate when none hit target', () => {
  const candidates = [
    { type: 'image/webp', size: 2 * MB },
    { type: 'image/jpeg', size: 1.5 * MB },
  ];
  const picked = pickLadderCandidate(candidates, MB);
  assert.equal(picked.type, 'image/jpeg');
});

test('pickLadderCandidate tolerates empty/missing candidates', () => {
  assert.equal(pickLadderCandidate([], MB), null);
  assert.equal(pickLadderCandidate([null, undefined], MB), null);
});
