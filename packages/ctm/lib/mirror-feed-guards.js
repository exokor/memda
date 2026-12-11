'use strict';
// Pure guards for the server-side headless-mirror feed + snapshot paths. Extracted so the byte-drop
// fixes are unit-testable (server.js itself isn't requireable in tests). The guarded failure mode:
// bytes were lost feeding the mirror under load, and a partial mirror was serialized
// over the good scrollback file so it re-served torn forever.

// The per-session feed flush (`_flushHeadlessFeed`) must consult these guards BEFORE consuming its
// pending buffer. A miss means "can't deliver to this (legacy) mirror right now" — the caller keeps
// the buffer instead of the old clear-then-return that silently dropped a 16ms batch whenever a
// resume replaced the session object (`sameSession` false) or session-host ownership flipped.
function headlessFeedShouldDeliver({ hasSession, sameSession, hostOwnsLiveHeadless } = {}) {
  return !!hasSession && !!sameSession && !hostOwnsLiveHeadless;
}

// A session scrollback snapshot may be persisted to its file ONLY when the mirror is fully populated.
// On restore the mirror is re-fed in chunks (status 'queued' → 'hydrating' → 'ready'); a periodic or
// shutdown snapshot firing mid-hydration serializes a PARTIAL frame and overwrites the good file,
// which then re-serves torn on every subsequent restore. A never-restored live session has no
// hydration status (undefined) and is always snapshot-able. A failed/aborted hydration
// ('missing'/'timeout') left a partial mirror too, so it must not be persisted either.
function snapshotHydrationReady(status) {
  return !status || status === 'ready';
}

module.exports = { headlessFeedShouldDeliver, snapshotHydrationReady };
