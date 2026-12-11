'use strict';

// The visible-revision
// watchdog (lib/visible-revision-watchdog.js, swept from server.js's
// timer:visible-revision-watchdog) classifies a stall the instant an incident's
// boundaryAgeMs crosses its per-boundary deadline (50-100ms depending on the missing
// boundary) — that classification, and the deadline math behind it, are UNTOUCHED here.
// What changes is telemetry volume: an incident whose boundaryAgeMs is a "marginal miss"
// (< MARGINAL_MISS_THRESHOLD_MS, i.e. it cleared the deadline by less than 50ms) is common
// under normal jitter and, at storm rates, floods session_diagnostics with one
// 'visible-revision-stall' row each. This coalescer accumulates marginal misses per
// session and flushes ONE 'visible-revision-stall-marginal' row per session per window with
// {count, maxAgeMs}. A genuine miss (boundaryAgeMs >= MARGINAL_MISS_THRESHOLD_MS) still gets
// its immediate row exactly as today — this module never sees those.
//
// Pure-ish and fully injectable (clock + timer + emit callback), same convention as
// lib/session-diagnostic-coalescer.js.

const MARGINAL_MISS_THRESHOLD_MS = 150;
const DEFAULT_WINDOW_MS = 60_000;

function createVisibleRevisionMarginalCoalescer({
  windowMs = DEFAULT_WINDOW_MS,
  emit,
  now = () => Date.now(),
  setTimer = (cb, ms) => setTimeout(cb, ms),
  clearTimer = (handle) => clearTimeout(handle),
} = {}) {
  if (typeof emit !== 'function') {
    throw new Error('createVisibleRevisionMarginalCoalescer requires an emit(sessionId, details) callback');
  }
  const windows = new Map(); // sessionId -> { startedAt, count, maxAgeMs, timer }

  function flush(sessionId) {
    const w = windows.get(sessionId);
    if (!w) return;
    windows.delete(sessionId);
    try { clearTimer(w.timer); } catch { /* expected: already-fired/cleared timer is fine */ }
    emit(sessionId, { count: w.count, maxAgeMs: w.maxAgeMs, windowMs: now() - w.startedAt });
  }

  function recordMarginal(sessionId, boundaryAgeMs) {
    const id = String(sessionId || '');
    const ageMs = Number(boundaryAgeMs) || 0;
    const existing = windows.get(id);
    if (existing) {
      existing.count += 1;
      existing.maxAgeMs = Math.max(existing.maxAgeMs, ageMs);
      return;
    }
    const timer = setTimer(() => flush(id), windowMs);
    windows.set(id, { startedAt: now(), count: 1, maxAgeMs: ageMs, timer });
  }

  // Drain every open window immediately (process exit / test teardown) — never silently drop
  // an accumulated count.
  function flushAll() {
    for (const sessionId of [...windows.keys()]) flush(sessionId);
  }

  function pendingCount() {
    return windows.size;
  }

  return { recordMarginal, flushAll, pendingCount };
}

module.exports = {
  createVisibleRevisionMarginalCoalescer,
  MARGINAL_MISS_THRESHOLD_MS,
  DEFAULT_WINDOW_MS,
};
