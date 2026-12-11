'use strict';

const DEFAULT_MEMDA_HISTORY_RETRY_MS = 2500;

function isMemdaLikeSession(session) {
  if (!session || typeof session !== 'object') return false;
  return session.type === 'memda'
    || session.agentType === 'memda'
    || session.meta?.type === 'memda'
    || session._restoreTask?.type === 'memda'
    || !!session._restoreTask?.chat_session_id
    || !!session.chatSessionId;
}

function shouldAutoStartDeferredRestore(session, msg, source) {
  if (!session?._restoreDeferred || !msg?.autoStartRestore) return false;
  if (!isMemdaLikeSession(session)) return true;
  const normalizedSource = String(source || msg.type || '').trim();
  // Memda history is not a terminal frame. A visible attach from older clients
  // may still start the runtime, but snapshots/reflow/prewarm must not.
  return normalizedSource === 'attach';
}

// Subscribe `ws` as a client of ANY memda-like session — INCLUDING one still
// `_restoreDeferred` after a restart. Pulled out as a pure, session/ws-object-only helper (no
// server.js globals — testable without spinning up the whole server) because
// handleMemdaHistoryRequest used to run this ONLY for a session that had already finished
// restoring: a deferred session's history request never registered the ws as a client, so
// every broadcast at turn-close (memda-response/memda-error/conversation-updated) reached ZERO
// clients — a tab that reconnected mid-restore and then submitted a prompt never saw its own
// turn land, even after it completed. Mutates `session.clients` (creating the array if absent)
// and the session client list; returns true iff it changed something.
function subscribeMemdaHistoryRequestClient(session, ws) {
  if (!session || !isMemdaLikeSession(session) || !ws) return false;
  let changed = false;
  if (!Array.isArray(session.clients)) session.clients = [];
  if (!session.clients.includes(ws)) {
    session.clients.push(ws);
    changed = true;
  }
  return changed;
}

function shouldRequestMemdaHistory(input = {}, opts = {}) {
  if (opts.force === true) return true;
  if (input.hasRenderableMessages === true) return false;
  if (input.historyStatus === 'loaded' || input.loaded === true) return false;

  const requested = input.requested === true || input.historyStatus === 'loading' || input.loading === true;
  if (!requested) return true;

  const retryAfterMs = Number.isFinite(Number(opts.retryAfterMs))
    ? Math.max(0, Number(opts.retryAfterMs))
    : DEFAULT_MEMDA_HISTORY_RETRY_MS;
  const requestedAt = Number(input.requestedAt || 0);
  if (!requestedAt) return true;
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  return now - requestedAt >= retryAfterMs;
}

// Projection admission controls branch/tree rendering, not durable row availability. A populated
// row page with an invalid or stale projection is still complete, useful history and the browser
// deliberately renders it in audit order. The only unusable window is a malformed response, or an
// empty page claiming that a non-empty store has rows at the requested position. Cursor-stale is a
// control response and must reach the browser even though it intentionally carries no messages.
function isRenderableMemdaHistoryWindow(window) {
  if (!window || typeof window !== 'object') return false;
  if (window.cursorStale === true || window.error === 'cursor_stale') return true;
  if (window.watermarkStale === true || window.error === 'watermark_stale') return true;
  if (!Array.isArray(window.messages)) return false;
  if (window.mode === 'append') return true;
  if (window.messages.length > 0) return true;
  return Math.max(0, Number(window.total) || 0) === 0;
}

// A selected v2 generation is authoritative for the rows it contains, but it is not necessarily
// caught up to the source cursor yet. Keep a provably lagging generation renderable while routing
// it through the existing catch-up lifecycle. Missing cursor evidence by itself is not proof of
// lag: fresh installs and DB-only sessions legitimately have no enrolled source cursor.
//
// A lag-only miss is not a miss. Distinguish WHY a window is in the catch-up
// lifecycle so the fresh lane can serve a merely-lagging page directly (one read) instead of
// falling to the stale lane's second read + import + degraded diagnostic:
//   'none'    — not a catch-up (serve as fresh / settled:true) -- only when there is no
//               measured lag at all (not rows_behind_cursor, lagBytes 0), or the window is
//               not renderable to begin with.
//   'lag'     — sourceAuthority 'v2', renderable, projection not invalid, and
//               freshness.state === 'rows_behind_cursor' || Number(freshness.lagBytes) > 0
//   'partial' — sourceAuthority 'v2-partial', window.catchingUp === true (migration still
//               running), OR a lag IS measured but the projection is structurally invalid
//               (window.projection?.valid === false). "Projection not invalid" is a
//               precondition for 'lag', not for catch-up at all: a structural-invalid
//               projection is not lag, so it must NOT be reclassified as a servable
//               lag-only page -- it keeps the OLD behaviour (gated -> freshness_gate ->
//               stale lane) by falling into 'partial' instead of 'none'.
function catchUpKind(window, freshness = {}) {
  if (!window || typeof window !== 'object') return 'none';
  // A cursor/watermark expiry or an empty message array is never a catch-up --
  // it is either a control response (cursorStale) or nothing to render at all. Before this
  // clause, a zero-row v2 delta with measured lag was misclassified 'lag' and stamped
  // catchingUp:true/settled:false on an empty page.
  if (window.cursorStale === true || window.error === 'cursor_expired'
      || !Array.isArray(window.messages) || window.messages.length === 0) return 'none';
  const authority = String(window.sourceAuthority || '').trim();
  if (authority !== 'v2' && authority !== 'v2-partial') return 'none';
  if (authority === 'v2-partial' || window.catchingUp === true) return 'partial';
  if (!isRenderableMemdaHistoryWindow(window)) return 'none';
  const lagging = freshness.state === 'rows_behind_cursor'
    || Math.max(0, Number(freshness.lagBytes) || 0) > 0;
  if (!lagging) return 'none';
  if (window.projection?.valid === false) return 'partial';
  return 'lag';
}

function shouldCatchUpMemdaHistoryWindow(window, freshness = {}) {
  return catchUpKind(window, freshness) !== 'none';
}

module.exports = {
  DEFAULT_MEMDA_HISTORY_RETRY_MS,
  isMemdaLikeSession,
  isRenderableMemdaHistoryWindow,
  catchUpKind,
  shouldCatchUpMemdaHistoryWindow,
  shouldAutoStartDeferredRestore,
  subscribeMemdaHistoryRequestClient,
  shouldRequestMemdaHistory,
};
