'use strict';

// The scoring primitives every bake-off arm is compared on. PURE: no I/O, no clock, and
// NO `Math.random` — the only randomness here is the caller-seeded mulberry32 below, so a
// run with the same `--seed` reproduces every number (including the bootstrap CIs that
// `--force` reports below the data gate).
//
// AUC is the rank statistic, not a threshold sweep: ties are AVERAGED (a tie group of size
// k shares the mean of its ranks), which is what makes the number stable when many rows
// share a predicted probability (arm A predicts one value per task_class, so ties are the
// rule there, not the exception).

/** The repo's one seeded PRNG for this feature: mulberry32. Never `Math.random`. */
function mulberry32(seed) {
  let a = (Number(seed) >>> 0) || 0;
  return function next() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Linear-interpolated percentile over an ALREADY SORTED ascending array. `p` in [0,1]. */
function percentile(sorted, p) {
  if (!Array.isArray(sorted) || sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const clamped = Math.min(1, Math.max(0, Number(p)));
  const pos = clamped * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function mean(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  let total = 0;
  for (const value of values) total += value;
  return total / values.length;
}

const CLIP = 1e-12;

function clipProbability(p) {
  if (!Number.isFinite(p)) return p > 0 ? 1 - CLIP : CLIP;
  if (p < CLIP) return CLIP;
  if (p > 1 - CLIP) return 1 - CLIP;
  return p;
}

/**
 * Rank-based AUC with averaged ties (the Mann-Whitney U form). Returns null when either
 * class is empty — an undefined AUC is reported as null, never as a fabricated 0.5.
 * @param {number[]} scores predicted probabilities (or any monotone score)
 * @param {Array<0|1>} labels
 * @returns {number|null}
 */
function auc(scores, labels) {
  const n = Math.min(scores.length, labels.length);
  if (n === 0) return null;
  const order = Array.from({ length: n }, (_unused, index) => index)
    .sort((a, b) => scores[a] - scores[b]);
  const ranks = new Array(n);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && scores[order[j + 1]] === scores[order[i]]) j++;
    const averageRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[order[k]] = averageRank;
    i = j + 1;
  }
  let nPos = 0;
  let nNeg = 0;
  let sumPosRanks = 0;
  for (let k = 0; k < n; k++) {
    if (labels[k] === 1) {
      nPos++;
      sumPosRanks += ranks[k];
    } else if (labels[k] === 0) {
      nNeg++;
    }
  }
  if (nPos === 0 || nNeg === 0) return null;
  return (sumPosRanks - (nPos * (nPos + 1)) / 2) / (nPos * nNeg);
}

/** Mean squared error of a probability forecast (the Brier score). */
function brier(probs, labels) {
  const n = Math.min(probs.length, labels.length);
  if (n === 0) return null;
  let total = 0;
  for (let i = 0; i < n; i++) {
    const delta = probs[i] - labels[i];
    total += delta * delta;
  }
  return total / n;
}

/** Binary cross-entropy in nats, probabilities clipped at 1e-12 (never ±Infinity). */
function logLoss(probs, labels) {
  const n = Math.min(probs.length, labels.length);
  if (n === 0) return null;
  let total = 0;
  for (let i = 0; i < n; i++) {
    const p = clipProbability(probs[i]);
    total += labels[i] === 1 ? -Math.log(p) : -Math.log(1 - p);
  }
  return total / n;
}

function accuracy(probs, labels, threshold = 0.5) {
  const n = Math.min(probs.length, labels.length);
  if (n === 0) return null;
  let hits = 0;
  for (let i = 0; i < n; i++) {
    const predicted = probs[i] >= threshold ? 1 : 0;
    if (predicted === labels[i]) hits++;
  }
  return hits / n;
}

/** The confusion matrix at `threshold` (arm C's read-back and the report's audit). */
function confusion(probs, labels, threshold = 0.5) {
  const out = { tp: 0, fp: 0, tn: 0, fn: 0 };
  const n = Math.min(probs.length, labels.length);
  for (let i = 0; i < n; i++) {
    const predicted = probs[i] >= threshold ? 1 : 0;
    if (predicted === 1 && labels[i] === 1) out.tp++;
    else if (predicted === 1) out.fp++;
    else if (labels[i] === 1) out.fn++;
    else out.tn++;
  }
  return out;
}

/**
 * Seeded 95 % bootstrap CI for ONE metric over a (probs, labels) pair: `resamples`
 * index draws with replacement, the 2.5/97.5 percentiles of the valid resamples. A
 * resample with one class (or an otherwise undefined metric) is DROPPED, and fewer than
 * 20 valid draws reads as null — a CI built from a handful of draws would be a lie.
 * @returns {{lo:number, hi:number, mean:number, resamples:number}|null}
 */
function bootstrapCI({ probs, labels, metric, resamples = 1000, seed = 1 }) {
  const n = Math.min(probs.length, labels.length);
  if (n === 0) return null;
  const rand = mulberry32(seed);
  const values = [];
  for (let r = 0; r < resamples; r++) {
    const drawProbs = new Array(n);
    const drawLabels = new Array(n);
    for (let i = 0; i < n; i++) {
      const j = Math.floor(rand() * n);
      drawProbs[i] = probs[j];
      drawLabels[i] = labels[j];
    }
    const value = metric(drawProbs, drawLabels);
    if (typeof value === 'number' && Number.isFinite(value)) values.push(value);
  }
  if (values.length < 20) return null;
  values.sort((a, b) => a - b);
  return {
    lo: percentile(values, 0.025),
    hi: percentile(values, 0.975),
    mean: mean(values),
    resamples: values.length,
  };
}

/** Every metric the bake-off reports for one arm's TEST predictions. */
function scoreAll(probs, labels) {
  return {
    auc: auc(probs, labels),
    brier: brier(probs, labels),
    logloss: logLoss(probs, labels),
    accuracy: accuracy(probs, labels),
    confusion: confusion(probs, labels),
  };
}

/** The bootstrap CI bundle `--force` attaches to every metric of every arm. */
function ciBundle(probs, labels, { resamples = 1000, seed = 1 } = {}) {
  return {
    auc: bootstrapCI({ probs, labels, metric: auc, resamples, seed }),
    brier: bootstrapCI({ probs, labels, metric: brier, resamples, seed: seed + 1 }),
    logloss: bootstrapCI({ probs, labels, metric: logLoss, resamples, seed: seed + 2 }),
  };
}

module.exports = {
  accuracy,
  auc,
  bootstrapCI,
  brier,
  ciBundle,
  clipProbability,
  confusion,
  logLoss,
  mean,
  mulberry32,
  percentile,
  scoreAll,
};
