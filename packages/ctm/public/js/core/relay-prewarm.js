'use strict';

// Hovering
// or keyboard-focusing a BOX session's sidebar row or tab asks the hub to make sure this page's viewer
// link to that box is up, so the click that follows does not wait 1.5–19.7 s on a redial. The page
// sends at most ONE `relay-prewarm` per box per 10 s; the hub throttles again (5 s per box per socket).
// Hover uses `mouseover` (it bubbles, so one delegated listener covers every row) — the throttle makes
// it equivalent to `mouseenter`. Nothing here draws, focuses or changes a view.
(function relayPrewarmModule(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMRelayPrewarm = api.install(root);
}(typeof window !== 'undefined' ? window : null, function relayPrewarmFactory() {
  const PREWARM_TYPE = 'relay-prewarm';
  const PAGE_THROTTLE_MS = 10000;
  const TARGET_SELECTOR = '.session-item[data-session-id], .tab[data-session-id], .recent-item[data-session-id]';

  /**
   * The pure core: `onIntent(sessionId)` sends a prewarm for a box session, ≤ 1 per box per 10 s.
   * `machineOf(id)` returns the box's machine id, or '' for a local session (never prewarmed).
   */
  function createPrewarmer({ now, send, machineOf }) {
    const lastByMachine = new Map();
    function onIntent(sessionId) {
      const id = String(sessionId || '');
      const machine = id ? String(machineOf(id) || '') : '';
      if (!machine) return false;
      const at = Number(now());
      const last = lastByMachine.get(machine);
      if (last != null && at - last < PAGE_THROTTLE_MS) return false;
      lastByMachine.set(machine, at);
      return send({ type: PREWARM_TYPE, id }) !== false;
    }
    return { onIntent };
  }

  function install(page) {
    if (page.CTMRelayPrewarm && typeof page.CTMRelayPrewarm.attach === 'function') return page.CTMRelayPrewarm;
    const machineOf = (id) => {
      const facts = typeof page.sessionMachineFacts === 'function' ? page.sessionMachineFacts : null;
      const state = page._ctmState || null;
      const row = state && state.sessions && typeof state.sessions.get === 'function' ? state.sessions.get(id) : null;
      const f = facts && row ? facts(row) || {} : {};
      return f.machine && f.self !== true ? f.machine : '';
    };
    const send = (frame) => {
      const ws = page._ws;
      if (!ws || ws.readyState !== 1 || typeof ws.send !== 'function') return false;
      try {
        ws.send(JSON.stringify(frame));
        return true;
      } catch {
        // expected: the socket closed between the readyState check and the send; the next hover retries
        return false;
      }
    };
    const prewarmer = createPrewarmer({ now: () => Date.now(), send, machineOf });
    const onEvent = (event) => {
      if (page.document && page.document.hidden) return;
      const target = event && event.target && typeof event.target.closest === 'function' ? event.target.closest(TARGET_SELECTOR) : null;
      if (target && target.dataset) prewarmer.onIntent(target.dataset.sessionId);
    };
    function attach(rootEl) {
      if (!rootEl || typeof rootEl.addEventListener !== 'function' || rootEl._ctmRelayPrewarmAttached) return false;
      rootEl._ctmRelayPrewarmAttached = true;
      rootEl.addEventListener('mouseover', onEvent, { passive: true });
      rootEl.addEventListener('focusin', onEvent);
      return true;
    }
    return { attach, onIntent: prewarmer.onIntent };
  }

  return { PREWARM_TYPE, PAGE_THROTTLE_MS, TARGET_SELECTOR, createPrewarmer, install };
}));
