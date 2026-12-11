'use strict';
const S = require('../state');
const DEFAULT_POOL_SIZE = 2;



function _durationMs(value, fallback, min = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.trunc(n)) : fallback;
}

function _poolSize(value, fallback = DEFAULT_POOL_SIZE) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(16, Math.max(1, Math.trunc(n)));
}

function _serializeError(error) {
  if (!error) return null;
  const out = {
    message: error.message || String(error),
    code: error.code,
    details: error.details && typeof error.details === 'object' ? error.details : undefined,
    stack: error.stack ? String(error.stack) : undefined,
  };
  for (const key of [
    'status',
    'statusCode',
    'timeoutMs',
    'op',
    'jobName',
    'workerSlot',
    'pendingClientRequests',
    'askReason',
    'command_head',
    'approval_options',
    'needs_attention', 'outcome', 'retryAfterMs',
  ]) {
    if (error[key] !== undefined) out[key] = error[key];
  }
  return out;
}

function _deserializeError(error, fallback = 'Worker request failed', options = {}) {
  if (!error) return new Error(fallback);
  const err = new Error(error.message || String(error || fallback));
  if (error.code) err.code = error.code;
  if (error.details && typeof error.details === 'object') err.details = error.details;
  if (error.stack) err.stack = error.stack;
  if (options.fromWorkerResponse) err.fromWorkerResponse = true;
  for (const key of [
    'status',
    'statusCode',
    'timeoutMs',
    'op',
    'jobName',
    'workerSlot',
    'pendingClientRequests',
    'askReason',
    'command_head',
    'approval_options',
    'needs_attention', 'outcome', 'retryAfterMs',
  ]) {
    if (error[key] !== undefined) err[key] = error[key];
  }
  return err;
}

function _requestLabel(op, payload = {}) {
  const jobName = payload && (payload.jobName || payload.job_name);
  if (jobName) return `${op} job=${String(jobName).slice(0, 80)}`;
  return String(op || '');
}

function _serializedBytes(value) {
  try { return Buffer.byteLength(JSON.stringify(value), 'utf8'); }
  catch { return Number.POSITIVE_INFINITY; }
}

function _limitError(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, details);
  return error;
}
exports._durationMs = _durationMs;
exports._poolSize = _poolSize;
exports._serializeError = _serializeError;
exports._deserializeError = _deserializeError;
exports._requestLabel = _requestLabel;
exports._serializedBytes = _serializedBytes;
exports._limitError = _limitError;
