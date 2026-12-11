'use strict';

(function initSessionSurfaceRuntime(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CtmSessionSurfaceRuntime = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createSessionSurfaceRuntimeModule() {
  'use strict';

  function createSessionSurfaceRuntime(adapters) {
    adapters = adapters && typeof adapters === 'object' ? adapters : {};
    const setHidden = typeof adapters.setHidden === 'function' ? adapters.setHidden : null;
    const focus = typeof adapters.focus === 'function' ? adapters.focus : null;
    const afterPaint = typeof adapters.afterPaint === 'function' ? adapters.afterPaint : null;
    const release = typeof adapters.releaseRenderer === 'function' ? adapters.releaseRenderer : null;
    const surfaces = new Map();
    let selected = null;
    let lastNotification = null;

    function isWarm(surface) {
      return Boolean(surface && surface.live === true);
    }

    function register(surface) {
      if (!surface || !surface.id) return false;
      const entry = {
        id: String(surface.id),
        surface,
        live: surface.live === true,
      };
      surfaces.set(entry.id, entry);
      return true;
    }

    function remove(id) {
      const key = String(id);
      const removed = surfaces.delete(key);
      if (removed && selected === key) selected = null;
      return removed;
    }

    function markLive(id, live) {
      const surface = surfaces.get(String(id));
      if (!surface) return false;
      surface.live = live === true;
      return true;
    }

    function hasWarm(id) {
      return isWarm(surfaces.get(String(id)));
    }

    function has(id) {
      return surfaces.has(String(id));
    }

    // Hides every OTHER registered surface regardless of warm/cold — a stale
    // cold surface left `.active` by the legacy resume path must be cleared too, or
    // re-selecting the warm target never un-hides it.
    function applySetHidden(key) {
      if (!setHidden) return;
      for (const surface of surfaces.values()) {
        setHidden(surface.surface, surface.id !== key);
      }
    }

    function select(id) {
      const key = String(id);
      const target = surfaces.get(key);
      if (!isWarm(target)) return { selected: false, reason: 'not-warm' };
      if (selected === key) {
        applySetHidden(key);
        return { selected: true, id: key, previousId: key, idempotent: true };
      }

      const previousId = selected;
      selected = key;
      applySetHidden(key);
      if (focus) focus(target.surface);
      if (afterPaint) {
        const notification = Object.freeze({ id: key, previousId });
        const callback = function afterSurfaceSelectionPaint() {
          lastNotification = notification;
          return notification;
        };
        Object.defineProperty(callback, 'context', {
          value: notification,
          enumerable: true,
        });
        afterPaint(callback);
      }
      return { selected: true, id: key, previousId };
    }

    // sync(id) is the cold path's entry point into the same one-owner presentation:
    // it does not require the target to be warm (a cold/recreated surface calls this
    // after the legacy resume path has finished mounting it), never focuses, and never
    // schedules the warm afterPaint continuation.
    function sync(id) {
      const key = String(id);
      const previousId = selected;
      selected = key;
      applySetHidden(key);
      return { selected: true, id: key, previousId, synced: true };
    }

    function selectedId() {
      return selected;
    }

    function releaseRenderer(id) {
      const surface = surfaces.get(String(id));
      if (!surface) return { released: false, reason: 'not-registered' };
      if (release) release(surface.surface);
      return { released: true, id: surface.id };
    }

    function snapshot() {
      return {
        selectedId: selected,
        lastNotification: lastNotification ? { ...lastNotification } : null,
        surfaces: Array.from(surfaces.values(), function toSnapshot(surface) {
          return { id: surface.id, live: surface.live };
        }),
      };
    }

    return {
      register, remove, markLive, hasWarm, has, select, sync, selectedId, releaseRenderer, snapshot,
    };
  }

  return { createSessionSurfaceRuntime };
});
