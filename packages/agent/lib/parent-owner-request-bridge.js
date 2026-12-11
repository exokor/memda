'use strict';

const {
  DEFAULT_MAX_PENDING_REQUESTS,
  DEFAULT_MAX_PENDING_BYTES,
} = require('./brain-owner-work-queue');

function ownerRequestBytes(op, payload) {
  try { return Buffer.byteLength(JSON.stringify({ op, payload }), 'utf8'); }
  catch { return Number.POSITIVE_INFINITY; }
}

function bridgeError(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, details);
  return error;
}

function serializeError(error) {
  return {
    code: error?.code,
    message: error?.message || String(error || 'Owner request failed'),
    stack: error?.stack ? String(error.stack) : undefined,
    retryAfterMs: error?.retryAfterMs,
    outcome: error?.outcome,
  };
}

function keyOf(requestId) {
  if (Number.isSafeInteger(requestId) && requestId > 0) return String(requestId);
  if (typeof requestId === 'string' && requestId.length > 0 && requestId.length <= 160) return requestId;
  return null;
}

class ParentOwnerRequestBridge {
  constructor(options = {}) {
    this.maxRequests = options.maxRequests || DEFAULT_MAX_PENDING_REQUESTS;
    this.maxBytes = options.maxBytes || DEFAULT_MAX_PENDING_BYTES;
    this.sources = new WeakMap();
  }

  begin(source, requestId, op, payload) {
    const key = keyOf(requestId);
    if (!key) return { error: bridgeError('MEMDA_PARENT_BRAIN_OWNER_INVALID', 'Owner request id is invalid') };
    const wireBytes = ownerRequestBytes(op, payload);
    if (!Number.isFinite(wireBytes)) {
      return { error: bridgeError('MEMDA_PARENT_BRAIN_OWNER_INVALID', 'Owner request payload must be JSON serializable') };
    }
    if (wireBytes > this.maxBytes) {
      return { error: bridgeError('MEMDA_PARENT_BRAIN_OWNER_REQUEST_TOO_LARGE', 'Owner request exceeds the IPC byte limit') };
    }
    let state = this.sources.get(source);
    if (!state) {
      state = { requests: new Map(), bytes: 0 };
      this.sources.set(source, state);
    }
    if (state.requests.has(key)) {
      return { error: bridgeError('MEMDA_PARENT_BRAIN_OWNER_DUPLICATE', 'Owner request id is already active') };
    }
    if (state.requests.size >= this.maxRequests || state.bytes + wireBytes > this.maxBytes) {
      return { error: bridgeError('MEMDA_PARENT_BRAIN_OWNER_QUEUE_FULL', 'Owner request bridge is full', { retryAfterMs: 50 }) };
    }
    const record = { key, wireBytes, controller: new AbortController() };
    state.requests.set(key, record);
    state.bytes += wireBytes;
    return { record, signal: record.controller.signal };
  }

  async invoke(source, message, callback, serialize = serializeError) {
    const admission = this.begin(source, message.requestId, message.op, message.payload || {});
    if (admission.error) return { error: serialize(admission.error) };
    try { return { result: await callback(admission.signal) }; }
    catch (error) { return { error: serialize(error) }; }
    finally { this.finish(source, message.requestId, admission.record); }
  }

  cancel(source, requestId) {
    const record = this.sources.get(source)?.requests.get(keyOf(requestId));
    if (!record) return false;
    record.controller.abort();
    return true;
  }

  finish(source, requestId, expectedRecord = null) {
    const state = this.sources.get(source);
    const key = keyOf(requestId);
    const record = state?.requests.get(key);
    if (!record || (expectedRecord && record !== expectedRecord)) return false;
    state.requests.delete(key);
    state.bytes = Math.max(0, state.bytes - record.wireBytes);
    if (state.requests.size === 0) this.sources.delete(source);
    return true;
  }

  cancelSource(source) {
    const state = this.sources.get(source);
    if (!state) return 0;
    for (const record of state.requests.values()) record.controller.abort();
    this.sources.delete(source);
    return state.requests.size;
  }
}

module.exports = { ParentOwnerRequestBridge };
