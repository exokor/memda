'use strict';

// The pure helpers behind the Queue
// Builder draft-recovery ladder, plus the one window timer that ladder arms. They live here, not inline
// in public/index.html, so the boot snapshot stays inside its file-size freeze — and
// because release/ownership-registry.json keys the page's timers by ordinal (public/index.html:setTimeout#N),
// so a new timer there renumbers every later row (tests/fda-banner-target.test.js pins the count).
// Nothing here touches the DOM.
(function exposeQueueDraftRecovery(root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMQueueDraftRecovery = api;
})(typeof window !== 'undefined' ? window : globalThis, function createApi(root) {
  // The retry ladder is 1 s, 2 s, 4 s … capped at 30 s.
  function delayMs(attempt) {
    return Math.min(1000 * 2 ** Math.max(0, Number(attempt) || 0), 30000);
  }

  // Fold a snapshot kept from a refused save into the freshly read server list — ids the server
  // does not have are appended in snapshot order, and for a shared id the newer statusUpdatedAt wins
  // (the same rule api-prompts.js applies server-side).
  function mergeUnloadedSnapshot(serverItems, snapshot) {
    const pending = snapshot && Array.isArray(snapshot.items) ? snapshot.items : [];
    const items = Array.isArray(serverItems) ? serverItems.slice() : [];
    const indexById = new Map();
    items.forEach((item, index) => { if (item && item.id) indexById.set(item.id, index); });
    let changed = false;
    for (const item of pending) {
      if (!item || typeof item !== 'object') continue;
      const at = item.id ? indexById.get(item.id) : undefined;
      if (at === undefined) { if (item.id) indexById.set(item.id, items.length); items.push(item); changed = true; continue; }
      const nextTs = Number(item.statusUpdatedAt) || 0;
      const currentTs = Number(items[at] && items[at].statusUpdatedAt) || 0;
      if (nextTs > currentTs) { items[at] = item; changed = true; }
    }
    return { items, changed };
  }

  // The local work a retiring visible owner must not lose — items the last good copy never had,
  // or copies whose statusUpdatedAt is newer than it. Both sides are already-serialized draft items.
  function localChangesSince(lastGoodItems, currentItems) {
    const lastGood = Array.isArray(lastGoodItems) ? lastGoodItems : [];
    const current = Array.isArray(currentItems) ? currentItems : [];
    const byId = new Map();
    for (const item of lastGood) { if (item && item.id) byId.set(item.id, item); }
    return current.filter(item => {
      if (!item || typeof item !== 'object') return false;
      const previous = item.id ? byId.get(item.id) : undefined;
      if (!previous) return true;
      return (Number(item.statusUpdatedAt) || 0) > (Number(previous.statusUpdatedAt) || 0);
    });
  }

  // The recovery backoff timer, a thin wrapper over the page's own setTimeout /
  // clearTimeout (root === window in the page). `scope` is for tests: a harness injects its fake clock
  // so a rung can be driven without a real sleep. Resolved per call, so a swapped global is honoured.
  function timerScope(scope) {
    if (scope && typeof scope.setTimeout === 'function') return scope;
    return root && typeof root.setTimeout === 'function' ? root : globalThis;
  }

  function schedule(fn, ms, scope) { return timerScope(scope).setTimeout(fn, ms); }

  function cancel(handle, scope) {
    if (handle == null) return;
    timerScope(scope).clearTimeout(handle);
  }

  // Owner scope: an unloaded-save snapshot may
  // only be re-applied to the private owner that produced it. `owner.access.continuityKey(lease)` is
  // the page's own stable continuity hash over (origin + instance + principal signature): it survives a
  // same-owner reconnect (a rotated lease, a replaced session object keep the same principal) and
  // differs on an owner switch. Unknown ownership (no current lease, no scope module) yields null so the
  // caller fails closed rather than stamping one owner's text with another owner's identity.
  function ownerScopeSignature(owner) {
    try {
      const key = owner && owner.access && typeof owner.access.continuityKey === 'function'
        ? owner.access.continuityKey(owner.lease) : null;
      return typeof key === 'string' && key ? key : null;
    } catch { return null; }
  }

  // The owner-scope store key an unloaded-save snapshot lives under folds the
  // owner's VERIFIED scope signature together with the session id. Two owners that happen to share a
  // session id therefore never share a slot: one owner's stash cannot overwrite (or be consumed by)
  // another owner's retained work. An unknown ownership — no verified signature, or no session id —
  // yields no key at all.
  function unloadedSnapshotKey(signature, sessionId) {
    if (typeof signature !== 'string' || !signature) return null;
    if (typeof sessionId !== 'string' || !sessionId) return null;
    return `${signature}\u0000${sessionId}`;
  }

  // The ONLY way this page touches the unloaded-save snapshots. Every operation names the
  // owner's verified scope signature AND the session id, and an unknown ownership performs no
  // operation at all: a write is refused, a read answers null, `has` and `delete` answer false. A kept
  // snapshot also carries its own `ownerSignature`, so a later read can prove ownership from the
  // record alone (a retired lease can no longer be asked for its key). `size`/`keys`/`entries` are
  // read-only inspection for tests and never change what `set`/`get`/`has`/`delete` do.
  function createUnloadedSnapshotStore(backing) {
    const store = backing instanceof Map ? backing : new Map();
    return {
      set(signature, sessionId, snapshot) {
        const key = unloadedSnapshotKey(signature, sessionId);
        if (!key) return false;
        store.set(key, { ...(snapshot || {}), ownerSignature: signature });
        return true;
      },
      get(signature, sessionId) {
        const key = unloadedSnapshotKey(signature, sessionId);
        return key && store.has(key) ? store.get(key) : null;
      },
      has(signature, sessionId) {
        const key = unloadedSnapshotKey(signature, sessionId);
        return Boolean(key) && store.has(key);
      },
      delete(signature, sessionId) {
        const key = unloadedSnapshotKey(signature, sessionId);
        return Boolean(key) && store.delete(key);
      },
      size: () => store.size,
      keys: () => [...store.keys()],
      entries: () => [...store.entries()],
    };
  }

  return { delayMs, mergeUnloadedSnapshot, localChangesSince, ownerScopeSignature, unloadedSnapshotKey,
    createUnloadedSnapshotStore, schedule, cancel };
});
