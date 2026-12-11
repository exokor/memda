'use strict';

// The paired, SESSION-CLUSTERED statistics the replay verdict is computed from.
//
// Significance is paired and clustered. Δ = metric(new) − metric(baseline) over the SAME turn
// keys in the scored split; the 95% CI is a percentile bootstrap that resamples SESSIONS (B=10,000,
// fixed seed SEED=20261126, so two calls agree bit for bit); the one-sided p is the share of resampled
// Δ* at or ABOVE 0; Holm correction runs over the gated metrics at ALPHA=0.05; FAIL when the
// Holm-adjusted p < ALPHA and Δ ≤ −MIN_EFFECT_m.
//
// No IR library dependency: the four formulas here are a few lines each and the PRNG is
// the self-contained mulberry32 (deterministic, no `Math.random`).
//
// The SESSION-CLUSTERED bootstrap (`clusterBootstrap`) and the pure helpers it needs
// (`mulberry32`, `groupByCluster`, `percentile`) moved to the RUNTIME module
// `../../memory/cluster-bootstrap.js`, because the live gate-health signal
// (`memory/memory-gate-health.js`) needs the same comparator and `memory/` ships in the public
// runtime while `eval/` does not. This file re-exports them so every existing eval caller and
// `tests-integration/memory-retrieval-replay.test.js` keep working unchanged.

const {
  mulberry32,
  groupByCluster,
  percentile,
  clusterBootstrap,
  B_DEFAULT,
  SEED_DEFAULT,
} = require('../../memory/cluster-bootstrap');

const ALPHA_DEFAULT = 0.05;

/** The confidence level the printed bounds are at — the ONE definition; `evaluate.js` imports
 *  this so the CI it prints and the CI this module computes cannot drift apart. (α = ALPHA_DEFAULT =
 *  1 − CI_LEVEL, the same one-sided level the Holm verdict uses.) */
const CI_LEVEL = 0.95;
// Each printed bound sits at the CI's two-sided tail, α/2 and its complement — derived from the record's
// own α (`ALPHA_DEFAULT / 2`) so it is never re-stated, and EXACT in binary (0.05 / 2 === 0.025, which
// `(1 - 0.95) / 2` is not), so the percentile rank is bit-for-bit what the literal produced.
const CI_TAIL = ALPHA_DEFAULT / 2;

const mean = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);

/**
 * A percentile bootstrap CI for ONE row set's metric, resampling clusters with replacement (B draws).
 *
 * @returns {{ value: number|null, lo: number|null, hi: number|null }}
 */
function bootstrapCI(rows, metricFn, { B = B_DEFAULT, seed = SEED_DEFAULT, cluster = 'session_key' } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const value = metricFn(list);
  const groups = groupByCluster(list, cluster);
  const clusters = [...groups.values()];
  if (!clusters.length) return { value, lo: null, hi: null };
  const rand = mulberry32(seed);
  const draws = [];
  for (let b = 0; b < B; b += 1) {
    const sample = [];
    for (let c = 0; c < clusters.length; c += 1) {
      const pick = clusters[Math.floor(rand() * clusters.length)];
      sample.push(...pick);
    }
    const drawn = metricFn(sample);
    if (typeof drawn === 'number' && Number.isFinite(drawn)) draws.push(drawn);
  }
  return { value, lo: percentile(draws, CI_TAIL), hi: percentile(draws, 1 - CI_TAIL) };
}

/**
 * Holm–Bonferroni step-down adjustment over a family of p-values.
 *
 * Sorted ascending, the i-th (1-based) raw p is scaled by (m − i + 1) and the result is made monotone
 * non-decreasing (enforced), then capped at 1. Returned in the caller's ORIGINAL order.
 *
 * @param {number[]} pValues
 * @returns {number[]} adjusted values, index-aligned with the input
 */
function holm(pValues) {
  const indexed = (Array.isArray(pValues) ? pValues : []).map((p, index) => ({ p: Number(p), index }));
  indexed.sort((a, b) => a.p - b.p);
  const m = indexed.length;
  const adjusted = new Array(m);
  let running = 0;
  for (let i = 0; i < m; i += 1) {
    const scaled = indexed[i].p * (m - i);
    running = Math.max(running, scaled);
    adjusted[indexed[i].index] = Math.min(1, running);
  }
  return adjusted;
}

/**
 * The joint verdict. FAIL when at least one comparison's Holm-adjusted p < ALPHA AND its Δ is at
 * or below the negative of that metric's practical margin; otherwise PASS. Never a single score.
 *
 * FAIL CLOSED. A margin that is missing or not finite is a configuration error, not a license to skip
 * the comparison: silently skipping it would let a real drop PASS. Every comparison's margin is
 * resolved and validated BEFORE any verdict is computed, and a bad one throws a `TypeError` naming the
 * metric key.
 *
 * @param {Array<{ key: string, delta: number, p: number }>} comparisons
 * @param {Record<string, number>|number} minEffect per-metric margin (percentage points)
 * @returns {{ verdict: 'PASS'|'FAIL', failing: string[], adjusted: Record<string, number> }}
 * @throws {TypeError} a comparison's margin is missing or not a finite number
 */
function verdict(comparisons, minEffect, alpha = ALPHA_DEFAULT) {
  const list = Array.isArray(comparisons) ? comparisons : [];
  const adjusted = holm(list.map((entry) => entry.p));
  const failing = [];
  const adjustedByKey = {};
  list.forEach((entry, index) => {
    adjustedByKey[entry.key] = adjusted[index];
    // A scalar margin applies to every comparison; an object margin must name each one. The value must
    // be a finite NUMBER — a numeric string, `null` or a boolean is a configuration error, not a 0.
    const raw = typeof minEffect === 'number' ? minEffect : (minEffect ? minEffect[entry.key] : undefined);
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      throw new TypeError(
        `verdict: min-effect margin for metric '${entry.key}' is missing or not a finite number (got ${JSON.stringify(raw)})`,
      );
    }
    if (adjusted[index] < alpha && entry.delta <= -raw) failing.push(entry.key);
  });
  return { verdict: failing.length ? 'FAIL' : 'PASS', failing, adjusted: adjustedByKey };
}

module.exports = {
  mulberry32,
  bootstrapCI,
  clusterBootstrap,
  holm,
  verdict,
  percentile,
  mean,
  B_DEFAULT,
  SEED_DEFAULT,
  ALPHA_DEFAULT,
  CI_LEVEL,
};
