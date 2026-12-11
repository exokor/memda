'use strict';

// Arm D:
// the SAME network arm C asks a model to write — d -> 16 -> 1, tanh hidden,
// sigmoid output — trained here by gradient so "model-written weights" and "trained
// weights" are compared on identical data with identical capacity. Full-batch Adam,
// lr 0.01, 2,000 steps, L2 1e-4, early stop on the VALIDATION split's log-loss with
// patience 100, seeded init (mulberry32 + Box-Muller — never Math.random).
//
// Parameters are flat Float64Arrays (the training loop is hot: 2,000 steps x the train
// split) and `toMessageShape`/`normaliseWeights` are the ONLY bridge to the nested
// {W1, b1, W2, b2} JSON arm C's writer produces and consumes.

const { mulberry32 } = require('./metrics');

const HIDDEN = 16;
const INPUT_HIDDEN_SCALE_BIAS = 1;
const OUTPUT_HIDDEN_SCALE_BIAS = 1;
const DEFAULT_STEPS = 2000;
const DEFAULT_LR = 0.01;
const DEFAULT_L2 = 1e-4;
const DEFAULT_PATIENCE = 100;
const IMPROVEMENT_EPSILON = 1e-9;

function sigmoid(z) {
  if (z >= 0) return 1 / (1 + Math.exp(-z));
  const e = Math.exp(z);
  return e / (1 + e);
}

function gaussian(rand) {
  // Box-Muller, guarded against log(0).
  const u = Math.max(rand(), Number.MIN_VALUE);
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** Xavier-ish init: scale by 1/sqrt(fan_in), seeded. */
function createParams(d, { hidden = HIDDEN, seed = 1 } = {}) {
  const rand = mulberry32(seed);
  const w1 = new Float64Array(hidden * d);
  const w2 = new Float64Array(hidden);
  const scale1 = Math.sqrt(INPUT_HIDDEN_SCALE_BIAS / Math.max(1, d));
  const scale2 = Math.sqrt(OUTPUT_HIDDEN_SCALE_BIAS / Math.max(1, hidden));
  for (let i = 0; i < w1.length; i++) w1[i] = gaussian(rand) * scale1;
  for (let j = 0; j < hidden; j++) w2[j] = gaussian(rand) * scale2;
  return { d, hidden, w1, b1: new Float64Array(hidden), w2, b2: 0 };
}

/** Forward one row; writes the tanh activations into `a1` when a scratch buffer is given. */
function forwardOne(params, row, a1) {
  const { w1, b1, w2, hidden, d } = params;
  let z2 = params.b2;
  for (let j = 0; j < hidden; j++) {
    let z = b1[j];
    const offset = j * d;
    for (let i = 0; i < d; i++) z += w1[offset + i] * row[i];
    const value = Math.tanh(z);
    if (a1) a1[j] = value;
    z2 += w2[j] * value;
  }
  return z2;
}

/** Predicted probabilities for a whole matrix. */
function predict(params, X) {
  const a1 = new Float64Array(params.hidden);
  return X.map((row) => sigmoid(forwardOne(params, row, a1)));
}

/** Mean binary cross-entropy — the quantity early stopping watches (no penalty term). */
function logLoss(params, X, y) {
  const probs = predict(params, X);
  let total = 0;
  for (let i = 0; i < probs.length; i++) {
    const p = Math.min(1 - 1e-12, Math.max(1e-12, probs[i]));
    total += y[i] === 1 ? -Math.log(p) : -Math.log(1 - p);
  }
  return probs.length ? total / probs.length : 0;
}

/**
 * Full-batch Adam. `Xval`/`yval` may be null (no early stop then).
 * @returns {{params:object, steps:number, stopped:string, valLogLoss:number|null, trainLogLoss:number, bestStep:number}}
 */
function train(X, y, {
  Xval = null,
  yval = null,
  steps = DEFAULT_STEPS,
  lr = DEFAULT_LR,
  l2 = DEFAULT_L2,
  patience = DEFAULT_PATIENCE,
  seed = 1,
  hidden = HIDDEN,
} = {}) {
  const d = X.length ? X[0].length : 0;
  let params = createParams(d, { hidden, seed });
  const m1 = new Float64Array(params.w1.length);
  const v1 = new Float64Array(params.w1.length);
  const m2 = new Float64Array(hidden);
  const v2 = new Float64Array(hidden);
  const mb1 = new Float64Array(hidden);
  const vb1 = new Float64Array(hidden);
  const g1 = new Float64Array(params.w1.length);
  const g2 = new Float64Array(hidden);
  const gb1 = new Float64Array(hidden);
  const a1 = new Float64Array(hidden);
  const delta1 = new Float64Array(hidden);
  const beta1 = 0.9;
  const beta2 = 0.999;
  const eps = 1e-8;
  let best = cloneParams(params);
  let bestValLoss = Xval && Xval.length ? logLoss(params, Xval, yval) : Infinity;
  let bestStep = 0;
  let t = 0;
  let stopped = 'steps';
  let mb2 = 0;
  let vb2 = 0;
  for (let step = 0; step < steps; step++) {
    t += 1;
    g1.fill(0);
    g2.fill(0);
    gb1.fill(0);
    let gb2 = 0;
    const n = X.length || 1;
    for (let i = 0; i < X.length; i++) {
      const row = X[i];
      const z2 = forwardOne(params, row, a1);
      const p = sigmoid(z2);
      const delta2 = (p - y[i]) / n;
      for (let j = 0; j < hidden; j++) {
        g2[j] += delta2 * a1[j];
        delta1[j] = delta2 * params.w2[j] * (1 - a1[j] * a1[j]);
      }
      gb2 += delta2;
      for (let j = 0; j < hidden; j++) {
        gb1[j] += delta1[j];
        const offset = j * d;
        for (let k = 0; k < d; k++) g1[offset + k] += delta1[j] * row[k];
      }
    }
    // L2 (slopes only) + Adam.
    for (let i = 0; i < g1.length; i++) g1[i] += 2 * l2 * params.w1[i];
    for (let j = 0; j < hidden; j++) g2[j] += 2 * l2 * params.w2[j];
    adamStep(params.w1, g1, m1, v1, t, lr, beta1, beta2, eps);
    adamStep(params.w2, g2, m2, v2, t, lr, beta1, beta2, eps);
    adamStep(params.b1, gb1, mb1, vb1, t, lr, beta1, beta2, eps);
    mb2 = beta1 * mb2 + (1 - beta1) * gb2;
    vb2 = beta2 * vb2 + (1 - beta2) * gb2 * gb2;
    params.b2 -= (lr * (mb2 / (1 - beta1 ** t))) / (Math.sqrt(vb2 / (1 - beta2 ** t)) + eps);
    if (Xval && Xval.length) {
      const valLoss = logLoss(params, Xval, yval);
      if (valLoss < bestValLoss - IMPROVEMENT_EPSILON) {
        bestValLoss = valLoss;
        best = cloneParams(params);
        bestStep = step + 1;
      } else if (step + 1 - bestStep >= patience) {
        stopped = 'patience';
        break;
      }
    }
  }
  const chosen = Xval && Xval.length ? best : params;
  return {
    params: chosen,
    steps: t,
    stopped,
    valLogLoss: Xval && Xval.length ? bestValLoss : null,
    trainLogLoss: logLoss(chosen, X, y),
    bestStep,
  };
}

function adamStep(values, grads, m, v, t, lr, beta1, beta2, eps) {
  const bias1 = 1 - beta1 ** t;
  const bias2 = 1 - beta2 ** t;
  for (let i = 0; i < values.length; i++) {
    m[i] = beta1 * m[i] + (1 - beta1) * grads[i];
    v[i] = beta2 * v[i] + (1 - beta2) * grads[i] * grads[i];
    values[i] -= (lr * (m[i] / bias1)) / (Math.sqrt(v[i] / bias2) + eps);
  }
}

function cloneParams(params) {
  return {
    d: params.d,
    hidden: params.hidden,
    w1: Float64Array.from(params.w1),
    b1: Float64Array.from(params.b1),
    w2: Float64Array.from(params.w2),
    b2: params.b2,
  };
}

/** The nested JSON shape arm C's writer produces: { W1: [[hidden][d]], b1, W2, b2 }. */
function toMessageShape(params) {
  const { d, hidden, w1, b1, w2, b2 } = params;
  const W1 = [];
  for (let j = 0; j < hidden; j++) W1.push(Array.from(w1.subarray(j * d, (j + 1) * d)));
  return { W1, b1: Array.from(b1), W2: Array.from(w2), b2 };
}

function numberArray(value, length) {
  if (!Array.isArray(value) || value.length !== length) return null;
  const out = new Float64Array(length);
  for (let i = 0; i < length; i++) {
    const n = value[i];
    if (typeof n !== 'number' || !Number.isFinite(n)) return null;
    out[i] = n;
  }
  return out;
}

/**
 * Validate one writer reply against the d -> hidden -> 1 contract. Every number must be a
 * finite JSON number of the right arity; anything else is a FAILED ROUND, not a crash.
 * @returns {{ok:true, params:object}|{ok:false, error:string}}
 */
function normaliseWeights(shape, d, { hidden = HIDDEN } = {}) {
  if (!shape || typeof shape !== 'object' || Array.isArray(shape)) return { ok: false, error: 'reply is not a JSON object' };
  if (!Array.isArray(shape.W1) || shape.W1.length !== hidden) return { ok: false, error: `W1 must be a ${hidden}-row array` };
  const w1 = new Float64Array(hidden * d);
  for (let j = 0; j < hidden; j++) {
    const row = numberArray(shape.W1[j], d);
    if (!row) return { ok: false, error: `W1[${j}] must be ${d} finite numbers` };
    w1.set(row, j * d);
  }
  const b1 = numberArray(shape.b1, hidden);
  if (!b1) return { ok: false, error: `b1 must be ${hidden} finite numbers` };
  const w2 = numberArray(shape.W2, hidden);
  if (!w2) return { ok: false, error: `W2 must be ${hidden} finite numbers` };
  if (typeof shape.b2 !== 'number' || !Number.isFinite(shape.b2)) return { ok: false, error: 'b2 must be one finite number' };
  return { ok: true, params: { d, hidden, w1, b1, w2, b2: shape.b2 } };
}

module.exports = {
  DEFAULT_L2,
  DEFAULT_LR,
  DEFAULT_PATIENCE,
  DEFAULT_STEPS,
  HIDDEN,
  cloneParams,
  createParams,
  logLoss,
  normaliseWeights,
  predict,
  toMessageShape,
  train,
};
