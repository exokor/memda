'use strict';

// The paired, SESSION-CLUSTERED percentile bootstrap — a RUNTIME module.
//
// WHY IT LIVES HERE. This formula was written for the offline memory
// retrieval eval (`packages/agent/eval/memory-replay/stats.js`). But the LIVE gate-health signal
// (`memory/memory-gate-health.js`) needs the very same comparator, and `memory/` ships in the
// public runtime while `eval/` does NOT (`packages/installer/lib/build-surface.js` rejects the directory
// name `eval`). A runtime module may therefore never import the eval implementation. Rather than
// keep two copies of the bootstrap (which would drift), the ONE implementation lives here, in the
// runtime, and `eval/memory-replay/stats.js` re-exports it — so every existing eval caller and
// `tests-integration/memory-retrieval-replay.test.js` keep working unchanged.
//
// The formula is exactly the eval original's (no IR library dependency):
// Δ = metric(rowsA) − metric(rowsB) over the SAME turn keys; the 95% CI is a percentile bootstrap
// that resamples SESSIONS (B=10,000, fixed seed SEED=20261126, so two calls agree bit for bit); the
// one-sided `p_drop` is the share of resampled Δ* at or ABOVE 0 (small ⇒ a real drop). The PRNG is
// the self-contained mulberry32 (deterministic, no `Math.random`). Behaviour is byte-identical to
// the eval original.

const B_DEFAULT = 10000;
const SEED_DEFAULT = 20261126;

/** mulberry32 — a tiny, deterministic 32-bit PRNG. Same seed → same stream → same CI. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Rows grouped by cluster key — the resampling unit. */
function groupByCluster(rows, cluster) {
  const groups = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const key = row && row[cluster];
    if (key === undefined || key === null) continue;
    const text = String(key);
    if (!groups.has(text)) groups.set(text, []);
    groups.get(text).push(row);
  }
  return groups;
}

/** A percentile of a numeric sample (linear interpolation between the two nearest ranks). */
function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const rank = (sorted.length - 1) * p;
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

/**
 * The PAIRED, session-clustered bootstrap. Rows A and B are the same turn keys under two
 * configurations; the resample draws one set of SESSIONS and reads both arms over exactly those
 * sessions (so the pairing survives). Δ = metric(A) − metric(B).
 *
 * @param {Array} rowsA per-turn rows for the new configuration
 * @param {Array} rowsB per-turn rows for the baseline
 * @param {(rows: Array) => number} metricFn the metric over a row set
 * @returns {{ delta: number|null, lo: number|null, hi: number|null, p_drop: number }}
 *   `p_drop` is the share of resampled Δ* at or above 0 (small ⇒ a real drop).
 */
function clusterBootstrap(rowsA, rowsB, metricFn, { B = B_DEFAULT, seed = SEED_DEFAULT, cluster = 'session_key' } = {}) {
  const listA = Array.isArray(rowsA) ? rowsA : [];
  const listB = Array.isArray(rowsB) ? rowsB : [];
  const delta = metricFn(listA) - metricFn(listB);
  const groupsA = groupByCluster(listA, cluster);
  const groupsB = groupByCluster(listB, cluster);
  // The union of cluster keys, in a stable order — a session present in only one arm still contributes
  // its (missing) rows, exactly as the live signal's non-overlapping windows require.
  const keys = [...new Set([...groupsA.keys(), ...groupsB.keys()])];
  if (!keys.length) return { delta, lo: null, hi: null, p_drop: 1 };
  const rand = mulberry32(seed);
  const draws = [];
  let atOrAboveZero = 0;
  for (let b = 0; b < B; b += 1) {
    const sampleA = [];
    const sampleB = [];
    for (let c = 0; c < keys.length; c += 1) {
      const key = keys[Math.floor(rand() * keys.length)];
      if (groupsA.has(key)) sampleA.push(...groupsA.get(key));
      if (groupsB.has(key)) sampleB.push(...groupsB.get(key));
    }
    const drawn = metricFn(sampleA) - metricFn(sampleB);
    if (!Number.isFinite(drawn)) continue;
    draws.push(drawn);
    if (drawn >= 0) atOrAboveZero += 1;
  }
  const pDrop = draws.length ? atOrAboveZero / draws.length : 1;
  return { delta, lo: percentile(draws, 0.025), hi: percentile(draws, 0.975), p_drop: pDrop };
}

module.exports = {
  mulberry32,
  groupByCluster,
  percentile,
  clusterBootstrap,
  B_DEFAULT,
  SEED_DEFAULT,
};
