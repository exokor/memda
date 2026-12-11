'use strict';

// Prompt-replay extraction
// seam, moved out of server.js for file-size headroom. Only the PROMPT replay lives here: a
// choice/approval chunk swallowed by the UI-refresh/restore suppression window never arms
// checkIdleNotify's idle-prompt timer, so this re-runs that same detection once, `deadline +
// 50ms` after the window closes. The busy-status sibling was deleted (`armBusyReplay`):
// promoting `_lastBusyStatusAt` from a live-screen RE-READ at window end reintroduces the bug of
// a repainted historical "Working" line pinning the status bus busy. The fix principle is: seed
// busy status on SHAPE (a live status redraw), never on screen content -- a busy replay is
// screen-content promotion by construction, so it must not come back here.
function createSuppressionReplay(deps) {
  const {
    getSession,
    idleNotifyState,
    checkIdleNotify,
    suppressUiRefreshActivity,
    restoreActivitySuppressed,
    recordSessionDiagnostic,
    now = Date.now,
  } = deps;

  function replayDeadline(session, atMs) {
    const refreshUntil = Number(session?._ctmUiRefreshActivitySuppressUntil || 0);
    const restoreUntil = Number(session?._restoreActivitySuppressUntil || 0);
    return Math.max(refreshUntil, restoreUntil, atMs);
  }

  // checkIdleNotify's prompt-detection replay. `st` is the session's idleNotifyState row.
  function armPromptReplay(sessionId, session, st, freshChunk) {
    st.suppressedFresh = (String(st.suppressedFresh || '') + freshChunk).slice(-3000);
    const nowMs = now();
    const delay = Math.max(0, replayDeadline(session, nowMs) - nowMs) + 50;
    if (st.suppressReplayTimer) clearTimeout(st.suppressReplayTimer);
    st.suppressReplayTimer = setTimeout(() => {
      st.suppressReplayTimer = null;
      if (idleNotifyState.get(sessionId) !== st || getSession(sessionId) !== session) return;
      const stillSuppressed = suppressUiRefreshActivity(session) ||
        restoreActivitySuppressed(session, now());
      if (stillSuppressed) return;
      const chars = st.suppressedFresh.length;
      if (!chars) return;
      st.freshBuf = st.suppressedFresh + st.freshBuf;
      st.suppressedFresh = '';
      st._lastCheck = 0;
      recordSessionDiagnostic(sessionId, 'ui-refresh-suppressed-replay', {
        chars,
        source: session._ctmUiRefreshActivitySuppressSource || 'ui-refresh',
      });
      checkIdleNotify(sessionId, session, '');
    }, delay);
    st.suppressReplayTimer.unref?.();
  }

  return { armPromptReplay };
}

module.exports = { createSuppressionReplay };
