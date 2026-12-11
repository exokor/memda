'use strict';

// Client-leg error constructors for the read/parse worker pool (lib/read-pool-client.js).
//
// Hand-split VERBATIM out of lib/read-pool-client.js when that file reached the 1500-line cap
// (tools/file-size-lint.js): the pool's own claim about WHY a request did not run. Each constructor
// mints one shape a caller (or a test) can branch on by `code`, and nothing else — no pool state,
// no timers, no I/O. Every identifier keeps its name, so every call site in the client and in
// lib/read-pool-worker-handle.js is byte-identical to before the move.

const { hydrateCleanupError } = require('./worker-error-metadata');

function _waitBudgetError(op, { waitedMs, budgetMs, expectedMs }) {
  const error = new Error(`read-pool interactive wait budget exceeded: ${op}`);
  error.code = 'CTM_READ_POOL_WAIT_BUDGET_EXCEEDED';
  error.requestClass = 'interactive';
  error.op = op;
  error.waitedMs = waitedMs;
  error.budgetMs = budgetMs;
  error.expectedMs = expectedMs;
  return error;
}

// One timeout code for every client-leg expiry (pool-side and worker-side expiry already carry it): retry, not blame.
function _expiredError(op) {
  const error = new Error(`read-pool request timed out: ${op}`);
  error.code = 'CTM_READ_POOL_REQUEST_EXPIRED';
  return error;
}

function _slotTimeoutError(requestClass, op, message, waitedMs) {
  const error = new Error(message);
  error.code = 'CTM_READ_POOL_SLOT_TIMEOUT';
  error.requestClass = requestClass;
  error.op = op;
  error.waitedMs = waitedMs;
  return error;
}

function _queueFullError(requestClass, op, reason = 'queue is full') {
  const error = new Error(`read-pool ${requestClass} ${reason}: ${op}`);
  error.code = 'QUEUE_FULL';
  error.requestClass = requestClass;
  return error;
}

function _abortError(signal, message = 'read-pool request aborted') {
  const reason = signal?.reason;
  const error = new Error(reason instanceof Error ? reason.message : String(reason || message));
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  if (reason instanceof Error) error.cause = reason;
  return error;
}

function _durationMs(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : fallback;
}

function _normalizeWorkerError(error, op) {
  const code = String(error?.code || '');
  const message = code === 'CTM_READ_POOL_REQUEST_EXPIRED'
    ? `read-pool request timed out: ${op}`
    : String(error?.message || error || 'read-pool request failed');
  const normalized = error instanceof Error && code !== 'CTM_READ_POOL_REQUEST_EXPIRED'
    ? error
    : new Error(message);
  if (code) normalized.code = code;
  const cleanupError = hydrateCleanupError(error?.cleanupError);
  if (cleanupError) normalized.cleanupError = cleanupError;
  return normalized;
}

module.exports = {
  _waitBudgetError,
  _expiredError,
  _slotTimeoutError,
  _queueFullError,
  _abortError,
  _durationMs,
  _normalizeWorkerError,
};
