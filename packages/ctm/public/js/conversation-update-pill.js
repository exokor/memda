// Conv view "Updating…" pill. Desktop only:
// public/index.html loads it; the phone page does not.
//
// The catching-up / refreshing states used to be an in-flow banner in `.conversation-chrome`, which
// shrank the scroller by its own height and showed for sub-second fetches. They now render as a small
// overlay pill at the top-centre of the scroller, absolutely positioned in the scroller's host (so the
// scroller's size never changes), and only when the state is still active after `delayMs` (1 000 ms;
// NN/g: under 1 s, show nothing). The delay is the presentation rule itself, not a retry: a state that
// ends first cancels it. The loading state machine (conversation-loading-state.js) is unchanged; only
// stream-view's presentation of those two states routes here. Every other state keeps its banner.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMConversationUpdatePill = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const DEFAULT_DELAY_MS = 1000;
  const PILL_STATES = Object.freeze(['catching-up', 'refreshing']);
  const TOP_INSET_PX = 8;

  /** True for the loading states that render as the pill instead of a banner. */
  function isPillState(state) {
    return PILL_STATES.indexOf(String(state || '')) >= 0;
  }

  /** "Updating…" plus " (N pending)" when N > 0. */
  function updatePillText(pending) {
    const n = Math.max(0, Math.floor(Number(pending) || 0));
    return 'Updating…' + (n > 0 ? ' (' + n + ' pending)' : '');
  }

  function hostOf(surface) {
    if (!surface) return null;
    return (typeof surface.closest === 'function' && surface.closest('.term-container'))
      || surface.parentElement || surface.parentNode || null;
  }

  function stateOf(surface) {
    if (!surface._ctmUpdatePill) surface._ctmUpdatePill = { el: null, timer: null, text: '', clearTimer: null };
    return surface._ctmUpdatePill;
  }

  function ensureEl(state) {
    if (state.el) return state.el;
    const el = document.createElement('div');
    el.className = 'conversation-update-pill';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.hidden = true;
    state.el = el;
    return el;
  }

  function reveal(surface, state) {
    state.timer = null;
    // A surface hidden meanwhile (Term mode, another tab) has no top edge to sit on.
    if (!surface || surface.isConnected === false || !(Number(surface.clientHeight) > 0)) return false;
    const host = hostOf(surface);
    if (!host || typeof host.appendChild !== 'function') return false;
    const el = ensureEl(state);
    if (el.parentNode !== host) host.appendChild(el);
    el.textContent = state.text;
    if (typeof host.getBoundingClientRect === 'function' && typeof surface.getBoundingClientRect === 'function') {
      const hostRect = host.getBoundingClientRect();
      const viewRect = surface.getBoundingClientRect();
      el.style.top = Math.max(0, Number(viewRect.top) - Number(hostRect.top) + TOP_INSET_PX) + 'px';
      el.style.left = (Number(viewRect.left) - Number(hostRect.left) + Number(viewRect.width) / 2) + 'px';
    }
    el.hidden = false;
    return true;
  }

  /**
   * Show the pill on `surface` (the scroller) after `delayMs` unless hideUpdatePill runs first. A call
   * while the delay is pending or the pill is already up only updates its text: re-presenting the same
   * state never restarts the delay. opts.setTimer / opts.clearTimer are a test seam.
   */
  function showUpdatePill(surface, text, opts = {}) {
    if (!surface || typeof document === 'undefined' || typeof document.createElement !== 'function') return false;
    const state = stateOf(surface);
    state.text = String(text || updatePillText(0));
    if (state.el && !state.el.hidden) {
      if (state.el.textContent !== state.text) state.el.textContent = state.text;
      return true;
    }
    if (state.timer !== null) return true;
    const delayMs = Number.isFinite(Number(opts.delayMs)) ? Number(opts.delayMs) : DEFAULT_DELAY_MS;
    const setTimer = typeof opts.setTimer === 'function' ? opts.setTimer : setTimeout;
    state.clearTimer = typeof opts.clearTimer === 'function' ? opts.clearTimer : clearTimeout;
    state.timer = setTimer(() => reveal(surface, state), delayMs);
    return true;
  }

  /** Cancel a pending pill and hide a shown one. */
  function hideUpdatePill(surface) {
    const state = surface && surface._ctmUpdatePill;
    if (!state) return;
    if (state.timer !== null) {
      (state.clearTimer || clearTimeout)(state.timer);
      state.timer = null;
    }
    if (state.el && !state.el.hidden) state.el.hidden = true;
  }

  function isUpdatePillShown(surface) {
    const state = surface && surface._ctmUpdatePill;
    return !!(state && state.el && !state.el.hidden);
  }

  return {
    DEFAULT_DELAY_MS,
    PILL_STATES,
    hideUpdatePill,
    isPillState,
    isUpdatePillShown,
    showUpdatePill,
    updatePillText,
  };
});
