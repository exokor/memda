'use strict';

(function initTerminalGeometryStabilizer(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.TerminalGeometryStabilizer = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildTerminalGeometryStabilizer() {
  function normalizeSample(sample) {
    if (!sample) return null;
    // cellH defaults to 0 (unknown/legacy caller) and metricsReady defaults to true so
    // existing callers that never pass these fields are unaffected — see observeGeometry.
    // A sample carrying cellH:0 cannot itself be metricsReady:true (0 means "not measured").
    const cellH = Math.round((Number(sample.cellH) || 0) * 100) / 100;
    // Omitted field (legacy caller) => metricsReady defaults true regardless of cellH
    // (backward compat: nothing else about the sample changed). An explicit field is
    // trusted but cannot be true against cellH 0 — that combination is contradictory.
    const metricsReady = sample.metricsReady === undefined ? true : (!!sample.metricsReady && cellH > 0);
    const out = {
      width: Math.round(Number(sample.width) || 0),
      height: Math.round(Number(sample.height) || 0),
      cols: Math.floor(Number(sample.cols) || 0),
      rows: Math.floor(Number(sample.rows) || 0),
      cellH,
      metricsReady,
    };
    return out.width > 0 && out.height > 0 && out.cols > 0 && out.rows > 0 ? out : null;
  }

  function samplesEqual(a, b) {
    return !!a && !!b && a.width === b.width && a.height === b.height && a.cols === b.cols
      && a.rows === b.rows && a.cellH === b.cellH;
  }

  function sampleFitsContainerHeight(sample) {
    if (!sample) return true;
    const containerHeight = Number(sample.containerHeight);
    const rows = Math.floor(Number(sample.rows) || 0);
    const cellH = Number(sample.cellH);
    if (!(containerHeight > 0) || !(rows > 0) || !(cellH > 0)) return true;
    return Math.abs(containerHeight - (rows * cellH)) <= cellH;
  }

  function createGeometryState(seed = {}) {
    return {
      startedAt: Math.max(0, Number(seed.startedAt) || 0),
      fallbackMs: Math.max(1, Number(seed.fallbackMs) || 250),
      stableSamples: Math.max(2, Number(seed.stableSamples) || 2),
      lastSample: normalizeSample(seed.lastSample),
      stableCount: Math.max(0, Number(seed.stableCount) || 0),
      committed: normalizeSample(seed.committed),
      measurementId: Math.max(0, Number(seed.measurementId) || 0),
      layoutEpoch: Math.max(0, Number(seed.layoutEpoch) || 0),
      resize: seed.resize || null,
      fallbackUsed: seed.fallbackUsed === true,
    };
  }

  function observeGeometry(previous, rawSample, now = Date.now()) {
    const state = createGeometryState(previous);
    const sample = normalizeSample(rawSample);
    if (!sample) return state;
    if (state.committed) {
      // Geometry is frozen for the activation transaction. A later layout
      // sample is only observational; the shared terminal fit/resize policy
      // owns convergence after activation reaches READY.
      return { ...state, lastSample: sample, resize: null };
    }

    const fallbackUsed = !!(state.startedAt && now - state.startedAt >= state.fallbackMs);
    if (!sample.metricsReady && !fallbackUsed) {
      // Renderer/font metrics were not settled when this sample was taken (e.g. FitAddon
      // proposed dimensions off a stale cell height before fonts/renderer finished loading —
      // a stale-cell-height round that produced a wrong-row-count grid). Record it
      // observationally but do not let it build stability or commit; only the bounded
      // fallback below may still commit an unready sample, preserving the 250ms worst case.
      return { ...state, lastSample: sample, stableCount: 0 };
    }
    const stableCount = samplesEqual(state.lastSample, sample) ? state.stableCount + 1 : 1;
    if (stableCount >= state.stableSamples || fallbackUsed) {
      return {
        ...state,
        lastSample: sample,
        stableCount,
        committed: sample,
        measurementId: state.measurementId + 1,
        fallbackUsed,
      };
    }
    return { ...state, lastSample: sample, stableCount };
  }

  return {
    normalizeSample,
    samplesEqual,
    sampleFitsContainerHeight,
    createGeometryState,
    observeGeometry,
  };
});
