'use strict';
// public/m/machine-surface-lifecycle.js — the phone first-paint lifecycle.
//
// The phone "More" page paints the Machines card on every More re-render, but the section it paints is a
// SURFACE with its own lifecycle: `render(container)` draws from the state it already holds, and `load()`
// fetches (/api/machines, /api/machine-self, /api/host/stats, /api/access/status) through the
// authenticated `api` the page injected. Only the manual refresh, the pool-event seam and the test seam
// ever called `load()`, so the first paint on the More tab showed whatever the surface had — nothing —
// and the Internet-access fact stayed "Unknown" until an unrelated event refreshed it.
//
// This module is that missing step, and nothing else: paint, then run the surface's OWN initial load once
// per surface instance. It never fetches anything itself, never touches storage, and never retries: a
// failed first load is reported through the surface's existing error state (its banner, its toast) and
// retried by the operator's own refresh control, while later paints keep rendering the same state.
(function (root) {
  // One entry per surface instance: a paint after the first must not start a second initial load, and a
  // surface that is mid-load or already loaded is left alone (its own `loading`/`loaded` flags).
  var attempted = new WeakSet();

  function render(surface, container) {
    var node = (surface && typeof surface.render === 'function') ? surface.render(container) : null;
    if (!surface || typeof surface.load !== 'function') return node;
    var state = surface.state || {};
    if (attempted.has(surface) || state.loaded || state.loading) return node;
    attempted.add(surface);
    try {
      Promise.resolve(surface.load({ silent: true })).catch(function (error) {
        // HANDLED: the surface owns its failure surface (state.error + its own banner/toast) and the
        // next paint must NOT retry — `attempted` already holds this instance. Returning the error keeps
        // the rejection observed (no unhandled-rejection noise) without inventing a second channel.
        return error;
      });
    } catch (error) {
      // A synchronously throwing load is the same fact as a rejected one: the surface keeps its own
      // error state, and the first paint still returns the node it rendered.
      return node;
    }
    return node;
  }

  root.CtmMachineSurfaceLifecycle = { render: render };
})(typeof window !== 'undefined' ? window : globalThis);
