'use strict';

// remember a REFUSED reader entry
// for a session, so a wheel-up that would mount the continuous reader neither MOUNTS nor FETCHES
// while the hold is live -- the "shake" (mount the skeleton, get refused, unmount, snap back) can
// then happen at most once per hold window per session instead of once per gesture.
//
// Prior art: RFC 9520 negative caching of resolution failures -- cache the
// failure, back off while it repeats, never hold longer than a bound. The bound here is 60 s, not
// the RFC's 5 min: the machine retries its transcript import on a fixed cadence, so a fixed machine
// is noticed within a minute. The three states mirror a circuit breaker: 'held' (open: no mount, no
// fetch), 'probe' (half-open: exactly one prefetch, still no mount), 'none' (closed).
//
// The memo is a MODULE-LEVEL Map, never a field on the session object: a `s._*` field would need a
// stabilization-lint registry row, and registries are not hand-edited. It is bounded by
// HOLD_MAX_SESSIONS (the oldest entry is evicted first) so a long-lived tab can never grow it.
//
// Same UMD shape as every other public/js module here (history-reader-park.js, history-seek.js):
// CommonJS under node, `globalThis.HistoryEntryHold` in the browser.
(function initHistoryEntryHold(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HistoryEntryHold = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildHistoryEntryHold() {
  const HOLD_FIRST_MS = 5000;     // RFC 9520 own starting value for a cached failure
  const HOLD_MAX_MS = 60000;      // a fixed box is noticed within a minute (its import retry is every 30 s)
  const HOLD_MAX_SESSIONS = 64;   // bounded; the oldest session's entry is evicted first

  // sessionId -> { refusal: {code, reason}, count, holdMs, until }. `count` is the consecutive
  // refusal count: the hold is HOLD_FIRST_MS * 2^(count-1), capped, so 5 s, 10 s, 20 s, 40 s, 60 s...
  const holdBySession = new Map();

  // the reason vocabulary belongs to terminal-history-viewport.js (REFUSAL_REASONS), resolved
  // at CALL time (global in the browser, `require` under node) so this module never depends on load
  // order -- and defaulted, so it works with that module absent (a bare node unit test) too.
  function appViewCoversAllCode() {
    const g = typeof globalThis !== 'undefined' ? globalThis : null;
    const thv = g && g.TerminalHistoryViewport;
    return (thv && thv.REFUSAL_REASONS && thv.REFUSAL_REASONS.APP_VIEW_COVERS_ALL) || 'app-view-covers-all';
  }

  /** usable = ok:true AND a non-empty rows array -- the exact test `enterContinuous` itself
   *  makes before it can mount real rows (history-app-seam.js:1334). An `ok:true` body with no
   *  rows is a refusal (the app view covers all history): it is remembered and never cached. */
  function refusalOf(body) {
    if (body && body.ok === true && Array.isArray(body.rows) && body.rows.length > 0) return null;
    if (body && body.ok === true) return { code: appViewCoversAllCode(), reason: String(body.reason || '') };
    return {
      code: (body && (body.error || body.state)) || 'history_window_unavailable',
      reason: String((body && ((body.coverage && body.coverage.reason) || (body.meta && body.meta.reason) || body.reason)) || ''),
    };
  }

  /** Remember a refusal: HOLD_FIRST_MS for the first one, doubling per consecutive refusal, capped
   *  at HOLD_MAX_MS. Re-inserting also refreshes the Map's recency order (eviction is oldest-first). */
  function note(sessionId, refusal, nowMs = Date.now()) {
    const key = String(sessionId == null ? '' : sessionId);
    if (!key) return;
    const prev = holdBySession.get(key);
    const count = (prev ? Math.max(1, Number(prev.count) || 1) : 0) + 1;
    const holdMs = Math.min(HOLD_FIRST_MS * Math.pow(2, count - 1), HOLD_MAX_MS);
    if (prev) holdBySession.delete(key);
    holdBySession.set(key, {
      refusal: { code: String((refusal && refusal.code) || 'history_window_unavailable'), reason: String((refusal && refusal.reason) || '') },
      count,
      holdMs,
      until: Number(nowMs) + holdMs,
    });
    while (holdBySession.size > HOLD_MAX_SESSIONS) {
      const oldest = holdBySession.keys().next();
      if (oldest.done) break;
      holdBySession.delete(oldest.value);
    }
  }

  /** Forget a refusal -- a usable body arrived (a landed prefetch), so the next entry mounts. */
  function clear(sessionId) {
    holdBySession.delete(String(sessionId == null ? '' : sessionId));
  }

  /** 'none' (nothing remembered) | 'held' (remembered, unexpired: no mount, no fetch) |
   *  'probe' (remembered, expired: the next entry starts ONE prefetch and mounts nothing).
   *  The refusal travels with the state so the held path can toast the server's own code+reason. */
  function state(sessionId, nowMs = Date.now()) {
    const entry = holdBySession.get(String(sessionId == null ? '' : sessionId));
    if (!entry) return { mode: 'none', refusal: null };
    const mode = Number(nowMs) < entry.until ? 'held' : 'probe';
    return { mode, refusal: { code: entry.refusal.code, reason: entry.refusal.reason } };
  }

  return Object.freeze({
    HOLD_FIRST_MS, HOLD_MAX_MS, HOLD_MAX_SESSIONS,
    refusalOf, note, clear, state,
    // Exposed for tests: the memo's occupancy (the cap is the bound).
    _heldCount: () => holdBySession.size,
  });
});
