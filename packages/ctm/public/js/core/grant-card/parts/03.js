// @split-classic-member v3 packages/ctm/public/js/core/grant-card.js 3
// @split-classic-source-sha256 d355059762fc854bfb272d3bbfbefa7feca1b820f37f7f49507c85c6377c4755
/**
 * A desktop BACKGROUND poll — the pending list and the per-card count read —
 * is the SAME request `_desktopFetch` sends (legacy bearer and the owner-CSRF fetch wrapper
 * unchanged), scheduled on the page's bulk lane (`window.CTMNet.bulk`, cap 3 per origin). A
 * burst of EM sessions can then never hold every HTTP/1.1 socket and starve the interactive
 * screenshot identity read / image load. A decision POST and a click's nonce read stay direct: they
 * are user gestures. With no CTMNet global this is the plain fetch it always was.
 */
function _desktopPollFetch(url, options) {
  const init = _desktopInit(options);
  const net = typeof window !== 'undefined' ? window.CTMNet : null;
  return (net && typeof net.bulk === 'function') ? net.bulk(url, init) : fetch(url, init);
}

/**
 * The ONE line `public/index.html`'s inline script calls (from its existing 3 s sweep): render the
 * active session's pending cards, or nothing at all when the active tab is not a program EM session.
 */
function syncProgramGrantCards() {
  if (typeof document === 'undefined') return;
  const state = typeof window !== 'undefined' ? window._ctmState : null;
  if (!state) return;
  _subscribeDesktopTierChanges();
  // The count sweep runs on its own (slower) throttle for EVERY EM, so a pending grant is
  // visible in the sidebar row even while its own tab is closed.
  _desktopPendingGrantCounter().sweep(state.sessions).catch(() => { /* expected: the sweep records each failure in its own map; the next sweep retries */ });
  const container = document.getElementById(GRANT_CARD_CONTAINER_ID);
  if (!container) return;
  if (!_desktopController) _desktopController = createGrantCardsController({ fetchImpl: _desktopFetch, pollFetchImpl: _desktopPollFetch, tierOf: _pageTierOf });
  const id = _text(state.activeTab).trim();
  const session = id && state.sessions && typeof state.sessions.get === 'function' ? state.sessions.get(id) : null;
  const program = session ? _programOf(session) : null;
  // The row's own grants ride the gate too — a box EM whose hub row lacks the program stamp
  // still gets its card.
  _desktopController.sync({ id, program, machineName: _sessionMachineOf(session), linkMachine: _linkMachineOf(session), pendingGrants: rowPendingGrantsOf(session) }, container).catch(() => { /* expected: sync renders its own failure on the container; the next sweep retries */ });
}

// --- the phone binding -------------------------------------------------------------------------

let _phoneController = null;
let _phoneTimer = null;

/**
 * The phone's ONE call site (`public/m/app.js#openDetail`, which is frozen): mount the same cards on
 * the phone's session view and keep them polled while the detail view is open. `opts.api` is the
 * phone's own authenticated request path, which resolves the parsed payload and THROWS on a non-2xx —
 * it is adapted to the controller's Response-shaped contract here, so the render/decide code above is
 * literally the same on both screens.
 */
function mountPhoneGrantCards(opts) {
  const options = opts || {};
  if (typeof document === 'undefined') return null;
  const container = document.getElementById(GRANT_CARD_CONTAINER_ID);
  if (!container) return null;
  if (!_phoneController) {
    _phoneController = createGrantCardsController({
      escHtml: options.escHtml,
      errorNotice: true, // the phone-notice failure line (app.css is never loaded on the phone)
      fetchImpl: async (url, requestOptions) => {
        if (typeof options.api !== 'function') return { ok: false, status: 0, json: async () => ({}) };
        try {
          const body = await options.api(url, requestOptions);
          return { ok: true, status: 200, json: async () => body };
        } catch (error) {
          // HANDLE: the phone's api() rejects with {status, code, payload} — re-shaped, never re-thrown.
          const status = Number(error && error.status) || 0;
          const payload = (error && error.payload) || { code: (error && error.code) || '' };
          return { ok: false, status, json: async () => payload };
        }
      },
    });
  }
  const tick = () => {
    const view = document.getElementById('detail-view');
    const open = !!view && view.classList && typeof view.classList.contains === 'function' && view.classList.contains('active');
    if (!open) { container.innerHTML = ''; container.hidden = true; return; }
    const session = typeof options.getSession === 'function' ? options.getSession() : null;
    _phoneController.sync({
      id: grantSessionIdOf(session), program: _programOf(session), machineName: _sessionMachineOf(session),
      pendingGrants: rowPendingGrantsOf(session),
    }, container).catch(() => { /* expected: sync renders its own failure on the container; the next tick retries */ });
  };
  tick();
  if (_phoneTimer === null) {
    _phoneTimer = setInterval(tick, Number.isFinite(options.intervalMs) ? Math.max(0, Number(options.intervalMs)) : GRANT_CARD_POLL_MS);
  }
  return _phoneTimer;
}

if (typeof module !== 'undefined' && module.exports) {
  // The moved hub-ask names are re-exported from the new script, so every caller and test that reads
  // them off this module is unchanged (the node `require` graph loads the hub-ask module here).
  const hubAsks = require('./grant-card-hub-asks.js');
  module.exports = {
    GRANT_CARD_POLL_MS, GRANT_COUNT_POLL_MS, GRANT_POLL_BACKOFF_MAX_MS, grantPollIntervalFor, GRANT_CARD_DISMISS_MS, GRANT_CARD_DECISIONS, GRANT_CARD_CONTAINER_ID,
    HUB_ASK_DECIDE_URL: hubAsks.HUB_ASK_DECIDE_URL, HUB_ASK_TTL_SEC: hubAsks.HUB_ASK_TTL_SEC, HUB_ASK_VERBS: hubAsks.HUB_ASK_VERBS,
    hubAskVerb: hubAsks.hubAskVerb, hubAskTitle: hubAsks.hubAskTitle, hubAskExpiryText: hubAsks.hubAskExpiryText,
    renderHubAskCards: hubAsks.renderHubAskCards, decideHubAsk: hubAsks.decideHubAsk,
    grantActionSummary: _gu.grantActionSummary, grantFailureText: _gft.grantFailureText,
    grantGroupKey: _gu.grantGroupKey, groupGrants: _gu.groupGrants, grantExpiryText: _gu.grantExpiryText,
    renderGrantCards, bindGrantCards, decideGrant, decideGrantGroup,
    programRoleOf, rowPendingGrantsOf, rowPendingGrantCountOf, grantCardEligible,
    grantSessionIdOf, grantCardsUrlFor, grantCardUrlFor, grantDecisionUrlFor,
    createGrantCardsController, createPendingGrantCounter, pendingGrantCountFor, pendingGrantErrorFor,
    syncProgramGrantCards, mountPhoneGrantCards,
    GRANT_OWNER_SESSION_CODE: _gft.GRANT_OWNER_SESSION_CODE, GRANT_OWNER_SESSION_HINT: _gft.GRANT_OWNER_SESSION_HINT,
    // The shared helpers public/js/core/grant-card-hub-asks.js reaches at call time (globals in the
    // browser, `require` here in node). Exported so that resolution never falls back to its copies.
    _text, _escImpl, _readErrorBody, _rowAttr, _setStatus, _scheduleDismiss,
    // The queued-decision path's own seams, so a unit test can drive one leg at a
    // time (and so finds them exactly where the site inventory says they live).
    _gq, _retryAfterMsOf, _transportRefusal, _decideGrantLive, _queueRefusedDecide,
    _cardQueueOpts, _markQueued, _restoreDecisionButtons, _undoQueued, _queuedEntryOf, _queuedLineText,
    _queueAttrsHtml, _undoButtonHtml, _decisionButtonsHtml, _markDecided, _decisionLine,
  };
}
