//@provides: CTMSessionGroupGestureActions, createGroupFrom, addToGroup, removeFromGroup
// The group-gesture hand -- the
// gesture's writes, the menu's writers, the Undo, the readers the menu builds its items from, and the
// head's × click. Moved here from public/js/session-group-actions.js, whose ONE top-level IIFE had grown
// past the function-size budget (tools/function-size-lint.js): the split is by SIZE, not by layer.
//
// Nothing a caller sees changed. Both files publish onto the SAME page object -- `CTMSessionGroupActions`
// -- which whichever script runs first creates and the other extends, so the shared core script line's
// order is not load-bearing; this file also sets the page globals `createGroupFrom` / `addToGroup` /
// `removeFromGroup`. The menu module (public/js/core/session-group-menu.js), the drag adapter
// (public/js/session-pin-order-ui.js) and the tests keep reading the very same names.
//
// It borrows the page lookups, the one wire helper and the entries from the actions module
// rather than carrying a second copy of any of them, and resolves them LAZILY at call time (the same
// idiom public/js/core/session-group-menu.js uses), so a page that is missing one degrades to
// "do nothing" instead of a thrown click handler.

(function () {
  'use strict';

  const NAME_MAX = 80;
  // The route table (lib/api/session-groups.js#routes) matches the pathname EXACTLY, and the collection
  // route carries NO trailing slash: `POST /api/session-groups/` is a 404. So the create call uses the
  // slash-less root, and only the suffixed routes (`<id>`, `leave`, `<id>/members`) use GROUPS_API.
  const GROUPS_ROOT = '/api/session-groups';
  const GROUPS_API = GROUPS_ROOT + '/';
  const SESSIONS_API = '/api/sessions/';
  const ACTIVE_LIST_SELECTOR = '#session-list';
  // The `active_pin_order` entry a pinned group occupies (public/js/core/user-groups.js#GROUP_PIN_PREFIX).
  const GROUP_PIN_PREFIX = 'group:';
  const PIN_ORDER_PREF = 'active_pin_order';
  // ONE toast, keyed, so a second grouping replaces the first instead of stacking.
  const UNDO_TOAST_KEY = 'session-group-undo';
  const UNDO_MS = 6000;
  const RENAME_HEAD_TRIES = 20;
  const RENAME_HEAD_INTERVAL_MS = 50;

  // --- what this file borrows from public/js/session-group-actions.js ---------------------------------
  // ONE implementation of the page lookups (`toast` public/js/core/02-toast.js:26, `renderSessionList`,
  // `activeSessionDisplayLabel`, `savePref`, `state`) and of the token-carrying JSON request, resolved
  // LAZILY at call time so the shared core script line's order never matters. The fallbacks only matter
  // on a page that never loaded the actions module at all, and they degrade to "do nothing".

  function _plumbing() {
    const scope = typeof globalThis !== 'undefined' ? globalThis : null;
    const api = scope && scope.CTMSessionGroupActions;
    return (api && api._plumbing) || null;
  }

  function _str(value) { const p = _plumbing(); return p ? p.str(value) : (value == null ? '' : String(value)); }
  function _pageFn(name) { const p = _plumbing(); return p ? p.pageFn(name) : null; }
  function _pageState() { const p = _plumbing(); return p ? p.pageState() : null; }
  function _sessionOf(id) { const p = _plumbing(); return p ? p.sessionOf(id) : null; }
  function _titleOf(id, session) { const p = _plumbing(); return p ? p.titleOf(id, session) : _str(id); }
  function _render() { const p = _plumbing(); if (p) p.render(); }
  function _toast(message, opts) { const p = _plumbing(); if (p) p.toast(message, opts); }
  function _warn(message, error) { const p = _plumbing(); if (p) p.warn(message, error); }
  function _request(method, path, body) {
    const p = _plumbing();
    return p ? p.request(method, path, body) : Promise.resolve({ ok: false, status: 0, body: null });
  }

  // The entries this file calls rather than re-implements, read from the same page object.
  function _on(name, args) {
    const scope = typeof globalThis !== 'undefined' ? globalThis : null;
    const api = scope && scope.CTMSessionGroupActions;
    const fn = api && api[name];
    return typeof fn === 'function' ? fn.apply(api, args) : null;
  }

  // The join's own pin — `patch` is the request's key, `place` the page-order entry.
  const _joinPin = (function () {
    function starred() {
      return typeof pinnedSessionIds !== 'undefined' && Array.isArray(pinnedSessionIds) ? pinnedSessionIds : [];
    }

    /** Is this joining row SHOWN pinned? `sessionLifecycleView().pinned`, else the `ui_pinned_sessions` star. */
    function shownPinned(ref) {
      if (!ref || !ref.id) return false;
      const session = ref.session || _sessionOf(ref.id);
      const view = _pageFn('sessionLifecycleView');
      const lifecycle = session && view ? view(session) : null;
      if (lifecycle && lifecycle.pinned === true) return true;
      return starred().indexOf(ref.id) >= 0;
    }

    /** `{pinned:true}` iff a joining row is shown pinned — the key is ABSENT otherwise, never `false`. */
    function patch(refs) {
      return (refs || []).some(shownPinned) ? { pinned: true } : {};
    }

    /* A group the SERVER pinned from the join's own intent has no transferred member to
       take a slot, so its `group:<id>` entry goes at the first `rowIds` entry the order holds (or is
       appended). The caller names the order: a create passes `[dst, src]`, a join its own row. */
    function place(groupId, group, transferred, rowIds) {
      if (!group || group.pinned !== true || (transferred || []).length) return;
      const api = _pinApi();
      const model = typeof globalThis !== 'undefined' && globalThis ? globalThis.CTMActivePinOrderModel : null;
      if (!api || !model) return;
      const order = api.order();
      const placed = model.transferToGroup(order, GROUP_PIN_PREFIX + groupId, rowIds);
      if (Array.isArray(placed)) { _savePinOrder(placed); return; }
      const appended = model.normalizeActivePinOrder(order);
      const key = GROUP_PIN_PREFIX + groupId;
      if (appended.indexOf(key) >= 0) return;
      appended.push(key);
      _savePinOrder(appended);
    }

    return { patch: patch, place: place };
  })();

  // --- the row the gesture names -----------------------------------------------------------------
  // One row, as the drag/gesture caller names it: `{id, machine, session}` (a bare id is accepted too).
  // `machine` is the row's own absolute instance id; a LOCAL row leaves it '' and the server
  // rewrites it to this CTM's id (`_normalizeMembers`), so the page never has to know its own id.

  function _rowRef(row) {
    if (row == null) return null;
    const source = typeof row === 'object' ? row : { id: row };
    const id = _str(source.id != null ? source.id : source.sessionId).trim();
    if (!id) return null;
    const session = source.session || _sessionOf(id);
    const meta = (session && session.meta) || {};
    const machine = _str(source.machine != null
      ? source.machine
      : (meta.machine != null ? meta.machine : (session && session.machine))).trim();
    return { id: id, machine: machine, session: session };
  }

  function _memberOf(ref) { return { machine: ref.machine, ctmSessionId: ref.id }; }

  // The default name IS the target's display label, trimmed and cut to the server's own 80.
  function _defaultNameOf(ref) {
    const label = _titleOf(ref.id, ref.session).trim();
    return (label || ref.id).slice(0, NAME_MAX);
  }

  function _shortLabel(value) {
    const text = _str(value).replace(/\s+/g, ' ').trim();
    return text.length > 40 ? text.slice(0, 39) + '…' : text;
  }

  function _idList(value) {
    if (!Array.isArray(value)) return [];
    return value.map((entry) => _str(typeof entry === 'object' && entry ? entry.ctmSessionId : entry).trim()).filter(Boolean);
  }

  // The page's pin order, kept where the page keeps it (`CTMActivePinOrder`).
  function _pinApi() {
    const scope = typeof globalThis !== 'undefined' ? globalThis : null;
    const api = scope && scope.CTMActivePinOrder;
    return api && typeof api.order === 'function' ? api : null;
  }

  function _savePinOrder(next) {
    const api = _pinApi();
    if (api && typeof api.hydrate === 'function') api.hydrate(next);
    const save = _pageFn('savePref');
    if (!save) return;
    // REPORT, never swallow: a pin order that did not save is visible in the console, and the write
    // itself is the page's own (`savePref`) -- the local order above is already the optimistic copy.
    try {
      Promise.resolve(save(PIN_ORDER_PREF, next.slice()))
        .catch((error) => { _warn('the pin order could not be saved:', error); });
    } catch (error) {
      _warn('the pin order could not be saved:', error);
    }
  }

  /* Both pin-order writes. The arithmetic, the idempotence and the truth that the CLIENT is
     `active_pin_order`'s only writer live in the model (public/js/session-pin-order.js#restoreFromGroup,
     #transferToGroup); this file keeps the page's order and its save. Resolved LAZILY, like every other
     borrowed entry, so a page that never loaded the model writes nothing instead of throwing. */
  function _restorePinOrder(groupId, memberIds) {
    // the UNDO direction, and the transfer's `null` branch -- `null` from the model = nothing to write
    const api = _pinApi();
    const model = typeof globalThis !== 'undefined' && globalThis ? globalThis.CTMActivePinOrderModel : null;
    const order = api ? api.order() : null;
    const next = model ? model.restoreFromGroup(order, GROUP_PIN_PREFIX + groupId, memberIds) : null;
    if (Array.isArray(next)) _savePinOrder(next);
  }

  function _transferPinToGroup(groupId, memberIds) {
    // the FORWARD direction: the pin the server moved ONTO the group takes its transferred member's slot
    const api = _pinApi();
    const model = typeof globalThis !== 'undefined' && globalThis ? globalThis.CTMActivePinOrderModel : null;
    const order = api ? api.order() : null;
    const next = model ? model.transferToGroup(order, GROUP_PIN_PREFIX + groupId, memberIds) : null;
    if (next === null) { _restorePinOrder(groupId, memberIds); return; }  // no member in the order: the undo direction
    if (Array.isArray(next)) _savePinOrder(next);
  }

  // The optimistic membership copy (its own rule: the server stamp is the authority and overwrites the
  // very same field). `ids` are the rows this write joined; `group` is the server's group when it has one.
  function _stampMembership(groupId, group, ids, patch) {
    for (const id of ids) {
      const session = _sessionOf(id);
      if (!session || typeof session !== 'object') continue;
      if (!session.meta || typeof session.meta !== 'object') continue;
      const shown = session.meta.group && _str(session.meta.group.id) === groupId ? session.meta.group : null;
      session.meta.group = Object.assign({
        id: groupId,
        name: _str(group && group.name) || _str(shown && shown.name) || groupId,
        pinned: group ? group.pinned === true : !!(shown && shown.pinned),
        position: group && group.position != null ? group.position : 0,
        kind: _str((group && group.kind) || (shown && shown.kind)) || 'user',
      }, patch || {});
    }
  }

  function _dropMembership(ids) {
    for (const id of ids) {
      const session = _sessionOf(id);
      if (session && session.meta && typeof session.meta === 'object') delete session.meta.group;
    }
  }

  // The head is a new row the SERVER stamps, so it may not be in the DOM on the next tick. The
  // editor itself is the judgement that the head rendered -- `startGroupNameEdit` returns null while the
  // label is absent -- so retry it (bounded); a head that never takes is reported, never retried forever.
  function _whenHeadRendered(groupId, tries) {
    const left = tries == null ? RENAME_HEAD_TRIES : tries;
    if (_on('startGroupNameEdit', [groupId, { selectAll: true }])) return true;
    if (left <= 0) { _warn('the new group head never rendered: ' + groupId); return false; }
    const setT = _pageFn('setTimeout') || (typeof setTimeout === 'function' ? setTimeout : null);
    if (!setT) return false;
    setT(() => _whenHeadRendered(groupId, left - 1), RENAME_HEAD_INTERVAL_MS);
    return false;
  }

  // "Grouped A with B · Undo", ONE keyed toast for 6 s; the Undo runs the inverse write.
  function _undoToast(message, plan) {
    const toast = _pageFn('toast');
    if (!toast) return;
    toast(message + ' · Undo', {
      key: UNDO_TOAST_KEY, type: 'success', duration: UNDO_MS,
      onClick: () => { _undo(plan).catch((error) => { _warn('the undo failed:', error); }); },
    });
  }

  function _leaveGroup(ref) { return _request('POST', GROUPS_API + 'leave', _memberOf(ref)); }
  function _dissolve(id) { return _request('DELETE', GROUPS_API + encodeURIComponent(id), null); }

  // The inverse of a pin transfer: the member is pinned again on its own row, and its id takes back the
  // `group:<id>` slot it lost. Idempotent -- re-pinning an already-pinned session is a no-op server-side.
  function _repinTransferred(groupId, ids) {
    const list = (ids || []).filter(Boolean);
    if (!list.length) return Promise.resolve();
    return Promise.all(list.map((id) => _request('POST', SESSIONS_API + encodeURIComponent(id) + '/pin', { pinned: true })))
      .then(() => { _restorePinOrder(groupId, list); });
  }

  function _undo(plan) {
    return Promise.resolve()
      .then(() => (plan.kind === 'create' ? _dissolve(plan.groupId) : _leaveGroup(plan.member)))
      .then((res) => {
        if (!res || !res.ok) {
          _toast('Could not undo that grouping.', { type: 'error' });
          return false;
        }
        // The local stamp goes at once, the join branch's own rule -- the head is drawn from the
        // stamped rows, so dropping them here is what makes it disappear on THIS frame instead of waiting
        // for the server's next one. A created group is dissolved whole, so every row it stamped goes.
        if (plan.kind === 'join' && plan.member) _dropMembership([plan.member.id]);
        else _dropMembership(plan.members || []);
        return _repinTransferred(plan.groupId, plan.transferred).then(() => { _render(); return true; });
      });
  }

  /**
   * Dropping session A (src) onto session B (dst) creates a group named after B, with members
   * `[B, A]` in that order, puts the new head into rename mode with the whole name selected, and offers
   * the Undo toast. `srcRow`/`dstRow` are `{id, machine, session}` or bare ids.
   * @returns {Promise<string|null>} the new group id, or null when the server refused
   */
  function createGroupFrom(srcRow, dstRow) {
    const src = _rowRef(srcRow), dst = _rowRef(dstRow);
    if (!src || !dst || src.id === dst.id) return Promise.resolve(null);
    const name = _defaultNameOf(dst);
    // Either joining row shown as pinned makes the GROUP pinned.
    const payload = Object.assign({ name: name, members: [_memberOf(dst), _memberOf(src)] }, _joinPin.patch([src, dst]));
    return _request('POST', GROUPS_ROOT, payload).then((res) => {
      if (!res.ok) {
        _toast('Could not group these sessions.', { type: 'error' });
        return null;
      }
      const body = res.body || {};
      const groupId = _str(body.group && body.group.id).trim();
      if (!groupId) return null;
      const transferred = _idList(body.pinTransferredFrom);
      _stampMembership(groupId, body.group, [dst.id, src.id]);
      // A group created on THIS client opens EXPANDED once, so the owner
      // sees the two members under the head they are renaming -- the one deliberate exception to the
      // collapsed default. Written through the SAME path the chip's toggle and the Recent list's `toggle`
      // listener use: the page's own `state.groupExpanded` map, persisted with `savePref`. A join
      // (`addToGroup`) never writes it, so an existing collapsed group stays collapsed.
      const groupState = _pageState();
      if (groupState) {
        if (!groupState.groupExpanded || typeof groupState.groupExpanded !== 'object') groupState.groupExpanded = {};
        groupState.groupExpanded[groupId] = true;
        const saveGroupPref = _pageFn('savePref');
        if (typeof saveGroupPref === 'function') saveGroupPref('group_expanded', groupState.groupExpanded);
      }
      _transferPinToGroup(groupId, transferred);
      // With no transferred pin to name an index, the group inherits the
      // TARGET's pinned slot -- the position the session was dragged INTO -- falling back to the source's
      // own slot when the target is not in the order. The server's `pinTransferredFrom` above is already
      // built in member order `[dst, src]`, so the two writers agree on which row names the slot.
      _joinPin.place(groupId, body.group, transferred, [dst.id, src.id]);
      _render();
      _whenHeadRendered(groupId);
      _undoToast('Grouped ' + _shortLabel(_defaultNameOf(src)) + ' with ' + _shortLabel(name),
        { kind: 'create', groupId: groupId, members: [dst.id, src.id], transferred: transferred });
      return groupId;
    });
  }

  /**
   * Dropping session A onto any row of group G (or onto G's head) joins A to G. The same pin
   * transfer and the same Undo toast as a create.
   * @returns {Promise<boolean>}
   */
  function addToGroup(row, groupId) {
    const ref = _rowRef(row);
    const id = _str(groupId).trim();
    if (!ref || !id) return Promise.resolve(false);
    // The joining row's own pin rides the add; a join never unpins a pinned group.
    const payload = Object.assign(_memberOf(ref), _joinPin.patch([ref]));
    return _request('POST', GROUPS_API + encodeURIComponent(id) + '/members', payload).then((res) => {
      if (!res.ok) {
        _toast('Could not add this session to the group.', { type: 'error' });
        return false;
      }
      const body = res.body || {};
      const transferred = _idList(body.pinTransferredFrom);
      _stampMembership(id, body.group, [ref.id]);
      _transferPinToGroup(id, transferred);
      _joinPin.place(id, body.group, transferred, [ref.id]);
      _render();
      const model = _on('groupModel', [id]);
      _undoToast('Grouped ' + _shortLabel(_defaultNameOf(ref)) + ' with ' + _shortLabel(model ? model.name : id),
        { kind: 'join', groupId: id, member: ref, transferred: transferred });
      return true;
    });
  }

  /**
   * "Remove from group": POST /api/session-groups/leave. The row keeps no pin of its own, so the
   * client only drops its membership copy and re-renders.
   * @returns {Promise<boolean>}
   */
  function removeFromGroup(row) {
    const ref = _rowRef(row);
    if (!ref) return Promise.resolve(false);
    const label = _shortLabel(_defaultNameOf(ref));
    return _leaveGroup(ref).then((res) => {
      if (!res.ok) {
        _toast('Could not remove this session from its group.', { type: 'error' });
        return false;
      }
      _dropMembership([ref.id]);
      _render();
      _toast(label + ' was removed from its group.', { type: 'info' });
      return true;
    });
  }

  // --- the menu path (WCAG 2.5.7) ---------------------------------------------------------
  // The readers public/js/core/session-group-menu.js builds its items from. Both never throw and take the
  // page as they find it, so a menu is drawn from whatever the last frame held.

  /** The rows the /api/sessions payload PROVES live: a Map is the page's own session store. */
  function _liveRows() {
    const st = _pageState();
    const out = [];
    if (!st || !st.sessions || typeof st.sessions.entries !== 'function') return out;
    for (const pair of st.sessions.entries()) out.push({ id: _str(pair[0]).trim(), session: pair[1] });
    return out;
  }

  function _metaOfRow(row) {
    const session = row && row.session;
    return (session && ((session.meta && typeof session.meta === 'object') ? session.meta : session)) || {};
  }

  /** Client side: the shapes the server refuses are never offered as a source or a target. */
  function isGroupableRow(row) {
    const meta = _metaOfRow(row);
    const program = meta.program && typeof meta.program === 'object' ? meta.program : null;
    if (program && _str(program.role).trim() === 'tl') return false;                       // a TL lane
    if (_str(meta.agentRole || meta.agent_role).trim() === 'worker') return false;         // a worker row
    if (_str(meta.parentAgentSessionId || meta.parent_agent_session_id).trim()) return false; // a sub-agent row
    if (meta.oneoff && typeof meta.oneoff === 'object') return false;                      // a live one-off
    if (meta.parentService && typeof meta.parentService === 'object') return false;         // a service child
    const group = meta.group && typeof meta.group === 'object' ? meta.group : null;
    if (group && _str(group.kind).trim() === 'system') return false;                       // a system head
    return true;
  }

  function groupOfRow(row) {
    const group = _metaOfRow(row).group;
    return group && typeof group === 'object' && _str(group.id).trim() ? group : null;
  }

  /** The membership stamp of a session the page holds, by id (the menu asks with an id alone). */
  function groupOfId(id) {
    const session = _sessionOf(_str(id).trim());
    if (!session) return null;
    return groupOfRow({ id: id, session: session });
  }

  /** The "Group with ▸" candidates: up to `limit` groupable roots, the source excluded, in list order. */
  function groupCandidates(sourceId, limit) {
    // The DOM walk is kept inside this function (the module scope has a line budget). Rendered
    // `#session-list` rows come first, in the list's own order -- that DOM is the order the owner reads,
    // while the session Map is boot-restore order and a session restored at boot can sit anywhere in it.
    // The rows the list does not render (collapsed behind "Show more") follow, by label. `limit` caps the
    // result: the picker passes `Infinity` (every candidate), and the default is 12.
    const cap = limit === undefined || limit === null ? 12 : Number(limit);
    const src = _str(sourceId).trim();
    const doc = typeof document !== 'undefined' && document ? document : null;
    // `ACTIVE_LIST_SELECTOR` is a FULL selector (`#session-list`), so this is `querySelector` -- passing it
    // to `getElementById` matches nothing and would silently order every candidate by label.
    const list = doc && typeof doc.querySelector === 'function' ? doc.querySelector(ACTIVE_LIST_SELECTOR) : null;
    const order = new Map();
    if (list && typeof list.querySelectorAll === 'function') {
      const rows = list.querySelectorAll('[data-session-id]');
      for (let i = 0; i < rows.length; i += 1) {
        const id = _str(rows[i].getAttribute('data-session-id')).trim();
        if (id && !order.has(id)) order.set(id, order.size);
      }
    }
    const found = [];
    for (const row of _liveRows()) {
      if (!row.id || row.id === src) continue;
      if (!isGroupableRow(row)) continue;
      if (groupOfRow(row)) continue; // a member already has a group; it is an "Add to group" target, not a create
      found.push({
        id: row.id,
        machine: _str(_metaOfRow(row).machine || (row.session && row.session.machine)).trim(),
        label: _titleOf(row.id, row.session),
        at: order.has(row.id) ? order.get(row.id) : Number.MAX_SAFE_INTEGER,
      });
    }
    // Rendered rows first, in the list's own order; for the tail (`at` is the sentinel for every one of
    // them) the label decides, and two rendered rows never tie on `at`, so it is only ever the tail.
    found.sort((a, b) => (a.at - b.at) || a.label.localeCompare(b.label));
    const ordered = found.map((row) => ({ id: row.id, machine: row.machine, label: row.label }));
    if (cap === Infinity) return ordered;
    return ordered.slice(0, Math.max(0, Math.floor(cap) || 0));
  }

  /** The groups the page currently shows, by id, in first-appearance order. */
  function groupList() {
    const seen = new Map();
    for (const row of _liveRows()) {
      const group = groupOfRow(row);
      if (!group) continue;
      const id = _str(group.id).trim();
      if (!seen.has(id)) seen.set(id, { id: id, name: _str(group.name).trim() || id, pinned: group.pinned === true });
    }
    return Array.from(seen.values());
  }

  // --- the head's × ------------------------------------------------------------------------------
  // The group head's close control carries `data-group-close` (public/js/core/user-groups.js) and no
  // inline handler, so one capture-phase listener on the document serves every render. Capture phase
  // for the same reason the program ask uses it: the head is re-rendered constantly, and a listener on
  // an ancestor always runs before anything inside the row.

  function _groupCloseTarget(event) {
    const target = event && event.target;
    if (!target || typeof target.closest !== 'function') return null;
    const button = target.closest('[data-group-close]');
    if (!button || !button.closest(ACTIVE_LIST_SELECTOR)) return null;
    const groupId = _str(button.getAttribute('data-group-close')).trim();
    return groupId ? { groupId: groupId } : null;
  }

  function _onGroupCloseClick(event) {
    const hit = _groupCloseTarget(event);
    if (!hit) return;
    event.preventDefault();
    event.stopPropagation();
    const closing = _on('closeGroup', [hit.groupId]);
    if (closing && typeof closing.catch === 'function') {
      closing.catch((error) => { _warn('the close ask failed:', error); });
    }
  }

  if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
    document.addEventListener('click', _onGroupCloseClick, true);
  }

  // --- the page surface -------------------------------------------------------------------------
  // ONE object serves both files: this module and public/js/session-group-actions.js publish onto the
  // same `CTMSessionGroupActions`, so a caller never has to know which of the two did the work, and
  // whichever script runs first creates it (the other extends it).
  const api = {
    createGroupFrom: createGroupFrom, addToGroup: addToGroup, removeFromGroup: removeFromGroup,
    groupList: groupList, groupCandidates: groupCandidates,
    isGroupableRow: isGroupableRow, groupOfRow: groupOfRow, groupOfId: groupOfId,
  };
  window.createGroupFrom = createGroupFrom;
  window.addToGroup = addToGroup;
  window.removeFromGroup = removeFromGroup;
  window.CTMSessionGroupGestureActions = api;
  Object.assign(window.CTMSessionGroupActions || (window.CTMSessionGroupActions = {}), api);
})();
