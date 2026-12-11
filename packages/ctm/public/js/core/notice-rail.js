//@provides: CtmNoticeRail
// The
// presentation rail's renderer, moved out of the file-size-frozen public/index.html.
//
// WHAT MOVED: the exact inline `getRailContainer` / `renderRail` that public/index.html wired into
// the presentation arbiter (`CtmPresentation.createPresentationStore({ dom: { … } })`), same
// classes, same `role="status"`, same "inserted as body's first child" mounting. index.html now
// calls `window.CtmNoticeRail.getContainer()` / `window.CtmNoticeRail.render(rail, container)`, so
// the file only shrinks.
//
// WHAT IS NEW:
//   * one × per banner, via the shared store (`CtmNoticeDismiss.closeButton`), for every banner
//     whose `dismissible !== false`; a banner whose current content key is dismissed is not painted
//     (any content change shows it again);
//   * an action whose `onClick` returns a Promise disables its button and shows `pendingLabel`
//     (default "Checking…") until it settles; a rejection writes `Failed: <message>` on the line.
//     Both live in module-level Maps keyed `bannerId#actionIndex`, because the arbiter recomputes
//     and `render` rebuilds the DOM on every change — the state must outlive the nodes.
//
// UMD: `window.CtmNoticeRail` in the browser, `module.exports` for the tests.

(function initNoticeRail(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
  } else if (typeof window !== 'undefined') {
    window.CtmNoticeRail = factory(root);
  } else {
    root.CtmNoticeRail = factory(root);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function noticeRailFactory(root) {
  'use strict';

  const STYLE_ID = 'ctm-presentation-rail-style';
  const DEFAULT_PENDING_LABEL = 'Checking…';

  // Pending/failure flags survive a render rebuild: `${bannerId}#${actionIndex}` → truthy entry.
  // A failure remembers the banner text it was raised for, so the next upsert (a producer's new
  // text) clears it — "until the next upsert".
  const pendingActions = new Map();
  const failedActions = new Map();

  // The last rail/container render() painted, so a settled promise can repaint the same surface
  // without the arbiter having to hand them back.
  let lastRail = [];
  let lastContainer = null;

  function doc() {
    if (typeof document !== 'undefined' && document) return document;
    if (root && root.document) return root.document;
    return null;
  }

  /** The shared dismiss store, when this page loaded it (a bare harness has none → no ×). */
  function dismissStore() {
    if (root && root.CtmNoticeDismiss) return root.CtmNoticeDismiss;
    return null;
  }

  /** Key: the banner's explicit incident key, else its normalised text. */
  function bannerKey(banner) {
    if (banner && banner.dismissKey) return String(banner.dismissKey);
    const store = dismissStore();
    const normalize = store && typeof store.normalizeKey === 'function' ? store.normalizeKey : (t) => String(t == null ? '' : t).replace(/\s+/g, ' ').trim();
    return normalize(banner && banner.text);
  }

  function isHidden(banner, key) {
    const store = dismissStore();
    if (!store || typeof store.isDismissed !== 'function') return false;
    return store.isDismissed(String(banner.id), key);
  }

  function actionKey(bannerId, index) {
    return String(bannerId) + '#' + index;
  }

  function styleOnce() {
    const d = doc();
    if (!d || !d.getElementById || !d.head) return;
    if (d.getElementById(STYLE_ID)) return;
    const style = d.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      // Moved verbatim out of public/js/screenshot-pickup-ui.js `styleOnce()`: the rail's
      // own styles travel with the rail, and the × joins them.
      '.ctm-presentation-rail{display:flex;flex-direction:column;font-size:12.5px}',
      '.ctm-presentation-rail-line{display:flex;gap:10px;align-items:center;justify-content:center;padding:6px 12px;background:rgba(224,175,104,.18);color:var(--yellow,#e0af68);border-bottom:1px solid var(--yellow,#e0af68)}',
      '.ctm-presentation-rail-line[data-severity="error"]{background:rgba(247,118,142,.18);color:var(--red,#f7768e);border-bottom-color:var(--red,#f7768e)}',
      '.ctm-presentation-rail-action{font:inherit;padding:2px 8px;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer}',
      '.ctm-presentation-rail-action[disabled]{opacity:.6;cursor:default}',
      '.ctm-notice-dismiss{display:inline-flex;align-items:center;justify-content:center;min-width:24px;min-height:24px;padding:0 4px;border:0;background:transparent;color:inherit;font:inherit;line-height:1;cursor:pointer;opacity:.8}',
      '.ctm-notice-dismiss:hover{opacity:1}',
    ].join('\n');
    d.head.appendChild(style);
  }

  function getContainer() {
    const d = doc();
    if (!d || !d.body) return null;
    let el = d.getElementById ? d.getElementById('ctm-presentation-rail') : null;
    if (!el) {
      el = d.createElement('div');
      el.id = 'ctm-presentation-rail';
      el.className = 'ctm-presentation-rail';
      el.setAttribute('role', 'status');
      if (typeof d.body.insertBefore === 'function') d.body.insertBefore(el, d.body.firstChild || null);
      else d.body.appendChild(el);
    }
    styleOnce();
    return el;
  }

  /** The failure line for this banner, or null. Cleared as soon as the banner's text changes. */
  function failureFor(banner, index) {
    const entry = failedActions.get(actionKey(banner.id, index));
    if (!entry) return null;
    if (entry.text !== String(banner.text == null ? '' : banner.text)) {
      failedActions.delete(actionKey(banner.id, index));
      return null;
    }
    return entry.message;
  }

  function paint() {
    if (lastContainer) render(lastRail, lastContainer);
  }

  function setFailure(banner, index, error) {
    const message = error && error.message ? error.message : String(error == null ? 'unknown error' : error);
    failedActions.set(actionKey(banner.id, index), {
      text: String(banner.text == null ? '' : banner.text),
      message: 'Failed: ' + message,
    });
    paint();
  }

  function runAction(banner, index, act, fn) {
    const key = actionKey(banner.id, index);
    if (pendingActions.has(key)) return;
    let result;
    try { result = typeof fn === 'function' ? fn() : undefined; }
    catch (error) { setFailure(banner, index, error); return; }
    if (!result || typeof result.then !== 'function') return;
    pendingActions.set(key, true);
    paint();
    result.then(
      () => { pendingActions.delete(key); paint(); },
      (error) => { pendingActions.delete(key); setFailure(banner, index, error); },
    );
  }

  /**
   * Paint `rail` into `container`. Same markup as the inline renderRail it replaces,
   * plus the × and the pending/failure action state.
   */
  function render(rail, container) {
    if (!container) return;
    const d = doc();
    if (!d || typeof d.createElement !== 'function') return;
    lastRail = Array.isArray(rail) ? rail : [];
    lastContainer = container;
    styleOnce();
    container.textContent = '';
    const liveKeys = new Set();
    for (const banner of lastRail) {
      if (!banner || !banner.id) continue;
      const key = bannerKey(banner);
      if (isHidden(banner, key)) continue;
      const row = d.createElement('div');
      row.className = 'ctm-presentation-rail-line';
      row.setAttribute('data-rail-id', String(banner.id));
      if (banner.severity) row.setAttribute('data-severity', String(banner.severity));
      const actions = Array.isArray(banner.actions) ? banner.actions : [];
      // Failure text is per-action; the line shows the first one still matching the banner text.
      let failure = null;
      for (let i = 0; i < actions.length; i += 1) {
        liveKeys.add(actionKey(banner.id, i));
        if (failure == null) failure = failureFor(banner, i);
      }
      const msg = d.createElement('span');
      msg.className = 'ctm-presentation-rail-text';
      msg.textContent = failure != null ? failure : String(banner.text || '');
      row.appendChild(msg);
      actions.forEach((rawAction, index) => {
        const act = rawAction && typeof rawAction === 'object' ? rawAction : {};
        const btn = d.createElement('button');
        btn.type = 'button';
        btn.className = 'ctm-presentation-rail-action';
        const isPending = pendingActions.has(actionKey(banner.id, index));
        btn.textContent = isPending ? String(act.pendingLabel || DEFAULT_PENDING_LABEL) : String(act.label || 'Fix');
        if (isPending) btn.disabled = true;
        const fn = act.onClick;
        btn.addEventListener('click', () => { runAction(banner, index, act, fn); });
        row.appendChild(btn);
      });
      if (banner.dismissible !== false) {
        const store = dismissStore();
        if (store && typeof store.closeButton === 'function') {
          row.appendChild(store.closeButton({
            id: String(banner.id),
            key,
            label: String(banner.text || ''),
            onDismiss: () => { paint(); },
          }));
        }
      }
      container.appendChild(row);
    }
    // Drop state for banners/actions no longer on the rail, so the maps cannot grow unbounded.
    for (const key of [...pendingActions.keys()]) if (!liveKeys.has(key)) pendingActions.delete(key);
    for (const key of [...failedActions.keys()]) if (!liveKeys.has(key)) failedActions.delete(key);
  }

  function _resetForTests() {
    pendingActions.clear();
    failedActions.clear();
    lastRail = [];
    lastContainer = null;
  }

  return {
    render,
    getContainer,
    _resetForTests,
  };
});
