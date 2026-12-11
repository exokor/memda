'use strict';

// Deferred-response helper for apiSessionMessages (Rule 1: NEVER project/serialize a conversation
// on the main loop). When the read-pool worker cannot build a fresh response (degraded/timeout),
// the handler serves a slightly-stale last-good buffer if it has one, else a 503 telling the poller
// to retry — and the next poll rebuilds off-thread once a worker frees. Pure + dependency-injected
// so the "stale-or-503, never main" guarantee is unit-testable without the HTTP server.
//
// The on-main projection survives ONLY as the structural last resort when the read pool is disabled
// entirely (CTM_READ_POOL=0), where there is no worker to defer to. `shouldDefer(poolEnabled)`
// encodes exactly that: defer (return null from the off-thread builder) iff the pool is enabled.

function createMessagesDeferStore({ max = 200, maxAgeMs = 10 * 60 * 1000, now = Date.now } = {}) {
  const cap = Math.max(1, Number(max) || 200);
  const staleAgeCapMs = Math.max(1, Number(maxAgeMs) || 10 * 60 * 1000);
  const clock = typeof now === 'function' ? now : Date.now;
  const lastGood = new Map(); // sessionId -> { buffer, savedAtMs }

  function freshEntry(sessionId) {
    const entry = lastGood.get(sessionId);
    if (!entry) return null;
    if (clock() - entry.savedAtMs > staleAgeCapMs) {
      lastGood.delete(sessionId);
      return null;
    }
    return entry;
  }

  return {
    // Remember the last good non-paginated full buffer for a session (bounded LRU).
    stash(sessionId, buffer) {
      if (!sessionId || !Buffer.isBuffer(buffer)) return;
      lastGood.delete(sessionId);
      lastGood.set(sessionId, { buffer, savedAtMs: clock() });
      if (lastGood.size > cap) lastGood.delete(lastGood.keys().next().value);
    },
    hasStale(sessionId) { return !!freshEntry(sessionId); },
    size() { return lastGood.size; },

    // Defer iff the read pool is enabled. Pool disabled (CTM_READ_POOL=0) → caller runs on-main
    // (no worker exists to defer to). This is the single decision the off-thread builders consult.
    shouldDefer(poolEnabled) { return poolEnabled === true; },

    // Serve WITHOUT touching the main loop: stale last-good full buffer if allowed + present,
    // else 503-retry. Returns 'stale' or '503' for assertions/telemetry.
    serveDeferred(res, sessionId, { allowStaleFull = false, reason = 'pool_saturated' } = {}) {
      if (allowStaleFull) {
        const stale = freshEntry(sessionId);
        if (stale) {
          const ageSeconds = Math.max(0, Math.floor((clock() - stale.savedAtMs) / 1000));
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'X-Msg-Cache': 'stale-defer',
            'X-Msg-Cache-Age': String(ageSeconds),
            'X-Msg-Stale-Reason': 'stale-defer',
          });
          res.end(stale.buffer);
          return 'stale';
        }
      }
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1', 'X-Msg-Defer': '1' });
      res.end(JSON.stringify({ deferred: true, retry: true, reason: String(reason || 'pool_saturated') }));
      return '503';
    },
  };
}

module.exports = { createMessagesDeferStore };
