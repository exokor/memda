'use strict';

const crypto = require('node:crypto');

function text(value, fallback, maxLength, controls = ' ') {
  try {
    return String(value == null ? fallback : value)
      .replace(/[\u0000-\u001f\u007f]/g, controls)
      .slice(0, maxLength);
  } catch {
    return String(fallback || '').slice(0, maxLength);
  }
}

function createErrorSinkRuntimeEvent(entry = {}, options = {}) {
  const eventId = text(
    options.eventId || `error-sink-${crypto.randomUUID()}`,
    `error-sink-${Date.now()}`,
    160,
    '',
  );
  const createdAtMs = Math.max(0, Math.floor(Number(options.createdAtMs) || Date.now()));
  return {
    eventId,
    idempotencyKey: eventId,
    ctmSessionId: text(entry.sessionId, 'ctm:error-sink', 160, '') || 'ctm:error-sink',
    adapter: 'unknown',
    type: 'error-sink',
    payload: {
      scope: text(entry.scope, 'unknown', 160),
      code: text(entry.code, '', 80),
      count: Math.max(1, Math.min(1_000_000, Math.floor(Number(entry.count) || 1))),
      source: text(options.source, 'server', 40, '') || 'server',
    },
    createdAtMs,
  };
}

function createErrorSinkRuntimeRollup(options = {}) {
  if (typeof options.flushBatch !== 'function') throw new TypeError('flushBatch is required');
  const flushBatch = options.flushBatch;
  const intervalMs = Math.max(1, Number(options.intervalMs) || 60_000);
  const batchSize = Math.max(1, Math.min(20, Number(options.batchSize) || 20));
  const maxPending = Math.max(batchSize, Math.min(10_000, Number(options.maxPending) || 200));
  const pending = [];
  let inFlight = null;
  let closed = false;
  let dropped = 0;
  let flushed = 0;
  let flushErrors = 0;

  function record(entry) {
    try {
      if (closed || entry?.first !== true) return false;
      if (pending.length >= maxPending) {
        dropped += 1;
        return false;
      }
      pending.push({
        scope: text(entry.scope, 'unknown', 160),
        code: text(entry.code, '', 80),
        count: Math.max(1, Math.min(1_000_000, Math.floor(Number(entry.count) || 1))),
        sessionId: text(entry.sessionId, '', 160, ''),
      });
      return true;
    } catch {
      return false;
    }
  }

  async function flush() {
    if (inFlight) return inFlight;
    if (pending.length === 0) return null;
    const batch = pending.splice(0, batchSize);
    inFlight = (async () => {
      try {
        await flushBatch(batch);
        flushed += batch.length;
        return batch.length;
      } catch {
        dropped += batch.length;
        flushErrors += 1;
        return 0;
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  const timer = setInterval(() => {
    void flush();
  }, intervalMs);
  timer.unref?.();

  function getStatus() {
    return {
      enabled: !closed,
      depth: pending.length,
      dropped,
      flushed,
      flushErrors,
      batchSize,
      intervalMs,
    };
  }

  async function close({ flush: shouldFlush = true } = {}) {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    if (!shouldFlush) {
      dropped += pending.splice(0).length;
      return;
    }
    if (inFlight) await inFlight;
    while (pending.length > 0) await flush();
  }

  return { record, flush, getStatus, close };
}

module.exports = {
  createErrorSinkRuntimeEvent,
  createErrorSinkRuntimeRollup,
};
