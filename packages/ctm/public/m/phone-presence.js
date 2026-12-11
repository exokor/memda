'use strict';

// a phone that is not being looked at must not cost bytes. A HIDDEN phone that unsubscribed
// alone still received traffic (the socket stayed up and the `hello` handler
// resubscribed), and a VISIBLE phone left on a stand streamed indefinitely. So:
// hidden for HIDDEN_CLOSE_GRACE_MS closes the socket outright (WS_CLOSE_HIDDEN); nothing
//        re-opens it while the document stays hidden, and anything that wanted a refresh while hidden
//        only defers it.
// a detail view with no interaction for TAIL_IDLE_PAUSE_MS pauses its live tail behind a
//        tap-to-resume chip.
// The server infers nothing about client visibility (that transport was deliberately deleted); this is a
// client-side budget. All state here is this module's own — app.js injects the app-level operations.
(function exposeMobilePhonePresence(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMMobilePhonePresence = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createPhonePresenceModule() {
  // Source constants on purpose (no env flag): the behaviour is not configurable.
  const HIDDEN_CLOSE_GRACE_MS = 15_000;
  const WS_CLOSE_HIDDEN = 4100;
  const TAIL_IDLE_PAUSE_MS = 15 * 60_000;
  const TAIL_PAUSED_CHIP_TEXT = 'Live view paused — tap to resume';
  const CHIP_ID = 'detail-live-paused';
  // the tunnel-lane governor's economy notice is PASSIVE — a plain element with no
  // tap behaviour, because there is nothing for the user to do about a server-side byte budget.
  const TUNNEL_ECONOMY_CHIP_ID = 'detail-tunnel-economy';
  const TUNNEL_ECONOMY_CHIP_TEXT = 'Live view slowed to save tunnel data';
  const INTERACTION_EVENTS = ['touchstart', 'pointerdown', 'keydown', 'scroll'];

  function createPhonePresence(deps = {}) {
    const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
    const setTimer = typeof deps.setTimer === 'function' ? deps.setTimer : (fn, ms) => setTimeout(fn, ms);
    const clearTimer = typeof deps.clearTimer === 'function' ? deps.clearTimer : (handle) => clearTimeout(handle);
    const isForeground = deps.isForeground;
    const activeStreamSessionId = deps.getActiveStreamSessionId;
    const unsubscribeActiveStream = deps.unsubscribeActiveStream;
    const sendActiveStreamSubscription = deps.sendActiveStreamSubscription;
    const scheduleActiveStreamSubscriptionRetry = deps.scheduleActiveStreamSubscriptionRetry;
    const scheduleRefresh = deps.scheduleRefresh;
    const scheduleRemoteOutboxDrain = deps.scheduleRemoteOutboxDrain;
    const recoverMobileConnection = deps.recoverMobileConnection;
    const clearWsReconnectTimer = deps.clearWsReconnectTimer;
    // the ring itself lives in app.js — this module only names the cause, and only
    // when it was given the recorder (the close behaviour is unchanged either way).
    const recordSocketEnd = deps.recordSocketEnd;
    const clearFallbackRefreshTimer = deps.clearFallbackRefreshTimer;
    const getWs = deps.getWs;
    const setWsReady = deps.setWsReady;
    const getDocument = deps.getDocument;
    const getDetailView = deps.getDetailView;
    const getDetailMessages = deps.getDetailMessages;
    // the app's ONE return-path revalidation — optional, because this module is also built
    // without app.js (the presence unit tests), and are independent of the transcript.
    const revalidateActiveTranscript = typeof deps.revalidateActiveTranscript === 'function' ? deps.revalidateActiveTranscript : null;
    // the row-age ticker is bound to visibility — hidden stops the
    // chain outright (no timer, no traffic), visible ticks once at once — and hiding also cancels the
    // return retry ladder ("stop on hidden"). All optional: the presence unit tests build this
    // module with no app.js, and are independent of the Status freshness path.
    const stopRowAges = typeof deps.stopRowAges === 'function' ? deps.stopRowAges : null;
    const startRowAges = typeof deps.startRowAges === 'function' ? deps.startRowAges : null;
    const cancelReturnRetry = typeof deps.cancelReturnRetry === 'function' ? deps.cancelReturnRetry : null;

    // armed on hidden, fires the grace timer that closes the socket outright.
    let hiddenCloseTimer = null;
    // a broadcast that lands while hidden only raises this flag; handleVisible() spends it as
    // exactly one refresh, so no fetch happens while hidden.
    let refreshDeferred = false;
    // the idle-pause state of the active session's tail (chip shown while true).
    let tailPaused = false;
    // the server's tunnel-lane economy state for this client (chip shown while true). It is
    // server truth, so it survives a detail-view open/close — only a newer tunnel-economy frame
    // changes it.
    let tunnelEconomyActive = false;
    let tailIdleTimer = null;
    let tailIdleLastInteractionAt = 0;

    function clearHiddenCloseTimer() {
      if (!hiddenCloseTimer) return;
      clearTimer(hiddenCloseTimer);
      hiddenCloseTimer = null;
    }

    function closeHiddenSocket() {
      const socket = getWs();
      setWsReady(false);
      clearFallbackRefreshTimer();
      clearWsReconnectTimer();
      if (!socket) return;
      // The real WebSocket.close(code, reason) is what the server sees. No reconnect is scheduled —
      // the app's canReconnectNow() requires foreground, and its close listener honours it.
      if (typeof recordSocketEnd === 'function') recordSocketEnd('hidden', { code: WS_CLOSE_HIDDEN, reason: 'hidden' }); // attributed HERE, where the cause is known
      try { socket.close(WS_CLOSE_HIDDEN, 'hidden'); } catch { /* expected: the socket may already be closed */ }
    }

    // hidden = closed socket.
    function handleHidden() {
      // The stream stops immediately (parity with desktop visibility) …
      unsubscribeActiveStream();
      // … and so does everything that only matters while the page is looked at: the row-age chain
      // and the return retry ladder ("stop on hidden").
      if (stopRowAges) stopRowAges();
      if (cancelReturnRetry) cancelReturnRetry();
      // … the idle tail has nothing left to bound while hidden …
      clearTailIdleTimer();
      clearTailPausedChip();
      // … and the socket itself goes after the grace, so flipping apps for a few seconds stays cheap.
      clearHiddenCloseTimer();
      hiddenCloseTimer = setTimer(() => { /* deadline-exempt: hidden-grace policy timer — closes an idle hidden socket, not a recovery/activation deadline */
        hiddenCloseTimer = null;
        if (isForeground()) return;
        closeHiddenSocket();
      }, HIDDEN_CLOSE_GRACE_MS);
    }

    function handleVisible() {
      clearHiddenCloseTimer();
      noteInteraction();
      // the ages have been frozen for as long as the page was hidden — one tick right now, then
      // the shared chain (never a per-row timer).
      if (startRowAges) startRowAges();
      sendActiveStreamSubscription();
      // a return revalidates the open transcript
      // AT ONCE, on BOTH paths below — not behind recoverMobileConnection's own 80 ms delay (the
      // request starts within 50 ms of the event). Optional dep: the presence unit tests build this module
      // with no app.js, and must not depend on a transcript path existing.
      const revalidate = () => { if (revalidateActiveTranscript) revalidateActiveTranscript('visible'); };
      if (refreshDeferred) {
        // The broadcasts that arrived while hidden deferred their refresh into exactly one here.
        // refresh() reconnects a closed socket itself (its own wsReady check), so the recovery
        // refresh is not run a second time for this transition.
        refreshDeferred = false;
        scheduleRefresh(0);
        scheduleRemoteOutboxDrain(0);
        revalidate();
        return;
      }
      revalidate();
      recoverMobileConnection('visibilitychange').finally(() => scheduleRemoteOutboxDrain(0));
    }

    function deferRefresh() {
      refreshDeferred = true;
    }

    function isTailPaused() {
      return tailPaused;
    }

    // the transcript scroller now sits inside its own
    // layout wrapper (`public/m/index.html`), because the freshness marker must be its SIBLING — a child
    // would be a mutation inside `#detail-messages`, which MutationObserver must never see. A chip
    // therefore anchors on that wrapper when there is one (the scroller's own parent), and on the scroller
    // itself when there is not: either way the chip lands immediately before the transcript area.
    function transcriptSiblingAnchor(view) {
      const box = getDetailMessages();
      const parent = box && box.parentElement;
      return parent && parent !== view ? parent : box;
    }

    // idle tail pause.
    function tailPausedChipElement() {
      const doc = getDocument();
      if (!doc) return null;
      let chip = doc.getElementById(CHIP_ID);
      if (chip) return chip;
      const view = getDetailView();
      if (!view) return null;
      chip = doc.createElement('button');
      chip.id = CHIP_ID;
      chip.type = 'button';
      // the chip renders through the ONE
      // notice foundation as a strip — text in a .phone-notice-title span built with createElement's
      // textContent (never innerHTML), same tag, id, hidden logic and click listener.
      chip.className = 'detail-live-paused-chip phone-notice phone-notice--strip phone-notice--neutral';
      const label = doc.createElement('span');
      label.className = 'phone-notice-title';
      label.textContent = TAIL_PAUSED_CHIP_TEXT;
      chip.appendChild(label);
      chip.hidden = true;
      chip.addEventListener('click', () => { noteInteraction(); });
      view.insertBefore(chip, transcriptSiblingAnchor(view) || null);
      return chip;
    }

    function syncTailPausedChip() {
      const chip = tailPausedChipElement();
      if (chip) chip.hidden = !tailPaused;
    }

    function clearTailPausedChip() {
      tailPaused = false;
      syncTailPausedChip();
    }

    // same insertion point and lifetime as the paused chip, but a `div` with no listener —
    // informational only (the phone cannot opt out of a server-side budget).
    function tunnelEconomyChipElement() {
      const doc = getDocument();
      if (!doc) return null;
      let chip = doc.getElementById(TUNNEL_ECONOMY_CHIP_ID);
      if (chip) return chip;
      const view = getDetailView();
      if (!view) return null;
      chip = doc.createElement('div');
      chip.id = TUNNEL_ECONOMY_CHIP_ID;
      // same notice-strip shape as the paused chip, text in a .phone-notice-title span.
      chip.className = 'detail-tunnel-economy-chip phone-notice phone-notice--strip phone-notice--neutral';
      const label = doc.createElement('span');
      label.className = 'phone-notice-title';
      label.textContent = TUNNEL_ECONOMY_CHIP_TEXT;
      chip.appendChild(label);
      chip.hidden = true;
      view.insertBefore(chip, transcriptSiblingAnchor(view) || null);
      return chip;
    }

    function syncTunnelEconomyChip() {
      const chip = tunnelEconomyChipElement();
      if (chip) chip.hidden = !tunnelEconomyActive;
    }

    // The `tunnel-economy` frame (server.js's lane governor): `active: true` on entry, false on exit.
    function handleTunnelEconomy(msg) {
      tunnelEconomyActive = !!(msg && msg.active);
      syncTunnelEconomyChip();
    }

    function clearTailIdleTimer() {
      if (tailIdleTimer) {
        clearTimer(tailIdleTimer);
        tailIdleTimer = null;
      }
      tailIdleLastInteractionAt = 0;
    }

    // One timer for the whole app (never one per event): the last-interaction timestamp is
    // re-stamped by every interaction, and the already-armed timer is left alone.
    function armTailIdleTimer(delayMs = TAIL_IDLE_PAUSE_MS) {
      if (tailIdleTimer) return;
      if (!activeStreamSessionId() || tailPaused || !isForeground()) return;
      if (!tailIdleLastInteractionAt) tailIdleLastInteractionAt = now();
      tailIdleTimer = setTimer(() => { /* deadline-exempt: idle-pause policy timer — a bound on unattended streaming, not a recovery/activation deadline */
        tailIdleTimer = null;
        if (!activeStreamSessionId() || tailPaused || !isForeground()) return;
        const idleForMs = now() - (Number(tailIdleLastInteractionAt) || 0);
        if (idleForMs < TAIL_IDLE_PAUSE_MS) {
          armTailIdleTimer(TAIL_IDLE_PAUSE_MS - idleForMs);
          return;
        }
        pauseActiveStreamTail();
      }, Math.max(0, Number(delayMs) || 0));
    }

    function noteInteraction() {
      tailIdleLastInteractionAt = now();
      if (tailPaused) {
        resumeActiveStreamTail();
        return;
      }
      armTailIdleTimer();
    }

    function pauseActiveStreamTail() {
      const sessionId = activeStreamSessionId();
      if (tailPaused || !sessionId) return;
      clearTailIdleTimer();
      unsubscribeActiveStream(sessionId);
      tailPaused = true;
      syncTailPausedChip();
    }

    function resumeActiveStreamTail() {
      if (!tailPaused) return;
      tailPaused = false;
      syncTailPausedChip();
      tailIdleLastInteractionAt = now();
      const sessionId = activeStreamSessionId();
      if (!sessionId) return;
      if (!sendActiveStreamSubscription()) scheduleActiveStreamSubscriptionRetry(sessionId);
      armTailIdleTimer();
    }

    // Detail-view lifecycle: the pause belongs to the session it was armed for.
    function onDetailOpened() {
      clearTailIdleTimer();
      clearTailPausedChip();
      syncTunnelEconomyChip(); // a freshly built detail view re-shows the current economy state
      noteInteraction();
    }

    function onDetailClosed() {
      clearTailIdleTimer();
      clearTailPausedChip();
    }

    // Capture-phase + passive: interaction bookkeeping must never influence the page's own
    // scrolling, tap or key handling.
    function installInteractionTracking() {
      const doc = getDocument();
      if (!doc) return;
      for (const type of INTERACTION_EVENTS) {
        doc.addEventListener(type, () => noteInteraction(), { capture: true, passive: true });
      }
    }

    return {
      handleHidden, handleVisible, deferRefresh, isTailPaused, noteInteraction,
      onDetailOpened, onDetailClosed, installInteractionTracking, handleTunnelEconomy,
      HIDDEN_CLOSE_GRACE_MS, WS_CLOSE_HIDDEN, TAIL_IDLE_PAUSE_MS, TAIL_PAUSED_CHIP_TEXT,
      TUNNEL_ECONOMY_CHIP_ID, TUNNEL_ECONOMY_CHIP_TEXT,
    };
  }

  return { createPhonePresence, HIDDEN_CLOSE_GRACE_MS, WS_CLOSE_HIDDEN, TAIL_IDLE_PAUSE_MS, TAIL_PAUSED_CHIP_TEXT, TUNNEL_ECONOMY_CHIP_ID, TUNNEL_ECONOMY_CHIP_TEXT };
});
