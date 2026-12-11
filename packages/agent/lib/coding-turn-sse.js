'use strict';

const { createSseSender } = require('./sse-sender');
const { currentRequestContext, serializeRequestContext } = require('@memda/shared/request-context');
const { recordCausalBoundary } = require('@memda/shared/causal-trace');

function createCodingTurnSse(res, options = {}) {
  const causalContext = serializeRequestContext(currentRequestContext());
  const keepaliveMs = options.keepaliveMs == null
    ? 30_000
    : Math.max(0, Number(options.keepaliveMs) || 0);
  let streamDead = false;
  let closePending = false;
  let closePromise = null;
  let keepalive = null;
  const counters = {
    eventsWritten: 0,
    keepalivesWritten: 0,
    backpressureWrites: 0,
    droppedAfterClose: 0,
    writeFailures: 0,
  };
  let activeEventWrite = null;
  const sendEvent = createSseSender(res, {
    reportFailures: false,
    onFrameWrite(result) {
      if (!activeEventWrite) {
        if (result.backpressure) counters.backpressureWrites += 1;
        if (!result.ok) {
          counters.writeFailures += 1;
          counters.droppedAfterClose += 1;
          markDead();
        }
        return;
      }
      if (result.backpressure) activeEventWrite.backpressureWrites += 1;
      if (!result.ok) {
        activeEventWrite.frameFailures += 1;
        if (result.threw) activeEventWrite.threw = true;
      }
    },
  });

  const writable = () => !streamDead && !res.writableEnded && !res.destroyed;
  const stopKeepalive = () => {
    if (!keepalive) return;
    clearInterval(keepalive);
    keepalive = null;
  };
  const markDead = () => {
    streamDead = true;
    stopKeepalive();
  };
  const write = (value, kind) => {
    if (!writable()) {
      counters.droppedAfterClose += 1;
      markDead();
      return false;
    }
    try {
      if (!sendEvent.writeRawFrame(value)) return false;
      counters[kind] += 1;
      return true;
    } catch {
      counters.droppedAfterClose += 1;
      markDead();
      return false;
    }
  };

  if (typeof res.on === 'function') {
    res.on('close', markDead);
    res.on('finish', markDead);
  }
  if (keepaliveMs > 0 && process.env.MEMDA_CODING_TURN_SSE_KEEPALIVE !== '0') {
    keepalive = setInterval(() => {
      write(': ping\n\n', 'keepalivesWritten');
    }, keepaliveMs);
    keepalive.unref?.();
  }

  return {
    close() {
      stopKeepalive();
      if (closePromise) return closePromise;
      closePending = sendEvent.pending();
      const shouldEndAfterFlush = closePending;
      closePromise = sendEvent.close().then(() => {
        closePending = false;
        if (shouldEndAfterFlush
          && !streamDead
          && !res.writableEnded
          && !res.destroyed
          && typeof res.end === 'function') {
          res.end();
        }
      }, () => {
        closePending = false;
        markDead();
        return undefined;
      });
      return closePromise;
    },
    flush: () => sendEvent.flush(),
    pending: () => sendEvent.pending(),
    isDead: () => closePending || streamDead || !!res.writableEnded || !!res.destroyed,
    markDead,
    snapshot: () => ({ ...counters, streamDead: streamDead || !!res.writableEnded || !!res.destroyed }),
    writeEvent(event) {
      if (!writable()) {
        counters.droppedAfterClose += 1;
        markDead();
        return false;
      }
      const eventWrite = { backpressureWrites: 0, frameFailures: 0, threw: false };
      activeEventWrite = eventWrite;
      let ok;
      try {
        const outbound = causalContext && event && typeof event === 'object'
          ? { ...event, _causal: causalContext }
          : event;
        ok = sendEvent(outbound);
      } finally {
        activeEventWrite = null;
      }
      if (ok) {
        recordCausalBoundary(
          'memda.sse.outbound',
          String(event?.type || 'unknown'),
          null,
          causalContext,
        );
      }
      if (ok || eventWrite.frameFailures > 0) counters.eventsWritten += 1;
      counters.backpressureWrites += eventWrite.backpressureWrites;
      if (!ok) {
        counters.writeFailures += 1;
        if (eventWrite.threw) {
          counters.eventsWritten -= 1;
          counters.droppedAfterClose += 1;
          markDead();
        }
        if (event?.type !== 'done') {
          try {
            require('../telemetry').trackError(
              'coding-turn-sse-write',
              new Error('Coding turn SSE event write failed'),
              { eventType: event?.type || '' },
            );
          } catch (_e) { /* expected: telemetry itself must never throw into the write path */ }
        }
      }
      return ok;
    },
  };
}

module.exports = { createCodingTurnSse };
