//@provides: CtmNoticeDismiss
// The ONE
// shared dismiss store and × button every warning routes through.
//
// WHY one store: the census found ten hand-rolled localStorage keys for the same
// "hide it until its content changes" idea. This module is that idea once: a warning is hidden iff
// `store[id].key === currentKey`, so any change of content shows it again, and a producer
// whose condition ended calls `clear(id)` so an identical next occurrence shows.
//
// Storage is best-effort by construction: every read/write is wrapped in try/catch with an
// in-memory map fallback, so a locked-down browser, a quota error or a corrupt value degrades to
// "dismissed for this page's life" instead of throwing into a warning's render path.
//
// UMD: `window.CtmNoticeDismiss` in the browser, `module.exports` for the tests and node callers
// (the same dual shape its neighbour public/js/core/owner-asks-inbox-dismiss.js uses).

(function initNoticeDismiss(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
  } else if (typeof window !== 'undefined') {
    window.CtmNoticeDismiss = factory(root);
  } else {
    root.CtmNoticeDismiss = factory(root);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function noticeDismissFactory(root) {
  'use strict';

  const STORAGE_KEY = 'ctm.noticeDismissed.v1';
  const MAX_IDS = 200;

  // `storage` is the resolved Storage (or an injected double); null means "no usable storage".
  // `entries` is the authoritative in-memory map, lazily hydrated from storage on first access.
  let storage = null;
  let entries = null;
  // Whether a storage implementation was ever found/usable. Once a read or write proves the
  // storage broken, the map is the only truth for the page's life.
  let memoryOnly = false;
  const listeners = new Set();
  let storageBound = false;

  function resolveStorage() {
    if (storage) return storage;
    if (memoryOnly) return null;
    try {
      if (typeof root !== 'undefined' && root && root.localStorage) storage = root.localStorage;
      else if (typeof localStorage !== 'undefined' && localStorage) storage = localStorage;
    } catch { /* expected: a hostile/absent localStorage is a fact, not a failure */ storage = null; }
    return storage;
  }

  /** The map, hydrated from storage once. A corrupt/unreadable value starts empty, never throws. */
  function ensureEntries() {
    if (entries) return entries;
    entries = new Map();
    const s = resolveStorage();
    if (!s) { memoryOnly = true; return entries; }
    try {
      const raw = s.getItem(STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object') {
        for (const id of Object.keys(parsed)) {
          const value = parsed[id];
          if (value && typeof value === 'object') {
            entries.set(id, { key: value.key == null ? '' : String(value.key), at: Number(value.at) || 0 });
          }
        }
      }
    } catch { /* expected: unreadable/corrupt storage → start empty, keep the map in memory */ }
    return entries;
  }

  /** Evict the oldest ids past MAX_IDS, then persist. A write that fails keeps the map in memory. */
  function persist() {
    const map = ensureEntries();
    if (map.size > MAX_IDS) {
      // Map iteration is insertion order and Array#sort is stable, so ties keep "oldest inserted
      // first" — deterministic eviction even when several dismissals share one millisecond.
      const ordered = [...map.entries()].sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
      for (const [id] of ordered.slice(0, map.size - MAX_IDS)) map.delete(id);
    }
    const s = resolveStorage();
    if (!s) { memoryOnly = true; return; }
    try {
      const out = {};
      for (const [id, value] of map) out[id] = value;
      s.setItem(STORAGE_KEY, JSON.stringify(out));
    } catch { /* expected: quota/denied → dismissal lasts for the page's life */ memoryOnly = true; }
  }

  function notify(id) {
    for (const fn of [...listeners]) {
      try { fn(id); } catch { /* expected: a subscriber must never break the store */ }
    }
  }

  /** One window 'storage' listener for the whole module; bound on the first subscribe. */
  function bindStorage() {
    if (storageBound) return;
    storageBound = true;
    try {
      const target = (typeof window !== 'undefined' && window && typeof window.addEventListener === 'function') ? window : root;
      if (target && typeof target.addEventListener === 'function') {
        target.addEventListener('storage', (event) => {
          // A different key (or a clear) is not ours; another tab's write is re-read on next access.
          if (event && event.key && event.key !== STORAGE_KEY) return;
          entries = null;
          notify(null);
        });
      }
    } catch { /* expected: no window (node/test host) — the store still works in memory */ }
  }

  /** The default content key — the normalised visible text. */
  function normalizeKey(text) {
    return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  }

  function isDismissed(id, key) {
    const entry = ensureEntries().get(String(id));
    return !!entry && entry.key === String(key == null ? '' : key);
  }

  function dismiss(id, key) {
    ensureEntries().set(String(id), { key: String(key == null ? '' : key), at: Date.now() });
    persist();
    notify(String(id));
  }

  function clear(id) {
    const map = ensureEntries();
    const key = String(id);
    if (!map.has(key)) return;
    map.delete(key);
    persist();
    notify(key);
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    bindStorage();
    return () => { listeners.delete(fn); };
  }

  /**
   * The × button. `click → dismiss(id, key); onDismiss?.()`, and it never moves focus away
   * from whatever the owner was doing: `mousedown`'s default (focus + text selection) is
   * suppressed, so clicking × neither focuses the button nor scrolls the rail.
   */
  function closeButton({ id, key, label, onDismiss } = {}) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ctm-notice-dismiss';
    button.setAttribute('data-notice-dismiss', String(id == null ? '' : id));
    button.setAttribute('aria-label', 'Dismiss: ' + String(label == null ? '' : label));
    button.textContent = '×';
    button.addEventListener('mousedown', (event) => {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
    });
    button.addEventListener('click', (event) => {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
      dismiss(id, key);
      if (typeof onDismiss === 'function') {
        try { onDismiss(); } catch { /* expected: a dismiss subscriber must never break the store */ }
      }
    });
    return button;
  }

  /** Test seam: clear listeners/state and optionally inject a Storage double. */
  function _resetForTests(injected) {
    listeners.clear();
    entries = null;
    memoryOnly = false;
    storage = injected === undefined ? null : injected;
    storageBound = false;
    return undefined;
  }

  return {
    STORAGE_KEY,
    MAX_IDS,
    normalizeKey,
    isDismissed,
    dismiss,
    clear,
    subscribe,
    closeButton,
    _resetForTests,
  };
});
