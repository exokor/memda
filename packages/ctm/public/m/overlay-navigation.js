(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CTMMobileOverlayNavigation = factory();
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  function createOverlayNavigation({ window: win, overlays }) {
    const history = win.history, location = win.location;
    const nav = { held: 0, pending: false, leaving: false, departureTarget: '', order: [], landUrl: '' };
    let observer = null;

    function beginDeparture() {
      nav.leaving = true;
    }

    function navigate(target) {
      // Document departure owns navigation. Overlay cleanup cannot issue a competing traversal.
      beginDeparture();
      if (nav.pending) {
        nav.departureTarget = target;
        return;
      }
      location.href = target;
    }

    function sync() {
      if (nav.leaving) return;
      const open = overlays.filter((overlay) => overlay.isOpen()).map((overlay) => overlay.id);
      nav.order = nav.order.filter((id) => open.includes(id)).concat(open.filter((id) => !nav.order.includes(id)));
      if (nav.pending) return;
      while (nav.held < nav.order.length) {
        history.pushState({ ctmOverlay: true }, '');
        nav.held += 1;
      }
      if (nav.held > nav.order.length) {
        const back = nav.held - nav.order.length;
        nav.held = nav.order.length;
        nav.pending = true;
        // The destination may carry an old deep-link hash; restore the live URL after traversal.
        nav.landUrl = location.href;
        history.go(-back);
        return;
      }
      // This module OWNS the `{ ctmOverlay: true }` marker on every entry it pushed (`nav.held` counts
      // them), but the page owns the URL and rewrites it with `history.replaceState` on its own hash
      // bookkeeping (`replaceHash` in app.js: `#agent/<id>` when a session opens, `#review&…` for the
      // document viewer). `replaceState(null, …)` discards the state of the entry it rewrites, and the
      // page can do that without any overlay class changing — opening the session the layout already
      // shows adds `active` again, which is a no-op and queues no MutationObserver record, so the push
      // loop above never runs. The back-gesture contract is read from this marker, so re-assert it on
      // the entry we hold instead of assuming the page preserved it.
      if (nav.held > 0 && !(history.state && history.state.ctmOverlay === true)) history.replaceState({ ctmOverlay: true }, '');
    }

    function onPopState() {
      if (nav.leaving) {
        nav.pending = false;
        nav.landUrl = '';
        const target = nav.departureTarget;
        nav.departureTarget = '';
        if (target) location.href = target;
        return;
      }
      if (nav.pending) {
        nav.pending = false;
        if (nav.landUrl && location.href !== nav.landUrl) history.replaceState(history.state, '', nav.landUrl);
        nav.landUrl = '';
        sync();
        return;
      }
      if (nav.held <= 0) return;
      nav.held -= 1;
      const top = overlays.find((overlay) => overlay.id === nav.order[nav.order.length - 1]);
      if (top) top.close();
      sync();
    }

    function onPageShow(event) {
      if (!event.persisted) return;
      nav.leaving = false;
      nav.pending = false;
      nav.departureTarget = '';
      nav.landUrl = '';
      sync();
    }

    function install() {
      if (observer) return;
      win.addEventListener('popstate', onPopState);
      win.addEventListener('pageshow', onPageShow);
      observer = new win.MutationObserver(sync);
      for (const overlay of overlays) {
        const el = win.document.getElementById(overlay.id);
        // Observe `aria-hidden` beside the descriptor's own open/close attribute. A sheet opens and
        // closes through its `hidden` attribute, but the detail view is marked open with
        // `classList.add('active')` — a no-op, and so no mutation record, when it is already open — next
        // to an unconditional `setAttribute('aria-hidden', 'false')`. Without that second attribute a
        // re-open of the session the layout already shows moves no observed attribute, so `sync()` never
        // runs to repair a marker the page's own `replaceHash` discarded.
        if (el) observer.observe(el, { attributes: true, attributeFilter: [...new Set([overlay.attr, 'aria-hidden'])] });
      }
      sync();
    }

    function dispose() {
      observer?.disconnect();
      observer = null;
      win.removeEventListener('popstate', onPopState);
      win.removeEventListener('pageshow', onPageShow);
    }

    return { beginDeparture, navigate, install, dispose };
  }

  return { createOverlayNavigation };
});
