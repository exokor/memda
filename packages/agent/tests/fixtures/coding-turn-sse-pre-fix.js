'use strict';

// The coding-turn SSE writer as it stood BEFORE the oversized done-frame fix
// (packages/agent/lib/coding-turn-sse.js), kept as-is so tests-e2e/coding-turn-sse-chunking.test.js can
// reproduce the loss without reading git history: an exported tree does not carry that commit, so
// a `git show <sha>:...` there fails before the reproduction runs. Do not edit: it is the pre-fix writer.

function createCodingTurnSse(res, options = {}) {
  const keepaliveMs = options.keepaliveMs == null
    ? 30_000
    : Math.max(0, Number(options.keepaliveMs) || 0);
  let streamDead = false;
  let keepalive = null;
  const counters = {
    eventsWritten: 0,
    keepalivesWritten: 0,
    backpressureWrites: 0,
    droppedAfterClose: 0,
  };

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
      if (res.write(value) === false) counters.backpressureWrites += 1;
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
    close: stopKeepalive,
    isDead: () => streamDead || !!res.writableEnded || !!res.destroyed,
    markDead,
    snapshot: () => ({ ...counters, streamDead: streamDead || !!res.writableEnded || !!res.destroyed }),
    writeEvent(event) {
      return write(`data: ${JSON.stringify(event)}\n\n`, 'eventsWritten');
    },
  };
}

module.exports = { createCodingTurnSse };
