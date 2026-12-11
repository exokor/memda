'use strict';
const S = require('../state');
const { getMemoryProfile } = require('@memda/shared/memory-profile');
const DEFAULT_POOL_SIZE = 2;
const MAX_POOL_SIZE = 8;
const MODEL_ADMIN_METRIC_SEGMENTS = 4;



function _durationMs(value, fallback, min = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.trunc(n)) : fallback;
}

function _poolSize(value) {
  // An EXPLICIT value -- a caller's options.size, or the
  // MEMDA_BRAIN_READ_POOL_SIZE the constructor passes straight through -- keeps
  // today's min-2 floor; the setting's own parser may not express 1.
  if (value !== undefined && value !== null) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 2) return DEFAULT_POOL_SIZE;
    return Math.min(MAX_POOL_SIZE, Math.trunc(n));
  }
  // Nothing explicit: the memory profile decides. The small profile
  // legitimately runs ONE brain-read worker, so 1 is allowed here; the standard
  // profile's value (2) keeps today's default.
  const profileSize = Number(getMemoryProfile().sizes.memdaBrainReadPoolSize);
  if (!Number.isFinite(profileSize) || profileSize < 1) return DEFAULT_POOL_SIZE;
  return Math.min(MAX_POOL_SIZE, Math.trunc(profileSize));
}

function _serializedBytes(value) {
  try { return Buffer.byteLength(JSON.stringify(value), 'utf8'); }
  catch { return Number.POSITIVE_INFINITY; }
}

function _queryError(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, details);
  return error;
}

function _terminateChild(child) {
  if (!child || child.exitCode != null || child.signalCode) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => resolve();
    child.once('exit', done);
    try {
      if (!child.kill('SIGKILL')) {
        child.off('exit', done);
        resolve();
      }
    } catch {
      child.off('exit', done);
      resolve();
    }
  });
}
function _apiReadMetricOp(payload) {
  const operation = String(payload?.operation || 'apiRead');
  if (operation !== 'modelAdminRequest') return operation;
  const segments = String(payload?.payload?.path || '').split('?')[0].split('/').filter(Boolean);
  if (!segments.length) return operation;
  const kept = segments.slice(0, MODEL_ADMIN_METRIC_SEGMENTS).join('/');
  return `${operation} /${kept}${segments.length > MODEL_ADMIN_METRIC_SEGMENTS ? '/*' : ''}`.slice(0, 120);
}

function createBrainReadPoolClient(options = {}) {
  return new S.BrainReadPoolClient(options);
}
function setSharedBrainReadPoolClient(client) { S._sharedClient = client || null; }
function getSharedBrainReadPoolClient() { return S._sharedClient; }
exports._durationMs = _durationMs;
exports._poolSize = _poolSize;
exports._serializedBytes = _serializedBytes;
exports._queryError = _queryError;
exports._terminateChild = _terminateChild;
exports._apiReadMetricOp = _apiReadMetricOp;
exports.createBrainReadPoolClient = createBrainReadPoolClient;
exports.setSharedBrainReadPoolClient = setSharedBrainReadPoolClient;
exports.getSharedBrainReadPoolClient = getSharedBrainReadPoolClient;
