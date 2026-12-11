//@provides: DisclosureState, recordIdentity, recordAlias, hostAttrs, stampDom, remember, isOpen, apply, bind
// needs: none. (No `//@needs:` line: bin/client-globals-lint.js parses the directive as
// `@needs:\s*(.*)$` with `m`, so an empty list swallows the file's NEXT line as a symbol name —
// "//@needs:" followed by a comment line fails the lint with "@needs '//'". A module with no needs
// simply declares none.)
//
// ONE
// page-lifetime store for every "Show more" / collapsed-card disclosure in the session views, keyed
// by (session, kind, the record's OWN identity) — never by a DOM position.
//
// Why it exists: the phone's `annotateMobileMessageKeys` read `data-msg-idx` as an index into its own
// array, but the renderer stamps `record.historyIndex` there. Every long reply whose
// `historyIndex` did not also equal its local index got no key, `toggleMobileMsgExpand` stored
// nothing, and the next full render repainted it collapsed. The fix is to stop deriving identity from
// a position at all.
//
// Dual-mode, exactly like its siblings (public/js/core/turn-activity-fold.js,
// public/js/core/message-origin.js): an IIFE whose public names are assigned onto `window` for the
// browser and exported through `module.exports` for the node tests. No DOM access and no clock read at
// module-evaluation time — every DOM touch is inside a function, guarded, and call-time.
//
// The constants and the state (documented here, not beside them, so the IIFE body stays inside the
// function-size budget the export view measures — prose costs lines too):
// MAX_KEYS_PER_SESSION each session's store holds at most this many keys, evicting the
//                         least-recently-touched first. A constant, not a flag.
// ALIAS_MIN_CHARS below this normalised length a content alias is too collision-prone.
// ALIAS_PREFIX_CHARS the alias covers the first N normalised characters.
// DETAILS_KINDS the kinds whose host is a <details> element (host.open).
//   _stores               sessionId -> { entries: Map<id, entry>, aliasToId: Map<alias, id> }, where
//                         id is `kind + '\0' + (key || alias)` and entry is { kind, key, alias }. A
//                         Map preserves insertion order, so eviction/re-touch is delete-then-set.
(function () {
  'use strict';

  const MAX_KEYS_PER_SESSION = 500;
  const ALIAS_MIN_CHARS = 80;
  const ALIAS_PREFIX_CHARS = 240;
  const DETAILS_KINDS = Object.freeze(['compact', 'memda-err']);
  // The "Tools (N)" block keeps its body behind an inline style.display and rotates its
  // chevron instead of toggling a class on the host, so its open state is read/applied separately.
  const STYLE_TOGGLE_KINDS = Object.freeze(['conv-tools']);

  const _stores = new Map();

  function _str(value) {
    return value === null || value === undefined ? '' : String(value);
  }

  function _esc(value) {
    return _str(value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function _idOf(kind, key, alias) {
    return kind + '\u0000' + (key || alias);
  }

  function _storeFor(sessionId) {
    const sid = _str(sessionId);
    if (!sid) return null;
    let store = _stores.get(sid);
    if (!store) {
      store = { entries: new Map(), aliasToId: new Map() };
      _stores.set(sid, store);
    }
    return store;
  }

  /** The record's own stable identity as 'id:<value>', or '' when it has none. */
  function recordIdentity(record) {
    const rec = record && typeof record === 'object' ? record : {};
    const data = rec.data && typeof rec.data === 'object' ? rec.data : {};
    const value = rec.stableKey || rec.historyRowUuid || rec.recordKey || rec.uuid
      || rec.eventId || data.eventId || data.uuid;
    return value ? 'id:' + _str(value) : '';
  }

  /** The content alias, '' when the normalised text is shorter than ALIAS_MIN_CHARS. */
  function recordAlias(record, text) {
    const rec = record && typeof record === 'object' ? record : {};
    const role = _str(rec.role || rec.type || 'assistant');
    const norm = _str(text).replace(/\s+/g, ' ').trim().toLowerCase();
    return norm.length >= ALIAS_MIN_CHARS ? 'fp:' + role + ':' + norm.slice(0, ALIAS_PREFIX_CHARS) : '';
  }

  /** The attribute string a renderer appends to a host element's open tag (values HTML-escaped). */
  /** Stamp the same three attributes hostAttrs emits onto a DOM-built host. A record
   *  with no identity and no alias leaves the element exactly as built. */
  function stampDom(el, kind, record, text) {
    if (!el || typeof el.setAttribute !== 'function') return;
    const key = recordIdentity(record);
    const alias = recordAlias(record, text);
    if (!key && !alias) return;
    el.setAttribute('data-disclosure-kind', kind);
    if (key) el.setAttribute('data-disclosure-key', key);
    if (alias) el.setAttribute('data-disclosure-alias', alias);
  }

  function hostAttrs(kind, record, text) {
    const key = recordIdentity(record);
    const alias = recordAlias(record, text);
    if (!key && !alias) return '';
    let out = ' data-disclosure-kind="' + _esc(kind) + '"';
    if (key) out += ' data-disclosure-key="' + _esc(key) + '"';
    if (alias) out += ' data-disclosure-alias="' + _esc(alias) + '"';
    return out;
  }

  function _lookupId(store, kind, key, alias) {
    if (key) {
      const byKey = _idOf(kind, key, '');
      if (store.entries.has(byKey)) return byKey;
    }
    if (alias) {
      const byAlias = store.aliasToId.get(alias);
      if (byAlias && store.entries.has(byAlias)) return byAlias;
    }
    return null;
  }

  function _dropEntry(store, id) {
    const entry = store.entries.get(id);
    if (!entry) return;
    store.entries.delete(id);
    if (entry.alias && store.aliasToId.get(entry.alias) === id) store.aliasToId.delete(entry.alias);
  }

  // Cap by count, evicting the least-recently-touched first.
  function _evict(store) {
    while (store.entries.size > MAX_KEYS_PER_SESSION) {
      const oldest = store.entries.keys().next();
      if (oldest.done) return;
      _dropEntry(store, oldest.value);
    }
  }

  /** The ONE write path — record `el`'s new open state. False when `el` carries no identity. */
  function remember(el, open, sessionId) {
    if (!el || !el.dataset) return false;
    const kind = _str(el.dataset.disclosureKind);
    const key = _str(el.dataset.disclosureKey);
    const alias = _str(el.dataset.disclosureAlias);
    if (!kind || (!key && !alias)) return false;
    const store = _storeFor(sessionId);
    if (!store) return false;
    const existing = _lookupId(store, kind, key, alias);
    if (!open) {
      if (existing) _dropEntry(store, existing);
      return true;
    }
    const id = existing || _idOf(kind, key, alias);
    const entry = store.entries.get(id) || { kind, key: '', alias: '' };
    entry.key = key || entry.key;
    entry.alias = alias || entry.alias;
    if (entry.alias) store.aliasToId.set(entry.alias, id);
    // Map preserves insertion order: deleting then re-setting moves this entry to most-recent.
    store.entries.delete(id);
    store.entries.set(id, entry);
    _evict(store);
    return true;
  }

  /** Open when the key matches OR the alias does. */
  function isOpen(sessionId, kind, key, alias) {
    const store = _stores.get(_str(sessionId));
    if (!store) return false;
    const id = _lookupId(store, _str(kind), _str(key), _str(alias));
    return !!(id && store.entries.get(id));
  }

  // The "Tools (N)" wrap is [header, body]; its body is the element whose display is toggled.
  function _convBody(el) {
    return el && el.children && el.children.length > 1 ? el.children[1] : null;
  }

  // A kind in DETAILS_KINDS is only a <details> on SOME hosts: 'compact' covers both the durable
  // compaction <details> (parts/03-functions.js) and the Review compact-summary <div> (init/02.js),
  // which toggles the `expanded` class. Detect the element, not just the kind.
  function _isDetails(el) {
    return !!(el && String(el.tagName || '').toUpperCase() === 'DETAILS');
  }

  function _isOpenNow(el, kind) {
    if (!el) return false;
    if (DETAILS_KINDS.indexOf(kind) >= 0 && _isDetails(el)) return !!el.open;
    if (STYLE_TOGGLE_KINDS.indexOf(kind) >= 0) {
      const body = _convBody(el);
      return !!(body && body.style && body.style.display && body.style.display !== 'none');
    }
    if (!el.classList) return false;
    return kind === 'msg' ? !el.classList.contains('collapsed') : el.classList.contains('expanded');
  }

  function _applyOpen(el, kind) {
    if (DETAILS_KINDS.indexOf(kind) >= 0 && _isDetails(el)) {
      el.open = true;
      return;
    }
    if (STYLE_TOGGLE_KINDS.indexOf(kind) >= 0) {
      const body = _convBody(el);
      if (body && body.style) body.style.display = 'block';
      const header = el.children && el.children[0];
      const chevron = header && typeof header.querySelector === 'function' ? header.querySelector('.conv-chevron') : null;
      if (chevron && chevron.style) chevron.style.transform = 'rotate(90deg)';
      if (el.classList) el.classList.add('expanded');
      return;
    }
    if (kind === 'msg') {
      if (el.classList) el.classList.remove('collapsed');
      let sibling = el.nextElementSibling || null;
      while (sibling && !(sibling.classList && sibling.classList.contains('msg-expand'))) {
        sibling = sibling.nextElementSibling || null;
      }
      if (sibling && typeof sibling.setAttribute === 'function') {
        sibling.textContent = 'Show less';
        sibling.setAttribute('aria-expanded', 'true');
      }
      return;
    }
    if (el.classList) el.classList.add('expanded');
    _syncAria(el, kind, true);
  }

  // (a11y): `aria-expanded` belongs on the host itself when the host IS the `role=button` (the tool
  // cards, whose own inline handler toggles the card), else on the host's first `role=button`
  // descendant (the summary rows, whose `_wireSummaryToggle` header is the button). A host with
  // neither — the skill/local-cmd/tool-result rows, the "Tools (N)" wrap, `<details>` — is left alone.
  // The delegated click path calls the same helper so a toggle also syncs the attribute where no inline
  // handler sets it. `msg` is excluded: its `.msg-expand` button is a SIBLING, and `toggleMsgExpand`
  // (index.html) owns that attribute.
  function _ariaTarget(el) {
    if (!el || typeof el.getAttribute !== 'function') return null;
    if (_str(el.getAttribute('role')) === 'button') return el;
    return typeof el.querySelector === 'function' ? el.querySelector('[role="button"]') : null;
  }

  function _syncAria(el, kind, open) {
    if (kind === 'msg') return;
    const target = _ariaTarget(el);
    if (target && typeof target.setAttribute === 'function') target.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function _hostsIn(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    let out = [];
    try {
      out = Array.from(root.querySelectorAll('[data-disclosure-kind]'));
    } catch {
      /* expected: a shim without querySelectorAll support — nothing to apply */
      out = [];
    }
    // `querySelectorAll` matches DESCENDANTS only, but a freshly rendered row can BE the
    // host — `renderConversationEvent` returns the skill/local-cmd/tool-result/summary/tool-card
    // element itself, and stream-view hands exactly that element to `apply` after the live→durable
    // swap. Include the root when it carries the attribute so those rows come back open too.
    if (root.nodeType === 1 && root.dataset && root.dataset.disclosureKind) out.unshift(root);
    return out;
  }

  /** Restore every [data-disclosure-kind] host under `root`. Idempotent. Returns count opened. */
  function apply(root, sessionId) {
    let opened = 0;
    for (const host of _hostsIn(root)) {
      const ds = host.dataset || {};
      const kind = _str(ds.disclosureKind);
      const key = _str(ds.disclosureKey);
      const alias = _str(ds.disclosureAlias);
      if (!kind || (!key && !alias)) continue;
      if (!isOpen(sessionId, kind, key, alias)) continue; // No stored entry -> left as rendered
      _applyOpen(host, kind);
      opened += 1;
    }
    return opened;
  }

  function _closestHost(el, root) {
    for (let node = el; node && node !== root; node = node.parentNode) {
      if (node.dataset && node.dataset.disclosureKind) return node;
    }
    return null;
  }

  // The host for a click. A Show-more button's host is the `.msg-text` BEFORE it (never the button's
  // own ancestors) — with an attachment between the two, walk back to it, mirroring `_applyOpen`'s
  // forward walk. Every other kind's host is the role=button element itself or an ancestor.
  function _toggleHost(target, root) {
    if (!target) return null;
    const button = typeof target.closest === 'function' ? target.closest('.msg-expand') : null;
    if (button) {
      for (let node = button.previousElementSibling; node; node = node.previousElementSibling) {
        if (node.dataset && node.dataset.disclosureKind) return node;
      }
    }
    return _closestHost(target, root);
  }

  function _currentSessionId(getSessionId) {
    return typeof getSessionId === 'function' ? getSessionId() : getSessionId;
  }

  // Enter and Space are a button's activation keys; 'Spacebar' is the legacy IE/old-WebKit spelling.
  function _isToggleKey(key) {
    return key === 'Enter' || key === ' ' || key === 'Spacebar';
  }

  /** The window a root's document belongs to, or null in a windowless Node stub. */
  function _windowOf(root) {
    const doc = root && root.ownerDocument;
    const view = doc && doc.defaultView;
    return view && typeof view.addEventListener === 'function' ? view : null;
  }

  /** The nearest ancestor (or self) `bind` marked — the root whose getter owns this host. */
  function _boundRootFrom(el) {
    for (let node = el; node; node = node.parentNode) {
      if (node.__ctmDisclosureBound) return node;
    }
    return null;
  }

  /** Record `host`'s state NOW, under `root`'s session. */
  function _recordHost(host, root) {
    if (!host || !root) return;
    const kind = _str(host.dataset && host.dataset.disclosureKind);
    if (!kind) return;
    const open = _isOpenNow(host, kind);
    remember(host, open, _currentSessionId(root.__ctmDisclosureSessionId));
    _syncAria(host, kind, open); // sync aria-expanded where the inline handler does not set it
  }

  /**
   * Record the state the host is LEFT in once the whole dispatch is over.
   *
   * A listener that reads the class from inside its own callback records whatever the host looked like
   * at THAT moment in the dispatch. Several handlers can toggle the same host in one dispatch — the
   * row's own listener, a string renderer's inline onclick, and the page's document-level review
   * handler in `public/index.html` — and the browser runs them target→ancestor, so the value read
   * mid-dispatch is a state the user never sees. (That is exactly the reported bug: the row's own
   * listener flipped `expanded`, the delegated listener saw "open", and the document handler then
   * flipped it back — so the row stayed shut while the store said open, and a later `apply` popped it
   * open on its own.) The read must therefore happen LAST, and deterministically in the same task.
   *
   * Where "last" is: a click bubbles target → … → document → window, and `window` is the outermost
   * bubble target, so listeners there run after every element-level and document-level listener of the
   * same dispatch — no timer, no microtask (a microtask checkpoint runs between listener callbacks, so
   * it would still see an intermediate value; `DisclosureState.bind` used to defer with
   * `setTimeout(fn, 0)`, which worked but was an ordinary timer doing a UI-state read).
   *
   * The session id comes from the ROOT the host lives in (`__ctmDisclosureSessionId`, set by `bind`),
   * resolved per event, so one window listener serves every view and a view switch cannot retarget it.
   */
  function _recordFinalState(target, root) {
    if (!root) return;
    _recordHost(_toggleHost(target, root), root);
  }

  function _onWindowClick(event) {
    const target = event && event.target;
    _recordFinalState(target, _boundRootFrom(target));
  }

  function _onWindowKeydown(event) {
    if (!_isToggleKey(event && event.key)) return;
    _onWindowClick(event);
  }

  /**
   * Mark a container as bound, and install the store's listeners once.
   *
   * click / keydown live on the page's `window` (ONE pair per window, guarded by a property on it), so
   * they run after every other listener of the dispatch — see `_recordFinalState`. The listener walks
   * up from the event target to the nearest bound root, so it can serve every view of the page.
   *
   * A windowless stub (no `ownerDocument.defaultView`) keeps the same listeners on the root itself:
   * that is the outermost bubble target such a tree has, and it is the only correct place left.
   *
   * `toggle` stays on the root, in the CAPTURE phase: a `<details>` fires it after `open` has changed,
   * so the value it reads is already final.
   */
  function bind(root, getSessionId) {
    if (!root || typeof root.addEventListener !== 'function') return;
    if (root.__ctmDisclosureBound) return;
    root.__ctmDisclosureBound = true;
    root.__ctmDisclosureSessionId = getSessionId; // travels with the root, read per event
    const view = _windowOf(root);
    if (view) {
      if (!view.__ctmDisclosureWindowBound) {
        view.__ctmDisclosureWindowBound = true;
        view.addEventListener('click', _onWindowClick);
        view.addEventListener('keydown', _onWindowKeydown);
      }
    } else {
      root.addEventListener('click', (event) => _recordFinalState(event && event.target, root));
      root.addEventListener('keydown', (event) => {
        if (_isToggleKey(event && event.key)) _recordFinalState(event && event.target, root);
      });
    }
    root.addEventListener('toggle', (event) => _recordHost(_closestHost(event && event.target, root), root), true);
  }

  /** Test seam only. */
  function _reset() {
    _stores.clear();
  }

  // The public names only — helpers stay private to this file.
  const DisclosureState = Object.freeze({
    recordIdentity, recordAlias, hostAttrs, stampDom, remember, isOpen, apply, bind, _reset,
    MAX_KEYS_PER_SESSION, ALIAS_MIN_CHARS, ALIAS_PREFIX_CHARS,
  });

  if (typeof window !== 'undefined') {
    window.DisclosureState = DisclosureState;
    Object.assign(window, DisclosureState);
  }
  if (typeof globalThis !== 'undefined') globalThis.DisclosureState = DisclosureState;
  if (typeof module !== 'undefined' && module.exports) module.exports = DisclosureState;
})();
