'use strict';

// The ONE home of the measured-routing statistics. Every formula the
// routing-evidence framework needs — the Wilson score interval, the log-linear d', the seeded paired
// non-inferiority posterior, the guardrail "probWorse", the planner's sample size, the inverse
// normal CDF and Cohen's κ for grader agreement — lives here and nowhere else; Clopper–Pearson
// is re-exported from packages/shared/lead-policy-roi.js
// rather than copied. PURE and dependency-free apart from that one re-export: no I/O, no clock, no
// database, and no model, route or provider named anywhere.

const Z95 = 1.959963984540054; // the two-sided 95% normal quantile, exact to double precision

/**
 * Wilson score interval for a binomial rate.
 * @param {number} k successes
 * @param {number} n trials
 * @param {number} [z] normal quantile; defaults to the 95% two-sided value
 * @returns {{lower:number, upper:number}} clamped to [0, 1]; n === 0 → {lower:0, upper:1}
 */
function wilson(k, n, z = Z95) {
  const trials = Number(n);
  if (!Number.isFinite(trials) || trials <= 0) return { lower: 0, upper: 1 };
  const successes = Number(k);
  const p = Math.min(1, Math.max(0, (Number.isFinite(successes) ? successes : 0) / trials));
  const zz = Number.isFinite(Number(z)) ? Number(z) : Z95;
  const z2 = zz * zz;
  const d = 1 + z2 / trials;
  const centre = (p + z2 / (2 * trials)) / d;
  const half = (zz * Math.sqrt((p * (1 - p)) / trials + z2 / (4 * trials * trials))) / d;
  return {
    lower: Math.max(0, centre - half),
    upper: Math.min(1, centre + half),
  };
}

/**
 * Log-linear (Hautus) signal-detection sensitivity: add 0.5 to each cell
 * count and 1 to each row total before the probit, so H and F stay finite at 0 and 1.
 * @param {number} hits
 * @param {number} nSignal
 * @param {number} falseAlarms
 * @param {number} nNoise
 * @returns {{H:number, F:number, dPrime:number, criterion:number}}
 */
function dPrimeLogLinear(hits, nSignal, falseAlarms, nNoise) {
  const H = (Number(hits) + 0.5) / (Number(nSignal) + 1);
  const F = (Number(falseAlarms) + 0.5) / (Number(nNoise) + 1);
  const zH = zOf(H);
  const zF = zOf(F);
  return { H, F, dPrime: zH - zF, criterion: -(zH + zF) / 2 };
}

// --- the inverse normal CDF (Acklam's rational approximation + one Halley refinement) --------------

const SQRT_2PI = Math.sqrt(2 * Math.PI);
const ACKLAM_A = [
  -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2,
  -3.066479806614716e1, 2.506628277459239,
];
const ACKLAM_B = [
  -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1,
  -1.328068155288572e1,
];
const ACKLAM_C = [
  -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734,
  4.374664141464968, 2.938163982698783,
];
const ACKLAM_D = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
const ACKLAM_P_LOW = 0.02425;
const ACKLAM_P_HIGH = 1 - ACKLAM_P_LOW;

const LANCZOS_G = 7;
const LANCZOS_C = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
  -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
  1.5056327351493116e-7,
];

/** ln Γ(x) by the Lanczos approximation (g = 7, n = 9); used only by the normal CDF below. */
function logGamma(x) {
  if (x < 0.5) {
    // reflection: Γ(x)Γ(1−x) = π / sin(πx)
    return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  }
  const z = x - 1;
  let series = LANCZOS_C[0];
  for (let i = 1; i < LANCZOS_G + 2; i += 1) series += LANCZOS_C[i] / (z + i);
  const t = z + LANCZOS_G + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(series);
}

/** Regularised lower incomplete gamma P(a, x) by its series; full double precision for x < a + 1. */
function gammaSeries(a, x) {
  if (x <= 0) return 0;
  let ap = a;
  let sum = 1 / a;
  let del = sum;
  for (let n = 1; n <= 1000; n += 1) {
    ap += 1;
    del *= x / ap;
    sum += del;
    if (Math.abs(del) < Math.abs(sum) * 1e-16) break;
  }
  return sum * Math.exp(-x + a * Math.log(x) - logGamma(a));
}

/** Regularised upper incomplete gamma Q(a, x) by the modified-Lentz continued fraction. */
function gammaContinuedFraction(a, x) {
  const FPMIN = 1e-300;
  let b = x + 1 - a;
  let c = 1 / FPMIN;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i <= 1000; i += 1) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = b + an / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-16) break;
  }
  return Math.exp(-x + a * Math.log(x) - logGamma(a)) * h;
}

/** erfc(y) to full double precision, via the regularised incomplete gamma Q(½, y²). */
function erfc(y) {
  if (y === 0) return 1;
  if (y < 0) return 2 - erfc(-y);
  const x = y * y;
  return x < 1.5 ? 1 - gammaSeries(0.5, x) : gammaContinuedFraction(0.5, x);
}

/** Φ(x), the standard normal CDF. */
function normalCdf(x) {
  return 0.5 * erfc(-x / Math.SQRT2);
}

/**
 * Inverse standard normal CDF: Acklam's rational approximation with one Halley
 * refinement step, |error| < 1e-9.
 * @param {number} p
 * @returns {number}
 * @throws {RangeError} when p is outside (0, 1)
 */
function zOf(p) {
  const q0 = Number(p);
  if (!(q0 > 0 && q0 < 1)) throw new RangeError(`zOf: p must be in (0, 1), got ${p}`);
  let x;
  if (q0 < ACKLAM_P_LOW) {
    const q = Math.sqrt(-2 * Math.log(q0));
    x =
      (((((ACKLAM_C[0] * q + ACKLAM_C[1]) * q + ACKLAM_C[2]) * q + ACKLAM_C[3]) * q + ACKLAM_C[4]) * q +
        ACKLAM_C[5]) /
      ((((ACKLAM_D[0] * q + ACKLAM_D[1]) * q + ACKLAM_D[2]) * q + ACKLAM_D[3]) * q + 1);
  } else if (q0 <= ACKLAM_P_HIGH) {
    const q = q0 - 0.5;
    const r = q * q;
    x =
      (((((ACKLAM_A[0] * r + ACKLAM_A[1]) * r + ACKLAM_A[2]) * r + ACKLAM_A[3]) * r + ACKLAM_A[4]) * r +
        ACKLAM_A[5]) *
      q /
      (((((ACKLAM_B[0] * r + ACKLAM_B[1]) * r + ACKLAM_B[2]) * r + ACKLAM_B[3]) * r + ACKLAM_B[4]) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - q0));
    x = -(
      (((((ACKLAM_C[0] * q + ACKLAM_C[1]) * q + ACKLAM_C[2]) * q + ACKLAM_C[3]) * q + ACKLAM_C[4]) * q +
        ACKLAM_C[5]) /
      ((((ACKLAM_D[0] * q + ACKLAM_D[1]) * q + ACKLAM_D[2]) * q + ACKLAM_D[3]) * q + 1)
    );
  }
  // One Halley refinement; skipped where exp(x²/2) would overflow (|x| ≳ 37 — Acklam is already exact there).
  const halfSq = (x * x) / 2;
  if (halfSq < 700) {
    const e = normalCdf(x) - q0;
    const u = e * SQRT_2PI * Math.exp(halfSq);
    x -= u / (1 + (x * u) / 2);
  }
  return x;
}

// --- the seeded Monte Carlo sampler (mulberry32 → Marsaglia–Tsang gamma → beta) --------------------

/** mulberry32: a small, fast, platform-stable 32-bit PRNG. @returns {() => number} in [0, 1) */
function mulberry32(seed) {
  let a = Math.trunc(Number(seed)) | 0;
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One standard-normal draw by Box–Muller, consuming two uniforms from the shared PRNG. */
function boxMuller(rng) {
  let u1 = rng();
  if (u1 <= 0) u1 = Number.MIN_VALUE;
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/** One Gamma(shape, 1) draw by Marsaglia–Tsang, with the a < 1 boost gamma(a+1)·U^(1/a). */
function gammaDraw(rng, a) {
  if (a < 1) return gammaDraw(rng, a + 1) * Math.pow(rng(), 1 / a);
  const d = a - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    const x = boxMuller(rng);
    const v = 1 + c * x;
    if (v <= 0) continue;
    const v3 = v * v * v;
    const u = rng();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v3;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v3 + Math.log(v3))) return d * v3;
  }
}

/**
 * A seeded Beta sampler: the same seed yields the same sequence on every platform.
 * @param {number} seed integer
 * @returns {{beta:(a:number, b:number) => number}}
 */
function makeBetaSampler(seed) {
  const rng = mulberry32(seed);
  return {
    beta(a, b) {
      const x = gammaDraw(rng, a);
      const y = gammaDraw(rng, b);
      const total = x + y;
      return total > 0 ? x / total : 0.5;
    },
  };
}

/** A finite non-negative integer, or the field name it violated. */
function assertCount(value, name) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative integer`);
  }
}

/**
 * Paired non-inferiority on discordant pairs. For b = challenger-right/incumbent-wrong,
 * c = the reverse, n = paired items: draw π ~ Beta(b+c+½, n−b−c+½) and θ ~ Beta(b+½, c+½) per draw and
 * score Δ = π(2θ−1).
 * @param {{b:number, c:number, n:number, margin?:number, draws?:number, seed?:number}} a
 * @returns {{pNonInferior:number, pInferior:number, discordant:number}}
 */
function pairedNonInferiority({ b, c, n, margin = 0.1, draws = 200000, seed = 11 }) {
  assertCount(b, 'b');
  assertCount(c, 'c');
  assertCount(n, 'n');
  if (!Number.isInteger(n) || n < 1) throw new TypeError('n must be a positive integer');
  if (b + c > n) throw new TypeError('b + c must not exceed n');
  const d = b + c;
  const { beta } = makeBetaSampler(seed);
  const total = Math.max(1, Math.trunc(draws));
  let nonInferior = 0;
  let inferior = 0;
  for (let i = 0; i < total; i += 1) {
    const pi = beta(d + 0.5, n - d + 0.5);
    const theta = beta(b + 0.5, c + 0.5);
    const delta = pi * (2 * theta - 1);
    if (delta > -margin) nonInferior += 1;
    if (delta < -margin) inferior += 1;
  }
  return { pNonInferior: nonInferior / total, pInferior: inferior / total, discordant: d };
}

/**
 * P(rateA − rateB > delta) with independent Jeffreys posteriors.
 * @param {number} xA successes in arm A
 * @param {number} nA trials in arm A
 * @param {number} xB successes in arm B
 * @param {number} nB trials in arm B
 * @param {{delta?:number, draws?:number, seed?:number}} [opts]
 * @returns {number}
 */
function probWorse(xA, nA, xB, nB, { delta = 0.05, draws = 200000, seed = 5 } = {}) {
  assertCount(xA, 'xA');
  assertCount(nA, 'nA');
  assertCount(xB, 'xB');
  assertCount(nB, 'nB');
  if (nA < 1 || nB < 1) throw new TypeError('nA and nB must be positive integers');
  if (xA > nA) throw new TypeError('xA must not exceed nA');
  if (xB > nB) throw new TypeError('xB must not exceed nB');
  const { beta } = makeBetaSampler(seed);
  const total = Math.max(1, Math.trunc(draws));
  let worse = 0;
  for (let i = 0; i < total; i += 1) {
    const a = beta(xA + 0.5, nA - xA + 0.5);
    const bDraw = beta(xB + 0.5, nB - xB + 0.5);
    if (a - bDraw > delta) worse += 1;
  }
  return worse / total;
}

/**
 * The sample size: the judgeable paired items a study needs.
 * n = ⌈(z_α·√p_d + z_β·√p_d)² / m²⌉, with p_d clamped to [0.02, 0.98].
 * @param {{pd:number, margin?:number, alpha?:number, power?:number}} a
 * @returns {number} integer
 */
function nPairedNonInferiority({ pd, margin = 0.1, alpha = 0.05, power = 0.8 }) {
  const raw = Number(pd);
  if (!Number.isFinite(raw)) throw new TypeError('pd must be a finite number');
  const p = Math.min(0.98, Math.max(0.02, raw));
  const m = Number(margin);
  if (!(Number.isFinite(m) && m > 0)) throw new TypeError('margin must be a positive number');
  const zAlpha = zOf(1 - Number(alpha));
  const zPower = zOf(Number(power));
  const root = Math.sqrt(p);
  return Math.ceil(((zAlpha * root + zPower * root) ** 2) / (m * m));
}

// --- Grader agreement (Cohen's κ) ----------------------------------------------------------

/** The four-way finding-grade vocabulary. */
const GRADES_4WAY = Object.freeze(['right', 'partly', 'wrong', 'harmful']);
/** The right-vs-not collapse vocabulary — the one the finding guardrails gate on. */
const RIGHT_VS_NOT = Object.freeze(['right', 'not']);

/**
 * Four-way collapse: a grade maps to itself; anything outside the vocabulary (an ungraded
 * finding, the store's `none`) maps to null and is never paired.
 * @param {unknown} grade
 * @returns {string|null}
 */
function collapseFourWay(grade) {
  return GRADES_4WAY.includes(grade) ? grade : null;
}

/**
 * Right-vs-not collapse: `right` stays `right`, every other graded label is `not`; an ungraded
 * finding (null/undefined) stays null and is never paired.
 * @param {unknown} grade
 * @returns {string|null}
 */
function collapseRightVsNot(grade) {
  if (grade === null || grade === undefined) return null;
  return grade === 'right' ? 'right' : 'not';
}

/**
 * Cohen's κ over paired labels. A pair is two graders' labels for ONE
 * item: `{a, b}`. κ = (po − pe) / (1 − pe), po the observed agreement and pe the chance agreement
 * from the two graders' marginals.
 *
 * Degenerate cases never yield NaN or Infinity: n = 0 → `{kappa: null, n: 0, po: null, pe: null}`;
 * pe = 1 (the two graders agree by chance with certainty — every pair carries one label) → κ is
 * undefined, so `{kappa: null, n, po, pe}`.
 *
 * @param {Array<{a:string, b:string}>} pairs paired labels
 * @param {{categories?: string[]}} [opts] the label vocabulary; the union of these and the labels
 *   actually seen is what pe sums over, so an omitted (or partial) vocabulary is still correct
 * @returns {{kappa:number|null, n:number, po:number|null, pe:number|null}}
 */
function cohensKappa(pairs, { categories } = {}) {
  const list = Array.isArray(pairs) ? pairs : [];
  const n = list.length;
  if (n === 0) return { kappa: null, n: 0, po: null, pe: null };
  const rowTotals = new Map();
  const colTotals = new Map();
  let agree = 0;
  for (const pair of list) {
    const a = pair ? pair.a : undefined;
    const b = pair ? pair.b : undefined;
    rowTotals.set(a, (rowTotals.get(a) || 0) + 1);
    colTotals.set(b, (colTotals.get(b) || 0) + 1);
    if (a === b) agree += 1;
  }
  const vocabulary = new Set([...(Array.isArray(categories) ? categories : []), ...rowTotals.keys(), ...colTotals.keys()]);
  let pe = 0;
  for (const category of vocabulary) {
    pe += ((rowTotals.get(category) || 0) / n) * ((colTotals.get(category) || 0) / n);
  }
  const po = agree / n;
  // pe ≤ 1 by Cauchy–Schwarz; the `>= 1` guard also absorbs the float case where it lands just above.
  if (pe >= 1) return { kappa: null, n, po, pe };
  return { kappa: (po - pe) / (1 - pe), n, po, pe };
}

module.exports = {
  wilson,
  clopperPearson: require('./lead-policy-roi').clopperPearson,
  dPrimeLogLinear,
  makeBetaSampler,
  pairedNonInferiority,
  probWorse,
  nPairedNonInferiority,
  zOf,
  GRADES_4WAY,
  RIGHT_VS_NOT,
  collapseFourWay,
  collapseRightVsNot,
  cohensKappa,
};
