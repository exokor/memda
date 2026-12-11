'use strict';

const MAX_TIMER_DELAY_MS = 0x7fffffff - 1;
const MAX_SESSION_IDS = 512;
const MAX_ID_LENGTH = 128;
const MAX_PENDING_MESSAGES = 256;
const MAX_PENDING_BYTES = 64 * 1024;
const DEFAULT_CHECK_INTERVAL_MS = 30_000;
const CLOSE_REASONS = new Set([
  'owner_session_invalid',
  'owner_session_revoked',
  'owner_auth_unavailable',
]);

function validId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_ID_LENGTH
    && value.trim() === value;
}

function validGeneration(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validOwnerContext(auth) {
  return Boolean(auth)
    && typeof auth === 'object'
    && auth.authenticated === true
    && auth.isLoopback === false
    && auth.source === 'microsoft-owner-session'
    && auth.principal?.kind === 'owner'
    && validId(auth.ownerSessionId)
    && validGeneration(auth.ownerGeneration)
    && Number.isSafeInteger(auth.ownerExpiresAt)
    && auth.ownerExpiresAt > 0
    && Number.isSafeInteger(auth.ownerIdleExpiresAt)
    && auth.ownerIdleExpiresAt > 0
    && auth.ownerIdleExpiresAt <= auth.ownerExpiresAt;
}

function payloadByteLength(payload) {
  if (typeof payload === 'string') return Buffer.byteLength(payload, 'utf8');
  if (Buffer.isBuffer(payload)) return payload.byteLength;
  if (payload instanceof ArrayBuffer) return payload.byteLength;
  if (ArrayBuffer.isView(payload)) return payload.byteLength;
  if (typeof globalThis.Blob === 'function' && payload instanceof globalThis.Blob) return payload.size;
  return null;
}

function safeCloseReason(reason) {
  return CLOSE_REASONS.has(reason) ? reason : 'owner_session_revoked';
}

function callbackError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function createOwnerSessionSockets({
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  checkIntervalMs = DEFAULT_CHECK_INTERVAL_MS,
} = {}) {
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  if (typeof setTimer !== 'function') throw new TypeError('setTimer must be a function');
  if (typeof clearTimer !== 'function') throw new TypeError('clearTimer must be a function');

  const interval = Number.isFinite(checkIntervalMs) && checkIntervalMs > 0
    ? Math.max(1, Math.floor(checkIntervalMs))
    : DEFAULT_CHECK_INTERVAL_MS;
  const records = new WeakMap();
  const owned = new Set();
  const bySession = new Map();
  let disposed = false;

  function readNow() {
    try {
      const current = now();
      return Number.isFinite(current) ? current : null;
    } catch {
      return null;
    }
  }

  function removeFromIndex(record) {
    owned.delete(record);
    if (!record.sessionId) return;
    const sockets = bySession.get(record.sessionId);
    if (!sockets) return;
    sockets.delete(record);
    if (sockets.size === 0) bySession.delete(record.sessionId);
  }

  function clearRecordTimer(record) {
    if (record.timer === null) return;
    try {
      clearTimer(record.timer);
    } catch {
      // expected: a timer cleanup error must not restore socket authority.
    }
    record.timer = null;
  }

  function removeCloseListener(record) {
    if (!record.closeListener || !record.ws) return;
    const remove = typeof record.ws.off === 'function'
      ? record.ws.off
      : record.ws.removeListener;
    if (typeof remove === 'function') {
      try {
        remove.call(record.ws, 'close', record.closeListener);
      } catch {
        // expected: cleanup remains fail-closed if the socket implementation throws.
      }
    }
    record.closeListener = null;
  }

  function notifyCallbacks(record, args, reason) {
    if (record.notifyingDiscard) return;
    record.notifyingDiscard = true;
    const error = callbackError(safeCloseReason(reason));
    try {
      for (const callback of args.slice(1).filter((argument) => typeof argument === 'function')) {
        try {
          callback(error);
        } catch {
          // expected: user callbacks cannot interrupt authority cleanup or queue draining.
        }
      }
    } finally {
      record.notifyingDiscard = false;
    }
  }

  function discardPending(record, reason) {
    const pending = record.pendingMessages.splice(0);
    record.pendingBytes = 0;
    for (const message of pending) notifyCallbacks(record, message.args, reason);
  }

  function controllerClose(record, reason, closeSocket = true) {
    if (!record || record.closing) return false;
    record.closing = true;
    record.authorized = false;
    record.checking = false;
    record.closeReason = safeCloseReason(reason);
    clearRecordTimer(record);
    discardPending(record, record.closeReason);
    removeFromIndex(record);
    removeCloseListener(record);

    if (closeSocket && record.ws && typeof record.ws.close === 'function'
      && record.ws.readyState !== 3) {
      try {
        record.ws.close(1008, record.closeReason);
      } catch {
        // expected: the permanent send wrapper denies output even if close itself fails.
      }
    }
    return true;
  }

  function expired(record, current) {
    return current === null
      || current >= record.absoluteExpiresAt
      || current >= record.idleExpiresAt;
  }

  function scheduleCheck(record) {
    clearRecordTimer(record);
    if (disposed || record.closing || !record.authorized) return;

    const current = readNow();
    if (expired(record, current)) {
      controllerClose(record, current === null ? 'owner_auth_unavailable' : 'owner_session_invalid');
      return;
    }

    const nextDeadline = Math.min(record.absoluteExpiresAt, record.idleExpiresAt);
    const delay = Math.min(
      Math.max(1, nextDeadline - current),
      interval,
      MAX_TIMER_DELAY_MS,
    );
    try {
      record.timer = setTimer(() => {
        record.timer = null;
        return revalidate(record.ws);
      }, delay);
    } catch {
      controllerClose(record, 'owner_auth_unavailable');
    }
  }

  function scheduleDeadlineGuard(record) {
    clearRecordTimer(record);
    if (disposed || record.closing) return;

    const current = readNow();
    if (expired(record, current)) {
      controllerClose(record, current === null ? 'owner_auth_unavailable' : 'owner_session_invalid');
      return;
    }

    const nextDeadline = Math.min(record.absoluteExpiresAt, record.idleExpiresAt);
    const delay = Math.min(Math.max(1, nextDeadline - current), MAX_TIMER_DELAY_MS);
    try {
      record.timer = setTimer(() => {
        record.timer = null;
        const timerNow = readNow();
        if (expired(record, timerNow)) {
          controllerClose(record, timerNow === null ? 'owner_auth_unavailable' : 'owner_session_invalid');
          return false;
        }
        if (record.validationPromise) {
          scheduleDeadlineGuard(record);
          return undefined;
        }
        return revalidate(record.ws);
      }, delay);
    } catch {
      controllerClose(record, 'owner_auth_unavailable');
    }
  }

  function sendDisposition(record, fromFlush = false) {
    if (disposed || record.closing) return record.closeReason || 'owner_session_revoked';
    if (record.ws?.readyState !== undefined && record.ws.readyState !== 1) {
      controllerClose(record, 'owner_session_revoked', false);
      return record.closeReason;
    }
    const current = readNow();
    if (expired(record, current)) {
      controllerClose(record, current === null ? 'owner_auth_unavailable' : 'owner_session_invalid');
      return record.closeReason;
    }
    if ((record.checking || record.flushing) && !fromFlush) return 'buffer';
    if (!record.authorized) {
      controllerClose(record, 'owner_auth_unavailable');
      return record.closeReason;
    }
    return null;
  }

  function queueSend(record, receiver, args) {
    let byteLength;
    try {
      byteLength = payloadByteLength(args[0]);
    } catch {
      byteLength = null;
    }
    if (byteLength === null
      || record.pendingMessages.length >= MAX_PENDING_MESSAGES
      || record.pendingBytes + byteLength > MAX_PENDING_BYTES) {
      controllerClose(record, 'owner_session_invalid');
      notifyCallbacks(record, args, 'owner_session_invalid');
      return;
    }
    record.pendingMessages.push({ receiver, args, byteLength });
    record.pendingBytes += byteLength;
  }

  function flushPending(record) {
    if (record.closing || !record.authorized) return;
    record.flushing = true;
    try {
      while (record.pendingMessages.length > 0 && !record.closing) {
        const disposition = sendDisposition(record, true);
        if (disposition !== null) {
          if (disposition !== 'buffer' && !record.closing) controllerClose(record, disposition);
          return;
        }
        const message = record.pendingMessages.shift();
        record.pendingBytes -= message.byteLength;
        try {
          record.originalSend.apply(message.receiver, message.args);
        } catch {
          notifyCallbacks(record, message.args, 'owner_session_invalid');
          controllerClose(record, 'owner_session_invalid');
          return;
        }
      }
    } finally {
      record.flushing = false;
    }
  }

  function invokeGuardedSend(record, receiver, args) {
    if (record.notifyingDiscard) return undefined;
    const disposition = sendDisposition(record);
    if (disposition === 'buffer') {
      queueSend(record, receiver, args);
      return undefined;
    }
    if (disposition !== null) {
      notifyCallbacks(record, args, disposition);
      return undefined;
    }
    return record.originalSend.apply(receiver, args);
  }

  function revalidate(ws) {
    const record = ws && records.get(ws);
    if (!record || disposed || record.closing) return Promise.resolve(false);
    const current = readNow();
    if (expired(record, current)) {
      controllerClose(record, current === null ? 'owner_auth_unavailable' : 'owner_session_invalid');
      return Promise.resolve(false);
    }
    if (record.validationPromise) {
      scheduleDeadlineGuard(record);
      return record.validationPromise;
    }
    if (typeof record.revalidate !== 'function') {
      controllerClose(record, 'owner_auth_unavailable');
      return Promise.resolve(false);
    }

    record.checking = true;
    const validationPromise = (async () => {
      let fresh;
      try {
        fresh = await record.revalidate();
      } catch {
        if (!record.closing) controllerClose(record, 'owner_auth_unavailable');
        return false;
      }

      // Logout or socket close may have happened while the private authority
      // check was pending. A late response can never reopen this record.
      if (disposed || record.closing) return false;

      const afterValidation = readNow();
      if (expired(record, afterValidation)) {
        controllerClose(record, afterValidation === null ? 'owner_auth_unavailable' : 'owner_session_invalid');
        return false;
      }
      if (!validOwnerContext(fresh)
        || fresh.ownerSessionId !== record.sessionId
        || fresh.ownerGeneration !== record.generation) {
        controllerClose(record, 'owner_session_invalid');
        return false;
      }
      if (fresh.ownerExpiresAt <= afterValidation || fresh.ownerIdleExpiresAt <= afterValidation) {
        controllerClose(record, 'owner_session_invalid');
        return false;
      }

      // Absolute lifetime is a monotonic cap fixed by the original trusted
      // context. Only backend-trusted idle deadlines may move forward.
      record.absoluteExpiresAt = Math.min(record.absoluteExpiresAt, fresh.ownerExpiresAt);
      record.idleExpiresAt = Math.min(fresh.ownerIdleExpiresAt, record.absoluteExpiresAt);
      if (expired(record, afterValidation)) {
        controllerClose(record, 'owner_session_invalid');
        return false;
      }

      record.authorized = true;
      record.checking = false;
      flushPending(record);
      scheduleCheck(record);
      return !record.closing;
    })().finally(() => {
      record.checking = false;
      record.validationPromise = null;
    });
    record.validationPromise = validationPromise;
    scheduleDeadlineGuard(record);
    return validationPromise;
  }

  function attach(ws, auth, { revalidate: privateRevalidate } = {}) {
    // Callers attach only already-verified owner contexts. Other socket classes
    // are left exactly as supplied, including their send method and listeners.
    if (auth?.principal?.kind !== 'owner') return Promise.resolve(false);
    if (!ws || (typeof ws !== 'object' && typeof ws !== 'function')) return Promise.resolve(false);
    if (disposed) return Promise.resolve(false);

    const existing = records.get(ws);
    if (existing) {
      if (existing.sessionId !== auth.ownerSessionId
        || existing.generation !== auth.ownerGeneration) {
        controllerClose(existing, 'owner_session_invalid');
        return Promise.resolve(false);
      }
      if (existing.closing || disposed) return Promise.resolve(false);
      if (existing.attachPromise) return existing.attachPromise;
      return Promise.resolve(!existing.closing && existing.authorized);
    }

    const record = {
      ws,
      sessionId: validId(auth.ownerSessionId) ? auth.ownerSessionId : null,
      generation: auth.ownerGeneration,
      absoluteExpiresAt: Number.isSafeInteger(auth.ownerExpiresAt) ? auth.ownerExpiresAt : 0,
      idleExpiresAt: Number.isSafeInteger(auth.ownerIdleExpiresAt) ? auth.ownerIdleExpiresAt : 0,
      revalidate: privateRevalidate,
      originalSend: null,
      closeListener: null,
      timer: null,
      validationPromise: null,
      attachPromise: null,
      pendingMessages: [],
      pendingBytes: 0,
      flushing: false,
      notifyingDiscard: false,
      authorized: false,
      checking: false,
      closing: false,
      closeReason: null,
    };
    records.set(ws, record);

    if (typeof ws.send !== 'function') {
      controllerClose(record, 'owner_session_invalid');
      return Promise.resolve(false);
    }

    record.originalSend = ws.send;
    const guardedSend = function guardedOwnerSend(...args) {
      return invokeGuardedSend(record, this, args);
    };
    try {
      ws.send = guardedSend;
    } catch {
      controllerClose(record, 'owner_session_invalid');
      return Promise.resolve(false);
    }
    if (ws.send !== guardedSend) {
      controllerClose(record, 'owner_session_invalid');
      return Promise.resolve(false);
    }

    record.closeListener = () => controllerClose(record, 'owner_session_revoked', false);
    if (typeof ws.on === 'function') {
      try {
        ws.on('close', record.closeListener);
      } catch {
        controllerClose(record, 'owner_session_invalid');
        return Promise.resolve(false);
      }
    }

    owned.add(record);
    if (record.sessionId) {
      let sockets = bySession.get(record.sessionId);
      if (!sockets) {
        sockets = new Set();
        bySession.set(record.sessionId, sockets);
      }
      sockets.add(record);
    }

    const current = readNow();
    if (!validOwnerContext(auth) || current === null
      || auth.ownerExpiresAt <= current || auth.ownerIdleExpiresAt <= current) {
      controllerClose(record, current === null ? 'owner_auth_unavailable' : 'owner_session_invalid');
      record.attachPromise = Promise.resolve(false);
      return record.attachPromise;
    }

    record.idleExpiresAt = Math.min(record.idleExpiresAt, record.absoluteExpiresAt);
    record.attachPromise = revalidate(ws);
    return record.attachPromise;
  }

  function closeSessions(sessionIds, reason = 'owner_session_revoked') {
    if (!Array.isArray(sessionIds) || sessionIds.length > MAX_SESSION_IDS) return 0;
    const closeReason = safeCloseReason(reason);
    let closed = 0;
    for (const sessionId of new Set(sessionIds)) {
      if (!validId(sessionId)) continue;
      const sockets = bySession.get(sessionId);
      if (!sockets) continue;
      for (const record of Array.from(sockets)) {
        if (controllerClose(record, closeReason)) closed += 1;
      }
    }
    return closed;
  }

  function closeAll(reason = 'owner_session_revoked') {
    const closeReason = safeCloseReason(reason);
    let closed = 0;
    for (const record of Array.from(owned)) {
      if (controllerClose(record, closeReason)) closed += 1;
    }
    return closed;
  }

  function detach(ws) {
    const record = ws && records.get(ws);
    if (!record) return false;
    return controllerClose(record, 'owner_session_revoked', false);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const record of Array.from(owned)) {
      controllerClose(record, 'owner_session_revoked', false);
    }
    bySession.clear();
    owned.clear();
  }

  return { attach, revalidate, closeSessions, closeAll, detach, dispose };
}

module.exports = { createOwnerSessionSockets };
