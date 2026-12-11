'use strict';

const { isMainThread, parentPort } = require('node:worker_threads');
const { DEFAULT_MAX_PENDING_REQUESTS, DEFAULT_MAX_PENDING_BYTES } = require('./brain-owner-work-queue');

const DEFAULT_REQUEST_TIMEOUT_MS = 60 * 1000;
const MAX_REQUEST_BYTES = DEFAULT_MAX_PENDING_BYTES;

let _nextRequestId = 1;
const _pending = new Map();
let _pendingBytes = 0;

function _durationMs(value, fallback, min = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.trunc(n)) : fallback;
}

function isAvailable() {
  const role = process.env.MEMDA_PROCESS_ROLE;
  return ((!isMainThread && !!parentPort && role === 'memda-runtime-worker')
    || (typeof process.send === 'function' && (role === 'memda-runtime-process' || role === 'memda-tool-process')));
}

function _send(message) {
  if (!isMainThread && parentPort) return parentPort.postMessage(message);
  if (typeof process.send === 'function') return process.send(message);
  throw new Error('Brain owner parent transport is unavailable');
}

function _deserializeError(error) {
  const err = new Error(error?.message || String(error || 'Brain owner parent request failed'));
  if (error?.code) err.code = error.code;
  if (error?.details && typeof error.details === 'object') err.details = error.details;
  if (error?.stack) err.stack = error.stack;
  if (error?.outcome) err.outcome = error.outcome;
  if (error?.retryAfterMs != null) err.retryAfterMs = error.retryAfterMs;
  return err;
}

function _requestError(code, message, details = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, details);
  return err;
}

function _wireBytes(op, payload) {
  try { return Buffer.byteLength(JSON.stringify({ op, payload }), 'utf8'); }
  catch { return Number.POSITIVE_INFINITY; }
}

function _settle(requestId, error, result) {
  const pending = _pending.get(requestId);
  if (!pending) return null;
  _pending.delete(requestId);
  _pendingBytes = Math.max(0, _pendingBytes - pending.wireBytes);
  if (pending.timer) clearTimeout(pending.timer);
  if (pending.signal && pending.abortListener) pending.signal.removeEventListener('abort', pending.abortListener);
  if (error) pending.reject(error instanceof Error ? error : _deserializeError(error));
  else pending.resolve(result);
  pending.signal = null;
  pending.abortListener = null;
  return pending;
}

function _combinedSignal(options, context) {
  const runtimeSignal = context?.signal || null;
  const callerSignal = options.signal || null;
  if (!runtimeSignal) return callerSignal;
  if (!callerSignal || callerSignal === runtimeSignal) return runtimeSignal;
  return typeof AbortSignal?.any === 'function'
    ? AbortSignal.any([callerSignal, runtimeSignal])
    : callerSignal;
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || msg.type !== 'brainOwnerResponse') return false;
  if (msg.error) _settle(msg.requestId, _deserializeError(msg.error));
  else _settle(msg.requestId, null, msg.result);
  return true;
}

function request(op, payload = {}, options = {}) {
  if (!op) return Promise.reject(new Error('Brain owner parent request requires op'));
  if (!isAvailable()) {
    const err = new Error('Brain owner parent bridge is only available inside a Memda runtime worker');
    err.code = 'MEMDA_PARENT_BRAIN_OWNER_UNAVAILABLE';
    return Promise.reject(err);
  }
  const context = require('./runtime-execution-context').current();
  const invokedAt = Date.now();
  const wireBytes = _wireBytes(op, payload);
  if (!Number.isFinite(wireBytes)) {
    return Promise.reject(_requestError('MEMDA_PARENT_BRAIN_OWNER_INVALID', 'Owner request payload must be JSON serializable'));
  }
  if (wireBytes > MAX_REQUEST_BYTES) {
    return Promise.reject(_requestError('MEMDA_PARENT_BRAIN_OWNER_REQUEST_TOO_LARGE', 'Owner request exceeds the IPC byte limit'));
  }
  if (_pending.size >= DEFAULT_MAX_PENDING_REQUESTS || _pendingBytes + wireBytes > DEFAULT_MAX_PENDING_BYTES) {
    return Promise.reject(_requestError('MEMDA_PARENT_BRAIN_OWNER_QUEUE_FULL', 'Owner request bridge is full', { retryAfterMs: 50 }));
  }
  const signal = _combinedSignal(options, context);
  if (signal?.aborted) return Promise.reject(_requestError('ABORT_ERR', `Brain owner parent request aborted: ${op}`, { outcome: 'cancelled_before_start' }));
  const requestedDeadlines = [options.deadlineAt, context?.deadlineAt]
    .filter((value) => value != null && Number.isFinite(Number(value)))
    .map(Number);
  options = {
    ...options,
    deadlineAt: requestedDeadlines.length ? Math.min(...requestedDeadlines) : undefined,
  };
  const timeoutMs = _durationMs(options.timeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
  const requestedDeadline = options.deadlineAt != null && Number.isFinite(Number(options.deadlineAt)) ? Number(options.deadlineAt) : null;
  const timeoutDeadline = timeoutMs > 0 ? invokedAt + timeoutMs : null;
  const deadlineAt = requestedDeadline == null ? timeoutDeadline
    : (timeoutDeadline == null ? requestedDeadline : Math.min(requestedDeadline, timeoutDeadline));
  if (deadlineAt != null && deadlineAt <= invokedAt) {
    return Promise.reject(_requestError(
      'MEMDA_PARENT_BRAIN_OWNER_DEADLINE_EXCEEDED',
      `Brain owner parent request deadline already elapsed: ${op}`,
      { outcome: 'cancelled_before_start' },
    ));
  }
  const requestId = _nextRequestId++;
  const remainingMs = deadlineAt == null ? 0 : Math.max(0, deadlineAt - Date.now());
  if (deadlineAt != null && remainingMs === 0) {
    return Promise.reject(_requestError(
      'MEMDA_PARENT_BRAIN_OWNER_DEADLINE_EXCEEDED',
      `Brain owner parent request deadline already elapsed: ${op}`,
      { outcome: 'cancelled_before_start' },
    ));
  }
  return new Promise((resolve, reject) => {
    let timer = null;
    const pending = { resolve, reject, timer: null, wireBytes, signal, abortListener: null, sent: false };
    const cancel = (kind) => {
      if (_pending.get(requestId) !== pending) return;
      const outcome = pending.sent ? 'commit_unknown' : 'cancelled_before_start';
      const code = kind === 'timeout' ? 'MEMDA_PARENT_BRAIN_OWNER_TIMEOUT' : 'ABORT_ERR';
      const error = _requestError(
        code,
        kind === 'timeout' ? `Brain owner parent request timed out: ${op}` : `Brain owner parent request aborted: ${op}`,
        { outcome, op },
      );
      _settle(requestId, error);
      if (pending.sent) {
        try { _send({ type: 'brainOwnerCancel', requestId }); } catch { /* expected: an exited child cannot receive cancellation; caller retains conservative commit_unknown */ }
      }
    };
    if (remainingMs > 0) {
      timer = setTimeout(() => cancel('timeout'), remainingMs);
      timer.unref?.();
    }
    pending.timer = timer;
    _pending.set(requestId, pending);
    _pendingBytes += wireBytes;
    if (signal) {
      pending.abortListener = () => cancel('abort');
      signal.addEventListener('abort', pending.abortListener, { once: true });
    }
    if (signal?.aborted) {
      cancel('abort');
      return;
    }
    try {
      pending.sent = true;
      _send({
        type: 'brainOwnerRequest',
        requestId,
        op,
        payload,
        options: {
          timeoutMs: remainingMs,
          deadlineAt,
          bestEffort: options.bestEffort === true,
          priority: options.priority,
        },
      });
    } catch (err) {
      pending.sent = false;
      _settle(requestId, err);
    }
  });
}

function insertMemoryBatch(memories, options) {
  return request('insertMemoryBatch', { memories: Array.isArray(memories) ? memories : [] }, options);
}

function insertMemoryIndexBatch(entries, options) {
  return request('insertMemoryIndexBatch', { entries: Array.isArray(entries) ? entries : [] }, options);
}

function setKv(key, value, options) {
  return request('setKv', { key, value }, options);
}

function setKvBatch(entries, options) {
  return request('setKvBatch', { entries: Array.isArray(entries) ? entries : [] }, options);
}

function upsertCheckpoint(loopName, data, options) {
  return request('upsertCheckpoint', { loopName, data: data || {} }, options);
}

// Unwraps { ok, result } the same way brain-owner-worker-client.js's
// unwrapBrainCallResult does — mirrored here rather than imported to avoid a
// require cycle between the parent-side and daemon-side owner clients.
function _unwrapBrainCallResult(response) {
  return response && Object.prototype.hasOwnProperty.call(response, 'result') ? response.result : response;
}

async function brainCall(method, args = [], options = {}) {
  const response = await request('brainCall', { method, args: Array.isArray(args) ? args : [args] }, options);
  return _unwrapBrainCallResult(response);
}

module.exports = {
  handleMessage,
  brainCall,
  insertMemoryBatch,
  insertMemoryIndexBatch,
  isAvailable,
  request,
  setKv,
  setKvBatch,
  upsertCheckpoint,
};
