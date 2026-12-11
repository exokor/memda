'use strict';

// Arm B:
// plain-Node logistic regression by IRLS (iteratively reweighted least squares,
// Newton-Raphson on the log-likelihood), L2 penalty lambda = 1, at most 25 iterations,
// stopping when |delta log-likelihood| < 1e-6. No dependency, no I/O, no clock.
//
// The intercept is the first weight and is NOT penalised (penalising it would make the
// intercept shrink toward 0 with the sample size, which is not what "lambda = 1" means
// here); a 1e-10 jitter is added to every diagonal entry so a constant column cannot make
// the Newton system singular.

const { clipProbability } = require('./metrics');

const MAX_ITERATIONS = 25;
const LAMBDA = 1;
const TOLERANCE = 1e-6;
const JITTER = 1e-10;

function sigmoid(z) {
  if (z >= 0) return 1 / (1 + Math.exp(-z));
  const e = Math.exp(z);
  return e / (1 + e);
}

/** X is the matrix of standardised features (no bias column); the intercept is added here. */
function withIntercept(X) {
  return X.map((row) => [1, ...row]);
}

function dot(weights, row) {
  let total = 0;
  for (let i = 0; i < weights.length; i++) total += weights[i] * row[i];
  return total;
}

function predict(X, weights) {
  const design = X[0] && X[0].length === weights.length ? X : withIntercept(X);
  return design.map((row) => sigmoid(dot(weights, row)));
}

/** Unpenalised log-likelihood — the quantity the convergence test differences. */
function logLikelihood(design, y, weights) {
  let total = 0;
  for (let i = 0; i < design.length; i++) {
    const p = clipProbability(sigmoid(dot(weights, design[i])));
    total += y[i] === 1 ? Math.log(p) : Math.log(1 - p);
  }
  return total;
}

/** Gaussian elimination with partial pivoting on a small dense system (d + 1 <= ~60). */
function solve(matrix, vector) {
  const n = vector.length;
  const a = matrix.map((row, i) => [...row, vector[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) {
      if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row;
    }
    if (Math.abs(a[pivot][col]) < 1e-12) continue; // HANDLE: a degenerate direction keeps its old weight.
    if (pivot !== col) {
      const swap = a[pivot];
      a[pivot] = a[col];
      a[col] = swap;
    }
    const divisor = a[col][col];
    for (let k = col; k <= n; k++) a[col][k] /= divisor;
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = a[row][col];
      if (factor === 0) continue;
      for (let k = col; k <= n; k++) a[row][k] -= factor * a[col][k];
    }
  }
  return a.map((row) => row[n]);
}

/**
 * Fit by IRLS. `X` rows are the standardised features; `y` is 0/1.
 * @returns {{weights:number[], iterations:number, converged:boolean, logLikelihood:number}}
 *          `weights[0]` is the intercept.
 */
function fit(X, y, { lambda = LAMBDA, maxIterations = MAX_ITERATIONS, tolerance = TOLERANCE } = {}) {
  const design = withIntercept(X);
  const d = design.length ? design[0].length : 1;
  let weights = new Array(d).fill(0);
  let loglik = logLikelihood(design, y, weights);
  let converged = false;
  let iterations = 0;
  for (; iterations < maxIterations; iterations++) {
    const hessian = Array.from({ length: d }, () => new Array(d).fill(0));
    const gradient = new Array(d).fill(0);
    for (let i = 0; i < design.length; i++) {
      const row = design[i];
      const p = sigmoid(dot(weights, row));
      const w = Math.max(p * (1 - p), 1e-10);
      const residual = y[i] - p;
      for (let a = 0; a < d; a++) {
        gradient[a] += residual * row[a];
        for (let b = 0; b < d; b++) hessian[a][b] += w * row[a] * row[b];
      }
    }
    // L2 on the slopes only (index 0 is the intercept) + a numerical jitter on the diagonal.
    for (let a = 0; a < d; a++) {
      for (let b = 0; b < d; b++) {
        if (a === b) hessian[a][b] += JITTER + (a === 0 ? 0 : 2 * lambda);
      }
    }
    const step = solve(hessian, gradient);
    const next = weights.map((value, index) => value + step[index]);
    const nextLoglik = logLikelihood(design, y, next);
    const moved = Math.abs(nextLoglik - loglik);
    weights = next;
    loglik = nextLoglik;
    if (!Number.isFinite(loglik)) {
      weights = new Array(d).fill(0);
      converged = false;
      break;
    }
    if (moved < tolerance) {
      converged = true;
      iterations += 1;
      break;
    }
  }
  return { weights, iterations, converged, logLikelihood: loglik };
}

module.exports = {
  LAMBDA,
  MAX_ITERATIONS,
  TOLERANCE,
  fit,
  logLikelihood,
  predict,
  sigmoid,
  withIntercept,
};
