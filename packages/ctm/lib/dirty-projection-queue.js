'use strict';

function createDirtyProjectionQueue(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const fullReconcileMs = Math.max(1000, Number(options.fullReconcileMs) || 60_000);
  const dirty = new Set();
  let initialized = false;
  let lastFullReconcileAt = 0;
  let marks = 0;
  let projections = 0;
  let fullReconciles = 0;

  function mark(id) {
    const normalized = String(id || '');
    if (!normalized) return false;
    marks += 1;
    const before = dirty.size;
    dirty.add(normalized);
    return dirty.size !== before;
  }

  function markAll(ids) {
    for (const id of ids || []) mark(id);
  }

  function takeBatch(currentIds) {
    const at = now();
    const full = !initialized || at - lastFullReconcileAt >= fullReconcileMs;
    const provider = currentIds && !Array.isArray(currentIds) && typeof currentIds === 'object'
      ? currentIds
      : null;
    const all = () => Array.from(provider?.all ? provider.all() : (currentIds || []), String).filter(Boolean);
    const has = (id) => provider?.has ? provider.has(id) : all().includes(id);
    const selected = full ? all() : [...dirty].filter(has);

    for (const id of selected) dirty.delete(id);
    if (!full) for (const id of [...dirty]) if (!has(id)) dirty.delete(id);
    if (full) {
      initialized = true;
      lastFullReconcileAt = at;
      fullReconciles += 1;
    }
    projections += selected.length;
    return { ids: selected, full, allIds: full ? new Set(selected) : null };
  }

  function take(currentIds) {
    return takeBatch(currentIds).ids;
  }

  function requeue(ids) {
    for (const id of ids || []) dirty.add(String(id));
  }

  function invalidateAll() {
    initialized = false;
    lastFullReconcileAt = 0;
  }

  function status() {
    return {
      dirtyCount: dirty.size,
      marks,
      projections,
      fullReconciles,
      initialized,
      lastFullReconcileAt,
      fullReconcileMs,
    };
  }

  return { mark, markAll, take, takeBatch, requeue, invalidateAll, status };
}

module.exports = { createDirtyProjectionQueue };
