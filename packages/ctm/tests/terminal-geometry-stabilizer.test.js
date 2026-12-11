'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  createGeometryState,
  observeGeometry,
  normalizeSample,
  samplesEqual,
  sampleFitsContainerHeight,
} = require('../public/js/terminal-geometry-stabilizer');

test('commits after two equal non-zero grid samples', () => {
  let state = createGeometryState({ startedAt: 1000 });
  state = observeGeometry(state, { width: 1200, height: 700, cols: 189, rows: 41 }, 1010);
  assert.equal(state.committed, null);
  state = observeGeometry(state, { width: 1200, height: 700, cols: 189, rows: 41 }, 1020);
  // cellH/metricsReady default to 0/true when the caller omits them (backward compat).
  assert.deepEqual(state.committed, { width: 1200, height: 700, cols: 189, rows: 41, cellH: 0, metricsReady: true });
  assert.equal(state.measurementId, 1);
});
test('row flap restarts stability counting before commit', () => {
  let state = createGeometryState({ startedAt: 1000 });
  state = observeGeometry(state, { width: 1200, height: 700, cols: 189, rows: 41 }, 1010);
  state = observeGeometry(state, { width: 1200, height: 736, cols: 189, rows: 43 }, 1020);
  assert.equal(state.committed, null);
  state = observeGeometry(state, { width: 1200, height: 736, cols: 189, rows: 43 }, 1030);
  assert.equal(state.committed.rows, 43);
});

test('bounded fallback commits the latest valid sample without a retry ladder', () => {
  let state = createGeometryState({ startedAt: 1000, fallbackMs: 250 });
  state = observeGeometry(state, { width: 1200, height: 700, cols: 189, rows: 41 }, 1100);
  state = observeGeometry(state, { width: 1200, height: 736, cols: 189, rows: 43 }, 1251);
  assert.equal(state.committed.rows, 43);
  assert.equal(state.fallbackUsed, true);
});

test('committed activation geometry is immutable until the activation transaction finishes', () => {
  let state = createGeometryState({ startedAt: 1000 });
  state = observeGeometry(state, { width: 1200, height: 736, cols: 189, rows: 43 }, 1010);
  state = observeGeometry(state, { width: 1200, height: 736, cols: 189, rows: 43 }, 1020);
  state = observeGeometry(state, { width: 1100, height: 736, cols: 170, rows: 43 }, 1100);
  assert.equal(state.committed.cols, 189);
  assert.equal(state.layoutEpoch, 0);
  assert.equal(state.resize, null);
});

// FitAddon's proposal reads the renderer's cell metrics, which are wrong/zero before fonts
// finish loading and before the renderer first paints (xterm.js #4853/#4338/#4841). An unready
// proposal can commit a wrong geometry against the container's settled cell height. Two
// identically-wrong-but-equal unready samples must not be allowed to build stability toward a commit.
test('unready-metrics samples never build stability or commit (no fallback yet)', () => {
  let state = createGeometryState({ startedAt: 1000, fallbackMs: 250 });
  state = observeGeometry(state, { width: 1464, height: 914, cols: 185, rows: 48, cellH: 19.04, metricsReady: false }, 1010);
  assert.equal(state.committed, null);
  assert.equal(state.stableCount, 0);
  // A second identical-but-still-unready sample must not accumulate stability either.
  state = observeGeometry(state, { width: 1464, height: 914, cols: 185, rows: 48, cellH: 19.04, metricsReady: false }, 1020);
  assert.equal(state.committed, null);
  assert.equal(state.stableCount, 0);
});

test('unready metrics only commit via the bounded fallback (250ms worst case unchanged)', () => {
  let state = createGeometryState({ startedAt: 1000, fallbackMs: 250 });
  state = observeGeometry(state, { width: 1464, height: 914, cols: 185, rows: 48, cellH: 19.04, metricsReady: false }, 1010);
  assert.equal(state.committed, null);
  state = observeGeometry(state, { width: 1464, height: 914, cols: 185, rows: 48, cellH: 19.04, metricsReady: false }, 1251);
  assert.equal(state.committed.rows, 48);
  assert.equal(state.fallbackUsed, true);
});

test('metrics-ready sample after unready ones commits normally on 2 stable samples', () => {
  let state = createGeometryState({ startedAt: 1000, fallbackMs: 250 });
  state = observeGeometry(state, { width: 1464, height: 914, cols: 185, rows: 48, cellH: 19.04, metricsReady: false }, 1010);
  // Settled cell height proposes a different (correct) grid once fonts/renderer are ready.
  state = observeGeometry(state, { width: 1464, height: 914, cols: 185, rows: 50, cellH: 18.28, metricsReady: true }, 1030);
  assert.equal(state.committed, null); // first ready sample — not yet 2 stable
  state = observeGeometry(state, { width: 1464, height: 914, cols: 185, rows: 50, cellH: 18.28, metricsReady: true }, 1050);
  assert.equal(state.committed.rows, 50);
  assert.equal(state.committed.cellH, 18.28);
});

test('cellH is part of sample equality — a metrics change breaks stability even at identical grid', () => {
  let state = createGeometryState({ startedAt: 1000, fallbackMs: 250 });
  state = observeGeometry(state, { width: 1464, height: 914, cols: 185, rows: 48, cellH: 19.04, metricsReady: true }, 1010);
  state = observeGeometry(state, { width: 1464, height: 914, cols: 185, rows: 48, cellH: 18.28, metricsReady: true }, 1020);
  assert.equal(state.committed, null); // same grid, different cellH ⇒ not equal ⇒ restarts stability
  state = observeGeometry(state, { width: 1464, height: 914, cols: 185, rows: 48, cellH: 18.28, metricsReady: true }, 1030);
  assert.equal(state.committed.rows, 48);
  assert.equal(state.committed.cellH, 18.28);
});

test('backward compat: callers omitting cellH/metricsReady behave exactly as before', () => {
  let state = createGeometryState({ startedAt: 1000, fallbackMs: 250 });
  state = observeGeometry(state, { width: 1200, height: 700, cols: 189, rows: 41 }, 1010);
  assert.equal(state.committed, null);
  state = observeGeometry(state, { width: 1200, height: 700, cols: 189, rows: 41 }, 1020);
  assert.deepEqual(state.committed, { width: 1200, height: 700, cols: 189, rows: 41, cellH: 0, metricsReady: true });
});

test('normalizeSample: cellH 0 cannot be metricsReady true even if explicitly claimed', () => {
  const sample = normalizeSample({ width: 100, height: 100, cols: 10, rows: 10, cellH: 0, metricsReady: true });
  assert.equal(sample.metricsReady, false);
});

test('samplesEqual requires matching cellH', () => {
  const a = normalizeSample({ width: 100, height: 100, cols: 10, rows: 10, cellH: 18.28 });
  const b = normalizeSample({ width: 100, height: 100, cols: 10, rows: 10, cellH: 19.04 });
  assert.equal(samplesEqual(a, b), false);
  assert.equal(samplesEqual(a, normalizeSample({ width: 100, height: 100, cols: 10, rows: 10, cellH: 18.28 })), true);
});

test('container-height consistency rejects a transient grid by more than one row', () => {
  assert.equal(sampleFitsContainerHeight({
    containerHeight: 914,
    rows: 50,
    cellH: 18.28,
  }), true);
  assert.equal(sampleFitsContainerHeight({
    containerHeight: 869,
    rows: 46,
    cellH: 18,
  }), false);
  assert.equal(sampleFitsContainerHeight({
    containerHeight: 869,
    rows: 48,
    cellH: 18,
  }), true, 'sub-row browser rounding remains eligible');
  assert.equal(sampleFitsContainerHeight({
    containerHeight: 869,
    rows: 48,
    cellH: 0,
  }), true, 'legacy callers without cell metrics remain compatible');
});
