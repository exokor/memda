//@provides: renameGroup, setGroupPinned, toggleGroupPin, closeGroup, ungroup, startGroupNameEdit, CTMSessionGroupActions
// Every ACTION the
// Active list offers on a user group. The rendering lives elsewhere on purpose -- the head's markup is
// public/js/core/user-groups.js, its disclosure state is public/js/core/active-session-tree-ui.js -- so
// this file is only what a click does.
//
// The writers and readers (createGroupFrom / addToGroup / removeFromGroup, the pin-order
// transfer, the Undo) moved to public/js/core/session-group-gesture-actions.js, which is loaded on the
// same shared core script line; both publish onto the same `CTMSessionGroupActions` object, so callers
// (public/js/core/session-group-menu.js, public/js/session-pin-order-ui.js) see one surface.
//
// It is a browser IIFE because three of its names are inline handler attributes on the head
// (`ondblclick="startGroupNameEdit(id, event)"`, `onclick="toggleGroupPin(id, event)"`) and therefore
// must be real globals; the others (renameGroup, setGroupPinned, closeGroup, ungroup) are the entries a
// context menu / the group drag gesture calls. Every page global it needs it reads LAZILY through
// _pageFn, so script order in public/index.html (a size-frozen boot snapshot) never matters and a
// missing global degrades to "do nothing" instead of a thrown click handler.
//
// Rules it implements:
//   rename: trim, 1..80 chars, an empty name reverts, and a PUT is sent ONLY when the trimmed text
//        changed. The server stamp is the authority -- the local copy is optimistic and is reverted on
//        a failed write.
//   pin: the group's own `pinned` is the only pin a grouped session has (the server refuses a
//        member pin with 409 group_member_pin_not_supported), so the head's pin button is the whole
//        surface and it writes PUT {pinned}.
//   close: the server refuses with 409 group_members_running unless closeRunning:true, so a group
//        with a running member is asked about first, through the ONE dialog the program close already
//        uses (public/js/core/active-session-tree-ui.js#programCloseDialog, with noun 'session').
//        "wait" sends nothing; "close" sends closeRunning:true; a member on another machine comes back
//        in leftMembers/leftLanes and is named in a toast, never claimed closed.
//   ungroup: DELETE, whose `repinned` list means an ungrouped member kept the pin.
//
// No DOM is built here except the one rename <input>, no server rule is re-implemented, and every
// dynamic value is escaped by the code that renders it.

(function () {
  'use strict';

  // the name rule the server enforces (lib/api/session-groups.js#_validName) -- mirrored so an
  // over-long or empty name is a revert instead of a 400 the owner has to read.
  const NAME_MAX = 80;
  const GROUPS_API = '/api/session-groups/';
  // The writers, their pin-order/Undo constants, their readers and the head's × click listener live
  // in public/js/core/session-group-gesture-actions.js (move: this ONE top-level IIFE had grown past
  // the function-size budget, so the split is by size, not by layer). They publish onto the same
  // `CTMSessionGroupActions` object this file builds.

  function _str(value) {
    return value == null ? '' : String(value);
  }

  // A page global (`setupRenameInput` public/js/terminal/runtime-20.js:1575, `toast`
  // public/js/core/02-toast.js:26, `programCloseDialog` public/js/core/active-session-tree-ui.js,
  // `getSessionStatus` public/js/core/session-selectors.js, `activeStatusBucket`/`activeSessionDisplayLabel`
  // public/index.html). `globalThis` is the window in a browser and the sandbox global under a test
  // harness, so one lookup serves both.
  function _pageFn(name) {
    const scope = typeof globalThis !== 'undefined' ? globalThis : null;
    if (scope && typeof scope[name] === 'function') return scope[name];
    const win = typeof window !== 'undefined' ? window : null;
    if (win && typeof win[name] === 'function') return win[name];
    return null;
  }

  // `state` is `const state = window._ctmState = {...}` (public/index.html:3435) -- a global LEXICAL
  // binding, so it is readable from this module but is NOT a property of `window`.
  function _pageState() {
    if (typeof state !== 'undefined' && state) return state;
    const win = typeof window !== 'undefined' ? window : null;
    return (win && win.state) || null;
  }

  function _sessionOf(id) {
    const st = _pageState();
    if (!st || !st.sessions || typeof st.sessions.get !== 'function') return null;
    return st.sessions.get(id) || null;
  }

  // The row's display title, exactly as the list draws it (`activeSessionDisplayLabel`, public/index.html).
  function _titleOf(id, session) {
    const labelOf = _pageFn('activeSessionDisplayLabel');
    if (labelOf) {
      const rendered = _str(labelOf(session, id)).trim();
      if (rendered) return rendered;
    }
    const meta = (session && session.meta) || {};
    return _str(meta.label || meta.title).trim() || _str(id);
  }

  // "running" is the row's status bucket -- `activeStatusBucket(getSessionStatus(s).cls)`, the
  // same pair the tree model is handed as `bucketOf` (public/index.html:25391).
  function _bucketOf(session) {
    const statusOf = _pageFn('getSessionStatus');
    const bucketOf = _pageFn('activeStatusBucket');
    const status = statusOf ? statusOf(session) : null;
    const cls = _str(status && status.cls);
    return bucketOf ? _str(bucketOf(cls)) : cls;
  }

  function _render() {
    const render = _pageFn('renderSessionList');
    if (render) render(true);
  }

  function _toast(message, opts) {
    const toast = _pageFn('toast');
    if (toast) toast(message, opts);
  }

  function _warn(message, error) {
    if (typeof console !== 'undefined' && console && typeof console.warn === 'function') {
      console.warn('[session-group] ' + message, error);
    }
  }

  // --- the group the CLIENT holds --------------------------------------------------------------
  // the server stamps every row of a member with the same `row.group`, so the client needs no
  // second store: walking the live session map is the group's membership, and it is always the newest
  // copy the page has.

  function _groupRows(groupId) {
    const st = _pageState();
    const out = [];
    if (!st || !st.sessions || typeof st.sessions.entries !== 'function') return out;
    for (const pair of st.sessions.entries()) {
      const session = pair[1];
      const meta = session && session.meta;
      const group = meta && meta.group;
      if (!group || _str(group.id).trim() !== groupId) continue;
      out.push({ id: _str(session.id == null ? pair[0] : session.id).trim(), session: session, group: group });
    }
    return out;
  }

  /** The group the page currently holds, or null. `name` falls back to the id, as the head renders it. */
  function groupModel(groupId) {
    const id = _str(groupId).trim();
    const rows = _groupRows(id);
    if (!id || !rows.length) return null;
    const stamp = rows[0].group;
    return {
      id: id,
      name: _str(stamp.name).trim() || id,
      pinned: stamp.pinned === true,
      kind: _str(stamp.kind) || 'user',
      rows: rows,
    };
  }

  /** The group's live RUNNING members, as the dialog lists them ({id, title}), in row order. */
  function _runningMembers(groupId) {
    const out = [];
    for (const row of _groupRows(groupId)) {
      if (_bucketOf(row.session) !== 'running') continue;
      out.push({ id: row.id, title: _titleOf(row.id, row.session) });
    }
    return out;
  }

  // The optimistic local copy: write the group's own register on every member row the page holds, so a
  // re-render between the write and the server's next stamped frame already shows it. The server stamp
  // overwrites the very same field, so nothing here can win over the authority.
  function _stampLocal(groupId, patch) {
    for (const row of _groupRows(groupId)) {
      const group = row.group;
      if (patch.name !== undefined) group.name = patch.name;
      if (patch.pinned !== undefined) group.pinned = patch.pinned;
    }
  }

  function _captureLocal(groupId) {
    return _groupRows(groupId).map((row) => ({ group: row.group, name: row.group.name, pinned: row.group.pinned }));
  }

  function _restoreLocal(saved) {
    for (const entry of saved) {
      if (entry && entry.group) { entry.group.name = entry.name; entry.group.pinned = entry.pinned; }
    }
  }

  /** One JSON request against the group API. Never throws: a transport failure reads as `{ok:false}`. */
  function _request(method, path, body) {
    const fetchFn = typeof fetch === 'function' ? fetch : null;
    if (!fetchFn) return Promise.resolve({ ok: false, status: 0, body: null });
    const st = _pageState();
    const url = path + '?token=' + encodeURIComponent(_str(st && st.token));
    return Promise.resolve()
      .then(() => fetchFn(url, {
        method: method,
        headers: { 'Content-Type': 'application/json' },
        body: body === null || body === undefined ? undefined : JSON.stringify(body),
      }))
      .then((res) => res.json().then(
        (parsed) => ({ ok: res.ok === true, status: res.status, body: parsed }),
        () => ({ ok: res.ok === true, status: res.status, body: null }),
      ), (error) => {
        _warn('request to ' + path + ' failed:', error);
        return { ok: false, status: 0, body: null };
      });
  }

  /**
   * One group write (PUT /api/session-groups/:id), applied optimistically to the page's own
   * copy and reverted if the server refuses. `patch` is `{name}` and/or `{pinned}`.
   * @returns {Promise<boolean>} whether the server accepted it
   */
  function _writeGroup(groupId, patch) {
    const id = _str(groupId).trim();
    if (!id) return Promise.resolve(false);
    const saved = _captureLocal(id);
    _stampLocal(id, patch);
    _render();
    return _request('PUT', GROUPS_API + encodeURIComponent(id), patch).then((res) => {
      if (res.ok) return true;
      _restoreLocal(saved);
      _render();
      return false;
    });
  }

  // --- rename ------------------------------------------------------------------------------

  /**
   * Rename a group. The trimmed name is 1..80 chars -- an empty or over-long name REVERTS and
   * sends nothing, and so does a name identical to the one already shown. Otherwise exactly ONE PUT.
   * @returns {Promise<boolean>}
   */
  function renameGroup(groupId, name) {
    const id = _str(groupId).trim();
    if (!id) return Promise.resolve(false);
    const next = _str(name).trim();
    const model = groupModel(id);
    const current = model ? model.name : '';
    if (!next || next.length > NAME_MAX || next === current) return Promise.resolve(false);
    return _writeGroup(id, { name: next });
  }

  /**
   * Double-clicking the head label opens the ONE rename editor the page already has
   * (`setupRenameInput`, public/js/terminal/runtime-20.js:1575) on an <input> inside the label itself.
   * Enter or blur confirms; Escape restores the old text and sends nothing. The label keeps the new
   * text optimistically and only a failed PUT puts the old one back.
   *
   * The list cannot re-render under the editor: `renderSessionList` returns early while
   * `#session-list input` exists (public/index.html:27035) and the head is a keyed patch unit
   * (`group-head:<id>`), so its DOM node is reused rather than replaced.
   *
   * The second argument is EITHER the dblclick event (the inline handler's form) or the options object
   * the drag-create calls it with: `{selectAll: true}` selects the whole default name, which is
   * what asks for right after a group is created.
   *
   * @returns {HTMLInputElement|null} the editor, or null when there is nothing to edit
   */
  function startGroupNameEdit(groupId, eventOrOptions) {
    const asEvent = eventOrOptions && typeof eventOrOptions.preventDefault === 'function' ? eventOrOptions : null;
    const options = asEvent ? null : (eventOrOptions && typeof eventOrOptions === 'object' ? eventOrOptions : null);
    if (asEvent) { asEvent.preventDefault(); asEvent.stopPropagation(); }
    const id = _str(groupId).trim();
    const doc = typeof document !== 'undefined' ? document : null;
    if (!id || !doc || typeof doc.createElement !== 'function') return null;
    const label = _groupLabelNode(id);
    if (!label) return null;
    if (typeof label.querySelector === 'function' && label.querySelector('input')) return null; // already editing
    const current = _str(label.textContent).trim();
    const input = doc.createElement('input');
    input.type = 'text';
    input.value = current;
    input.maxLength = NAME_MAX;
    input.className = 'group-name-input';
    input.setAttribute('aria-label', 'Group name');
    input.style.cssText = 'width:100%;min-width:60px;background:var(--bg);color:var(--fg);border:1px solid var(--accent);border-radius:4px;padding:1px 5px;font:inherit;outline:none;';
    label.textContent = '';
    label.appendChild(input);

    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      const next = _str(input.value).trim();
      const sendable = !!next && next.length <= NAME_MAX;
      label.textContent = sendable ? next : current; // an empty or over-long name reverts
      if (!sendable || next === current) return; // reverts, sends nothing
      renameGroup(id, next).then((ok) => { if (!ok) label.textContent = current; });
    };
    const setup = _pageFn('setupRenameInput');
    if (setup) setup(input, current, finish);
    else input.addEventListener('blur', finish);
    if (typeof input.focus === 'function') input.focus();
    if (!options || options.selectAll !== false) { if (typeof input.select === 'function') input.select(); }
    return input;
  }

  // The head's own label node -- found by attribute scan, never by a selector built from the id.
  function _groupLabelNode(groupId) {
    const doc = typeof document !== 'undefined' ? document : null;
    if (!doc || typeof doc.querySelectorAll !== 'function') return null;
    const labels = doc.querySelectorAll('.group-label');
    for (let i = 0; i < labels.length; i += 1) {
      const head = labels[i].parentNode;
      if (head && typeof head.getAttribute === 'function' && _str(head.getAttribute('data-group-id')) === groupId) return labels[i];
    }
    return null;
  }

  // --- pin ---------------------------------------------------------------------------------

  /**
   * /b. Pin or unpin a group. The group's pin is the only pin a grouped session has, so this is the
   * one write a member's pin ever takes (the server refuses a member pin with
   * `group_member_pin_not_supported`; unpin is never refused).
   * @returns {Promise<boolean>}
   */
  function setGroupPinned(groupId, pinned) {
    const id = _str(groupId).trim();
    if (!id) return Promise.resolve(false);
    return _writeGroup(id, { pinned: pinned === true });
  }

  // the pin click acts on WHAT THE BUTTON SHOWS (`data-group-pin` + `aria-pressed`), not on
  // the second copy of the same register in `state.sessions` meta — stored a re-pin as an unpin.
  const _pinMismatchLogged = new Set();

  /** The clicked control's own `aria-pressed` ('true'/'false'), or null when there is no pin button. */
  function _shownPinPressed(event) {
    const target = event && event.currentTarget;
    if (!target || typeof target.getAttribute !== 'function') return null;
    if (target.getAttribute('data-group-pin') === null) return null;
    const shown = target.getAttribute('aria-pressed');
    return shown === 'true' || shown === 'false' ? shown : null;
  }

  /** the drift instrumentation — once per group per page load, so a re-render loop cannot flood. */
  function _warnPinMismatch(id, shown, model) {
    if (_pinMismatchLogged.has(id)) return;
    _pinMismatchLogged.add(id);
    if (typeof console !== 'undefined' && console && typeof console.warn === 'function') {
      console.warn('[group-pin] shown/model mismatch', { groupId: id, shown: shown, model: model.pinned });
    }
  }

  /** The head's pin button: flip whatever the page currently shows. */
  function toggleGroupPin(groupId, event) {
    if (event) { event.preventDefault(); event.stopPropagation(); }
    const model = groupModel(groupId);
    const shown = _shownPinPressed(event);
    const current = shown === null ? !!(model && model.pinned) : shown === 'true';
    if (shown !== null && model && (shown === 'true') !== model.pinned) _warnPinMismatch(_str(groupId).trim(), shown, model);
    return setGroupPinned(groupId, !current);
  }

  // --- close -------------------------------------------------------------------------------

  // The ONE ask before a close that has to take running members with it. The dialog is the program
  // close's own (`programCloseDialog`, parameterised by `noun` in), so a group and a program ask
  // one question in one voice. A missing dialog is NOT a licence to close: nothing is closed unasked.
  function _askClose(label, running) {
    const dialog = _pageFn('programCloseDialog');
    if (!dialog) return Promise.resolve(false);
    return Promise.resolve(dialog({ label: label, running: running, stopped: [], noun: 'session' }))
      .then((verdict) => verdict === 'close');
  }

  function _closeRequest(id, closeRunning) {
    return _request('POST', GROUPS_API + encodeURIComponent(id) + '/close', closeRunning ? { closeRunning: true } : {});
  }

  /**
   * Close a group. With a live running member the owner is asked first ("wait" sends nothing)
   * with none, the close is sent directly. A 409 `group_members_running` names members this client did
   * not see as running (another machine's rows, or one that started between the render and the click),
   * and is re-asked once with the server's own list rather than retried blindly. Remote members the
   * close could not take out arrive as `leftMembers`/`leftLanes` and are NAMED, never claimed closed.
   * @returns {Promise<boolean>}
   */
  function closeGroup(groupId) {
    const id = _str(groupId).trim();
    if (!id) return Promise.resolve(false);
    const model = groupModel(id);
    const label = model ? model.name : id;
    let running = _runningMembers(id);
    const cancelled = { cancelled: true }; // "wait" is not a failure, so it is never toasted as one

    return Promise.resolve()
      .then(() => (running.length ? _askClose(label, running) : true))
      .then((go) => (go ? _closeRequest(id, running.length > 0) : cancelled))
      .then((res) => {
        if (res === cancelled) return cancelled;
        const body = res.body || {};
        if (res.status !== 409 || !Array.isArray(body.running) || !body.running.length) return res;
        running = body.running.map((sessionId) => {
          const sid = _str(sessionId);
          return { id: sid, title: _titleOf(sid, _sessionOf(sid)) };
        });
        return _askClose(label, running).then((go) => (go ? _closeRequest(id, true) : cancelled));
      })
      .then((res) => {
        if (res === cancelled) return false;
        if (!res.ok) {
          _toast('Could not close this group.', { type: 'error' });
          return false;
        }
        const body = res.body || {};
        const left = (Array.isArray(body.leftMembers) ? body.leftMembers.length : 0)
          + (Array.isArray(body.leftLanes) ? body.leftLanes.length : 0);
        if (left > 0) _toast(left + ' member' + (left === 1 ? '' : 's') + ' on another machine stayed open.');
        _render();
        return true;
      });
  }

  /**
   * Ungroup: DELETE /api/session-groups/:id. A pinned group hands its pin back to every
   * live member, and the response's `repinned` list is what says so.
   * @returns {Promise<boolean>}
   */
  function ungroup(groupId) {
    const id = _str(groupId).trim();
    if (!id) return Promise.resolve(false);
    return _request('DELETE', GROUPS_API + encodeURIComponent(id), null).then((res) => {
      if (!res.ok) {
        _toast('Could not ungroup these sessions.', { type: 'error' });
        return false;
      }
      const repinned = res.body && Array.isArray(res.body.repinned) ? res.body.repinned : [];
      if (repinned.length) {
        _toast('Ungrouped — ' + repinned.length + ' session' + (repinned.length === 1 ? '' : 's') + ' kept pinned.');
      }
      _render();
      return true;
    });
  }

  window.renameGroup = renameGroup;
  window.setGroupPinned = setGroupPinned;
  window.toggleGroupPin = toggleGroupPin;
  window.closeGroup = closeGroup;
  window.ungroup = ungroup;
  window.startGroupNameEdit = startGroupNameEdit;
  // The entries the menu module (public/js/core/session-group-menu.js) and the drag adapter
  // (public/js/session-pin-order-ui.js) call. ONE object, read LAZILY, that
  // public/js/core/session-group-gesture-actions.js extends with the writers, the readers and the
  // head's × handler -- `_plumbing` is that module's own borrow of the page lookups and the wire path, so
  // each of them exists exactly once on the page (and resolves lazily, so the load order is not load-bearing).
  window.CTMSessionGroupActions = Object.assign(window.CTMSessionGroupActions || {}, {
    renameGroup: renameGroup, setGroupPinned: setGroupPinned, toggleGroupPin: toggleGroupPin,
    closeGroup: closeGroup, ungroup: ungroup, startGroupNameEdit: startGroupNameEdit,
    groupModel: groupModel,
    _plumbing: {
      str: _str, pageFn: _pageFn, pageState: _pageState, sessionOf: _sessionOf, titleOf: _titleOf,
      render: _render, toast: _toast, warn: _warn, request: _request,
    },
  });
})();
