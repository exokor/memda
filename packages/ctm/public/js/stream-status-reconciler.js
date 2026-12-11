(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CTMStreamStatusReconciler = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function createStreamStatusReconciler(opts) {
    opts = opts || {};
    const latest = new Map();
    const dirty = new Set();
    let orderDirty = false;
    let hiddenDirty = false;

    function ingest(update) {
      const id = String(update && (update.ctmSessionId || update.sessionId) || '');
      const status = String(update && (update.newStatus || update.status) || '');
      if (!id || !status) return false;
      const previous = latest.get(id);
      latest.set(id, { ...update, sessionId: id, status });
      if (previous && previous.status === status && previous.lastActivity === update.lastActivity) return false;
      dirty.add(id);
      orderDirty = true;
      hiddenDirty = true;
      return true;
    }

    function flushVisible(patch) {
      const ids = Array.from(dirty);
      dirty.clear();
      for (const id of ids) patch(id, latest.get(id));
      return ids;
    }

    function flushVisibleSlice(patch, budget) {
      const ids = Array.from(dirty);
      let index = 0;
      const run = (ctx) => {
        const shouldYield = ctx && typeof ctx.shouldYield === 'function'
          ? ctx.shouldYield
          : () => false;
        while (index < ids.length) {
          if (index > 0 && shouldYield()) return run;
          const id = ids[index++];
          if (!dirty.delete(id)) continue;
          patch(id, latest.get(id));
        }
        return null;
      };
      return run(budget || {});
    }

    function takeOrderDirty() { const value = orderDirty; orderDirty = false; return value; }
    function takeHiddenDirty() { const value = hiddenDirty; hiddenDirty = false; return value; }

    return { ingest, flushVisible, flushVisibleSlice, takeOrderDirty, takeHiddenDirty, latest, snapshot: () => ({ dirty: dirty.size, orderDirty, hiddenDirty }) };
  }

  return { createStreamStatusReconciler };
});
