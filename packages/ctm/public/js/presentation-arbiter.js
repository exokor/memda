'use strict';

// Client presentation arbiter.
//
// The problem: 40 distinct surfaces can occlude the terminal, several
// mutually stackable, decided by scattered call sites that each poke the DOM directly.
// This module is the single source of truth for "what occludes right now":
//
//   - decidePresentation(state) is a PURE reducer: same input -> same output, no DOM,
//     no globals, no Date.now(). It is the only place cover/rail/modal priority lives.
//   - applyPresentation(decision, dom) is the ONLY code allowed to toggle the cover
//     element, per-session lifecycle overlay, and banner rail in the DOM it is given.
//   - PresentationStore is a tiny imperative wrapper: holds the current input state,
//     exposes updatePresentationState(patch) for detection modules to call, recomputes
//     the decision on every patch, and (if a DOM shell was supplied) applies it.
//
// Detection modules (terminal-input-lock-watchdog, state-transition-hysteresis,
// the reconnect projector) KEEP their debt/
// deadline/tier logic. They now call updatePresentationState(patch) instead of
// writing DOM directly — one family at a time (strangler fig), legacy DOM writer kept
// until a family is fully routed, then deleted in the same commit that finishes routing it.
//
// Priority (exactly one cover at a time):
//   modal > restart/boot-error > connection(stuck|connecting) > session lifecycle
//   (resume-blocked > loading > parking > parked > waking)
// Banners never occlude: they always live in the stacked rail, independent of the cover.

(function initPresentationArbiter(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CtmPresentation = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function presentationArbiterFactory() {

  const CONNECTION_VALUES = new Set(['live', 'connecting', 'stuck', 'restart']);
  // 'degraded': an activation that timed out with a retry action,
  // instead of a stuck "Restoring…" cover. Priority: resume-blocked > loading > degraded >
  // parking > parked > waking (inserted right after 'loading').
  const LIFECYCLE_VALUES = new Set(['active', 'loading', 'resume-blocked', 'degraded', 'parking', 'parked', 'waking']);

  // The shared
  // dismiss store (public/js/core/notice-dismiss.js), when this page loaded it. A bare harness has
  // none, and then removeBanner simply forgets the id, exactly as before.
  function dismissStore() {
    const api = typeof globalThis !== 'undefined' ? globalThis.CtmNoticeDismiss : null;
    return api && typeof api === 'object' ? api : null;
  }

  // The banner rail is body's first IN-FLOW child, so a wrapped multi-line rail pushes
  // #topbar down — but a `position: fixed` element (the phone sidebar drawer, the toast stack, the
  // identity banner, the phone profile menu) is anchored to the VIEWPORT, not the flow, and at the
  // header's bare 44px covered the rail's wrapped lines at phone width. After every rail render,
  // publish its measured height as `--ctm-rail-h` (0px when empty); public/css/app.css adds it to
  // those fixed offsets. A ResizeObserver keeps it current when the text rewraps without a re-render.
  function publishRailHeight(container) {
    const doc = typeof document !== 'undefined' && document ? document : null;
    if (!doc || !doc.documentElement) return;
    const measure = () => {
      let height = 0;
      try { height = Math.max(0, Math.round(container.getBoundingClientRect().height)); }
      catch { /* expected: a bare DOM double (a unit-test harness) has no layout to measure */ }
      try { doc.documentElement.style.setProperty('--ctm-rail-h', height + 'px'); }
      catch { /* expected: a document with no documentElement simply skips the offset */ }
    };
    measure();
    if (container.__ctmRailObserved) return;
    container.__ctmRailObserved = true;
    const view = doc.defaultView || (typeof window !== 'undefined' ? window : null);
    const Resize = view && view.ResizeObserver;
    if (typeof Resize === 'function') {
      try { new Resize(() => measure()).observe(container); }
      catch { /* expected: an element that cannot be observed still gets a per-render measurement */ }
    }
  }

  /**
   * @typedef {Object} PresentationState
   * @property {'live'|'connecting'|'stuck'|'restart'} connection
   * @property {'active'|'loading'|'resume-blocked'|'degraded'|'parking'|'parked'|'waking'} lifecycle
   * @property {Set<string>|Array<{id:string,severity?:string,text?:string,actions?:Array}>} banners
   * @property {string|null} modal
   */

  /**
   * @typedef {Object} PresentationDecision
   * @property {null|{kind:string, reason:string, sessionId?:string}} cover
   * @property {Array<{id:string, severity:string, text?:string, actions?:Array}>} rail
   * @property {null|{id:string}} modal
   */

  function defaultState() {
    return {
      connection: 'live',
      lifecycle: 'active',
      banners: new Set(),
      modal: null,
    };
  }

  function normalizeState(input) {
    const s = input && typeof input === 'object' ? input : {};
    const connection = CONNECTION_VALUES.has(s.connection) ? s.connection : 'live';
    const lifecycle = LIFECYCLE_VALUES.has(s.lifecycle) ? s.lifecycle : 'active';
    const modal = s.modal ? String(s.modal) : null;
    let banners = [];
    if (s.banners instanceof Set) {
      banners = Array.from(s.banners).map((b) => (typeof b === 'string' ? { id: b, severity: 'info' } : b));
    } else if (Array.isArray(s.banners)) {
      banners = s.banners.map((b) => (typeof b === 'string' ? { id: b, severity: 'info' } : b));
    }
    return { connection, lifecycle, banners, modal };
  }

  const LIFECYCLE_COVER_PRIORITY = ['resume-blocked', 'loading', 'degraded', 'parking', 'parked', 'waking'];

  /**
   * PURE reducer. Never touches the DOM, Date.now(), or any global. Given the same
   * PresentationState it always returns the same PresentationDecision.
   * @param {PresentationState} rawState
   * @returns {PresentationDecision}
   */
  function decidePresentation(rawState) {
    const state = normalizeState(rawState);
    let cover = null;

    if (state.modal) {
      cover = { kind: 'modal', reason: 'modal-open' };
    } else if (state.connection === 'restart') {
      cover = { kind: 'restart', reason: 'server-restart' };
    } else if (state.connection === 'stuck') {
      cover = { kind: 'connection', reason: 'connection-stuck' };
    } else if (state.connection === 'connecting') {
      cover = { kind: 'connection', reason: 'connecting' };
    } else if (LIFECYCLE_COVER_PRIORITY.includes(state.lifecycle)) {
      cover = { kind: 'lifecycle', reason: state.lifecycle };
    }

    const modal = state.modal ? { id: state.modal } : null;

    // Banners never occlude — always a rail, independent of cover/modal, deduped by id
    // (later entries in the input win, matching "last writer wins" semantics of the
    // legacy owner-stamp hack this replaces, without needing DOM introspection).
    const seen = new Map();
    for (const b of state.banners) {
      if (!b || !b.id) continue;
      // Carry the dismissal contract through the pure reducer — the rail decides what to paint,
      // but the banner's `dismissible`/`dismissKey` are part of its identity here, not dropped.
      seen.set(b.id, {
        id: b.id,
        severity: b.severity || 'info',
        text: b.text,
        actions: b.actions,
        dismissible: b.dismissible,
        dismissKey: b.dismissKey,
      });
    }
    const rail = Array.from(seen.values());

    return { cover, rail, modal };
  }

  // --- Imperative shell -----------------------------------------------------------------
  // applyPresentation is the ONLY function allowed to set occluding DOM. It is a thin,
  // side-effecting adapter: it diffs the previous decision against the new one and touches
  // only what changed. `dom` is an injected accessor object so this stays testable outside
  // a browser and so index.html only needs to wire concrete selectors once.
  //
  // dom shape (all optional; a missing hook is simply a no-op for that surface):
  //   getCoverContainer(kind) -> Element|null   // where to mount/remove a cover for `kind`
  //   renderCover(decision.cover, container)    // paint cover content into container
  //   removeCover(container)                    // tear a cover down
  //   getRailContainer() -> Element|null
  //   renderRail(rail, container)
  //   getModalContainer() -> Element|null
  //   renderModal(modal, container)
  //   removeModal(container)

  function applyPresentation(decision, dom) {
    dom = dom && typeof dom === 'object' ? dom : {};
    const result = { coverApplied: false, railApplied: false, modalApplied: false };

    if (typeof dom.getCoverContainer === 'function') {
      const container = dom.getCoverContainer(decision.cover ? decision.cover.kind : null);
      if (container && decision.cover && typeof dom.renderCover === 'function') {
        dom.renderCover(decision.cover, container);
        result.coverApplied = true;
      } else if (typeof dom.removeCover === 'function') {
        // The adapter resolves a container only for the
        // family it paints (index.html: connection/restart). When another kind wins -- a
        // per-session lifecycle cover -- there was no container and
        // NEITHER render nor remove ran, so #reconnect-overlay stayed `.active`/'connecting' with
        // the socket open and subscribed. Whatever kind wins, this adapter's own surface must be
        // torn down when it did not win: ask for the family-less container and remove.
        const owned = container || dom.getCoverContainer(null);
        if (owned) dom.removeCover(owned);
      }
    }

    if (typeof dom.getRailContainer === 'function' && typeof dom.renderRail === 'function') {
      const railContainer = dom.getRailContainer();
      if (railContainer) {
        dom.renderRail(decision.rail, railContainer);
        publishRailHeight(railContainer);
        result.railApplied = true;
      }
    }

    if (typeof dom.getModalContainer === 'function') {
      const modalContainer = dom.getModalContainer();
      if (modalContainer) {
        if (decision.modal && typeof dom.renderModal === 'function') {
          dom.renderModal(decision.modal, modalContainer);
          result.modalApplied = true;
        } else if (!decision.modal && typeof dom.removeModal === 'function') {
          dom.removeModal(modalContainer);
        }
      }
    }

    return result;
  }

  // --- Store: holds current input state, recomputes + (optionally) applies on patch -----
  // ONE store for the page. The connection/restart/modal/banner fields
  // are GLOBAL; lifecycle is keyed PER SESSION (each session container owns its own
  // lifecycle cover), and getDecision() answers for the ACTIVE session. A session's own decision
  // (getSessionDecision) is the pure reducer over {global fields + that session's fields}, so a
  // global cover outranks every session's lifecycle cover, active or not.
  // The store-level lifecycle field survives as the fallback for a session with no
  // entry (and for the pre-step-3 single-surface API), so the connection family is unchanged.
  //
  //   updatePresentationState(patch)              global fields (+ upsertBanner/removeBanner)
  //   updateSessionPresentation(id, patch)        {lifecycle, detail}; {} = re-render
  //   setActiveSession(id) / removeSession(id)
  //   getDecision() / getSessionDecision(id) / getState() / getSessionState(id)
  //   onChange(fn)                                fn(activeDecision, {scope, sessionId})
  //   opts.dom                                    global cover shell (applyPresentation)
  //   opts.renderSession(id, decision, entry)     the ONE per-session renderer; called for the
  //                                               patched session, or for every session on a
  //                                               global change (each yields to a global cover)

  function createPresentationStore(opts) {
    opts = opts && typeof opts === 'object' ? opts : {};
    let state = normalizeState(opts.initialState || defaultState());
    let bannerMap = new Map();
    for (const b of state.banners) bannerMap.set(b.id, b);
    let decision = null;
    let activeSessionId = null;
    const sessions = new Map();
    const dom = opts.dom || null;
    const renderSession = typeof opts.renderSession === 'function' ? opts.renderSession : null;
    // REPORT disposition: a throwing renderer is reported through this hook, never allowed to abort
    // the store update or the caller (index.html's _dismissLoadingOverlay runs two lines before the
    // StateSync receipt -- an uncaught render throw there wedges presentation).
    const onRenderError = typeof opts.onRenderError === 'function'
      ? opts.onRenderError
      : (err, ctx) => { try { console.error('[presentation] render failed', ctx && ctx.surface, err); } catch (_) { /* expected: console unavailable in a worker/test host */ } };
    const listeners = [];
    const projectionRenderers = new Map();

    function registerProjectionRenderer(kind, renderer) {
      kind = String(kind || '');
      if (!kind || typeof renderer !== 'function') {
        throw new TypeError('projection renderer requires a kind and function');
      }
      projectionRenderers.set(kind, renderer);
      return () => projectionRenderers.delete(kind);
    }

    function renderProjection(kind, args, context) {
      kind = String(kind || '');
      const renderer = projectionRenderers.get(kind);
      if (!renderer) return { applied: false, reason: 'renderer-unregistered', kind };
      try {
        const value = renderer.apply(context?.thisArg, Array.isArray(args) ? args : []);
        return { applied: true, reason: 'rendered', kind, value };
      } catch (err) {
        onRenderError(err, { surface: 'projection', kind, ...(context || {}) });
        return { applied: false, reason: 'renderer-error', kind, error: err };
      }
    }

    function rawFromInternal(entry) {
      return {
        connection: state.connection,
        lifecycle: entry ? entry.lifecycle : state.lifecycle,
        banners: Array.from(bannerMap.values()),
        modal: state.modal,
      };
    }

    // The connection projector dedupes against the ACTIVE session's own
    // lifecycle cover; this is the one authority for that question (never a DOM query).
    function activeSessionHasLifecycleCover() {
      const lc = activeSessionId != null && sessions.has(activeSessionId) ? sessions.get(activeSessionId).lifecycle : state.lifecycle;
      return lc === "loading" || lc === "resume-blocked" || lc === "degraded" || lc === "parking" || lc === "parked" || lc === "waking";
    }

    function decisionFor(sessionId) {
      return decidePresentation(rawFromInternal(sessions.get(sessionId) || null));
    }

    function paintSession(sessionId) {
      const entry = sessions.get(sessionId);
      if (!renderSession || !entry) return;
      try {
        renderSession(sessionId, decisionFor(sessionId), { lifecycle: entry.lifecycle, detail: entry.detail });
      } catch (err) {
        onRenderError(err, { surface: 'session', sessionId });
      }
    }

    function recompute(change) {
      decision = decisionFor(activeSessionId);
      if (dom) {
        try { applyPresentation(decision, dom); } catch (err) { onRenderError(err, { surface: 'cover', sessionId: activeSessionId }); }
      }
      if (change.scope === 'global') for (const id of sessions.keys()) paintSession(id);
      else if (change.scope === 'session') paintSession(change.sessionId);
      for (const fn of listeners) {
        try { fn(decision, change); } catch (_) { /* expected: listener errors must not break the store */ }
      }
      return decision;
    }

    /**
     * @param {Partial<PresentationState> & {upsertBanner?:object, removeBanner?:string}} patch
     */
    function updatePresentationState(patch) {
      patch = patch && typeof patch === 'object' ? patch : {};
      if ('connection' in patch) state.connection = CONNECTION_VALUES.has(patch.connection) ? patch.connection : state.connection;
      if ('lifecycle' in patch) state.lifecycle = LIFECYCLE_VALUES.has(patch.lifecycle) ? patch.lifecycle : state.lifecycle;
      if ('modal' in patch) state.modal = patch.modal ? String(patch.modal) : null;
      if (patch.upsertBanner && patch.upsertBanner.id) {
        bannerMap.set(patch.upsertBanner.id, patch.upsertBanner);
      }
      if (patch.removeBanner) {
        bannerMap.delete(patch.removeBanner);
        // A producer that removes a warning clears its dismissal, so the next occurrence
        // shows even with identical text. The rail removes banners through here, so this is "the
        // rail does it inside removeBanner".
        const store = dismissStore();
        if (store && typeof store.clear === 'function') {
          try { store.clear(String(patch.removeBanner)); } catch { /* expected: the dismiss store must never break the presentation store */ }
        }
      }
      return recompute({ scope: 'global', sessionId: null });
    }

    /**
     * @param {string} sessionId
     * @param {{lifecycle?:string, detail?:object|null}} patch — an empty
     *   patch re-renders the session (its surface/view changed, its state did not).
     */
    function updateSessionPresentation(sessionId, patch) {
      sessionId = String(sessionId || '');
      if (!sessionId) return decision;
      patch = patch && typeof patch === 'object' ? patch : {};
      let entry = sessions.get(sessionId);
      if (!entry) {
        entry = { lifecycle: 'active', detail: null };
        sessions.set(sessionId, entry);
      }
      if ('lifecycle' in patch && LIFECYCLE_VALUES.has(patch.lifecycle)) entry.lifecycle = patch.lifecycle;
      if ('detail' in patch) entry.detail = patch.detail && typeof patch.detail === 'object' ? patch.detail : null;
      return recompute({ scope: 'session', sessionId });
    }

    function setActiveSession(sessionId) {
      activeSessionId = sessionId ? String(sessionId) : null;
      return recompute({ scope: 'active', sessionId: activeSessionId });
    }

    function removeSession(sessionId) {
      sessionId = String(sessionId || '');
      if (!sessions.delete(sessionId)) return decision;
      return recompute({ scope: 'session', sessionId });
    }

    function getState() {
      const out = rawFromInternal(null);
      out.activeSessionId = activeSessionId;
      out.sessions = {};
      for (const [id, entry] of sessions) out.sessions[id] = { lifecycle: entry.lifecycle, detail: entry.detail };
      return out;
    }
    function getSessionState(sessionId) {
      const entry = sessions.get(String(sessionId || ''));
      return entry ? { lifecycle: entry.lifecycle, detail: entry.detail } : null;
    }
    function getDecision() { return decision; }
    function getSessionDecision(sessionId) { return decisionFor(String(sessionId || '')); }
    function onChange(fn) { if (typeof fn === 'function') listeners.push(fn); }

    // A dismissal — this tab's ×, or another tab's `storage` event — must hide its
    // banner, so the store re-derives and repaints through the rail. The reducer stays pure; the
    // is-dismissed filter lives in public/js/core/notice-rail.js.
    const dismissApi = dismissStore();
    if (dismissApi && typeof dismissApi.subscribe === 'function') {
      try {
        dismissApi.subscribe(() => { recompute({ scope: 'global', sessionId: null }); });
      } catch { /* expected: a dismiss subscription is advisory — never break store construction */ }
    }

    recompute({ scope: 'global', sessionId: null }); // paint the initial state immediately so a fresh store never leaves stale DOM

    return {
      updatePresentationState, updateSessionPresentation, setActiveSession, removeSession,
      getState, getSessionState, getDecision, getSessionDecision, activeSessionHasLifecycleCover, onChange,
      registerProjectionRenderer, renderProjection,
    };
  }

  return {
    defaultState,
    normalizeState,
    decidePresentation,
    applyPresentation,
    createPresentationStore,
  };
});
