'use strict';
const { safeIdentifier } = require('./brain-owner-work-queue');
const runtimeExecutionContext = require('./runtime-execution-context');
const { ownerPriorityFor } = require('./brain-owner-op-priority');

function requestError(message, code, outcome = null) {
  const err = new Error(message);
  err.code = code;
  if (outcome) err.outcome = outcome;
  return err;
}

function combinedSignal(options, runtimeContext) {
  const runtimeSignal = runtimeContext?.signal;
  if (!options.signal) return runtimeSignal || null;
  if (!runtimeSignal || runtimeSignal === options.signal) return options.signal;
  return typeof AbortSignal?.any === 'function'
    ? AbortSignal.any([options.signal, runtimeSignal])
    : options.signal;
}

function requestOwnerWork(client, op, payload = {}, options = {}) {
  const runtimeContext = runtimeExecutionContext.current();
  const invokedAt = Date.now();
  let wireBytes;
  try { wireBytes = Buffer.byteLength(JSON.stringify({ op, payload }), 'utf8'); }
  catch {
    return Promise.reject(requestError('Brain owner worker request payload must be JSON serializable', 'MEMDA_BRAIN_OWNER_IPC_INVALID'));
  }
  if (wireBytes > client.maxIpcBytes) {
    return Promise.reject(requestError(`Brain owner worker request exceeds ${client.maxIpcBytes} IPC bytes`, 'MEMDA_BRAIN_OWNER_IPC_TOO_LARGE'));
  }
  if (client._pending.size >= client.maxPendingRequests || client._pendingBytes + wireBytes > client.maxPendingBytes) {
    const err = requestError('Brain owner worker queue is full', 'MEMDA_BRAIN_OWNER_QUEUE_FULL');
    err.retryAfterMs = 50;
    return Promise.reject(err);
  }
  const signal = combinedSignal(options, runtimeContext);
  if (signal?.aborted) {
    return Promise.reject(requestError(`Brain owner worker request cancelled before start: ${op}`, 'MEMDA_BRAIN_OWNER_CANCELLED', 'cancelled_before_start'));
  }
  const requestId = client._nextRequestId++;
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Math.max(0, Math.trunc(Number(options.timeoutMs))) : client.requestTimeoutMs;
  const enqueuedAt = invokedAt;
  const deadlines = [options.deadlineAt, runtimeContext?.deadlineAt]
    .filter((value) => value != null && Number.isFinite(Number(value)))
    .map(Number);
  const requestedDeadline = deadlines.length ? Math.min(...deadlines) : null;
  const timeoutDeadline = timeoutMs > 0 ? enqueuedAt + timeoutMs : null;
  const deadlineAt = requestedDeadline == null ? timeoutDeadline
    : (timeoutDeadline == null ? requestedDeadline : Math.min(requestedDeadline, timeoutDeadline));
  if (deadlineAt != null && deadlineAt <= enqueuedAt) {
    return Promise.reject(requestError(`Brain owner worker request deadline already elapsed: ${op}`, 'MEMDA_BRAIN_OWNER_DEADLINE_EXCEEDED', 'cancelled_before_start'));
  }
  const timerMs = deadlineAt == null ? timeoutMs : Math.max(0, deadlineAt - Date.now());
  if (deadlineAt != null && timerMs === 0) {
    return Promise.reject(requestError(`Brain owner worker request deadline already elapsed: ${op}`, 'MEMDA_BRAIN_OWNER_DEADLINE_EXCEEDED', 'cancelled_before_start'));
  }
  const method = op === 'brainCall' ? safeIdentifier(payload?.method) : '';
  // An explicit caller priority wins; otherwise the method's class comes from one table.
  const priority = ['control', 'interactive', 'normal', 'background', 'bulk'].includes(options.priority)
    ? options.priority
    : ownerPriorityFor(op, method);
  return new Promise((resolve, reject) => {
    const pending = {
      op, method, resolve, reject, timer: null, wireBytes, payload, signal,
      abortListener: null, sent: false, ownerGeneration: null,
    };
    // The startup continuation closes over this scope; keep the payload only on
    // the bounded pending record so settlement can release it immediately.
    payload = null;
    const cancel = (kind) => {
      const active = client._pending.get(requestId);
      if (active !== pending) return;
      const outcome = pending.sent ? 'commit_unknown' : 'cancelled_before_start';
      // Name the op holding the owner (never this same request) so a timeout is attributable.
      let holder = kind === 'timeout' ? client.getActiveHolder?.() || null : null;
      if (holder && client._status?.activeRequestId === requestId) holder = null;
      const ageMs = holder ? Math.max(0, Date.now() - holder.startedAt) : null;
      const err = requestError(
        kind === 'timeout'
          ? `Brain owner worker request timed out: ${method || op}${holder ? ` (owner busy with ${holder.method} for ${ageMs}ms)` : ''}`
          : `Brain owner worker request cancelled: ${method || op}`,
        kind === 'timeout' ? 'MEMDA_BRAIN_OWNER_TIMEOUT' : 'MEMDA_BRAIN_OWNER_CANCELLED',
        outcome,
      );
      err.requestId = requestId;
      if (kind === 'timeout') {
        err.ownerHolder = holder ? { method: holder.method, startedAt: holder.startedAt, ageMs } : null;
        client._recordTimeout(method || op, holder);
      }
      const sentGeneration = pending.ownerGeneration;
      const wasSent = pending.sent;
      client._finishRequest(requestId, err);
      if (wasSent) {
        try { client._worker?.postMessage({ type: 'cancel', requestId, ownerGeneration: sentGeneration }); } catch { /* expected: a disconnected owner cannot receive cancellation; caller retains conservative commit_unknown */ }
      }
    };
    if (timerMs > 0) {
      pending.timer = setTimeout(() => cancel('timeout'), timerMs);
      pending.timer.unref?.();
    }
    if (signal) {
      pending.abortListener = () => cancel('abort');
      signal.addEventListener('abort', pending.abortListener, { once: true });
    }
    client._pending.set(requestId, pending);
    client._pendingBytes += wireBytes;
    client._status.pendingClientRequests = client._pending.size;
    client._status.pendingClientBytes = client._pendingBytes;
    if (signal?.aborted) {
      cancel('abort');
      return;
    }
    let startup;
    try {
      startup = client.start();
    } catch (err) {
      client._finishRequest(requestId, err);
      return;
    }
    Promise.resolve(startup).then(() => {
      if (client._pending.get(requestId) !== pending) return;
      if (client._closed || !client._worker) {
        client._finishRequest(requestId, requestError('Brain owner worker client is closed', 'MEMDA_BRAIN_OWNER_WORKER_CLOSED'));
        return;
      }
      if (signal?.aborted) return cancel('abort');
      if (deadlineAt != null && deadlineAt <= Date.now()) return cancel('timeout');
      pending.sent = true;
      pending.ownerGeneration = client._ownerGeneration;
      try {
        client._worker.postMessage({ type: 'request', requestId, op, payload: pending.payload, wireBytes, enqueuedAt, deadlineAt, priority, ownerGeneration: pending.ownerGeneration, method });
        pending.payload = null;
      } catch (err) {
        client._finishRequest(requestId, err);
      }
    }).catch((err) => client._finishRequest(requestId, err));
  });
}

module.exports = { requestOwnerWork };
