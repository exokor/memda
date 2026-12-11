'use strict';

// The transcript window's
// request shape and validator plumbing, its freshness marker, and THE one return-path revalidation:
//   detailMessageWindowParams / detailMessageWindowSignature — ONE window's
//                   request-shaping params, and the client-side IDENTITY a held validator is keyed by.
//   fetchSessionMessagesPage / loadSessionMessagesWindow — the conditional read and
//                   the turn-anchor walk, both keyed by that window identity.
//   revalidateActiveTranscript — the single return path ('visible' |
//                   'pageshow-persisted' | 'load' | 'open') a 304 leaves every row alone for.
//   setTranscriptFreshness — the ONLY writer of #detail-freshness.
// This module owns NO app state: app.js injects the app-level operations (the phone-presence.js
// pattern), so behaviour is identical to the code that used to live in public/m/app.js.
(function exposeMobileTranscriptFreshness(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMMobileTranscriptFreshness = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createTranscriptFreshnessModule() {
  // The transcript window's page sizes, caps and read budget. Source constants on purpose.
  const MOBILE_DETAIL_MESSAGE_PAGE_LIMIT = 80;
  const MOBILE_DETAIL_TURN_PAGE_LIMIT = 8;
  const MOBILE_DETAIL_MAX_MESSAGES = 180;
  const MOBILE_DETAIL_MAX_BYTES = 256 * 1024;
  const MOBILE_DETAIL_REQUEST_TIMEOUT_MS = 15 * 1000;
  const MOBILE_DETAIL_TURN_ANCHOR_MAX_PAGES = 4;

  function createTranscriptFreshness(deps = {}) {
    const getState = typeof deps.getState === 'function' ? deps.getState : () => ({});
    const isDetailOpen = typeof deps.isDetailOpen === 'function' ? deps.isDetailOpen : () => false;
    const getDocument = typeof deps.getDocument === 'function' ? deps.getDocument : () => (typeof document === 'undefined' ? null : document);
    const loadMessages = typeof deps.loadMessages === 'function' ? deps.loadMessages : () => Promise.resolve();
    const api = typeof deps.api === 'function' ? deps.api : () => Promise.reject(new Error('api unavailable'));
    const getLease = typeof deps.getLease === 'function' ? deps.getLease : () => null;
    const isPrivateReady = typeof deps.isPrivateReady === 'function' ? deps.isPrivateReady : () => false;
    const isLeaseCurrent = typeof deps.isLeaseCurrent === 'function' ? deps.isLeaseCurrent : () => false;
    const leaseChangedError = typeof deps.leaseChangedError === 'function' ? deps.leaseChangedError : () => new Error('private scope changed');
    const normalizePayload = typeof deps.normalizePayload === 'function' ? deps.normalizePayload : (page) => page;
    const pageNeedsTurnAnchor = typeof deps.pageNeedsTurnAnchor === 'function' ? deps.pageNeedsTurnAnchor : () => false;
    const lastPromptBoundaryIndex = typeof deps.lastPromptBoundaryIndex === 'function' ? deps.lastPromptBoundaryIndex : () => -1;

    function detailMessageWindowParams(offset, mode) { return { offset, limit: mode === 'messages' ? MOBILE_DETAIL_MESSAGE_PAGE_LIMIT : MOBILE_DETAIL_TURN_PAGE_LIMIT, mode, ...(mode === 'turns' ? { compact: 'conversation', max_messages: MOBILE_DETAIL_MAX_MESSAGES, max_bytes: MOBILE_DETAIL_MAX_BYTES } : {}) }; } // ONE transcript window's request-shaping params, in URL order
    function detailMessageWindowSignature(params) { return Object.keys(params).sort().map((key) => `${key}=${params[key]}`).join('&'); } // The window's client-side IDENTITY — every param, sorted `k=v`, `&`-joined; `id`/`nocache` are excluded BY CONSTRUCTION, so a held validator is sent only when the window it belongs to IS this window

    async function fetchSessionMessagesPage(card, offset, fresh, paginationMode = 'turns', signal = null, lease = getLease(), etag = '') {
      if (!isPrivateReady() || !isLeaseCurrent(lease)) throw leaseChangedError();
      const mode = paginationMode === 'messages' ? 'messages' : 'turns';
      const params = detailMessageWindowParams(offset, mode);
      const query = Object.keys(params).map((key) => `&${key}=${encodeURIComponent(params[key])}`).join('');
      const data = await api(`/api/session/messages?id=${encodeURIComponent(card.id)}${query}${fresh}`, { signal, timeoutMs: MOBILE_DETAIL_REQUEST_TIMEOUT_MS, transcriptConditional: true, ...(etag ? { etag } : {}) }); // The transport puts the validator on the wire by hand, keeps cache:'no-store', and answers {notModified, etag, page}. EVERY transcript read rides this shape — with no validator the 200's own ETag is still the only way the phone ever learns what to revalidate with.
      if (!isLeaseCurrent(lease)) throw leaseChangedError();
      if (data?.notModified) return { notModified: true, etag: data.etag || null, page: null };
      return { notModified: false, etag: data?.etag || null, page: normalizePayload(data?.page) };
    }

    async function loadSessionMessagesWindow(card, opts = {}) {
      const lease = opts.lease || getLease();
      if (!isPrivateReady() || !isLeaseCurrent(lease)) throw leaseChangedError();
      const fresh = opts.fresh ? '&nocache=1' : '';
      const paginationMode = opts.paginationMode === 'messages' ? 'messages' : 'turns';
      // The held validator belongs to ONE window — send it for that exact window only; any
      // other window (a different mode/limit/offset, or a forced-fresh read) is an unconditional request.
      const firstEtag = !fresh && getState().detail.etag && getState().detail.windowSig === detailMessageWindowSignature(detailMessageWindowParams(0, paginationMode)) ? getState().detail.etag : '';
      const first = await fetchSessionMessagesPage(card, 0, fresh, paginationMode, opts.signal, lease, firstEtag);
      if (first.notModified) return { messages: [], page: null, etag: first.etag, notModified: true }; // 304 — the rows on screen ARE this window, so nothing is applied
      if (!isLeaseCurrent(lease)) return { messages: [], page: first.page };
      let messages = first.page.messages;
      if (!pageNeedsTurnAnchor(messages, first.page)) return { messages, page: first.page, etag: first.etag };

      let page = first.page;
      let offset = Number(page.nextOffset || 0);
      if (!Number.isFinite(offset) || offset <= 0) offset = messages.length;
      for (let pageCount = 0; page.hasMore && pageCount < MOBILE_DETAIL_TURN_ANCHOR_MAX_PAGES; pageCount += 1) {
        const olderPage = (await fetchSessionMessagesPage(card, offset, fresh, paginationMode, opts.signal, lease)).page;
        if (!isLeaseCurrent(lease)) return { messages: [], page: first.page };
        if (getState().activeSession?.id !== card.id) return { messages, page };
        const olderMessages = olderPage?.messages || [];
        const anchorIndex = lastPromptBoundaryIndex(olderMessages);
        if (anchorIndex >= 0) {
          return { messages: olderMessages.slice(anchorIndex).concat(messages), page: first.page };
        }
        messages = olderMessages.concat(messages);
        page = olderPage || page;
        const nextOffset = Number(page.nextOffset || 0);
        if (!olderMessages.length || nextOffset <= offset) break;
        offset = nextOffset;
      }
      return { messages, page: first.page, etag: first.etag };
    }

    function setTranscriptFreshness(next) { const el = getDocument().getElementById('detail-freshness'); if (!el) return; el.dataset.freshness = next; el.textContent = next === 'checking' ? 'Checking for new messages…' : ''; el.hidden = next !== 'checking'; if (next === 'failed' && typeof console !== 'undefined' && typeof console.debug === 'function') console.debug('[transcript-freshness] check failed — nothing is painted'); } // The freshness marker's ONLY writer; a BACKGROUND check failure is NOT a warning — 'failed' paints nothing (no text, hidden) and the console is the trace; only 'checking' is ever visible
    async function revalidateActiveTranscript(reason = 'open') { // THE one return path — all four triggers ('visible' | 'pageshow-persisted' | 'load' | 'open') land here; it owns no timer (loadMessages coalesces), a 304 leaves every row alone, a 200 applies IN PLACE (forceBottom:false; renderUnifiedTimeline restores the reading anchor itself), and 'load' is the first open since this page load.
      const state = getState();
      const card = state.activeSession;
      if (!card || !isDetailOpen() || getDocument().visibilityState !== 'visible') return 'skipped'; // No fetch while hidden
      if (state.detail.verified) return 'not-modified'; // already checked in this visible stretch, and nothing could have changed
      const sessionId = card.id; setTranscriptFreshness('checking');
      let outcome = 'error';
      try { outcome = await loadMessages(card, { background: reason !== 'load', forceBottom: false }) || 'error'; } catch { outcome = 'error'; } // RETHROW-free by design: the return path only classifies, and 'failed' is the marker for it
      if (getState().activeSession?.id !== sessionId) return 'skipped'; // moved off this session mid-flight: its own open owns the marker
      // A transient failure armed the
      // re-run, so the read is not settled and the pill keeps the 'checking' painted above.
      if (outcome === 'pending') return 'pending';
      if (outcome === 'error') { setTranscriptFreshness('failed'); return 'error'; }
      setTranscriptFreshness(getState().detail.verified ? 'verified' : 'checking'); // a syncing 200 applies rows but carries no validator: still unverified
      return outcome === 'not-modified' ? 'not-modified' : 'updated';
    }

    return {
      detailMessageWindowParams, detailMessageWindowSignature,
      fetchSessionMessagesPage, loadSessionMessagesWindow, setTranscriptFreshness, revalidateActiveTranscript,
      MOBILE_DETAIL_MESSAGE_PAGE_LIMIT, MOBILE_DETAIL_TURN_PAGE_LIMIT, MOBILE_DETAIL_MAX_MESSAGES, MOBILE_DETAIL_MAX_BYTES,
      MOBILE_DETAIL_REQUEST_TIMEOUT_MS, MOBILE_DETAIL_TURN_ANCHOR_MAX_PAGES,
    };
  }

  return {
    createTranscriptFreshness,
    MOBILE_DETAIL_MESSAGE_PAGE_LIMIT, MOBILE_DETAIL_TURN_PAGE_LIMIT, MOBILE_DETAIL_MAX_MESSAGES, MOBILE_DETAIL_MAX_BYTES,
    MOBILE_DETAIL_REQUEST_TIMEOUT_MS, MOBILE_DETAIL_TURN_ANCHOR_MAX_PAGES,
  };
});
