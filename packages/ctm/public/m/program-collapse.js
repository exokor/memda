// Phone program-group collapse.
//
// The SAME store remembers the disclosure
// of a user GROUP (`<details class="phone-group">`, drawn by phoneProgramRowsHtml). A group's default
// is COLLAPSED, so what is stored for a group is the OPEN deviation — its id,
// prefixed `group:` — and nothing at all is stored while the group is collapsed. `groupExpandedMap()` is
// the `{[groupId]: true}` map the renderer's `userGroupExpanded` rule reads; `openIds()` still answers
// the PROGRAM ids only, so app.js's four call sites cannot mistake an open group for an open program.
// One key, one list, one capturing listener for both kinds of disclosure.
//
// The phone draws ONE <details class="phone-program"> per super-agent program (the markup half lives in
// public/js/core/program-group-render.js, `phoneProgramRowsHtml`). Those groups used to be open unless
// a caller named them in `collapsedProgramIds`, and app.js passed nothing -- so every group was always
// open and a phone with several programs opened into a wall of rows.
//
// This module owns the ONE piece of state that decides otherwise: the program ids the user has opened.
// It renders nothing. app.js keeps its line freeze by passing `expandedProgramIds: openIds()` at its
// four call sites (`openIds()` returns a COPY, so the renderer can only read it), and this module
// installs the delegated listener itself.
//
// `toggle` does NOT bubble (MDN), so the listener is a CAPTURING one on `document`: by the time it
// runs, `detail.open` is the DOM's own truth and we record exactly that -- never a re-derived guess.
//
// Classic script: public/m/index.html loads it before /m/app.js, public/m/sw.js precaches it, and
// server/init/12.js carries its bytes in the MOBILE asset epoch. Exposes window.CTMProgramCollapse.
//
// No storage is a supported state. Every access is feature-detected AND wrapped: node's globalThis
// localStorage exists with no getItem at all, and iOS Safari in private mode throws on setItem, so a
// phone whose storage is unusable must still render (groups simply start collapsed every load).
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMProgramCollapse = api;
})(typeof window !== 'undefined' ? window : globalThis, function createProgramCollapseModule(root) {
  'use strict';

  const STORAGE_KEY = 'ctm.mobile.openPrograms';
  const PROGRAM_CLASS = 'phone-program';
  // A GROUP's default is collapsed, so a `group:`-prefixed entry is the
  // group the user OPENED.
  const GROUP_CLASS = 'phone-group';
  const GROUP_PREFIX = 'group:';

  // The store API is a capability test, not a try/catch: `localStorage` can be an object whose methods
  // are missing (node) or whose getters throw (a denied/sandboxed frame).
  function isUsableStorage(storage) {
    return !!storage
      && typeof storage.getItem === 'function'
      && typeof storage.setItem === 'function';
  }

  // null when the caller's storage is unusable, or the ambient one is absent/denied.
  function resolveStorage(candidate) {
    if (candidate !== undefined) return isUsableStorage(candidate) ? candidate : null;
    try {
      return isUsableStorage(root && root.localStorage) ? root.localStorage : null;
    } catch {
      return null; // expected: a denied or sandboxed localStorage getter
    }
  }

  /**
   * PURE. The open program ids in a stored value: a JSON array of non-empty strings, de-duplicated in
   * order. Anything else -- null, '', a corrupt value, another shape -- is no remembered state at all.
   */
  function parseOpenIds(raw) {
    if (typeof raw !== 'string' || !raw) return [];
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return []; // expected: a corrupt or foreign value under our own key
    }
    if (!Array.isArray(parsed)) return [];
    const out = [];
    for (const value of parsed) {
      if (typeof value !== 'string' || !value) continue;
      if (out.indexOf(value) === -1) out.push(value);
    }
    return out;
  }

  /** PURE. The exact string stored for a set (or array) of ids: a JSON array, insertion order kept. */
  function serializeOpenIds(ids) {
    const out = [];
    const list = ids && typeof ids.forEach === 'function' ? ids : [];
    list.forEach((value) => {
      if (typeof value !== 'string' || !value) return;
      if (out.indexOf(value) === -1) out.push(value);
    });
    return JSON.stringify(out);
  }

  /** A group is a `<details class="phone-program">` -- the class phoneProgramRowsHtml writes. */
  function isProgramDetail(node) {
    if (!node || String(node.tagName || '').toUpperCase() !== 'DETAILS') return false;
    const classes = node.classList;
    return !!(classes && typeof classes.contains === 'function' && classes.contains(PROGRAM_CLASS));
  }

  /** The mirror of `isProgramDetail` for the phone's user groups (`<details class="phone-group">`). */
  function isGroupDetail(node) {
    if (!node || String(node.tagName || '').toUpperCase() !== 'DETAILS') return false;
    const classes = node.classList;
    return !!(classes && typeof classes.contains === 'function' && classes.contains(GROUP_CLASS));
  }

  /** The `group:` half of an unprefixed id, or '' (an id that could never come off a group head). */
  function groupIdOf(key) {
    const text = String(key == null ? '' : key);
    return text.slice(0, GROUP_PREFIX.length) === GROUP_PREFIX && text.length > GROUP_PREFIX.length
      ? text.slice(GROUP_PREFIX.length) : '';
  }

  /**
   * The open-id store. `options.storage` overrides the ambient localStorage (tests, and a caller that
   * has a better one); an unusable override is `null`, never a fallback that would silently write
   * somewhere else. The store holds its ids in memory after the first read, so a storage that throws
   * mid-session cannot lose a group the user just opened.
   */
  function createStore(options) {
    const opts = options || {};
    const storage = resolveStorage(opts.storage);
    let ids = null;

    function loaded() {
      if (!ids) ids = new Set(parseOpenIds(storage ? readRaw(storage) : null));
      return ids;
    }

    function readRaw(target) {
      try {
        return target.getItem(STORAGE_KEY);
      } catch {
        return null; // expected: a storage that refuses reads
      }
    }

    function persist() {
      if (!storage) return false;
      try {
        storage.setItem(STORAGE_KEY, serializeOpenIds(ids));
        return true;
      } catch {
        return false; // expected: quota, or a storage that refuses writes in private mode
      }
    }

    /** PURE read: a COPY of the open PROGRAM ids, so no caller can mutate the store by holding it. */
    function openIds() {
      return new Set([...loaded()].filter((key) => !groupIdOf(key)));
    }

    function isOpen(id) {
      return loaded().has(String(id == null ? '' : id));
    }

    /** Records one group's new state (writes through) and returns the copy `openIds()` would. */
    function setOpen(id, open) {
      return commit(String(id == null ? '' : id), open === true);
    }

    /** The GROUP ids the user has OPENED (the only thing a remembered deviation can be). */
    function openGroupIds() {
      const out = [];
      for (const key of loaded()) {
        const groupId = groupIdOf(key);
        if (groupId) out.push(groupId);
      }
      return out;
    }

    /**
     * The map, `{[groupId]: true}` — what `user-groups.js#userGroupExpanded` reads. A group the user
     * closed (or never touched) is simply absent, so the default stays collapsed.
     */
    function groupExpandedMap() {
      const map = {};
      for (const groupId of openGroupIds()) map[groupId] = true;
      return map;
    }

    /**
     * Records one GROUP's new state: collapsed is the default and is stored as NO entry, an open is
     * the deviation (prefixed). Returns the map `groupExpandedMap()` would.
     */
    function setGroupOpen(id, open) {
      const groupId = String(id == null ? '' : id).trim();
      if (!groupId) return groupExpandedMap();
      commit(GROUP_PREFIX + groupId, open === true);
      return groupExpandedMap();
    }

    // The one write: `key` is already prefixed by its caller, and an empty key is never remembered.
    function commit(key, present) {
      const next = loaded();
      if (!key) return new Set(next);
      if (present) next.add(key);
      else next.delete(key);
      persist();
      return new Set(next);
    }

    /** The one `toggle` handler: the DOM's own `open` flag is the value, never a re-derivation. */
    function onToggle(detail) {
      const dataset = (detail && detail.dataset) || {};
      if (isProgramDetail(detail)) {
        setOpen(dataset.programId, detail.open === true);
        return true;
      }
      if (isGroupDetail(detail)) {
        setGroupOpen(dataset.groupId, detail.open === true);
        return true;
      }
      return false;
    }

    return { storage, openIds, isOpen, setOpen, onToggle, openGroupIds, groupExpandedMap, setGroupOpen };
  }

  const store = createStore({}); // the ambient-storage store app.js reads
  const installedHosts = new WeakSet();

  function onToggleEvent(event) {
    store.onToggle(event && event.target);
  }

  /**
   * Idempotent per host: installs the ONE capturing `toggle` listener (capture because `toggle` does
   * not bubble). Returns false for a host that cannot carry one, or that already has it.
   */
  function install(host) {
    const target = host || (typeof document !== 'undefined' ? document : null);
    if (!target || typeof target.addEventListener !== 'function') return false;
    if (installedHosts.has(target)) return false;
    installedHosts.add(target);
    // A `toggle` fired by a `render()`-painted `open` attribute is a no-op write (the value it
    // records is the value the store already had), so a re-render can never flip what the user chose.
    target.addEventListener('toggle', onToggleEvent, true);
    return true;
  }

  const api = {
    STORAGE_KEY, PROGRAM_CLASS, GROUP_CLASS, GROUP_PREFIX,
    parseOpenIds, serializeOpenIds, isProgramDetail, isGroupDetail,
    createStore, install,
    store,
    /** what app.js passes as `expandedProgramIds` (program ids only -- see `openIds`) */
    openIds: () => store.openIds(),
    /** What the renderer's group rule reads (`{[groupId]: true}` for an open group) */
    groupExpandedMap: () => store.groupExpandedMap(),
    /**
     * The app's render WRITES BACK an on-screen OPEN group. The store's only listener is
     * `toggle`, and a `toggle` event is queued as its own task -- so a repaint that lands between the
     * user's click on a group head's `<summary>` and that task detaches the clicked `<details>`, the
     * capturing listener never sees it, and the open would be lost for good (every later repaint draws
     * the group shut, which is exactly what must not happen). A `details.phone-group` is drawn open ONLY from
     * `groupExpandedMap`/the store (program-group-render.js#_phoneGroupHtml#_phoneGroupOpen), so an
     * on-screen open the store does not know about can only be a user gesture whose `toggle` has not run.
     * The render adopts it, and the open then survives every later repaint.
     */
    setGroupOpen: (id, open) => store.setGroupOpen(id, open),
    onToggleEvent,
  };

  install(); // the phone's own document; a no-op in node (no document) and under a second call

  return api;
});
