'use strict';
// Phone install of the shared active-row reveal.
(function () {
  const FRESH_MS = 1500; // same window as runtime-20.js _activeSessionPointerActivationIsFresh
  const OPEN_SELECTOR = '[data-open-session], [data-open-session-action], [data-open-worktree-session]';
  let gesture = null;    // { id, at }

  function openIdOf(target) {
    const node = target && target.closest ? target.closest(OPEN_SELECTOR) : null;
    if (!node) return null;
    return node.getAttribute('data-open-session-action')
      || node.getAttribute('data-open-session')
      || node.getAttribute('data-open-worktree-session') || null;
  }
  function record(event) {
    const id = openIdOf(event.target);
    if (id) gesture = { id, at: Date.now() };
  }
  function install() {
    const list = document.getElementById('app-main');
    const api = window.CtmSidebarActiveReveal;
    if (!list || !api) return;
    list.addEventListener('pointerdown', record, { capture: true, passive: true });
    list.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') record(event);
    }, { capture: true, passive: true });
    api.install({
      list,
      getActiveId: () => (typeof window.__ctmMobileActiveSessionId === 'function'
        ? window.__ctmMobileActiveSessionId() : null),
      sidebarOriginFresh: (id) => !!(gesture && gesture.id === id && Date.now() - gesture.at < FRESH_MS),
      findRow: (root, id) => (id == null ? null : root.querySelector(
        `.mobile-view.active .session-row[data-open-session="${CSS.escape(String(id))}"]`)),
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install, { once: true });
  else install();
})();
