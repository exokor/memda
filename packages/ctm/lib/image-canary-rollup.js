'use strict';

// _imageDeliveryCanary's onResult
// fires once per sweep (every CTM_IMAGE_CANARY_INTERVAL_MS, default 10 minutes) and, on a
// PASS, wrote one 'uploads-recovered' session_diagnostics row per LIVE session — at steady
// state, a steady stream of "everything is fine" telemetry. A FAILING sweep still needs its
// immediate per-session row (unchanged, exactly as today — this module never sees failures).
// A passing sweep instead increments an in-memory counter of {passes, sessions touched} and
// flushes ONE 'uploads-canary-rollup' row per window (default 1h) with
// {passes, sessions: <set size>, windowMs}, written against a fixed sentinel session id
// (session_diagnostics.session_id has no FOREIGN KEY — see db.js — so a non-session sentinel
// key is a normal row, just not tied to any one session).
//
// Pure-ish and fully injectable (clock + timer + emit callback), same convention as
// lib/session-diagnostic-coalescer.js.

const DEFAULT_WINDOW_MS = 60 * 60 * 1000;
const ROLLUP_SESSION_ID = '_image-canary-rollup';

function createImageCanaryRollup({
  windowMs = DEFAULT_WINDOW_MS,
  emit,
  now = () => Date.now(),
  setTimer = (cb, ms) => setTimeout(cb, ms),
  clearTimer = (handle) => clearTimeout(handle),
} = {}) {
  if (typeof emit !== 'function') {
    throw new Error('createImageCanaryRollup requires an emit(details) callback');
  }
  let passes = 0;
  const sessionIds = new Set();
  // null, not 0 — a fake clock in tests legitimately starts at t=0, which would otherwise
  // collide with "no window open yet" and permanently skip opening the first window.
  let windowStartedAt = null;
  let timer = null;

  function flush() {
    if (timer) { try { clearTimer(timer); } catch { /* expected: already-fired/cleared timer is fine */ } }
    timer = null;
    if (passes === 0) return;
    const details = { passes, sessions: sessionIds.size, windowMs: now() - windowStartedAt };
    passes = 0;
    sessionIds.clear();
    windowStartedAt = null;
    emit(details);
  }

  function recordPass(sessionIdsForSweep = []) {
    if (windowStartedAt === null) {
      windowStartedAt = now();
      timer = setTimer(flush, windowMs);
    }
    passes += 1;
    for (const sessionId of sessionIdsForSweep) {
      if (sessionId) sessionIds.add(String(sessionId));
    }
  }

  // Drain the open window immediately (process exit / test teardown) — never silently drop an
  // accumulated pass count.
  function flushForExit() { flush(); }

  function pendingCount() { return passes; }

  return { recordPass, flushForExit, pendingCount };
}

module.exports = { createImageCanaryRollup, DEFAULT_WINDOW_MS, ROLLUP_SESSION_ID };
