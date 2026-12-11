'use strict';

// renderRecentSessions was O(R * A) -- every recent row (R) re-scanned every
// active session (A) via recentSessionActiveInfo's inline loop, calling
// activeSessionIdentityIds(activeId, active) up to R times per active
// session instead of once. This module builds a one-pass index over the
// active sessions that every recent row then does an O(ids-per-row) lookup
// against. activeSessionIdentityIds itself still scans the recent list once
// (_recentSessionForTabId), so the render is O(R * A) matcher calls, down from
// O(R^2 * A): 1,563,400 -> 9,248 at 200 x 47 (tests/recent-session-scan.test.js).
//
// Pure and dependency-free on purpose: public/index.html has no module
// boundary, so unit tests exercise this file directly (require()) with
// counting fakes for identityIdsFor/labelFor, instead of extracting live
// index.html function bodies just to prove the call budget.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.RecentActiveIdentityIndex = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  // sessionsEntries: iterable of [activeId, active] pairs, in the SAME order
  // as state.sessions (a Map) -- that order is today's "first active session
  // wins" semantics, preserved here as an ordinal.
  // identityIdsFor(activeId, active): today's activeSessionIdentityIds,
  // called exactly ONCE per active session.
  // labelFor(activeId, active): today's `_activeSessionLabel(...) ||
  // activeId.slice(0, 8)` fallback, also called once per active session.
  function buildActiveIdentityIndex(sessionsEntries, identityIdsFor, labelFor) {
    const index = new Map();
    let ordinal = 0;
    for (const [activeId, active] of sessionsEntries) {
      const ids = identityIdsFor(activeId, active) || [];
      const label = labelFor(activeId, active);
      for (const id of ids) {
        // First writer wins: sessionsEntries order is ascending ordinal, so
        // the first active session to claim an identity is by construction
        // the one with the smallest ordinal for that identity.
        if (!index.has(id)) index.set(id, { id: activeId, label, ordinal });
      }
      ordinal += 1;
    }
    return index;
  }

  // recentIds: today's recentSessionIdentityIds(s) output. A recent row can
  // hit more than one active session's identity set; today's legacy loop
  // picks the active session earliest in state.sessions order, so here we
  // pick the index hit with the smallest ordinal (not just the first
  // recentIds entry that happens to match).
  function lookupActiveIdentity(index, recentIds) {
    let best = null;
    for (const id of (recentIds || [])) {
      const hit = index.get(id);
      if (hit && (!best || hit.ordinal < best.ordinal)) best = hit;
    }
    return best ? { id: best.id, label: best.label } : null;
  }

  return { buildActiveIdentityIndex, lookupActiveIdentity };
}));
