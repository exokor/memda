'use strict';

const { normalizeRuntimeEvent } = require('./runtime-contract');

function percentile(values, fraction) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] || 0;
}

function createRuntimeEventBuffer(options = {}) {
  if (typeof options.flushBatch !== 'function') throw new TypeError('flushBatch is required');
  const flushBatch = options.flushBatch;
  const flushMs = Math.max(1, Number(options.flushMs ?? process.env.CTM_RUNTIME_EVENT_FLUSH_MS) || 250);
  const flushThreshold = Math.max(1, Number(options.flushThreshold) || 100);
  const batchSize = Math.max(1, Number(options.batchSize) || 100);
  const maxPerStream = Math.max(1, Number(options.maxPerStream ?? process.env.CTM_RUNTIME_EVENT_BUFFER_MAX) || 2000);
  const retryBaseMs = Math.max(1, Number(options.retryBaseMs) || 1000);
  const retryMaxMs = Math.max(retryBaseMs, Number(options.retryMaxMs) || 8000);
  const familyFor = typeof options.familyFor === 'function'
    ? options.familyFor
    : (item) => item.ctmSessionId;
  const streams = new Map();
  const flushDurations = [];
  let dropped = 0;
  let retries = 0;
  let issuedBatches = 0;
  let closing = false;
  let closed = false;

  function streamFor(family) {
    let stream = streams.get(family);
    if (!stream) {
      stream = { queue: [], flushing: false, inFlight: null, retryMs: retryBaseMs, retryTimer: null };
      streams.set(family, stream);
    }
    return stream;
  }

  function overflowError() {
    const error = new Error('Runtime event buffer overflowed; oldest event dropped');
    error.code = 'CTM_RUNTIME_EVENT_BUFFER_OVERFLOW';
    return error;
  }

  async function flushStream(family) {
    const stream = streams.get(family);
    if (!stream || stream.queue.length === 0 || closed || stream.retryTimer) return;
    if (stream.flushing) return stream.inFlight;
    stream.flushing = true;
    stream.inFlight = (async () => {
      const batch = stream.queue.slice(0, batchSize);
      const startedAt = Date.now();
      issuedBatches += 1;
      try {
        const results = await flushBatch(batch.map((entry) => entry.event), family);
        const resolved = Array.isArray(results) ? results : [];
        stream.queue.splice(0, batch.length);
        batch.forEach((entry, index) => entry.resolve(resolved[index] ?? entry.event));
        stream.retryMs = retryBaseMs;
        flushDurations.push(Date.now() - startedAt);
        if (flushDurations.length > 512) flushDurations.shift();
      } catch (error) {
        retries += 1;
        const delay = stream.retryMs;
        stream.retryMs = Math.min(retryMaxMs, stream.retryMs * 2);
        if (!closed) {
          stream.retryTimer = setTimeout(() => {
            stream.retryTimer = null;
            void flushStream(family);
          }, delay);
          stream.retryTimer.unref?.();
        }
      } finally {
        stream.flushing = false;
        stream.inFlight = null;
      }
      if (stream.queue.length > 0 && !stream.retryTimer && !closed) {
        queueMicrotask(() => void flushStream(family));
      }
    })();
    return stream.inFlight;
  }

  const cadence = setInterval(() => {
    for (const family of streams.keys()) void flushStream(family);
  }, flushMs);
  cadence.unref?.();

  function enqueue(input) {
    if (closing || closed) return Promise.reject(Object.assign(new Error('Runtime event buffer is closed'), { code: 'CTM_RUNTIME_EVENT_BUFFER_CLOSED' }));
    const normalized = normalizeRuntimeEvent(input);
    if (!normalized.ctmSessionId || !normalized.type) return Promise.resolve(null);
    const family = familyFor(normalized);
    const stream = streamFor(family);
    if (stream.queue.length >= maxPerStream) {
      const evicted = stream.queue.shift();
      dropped += 1;
      evicted?.reject(overflowError());
    }
    const pending = new Promise((resolve, reject) => {
      stream.queue.push({ event: normalized, resolve, reject });
    });
    if (stream.queue.length >= flushThreshold) queueMicrotask(() => void flushStream(family));
    return pending;
  }

  function getStatus() {
    let depth = 0;
    for (const stream of streams.values()) depth += stream.queue.length;
    return {
      enabled: true,
      depth,
      streams: streams.size,
      dropped,
      retries,
      issuedBatches,
      flushP95Ms: percentile(flushDurations, 0.95),
    };
  }

  function rejectPending(error, { countAsDropped = false } = {}) {
    for (const stream of streams.values()) {
      if (stream.retryTimer) clearTimeout(stream.retryTimer);
      stream.retryTimer = null;
      const entries = stream.queue.splice(0);
      if (countAsDropped) dropped += entries.length;
      entries.forEach((entry) => entry.reject(error));
    }
  }

  async function close({ flush = true, timeoutMs = 0 } = {}) {
    if (closing || closed) return;
    closing = true;
    clearInterval(cadence);
    const boundedTimeoutMs = Math.max(0, Number(timeoutMs) || 0);
    let timeout = null;
    try {
      if (flush) {
        const drain = (async () => {
          while ([...streams.values()].some((stream) => stream.queue.length > 0)) {
            await Promise.all([...streams.keys()].map((family) => flushStream(family)));
            if ([...streams.values()].some((stream) => stream.retryTimer)) {
              await new Promise((resolve) => setTimeout(resolve, retryBaseMs));
            }
          }
        })();
        if (boundedTimeoutMs > 0) {
          const deadline = new Promise((_, reject) => {
            timeout = setTimeout(() => reject(Object.assign(
              new Error(`Runtime event final drain exceeded ${boundedTimeoutMs}ms`),
              { code: 'CTM_RUNTIME_EVENT_DRAIN_TIMEOUT' },
            )), boundedTimeoutMs);
          });
          await Promise.race([drain, deadline]);
        } else {
          await drain;
        }
      } else {
        rejectPending(Object.assign(
          new Error('Runtime event buffer closed before persistence'),
          { code: 'CTM_RUNTIME_EVENT_BUFFER_CLOSED' },
        ));
      }
      closed = true;
    } catch (error) {
      closed = true;
      rejectPending(error, { countAsDropped: true });
      throw error;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  return { enqueue, flush: () => Promise.all([...streams.keys()].map(flushStream)), getStatus, close };
}

module.exports = { createRuntimeEventBuffer };
