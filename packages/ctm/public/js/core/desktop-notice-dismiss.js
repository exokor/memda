//@provides: CtmDesktopNoticeDismiss
//@needs: CtmNoticeDismiss
// The × for the
// STATIC warning banners that live inside the file-size-frozen public/index.html.
//
// WHY a module and not markup: public/index.html is frozen (lint/file-size-freeze.json, only shrinks),
// so the × cannot be a literal button in the banner's markup. index.html only calls
// `CtmDesktopNoticeDismiss.show(id, { key, label, host })` at the point it would paint the banner;
// this module attaches the × and answers whether the banner is dismissed for its CURRENT content key
// ("hidden iff equal") — a changed key shows it again, no timer.
//
// Every dismissal goes through the ONE shared store (public/js/core/notice-dismiss.js); this module
// owns no storage of its own. A page that never loaded the store degrades to "always show" (the
// banner is never silently swallowed), and a banner with no × still behaves as before.
//
// UMD: `window.CtmDesktopNoticeDismiss` in the browser, `module.exports` for the tests.

(function initDesktopNoticeDismiss(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
  } else if (typeof window !== 'undefined') {
    window.CtmDesktopNoticeDismiss = factory(root);
  } else {
    root.CtmDesktopNoticeDismiss = factory(root);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function desktopNoticeDismissFactory(root) {
  'use strict';

  const STYLE_ID = 'ctm-notice-dismiss-style';

  function doc() {
    if (typeof document !== 'undefined' && document) return document;
    if (root && root.document) return root.document;
    return null;
  }

  /** The shared dismiss store, when this page loaded it (a bare harness has none → no ×, always show). */
  function store() {
    if (root && root.CtmNoticeDismiss) return root.CtmNoticeDismiss;
    return null;
  }

  function normalize(storeImpl, text) {
    if (storeImpl && typeof storeImpl.normalizeKey === 'function') return storeImpl.normalizeKey(text);
    return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  }

  /** The ×'s own style, id-guarded; `notice-rail.js` may inject the same class for the rail. */
  function styleOnce() {
    const d = doc();
    if (!d || !d.getElementById || !d.head) return;
    if (d.getElementById(STYLE_ID)) return;
    const style = d.createElement('style');
    style.id = STYLE_ID;
    style.textContent = '.ctm-notice-dismiss{display:inline-flex;align-items:center;justify-content:center;'
      + 'min-width:24px;min-height:24px;padding:0 4px;border:0;background:transparent;color:inherit;'
      + 'font:inherit;line-height:1;cursor:pointer;opacity:.8}.ctm-notice-dismiss:hover{opacity:1}';
    d.head.appendChild(style);
  }

  function resolveHost(id, opts) {
    if (opts && opts.host) return opts.host;
    const d = doc();
    return d && typeof d.getElementById === 'function' ? d.getElementById(String(id)) : null;
  }

  function dropExisting(host) {
    if (!host || typeof host.querySelector !== 'function') return;
    const existing = host.querySelector('[data-notice-dismiss]');
    if (!existing) return;
    if (typeof existing.remove === 'function') existing.remove();
    else if (existing.parentNode && typeof existing.parentNode.removeChild === 'function') existing.parentNode.removeChild(existing);
  }

  /**
   * Attach the × to a static banner and answer whether it should be visible.
   * @returns {boolean} true when the banner is NOT dismissed for its current content key.
   */
  function show(id, opts) {
    const o = opts || {};
    const host = resolveHost(id, o);
    if (!host) return false;
    const s = store();
    if (!s || typeof s.isDismissed !== 'function' || typeof s.closeButton !== 'function') return true;
    const key = o.key != null ? String(o.key) : normalize(s, host.textContent);
    // A fresh × per content key: a stale button would dismiss the previous occurrence's key.
    dropExisting(host);
    if (s.isDismissed(String(id), key)) return false;
    styleOnce();
    const button = s.closeButton({
      id: String(id),
      key,
      label: o.label != null ? String(o.label) : key,
      onDismiss: () => { host.style.display = 'none'; },
    });
    // Sit at the far edge, the convention every other banner in the strip uses (margin-left:auto).
    if (button && button.style) button.style.marginLeft = 'auto';
    if (typeof host.appendChild === 'function') host.appendChild(button);
    return true;
  }

  /** A producer ending the condition calls this so an identical next occurrence shows. */
  function clear(id) {
    const s = store();
    if (s && typeof s.clear === 'function') s.clear(String(id));
  }

  return { STYLE_ID, show, clear };
});
