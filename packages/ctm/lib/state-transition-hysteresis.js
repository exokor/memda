'use strict';

// The shared pure hold/commit hysteresis primitive behind server.js's breaker/countdown decisions (e.g. the
// conversation-update outbox). Node-only: the browser copy (public/js/state-transition-hysteresis.js, loaded by
// the retired client stale-chip) had no callers and was deleted.

function createStateTransitionHysteresis(options = {}) {
  const holdMs = Math.max(0, Number(options.holdMs || 30_000));
  let committedState = String(options.initialState || 'healthy');
  let pending = null;
  let flapCount = 0;

  function observe(state, detail = '', now = Date.now()) {
    const nextState = String(state || 'unknown');
    if (nextState === committedState) {
      if (pending && pending.state !== nextState) flapCount += 1;
      pending = null;
      return null;
    }
    if (!pending || pending.state !== nextState) {
      if (pending) flapCount += 1;
      pending = { state: nextState, detail: String(detail || ''), since: now };
      return holdMs === 0 ? commit(now) : null;
    }
    if (detail) pending.detail = String(detail);
    return now - pending.since >= holdMs ? commit(now) : null;
  }

  function commit(now = Date.now()) {
    if (!pending) return null;
    const transition = { ...pending, at: now, flapCount };
    committedState = pending.state;
    pending = null;
    return transition;
  }

  function snapshot(now = Date.now()) {
    return {
      committedState,
      pendingState: pending?.state || '',
      pendingForMs: pending ? Math.max(0, now - pending.since) : 0,
      flapCount,
    };
  }

  return { observe, snapshot };
}

module.exports = { createStateTransitionHysteresis };
