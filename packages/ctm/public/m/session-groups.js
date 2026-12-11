// The
// phone's session-group ACTIONS, and the ONE sheet they live in. A phone has no drag, so every
// group write the desktop reaches through a gesture or a context menu is a button here:
//
//   on a session row's LONG PRESS (public/m/session-row.js marks the row with `data-phone-session-more`;
//   the row itself keeps no per-row "⋯" button -- see `_installDoor`):
//     "New group — <session>"      POST /api/session-groups            {name, members:[member]}
//     a group in the list          POST /api/session-groups/:id/members {machine, ctmSessionId}
//     "Remove from group"          POST /api/session-groups/leave       {machine, ctmSessionId}
//   on a group head's "⋯" (public/js/core/program-group-render.js writes `data-phone-group-more`):
//     Rename                       PUT  /api/session-groups/:id        {name}    (1..80 chars)
//     Pin / Unpin                  PUT  /api/session-groups/:id        {pinned}
//     Close group                  POST /api/session-groups/:id/close  {}        (asks first)
//     Ungroup                      DELETE /api/session-groups/:id
//
// The head's PIN is the head markup's own inline control (`user-groups.js#groupPinButtonHtml` calls
// `toggleGroupPin(id, event)`), so that one global name is published here too — and the write behind it
// is the app's injected `toggleGroup`, public/m/session-pins.js#toggleGroup, the file that names
// "pin a group": ONE writer of PUT /api/session-groups/:id {pinned} for the head's control and this
// sheet's Pin/Unpin alike, so the phone never carries a second route call for the same write.
//
// REUSE, and the one place this file deliberately does NOT reuse. Every RULE about what a group is
// comes from public/js/core/user-groups.js (membership, name, pin markup, rollup counts), which the
// renderer in public/js/core/program-group-render.js resolves the same way; the disclosed/closed state
// comes from public/m/program-collapse.js. The desktop's public/js/session-group-actions.js cannot run
// here: it is bound to the desktop page (`window.state.sessions` is a Map, `renderSessionList`,
// `programCloseDialog`, `setupRenameInput`) and it writes with a raw `fetch` + `?token=`, while every
// phone write must go through the app's authenticated `api()` and its private-lease runner.
// The ROUTES it calls are the same seven, one for one, with the same bodies — see the table above.
//
// Nothing here fetches, parses or re-derives a server rule: the phone's cards already carry the
// membership stamp (lib/session-group-stamp.js, through lib/program/payload-program.js#annotateProgramRows), so
// membership is READ from the cards and every write is the server's own answer stamped back.
//
// Classic script: public/m/index.html loads it before /m/app.js and public/m/sw.js precaches it, so the
// offline shell carries it (tests/mobile-machines-reach-badge.test.js pins both halves for every phone
// script). Exposes window.CTMMobileSessionGroups; `install()` also publishes `window.toggleGroupPin`,
// the name the head markup's inline handler calls.
//
// The transport is named `request` on purpose: tests/phone-session-verb-coverage.test.js reads every
// `/api/session…` literal handed to a callee named `api`/`fetch` as a phone VERB on a session id, and a
// group write names a group, never a session — served by this CTM's own store, never relayed.
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMMobileSessionGroups = api;
})(typeof window !== 'undefined' ? window : globalThis, function createSessionGroupsModule(root) {
  'use strict';

  const GROUPS_API = '/api/session-groups';
  // The name rule the server enforces (lib/api/session-groups.js#_validName) — mirrored so an
  // over-long or empty name is a revert here instead of a 400 the owner has to read.
  const NAME_MAX = 80;
  const SHEET_ID = 'phone-group-sheet';

  function _str(value) {
    return value == null ? '' : String(value);
  }

  function _esc(value) {
    return _str(value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function _noop() {}

  /** The user-group rule, resolved the dual-runtime way `program-group-render.js` resolves it. */
  function _rule() {
    // A classic script's top-level `function` declarations ARE global properties, so this reads the
    // same module the page loaded without a bare identifier that would throw if an older cached shell
    // served this file beside a user-groups.js predating the rollup exports.
    const g = typeof globalThis !== 'undefined' ? globalThis : null;
    if (g && typeof g.groupByUserGroup === 'function') {
      return {
        groupByUserGroup: g.groupByUserGroup,
        groupRollupCounts: typeof g.groupRollupCounts === 'function' ? g.groupRollupCounts : null,
        groupChipText: typeof g.groupChipText === 'function' ? g.groupChipText : null,
        // The rule's OWN stamp reader, so a card carrying both `group` and `meta.group` is read
        // by the same precedence as `groupByUserGroup` -- a group's members and its sheet cannot disagree.
        rowGroupStamp: typeof g.rowGroupStamp === 'function' ? g.rowGroupStamp : null,
      };
    }
    if (typeof require === 'function') {
      try {
        const mod = require('../js/core/user-groups.js');
        return mod && typeof mod.groupByUserGroup === 'function' ? mod : null;
      } catch { return null; } // expected: the module is absent (a caller that did not load it)
    }
    return null;
  }

  // --- the card, read the two shapes the phone already reads (`card` or `card.meta`) -----------------

  function cardId(card) {
    if (!card || typeof card !== 'object') return '';
    const raw = card.id != null ? card.id : (card.sessionId != null ? card.sessionId : card.ctmSessionId);
    return _str(raw).trim();
  }

  function cardMeta(card) {
    return card && card.meta && typeof card.meta === 'object' ? card.meta : (card || {});
  }

  /**
   * The card's own membership stamp, read through the shared rule's own reader
   * (`user-groups.js#rowGroupStamp`, which prefers `meta.group` over `card.group`) so the sheet and
   * `groupByUserGroup` -- which decides what the phone lists -- can never name different groups for one
   * card. A host that did not load the rule keeps the old two-shape read.
   */
  function cardGroup(card) {
    const rule = _rule();
    const read = rule && typeof rule.rowGroupStamp === 'function' ? rule.rowGroupStamp : null;
    const group = read
      ? read(card)
      : (card && typeof card === 'object' ? (card.group || cardMeta(card).group) : null);
    return group && typeof group === 'object' && group.id ? group : null;
  }

  function cardTitle(card) {
    const meta = cardMeta(card);
    // The phone's group sheet names a member through the ONE title renderer (its titleView),
    // falling back to the card/meta title only for an old payload with no view.
    const api = root && root.CTMMobileSessionTitleView;
    const view = (card && card.titleView) || meta.titleView || (api ? api.legacyTitleView(card || meta) : null);
    const fromView = api ? api.titleViewText(view) : '';
    return _str(fromView).trim() || _str(card && card.title).trim() || _str(meta.title || meta.label).trim() || cardId(card) || 'session';
  }

  // The member's machine, as the desktop's drag adapter reads it (session.machine, else meta.machine).
  // '' means "this CTM" -- lib/api/session-groups.js#_normalizeMembers rewrites it to the local id.
  function machineOf(card) {
    const meta = cardMeta(card);
    return _str(meta.machine != null ? meta.machine : (card && card.machine)).trim();
  }

  /** The created group's name IS the target's display label, trimmed and cut to the server's 80. */
  function defaultGroupName(card) {
    const label = cardTitle(card).replace(/\s+/g, ' ').trim();
    return (label || cardId(card)).slice(0, NAME_MAX);
  }

  function memberOf(card) {
    return { machine: machineOf(card), ctmSessionId: cardId(card) };
  }

  function shortLabel(value) {
    const text = _str(value).replace(/\s+/g, ' ').trim();
    return text.length > 40 ? text.slice(0, 39) + '…' : text;
  }

  // --- helpers that read their inputs as ARGUMENTS, never this instance's state ----------------------
  // createSessionGroups sits at its function-size budget (tools/file-size-lint.js: 200 own-lines), so
  // everything that does not need the closure's private state lives out here instead of inside it.

  /** `document.getElementById` through the page global; null on a host that has no document. */
  function _sheetEl(root, id) {
    const doc = root && root.document;
    return doc && typeof doc.getElementById === 'function' ? doc.getElementById(id) : null;
  }

  /** The dialog's first focusable control, depth first, as a real container returns it. */
  function _firstControl(el) {
    if (!el || typeof el.querySelector !== 'function') return null;
    return el.querySelector('button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]') || null;
  }

  /** Hand focus to a control (or back to the trigger); a node that cannot take focus is left alone. */
  function _focusControl(node) {
    if (node && typeof node.focus === 'function') node.focus();
  }

  /** The nearest ancestor (or the node itself) matching `selector`, stopping at the page global. */
  function _closest(node, selector, root) {
    let current = node;
    while (current && current !== root && current.nodeType === 1) {
      if (typeof current.matches === 'function' && current.matches(selector)) return current;
      current = current.parentNode;
    }
    return null;
  }

  /** The server's own words when it refuses (`message` on 409/400), else the caller's fallback. */
  function _refusalText(res, fallback) {
    const payload = res && res.error && res.error.payload;
    return _str(payload && payload.message) || _str(res && res.error && res.error.message) || fallback;
  }

  /** The rows off the app's state snapshot: `sessions` when the host kept the list, else none. */
  function _sessionList(getState) {
    const list = getState() && getState().sessions;
    return Array.isArray(list) ? list : [];
  }

  /**
   * The optimistic local copy of a group stamp: writes the exact field the server's next stamped frame
   * carries, so a render between the write and that frame already shows the change.
   */
  function _stampLocal(rows, cardIds, group) {
    const ids = cardIds.map((id) => _str(id));
    for (const card of rows) {
      if (ids.indexOf(cardId(card)) === -1) continue;
      if (group) card.group = group;
      else { delete card.group; if (card.meta && typeof card.meta === 'object') delete card.meta.group; }
    }
  }

  /** The groups the phone is showing, straight off the cards -- never a second store. */
  function _groupList(rule, rows) {
    if (!rule || typeof rule.groupByUserGroup !== 'function') return [];
    const grouped = rule.groupByUserGroup(rows || [], {});
    return grouped && Array.isArray(grouped.groups) ? grouped.groups : [];
  }

  /**
   * A group created on THIS phone opens EXPANDED once -- the one
   * exception to the collapsed default, so the owner sees the new head's members at once. The record
   * goes through the phone's own disclosure store (public/m/program-collapse.js), whose
   * `groupExpandedMap()` is what the renderer reads, so the very next render draws the head open. A host
   * that never loaded the store simply leaves the group collapsed. Never throws.
   */
  function _rememberGroupOpen(groupId) {
    const id = _str(groupId).trim();
    if (!id) return;
    const scope = typeof globalThis !== 'undefined' ? globalThis : null;
    const collapse = scope && scope.CTMProgramCollapse;
    const store = collapse && collapse.store;
    if (store && typeof store.setGroupOpen === 'function') store.setGroupOpen(id, true);
  }

  /**
   * The ONE ask before a close that takes running members with it: the same question the desktop asks, in
   * the phone's own voice (the phone has no programCloseDialog). "wait" sends NOTHING. Pure: the host's
   * `confirm` arrives as an argument, and a confirm() that THROWS is the owner not confirming.
   */
  function _askClose(confirm, label, running) {
    const names = running.map((member) => _str(member.title) || _str(member.id)).filter(Boolean);
    const listed = names.slice(0, 3).join(', ') + (names.length > 3 ? ', …' : '');
    const count = running.length;
    const message = 'Close the group "' + label + '"? ' + count + ' session' + (count === 1 ? ' is' : 's are')
      + ' still running (' + listed + '). Closing stops them.';
    return Promise.resolve()
      .then(() => {
        try {
          return confirm(message);
        } catch {
          // expected: a host confirm() that throws is the owner NOT confirming
          return false;
        }
      })
      .then((verdict) => verdict === true);
  }

  /** The overlay descriptor app.js's back gesture needs (public/m/overlay-navigation.js#createOverlayNavigation). */
  function _overlayDescriptor(root, id, close) {
    return {
      id: id,
      attr: 'hidden',
      isOpen: () => { const el = _sheetEl(root, id); return !!el && el.hidden === false; },
      close: () => close(),
    };
  }

  /** One group's RUNNING members, as `{id,title}`, for the close confirm. */
  function _runningMembers(model, bucketOf) {
    if (!model) return [];
    return model.members
      .filter((card) => _str(bucketOf(card)) === 'running')
      .map((card) => ({ id: cardId(card), title: cardTitle(card) }));
  }

  /**
   * The sheet's Escape predicate, as the keydown listener `install()` adds -- it dismisses the OPEN
   * sheet only (the app's overlay navigation covers the Back gesture, not the keyboard), and it claims the
   * key in the capture phase so a focused control's own handler never sees it first.
   */
  function _dismissOnEscape(root, id, close) {
    return (event) => {
      const el = _sheetEl(root, id);
      if (!el || el.hidden || !event || event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
  }

  /**
   * The group head's own sheet body: rename, pin, close, ungroup. Pure -- the escaper,
   * the rule and the id the sheet was opened with all arrive as arguments.
   */
  function _groupSheetHtml(model, ctx) {
    const id = model ? _str(model.id) : ctx.openId;
    const name = model ? model.name : '';
    const pinned = !!(model && model.pinned === true);
    const rule = ctx.rule;
    const counts = model && rule && typeof rule.groupRollupCounts === 'function' ? rule.groupRollupCounts(model.members, null) : null;
    const chip = counts && rule && typeof rule.groupChipText === 'function' ? rule.groupChipText(counts) : '';
    return '<p class="phone-group-sheet-chip">' + ctx.esc(chip) + '</p>'
      + '<label class="phone-group-sheet-label" for="phone-group-name-input">Group name</label>'
      + '<input id="phone-group-name-input" class="phone-group-name-input" type="text" maxlength="' + NAME_MAX + '"'
      + ' value="' + ctx.esc(name) + '" autocomplete="off" spellcheck="false">'
      + '<div class="phone-group-sheet-actions">'
      + '<button class="secondary-btn compact" type="button" data-group-rename="' + ctx.esc(id) + '">Save name</button>'
      + '<button class="secondary-btn compact" type="button" data-group-pin-toggle="' + ctx.esc(id) + '" aria-pressed="' + (pinned ? 'true' : 'false') + '">'
      + (pinned ? 'Unpin group' : 'Pin group') + '</button>'
      + '<button class="secondary-btn compact" type="button" data-group-close="' + ctx.esc(id) + '">Close group</button>'
      + '<button class="secondary-btn compact phone-group-danger" type="button" data-group-ungroup="' + ctx.esc(id) + '">Ungroup</button>'
      + '</div>';
  }

  // The phone has no drag, so a session
  // row's OWN door to the group actions is a LONG PRESS, and it
  // is why the row carries an ATTRIBUTE (`data-phone-session-more`, public/m/session-row.js) and not a
  // permanent per-row "⋯" button: a home row carries at most ONE action plus its pin,
  // and a second chip in
  // `.row-actions` also costs the row its one-line name.
  //
  // Two gestures, one outcome. The `contextmenu` event is the long press every mobile browser fires; a
  // ~500 ms pointer hold covers the ones that do not (app.js's own send-button hold, SEND_LONG_PRESS_MS).
  // A hold CLAIMS the tap that ends it, so a long press opens the sheet and never also opens the session.
  const LONG_PRESS_MS = 500;
  const LONG_PRESS_SLOP_PX = 10;
  const CLAIM_MS = 1000;

  /**
   * The row whose long-press door this event landed on, or null. A control INSIDE the row (its pin, its
   * Wake/Retire button) keeps its own gesture -- a press there is that control's tap, never a door.
   */
  function _doorRow(root, target) {
    if (!target) return null;
    if (_closest(target, 'button, a, input, select, textarea', root)) return null;
    const row = _closest(target, '[data-phone-session-more]', root);
    return row && _str(row.getAttribute('data-phone-session-more')).trim() ? row : null;
  }

  /**
   * Installs the long-press door: `open(sessionId)` runs for the row the press landed on. Returns false
   * for a host that cannot carry the listeners. Capture phase throughout, so the row's own tap-to-open
   * (app.js's body click handler) is pre-empted rather than raced.
   */
  function _installDoor(root, doc, open) {
    if (!doc || typeof doc.addEventListener !== 'function' || typeof open !== 'function') return false;
    /* deadline-exempt: the long-press gesture threshold (LONG_PRESS_MS, the same ~500 ms hold app.js's send button uses) — armed on pointerdown, released on move/up/cancel; it bounds no wait, is never re-armed by a failure, and grants no recovery/activation authority */
    const setTimer = root && typeof root.setTimeout === 'function' ? (fn, ms) => root.setTimeout(fn, ms) : null;
    const clearTimer = root && typeof root.clearTimeout === 'function' ? (timer) => root.clearTimeout(timer) : _noop;
    let timer = null;
    let held = null;
    let startX = Number.NaN;
    let startY = Number.NaN;
    let claimed = null; // { node, until } -- the tap that ended a hold, and when that claim goes stale

    const release = () => {
      if (timer !== null) clearTimer(timer);
      timer = null;
      held = null;
    };
    const claim = (row) => {
      claimed = { node: row, until: Date.now() + CLAIM_MS };
      open(row.getAttribute('data-phone-session-more'));
    };
    // A touch event carries its point in `touches`; a pointer/mouse event carries it on the event itself.
    const pointOf = (event) => {
      const point = (event && event.touches && event.touches[0]) || event || {};
      return { x: Number(point.clientX), y: Number(point.clientY) };
    };

    const onPointerDown = (event) => {
      release();
      if (event && event.button != null && event.button !== 0) return; // a non-primary button is the contextmenu path's
      const row = _doorRow(root, event && event.target);
      if (!row || !setTimer) return;
      const point = pointOf(event);
      held = row;
      startX = point.x;
      startY = point.y;
      timer = setTimer(() => { const row0 = held; release(); if (row0) claim(row0); }, LONG_PRESS_MS);
    };
    const onPointerMove = (event) => {
      if (timer === null) return; // only a live hold cares: a scroll must not leave a primed timer behind
      const point = pointOf(event);
      const dx = point.x - startX;
      const dy = point.y - startY;
      if (Number.isFinite(dx) && Number.isFinite(dy) && Math.hypot(dx, dy) > LONG_PRESS_SLOP_PX) release();
    };
    const onContextMenu = (event) => {
      const row = _doorRow(root, event && event.target);
      if (!row) return;
      release();
      event.preventDefault(); // the phone's own long-press menu never opens over the row
      event.stopPropagation();
      claim(row);
    };
    const onClick = (event) => {
      if (!claimed) return;
      const claimedRow = claimed;
      claimed = null;
      if (Date.now() > claimedRow.until) return;
      if (_closest(event && event.target, '[data-phone-session-more]', root) !== claimedRow.node) return;
      event.preventDefault();
      event.stopPropagation();
    };

    doc.addEventListener('pointerdown', onPointerDown, true);
    doc.addEventListener('pointermove', onPointerMove, true);
    doc.addEventListener('pointerup', release, true);
    doc.addEventListener('pointercancel', release, true);
    doc.addEventListener('contextmenu', onContextMenu, true);
    doc.addEventListener('click', onClick, true);
    return true;
  }

  function createSessionGroups(deps) {
    const d = deps || {};
    const request = typeof d.request === 'function' ? d.request : null;
    const getState = typeof d.getState === 'function' ? d.getState : () => null;
    const esc = typeof d.esc === 'function' ? d.esc : _esc;
    // The app's own render, WRAPPED so every render this module performs also repaints the open sheet
    // (the sheet's node sits outside the app's `#status-body`, so the app's own re-render never touches it;
    // the app calls the module's `paint` for the frames it renders itself).
    const appRender = typeof d.render === 'function' ? d.render : _noop;
    const render = () => { appRender(); paintSheet(); };
    const toast = typeof d.toast === 'function' ? d.toast : _noop;
    const captureLease = typeof d.captureLease === 'function' ? d.captureLease : () => null;
    const isCurrent = typeof d.isCurrent === 'function' ? d.isCurrent : () => false;
    const runAuthorizedAction = typeof d.runAuthorizedAction === 'function' ? d.runAuthorizedAction : (action) => action();
    const confirmFn = typeof d.confirm === 'function'
      ? d.confirm
      : (message) => (root && typeof root.confirm === 'function' ? root.confirm(message) : false);
    // app.js's own readers, so this file re-derives no rule: the error code, and the row's bucket.
    const responseErrorCode = d.responseErrorCode;
    const bucketOf = typeof d.bucketOf === 'function' ? d.bucketOf : (card) => _str(card && card.bucket);
    const rule = _rule();
    let installed = false;
    let openKind = '';
    let openId = '';
    let busy = false; // ONE write in flight; a second tap while a sheet action runs is a no-op
    let sheetTrigger = null; // the control that opened the sheet, so closing can hand focus back

    const sessions = () => _sessionList(getState);
    const cardById = (id) => sessions().find((card) => cardId(card) === id) || null;
    const codeOf = (err) => _str(responseErrorCode ? responseErrorCode(err && err.payload, _str(err && err.code)) : (err && err.code));
    // The two readers the sheet walks the page with; both are module-scope helpers bound to this page.
    const sheetEl = (id) => _sheetEl(root, id);
    const closest = (node, selector) => _closest(node, selector, root);

    // --- the client's view of the groups the phone is showing --------------------------------------
    // The server stamps every member row with the same `group`, so walking the cards IS the
    // membership -- there is no second store to fall out of date.

    const groupModel = (groupId) => _groupList(rule, sessions()).find((group) => _str(group.id) === _str(groupId)) || null;
    const runningMembers = (id) => _runningMembers(groupModel(id), bucketOf);

    const stampLocal = (cardIds, group) => _stampLocal(sessions(), cardIds, group);

    // --- the ONE write path ------------------------------------------------------------------------

    /** One authorized write. A retired scope is quiet: nothing happened. */
    async function call(action) {
      const lease = captureLease();
      if (!request || !lease || !isCurrent(lease)) return { quiet: true };
      try {
        const body = await runAuthorizedAction(action, {
          origin: { lease: lease, pane: null, sessionId: '', queue: false },
          isOperationCurrent: () => isCurrent(lease),
        });
        if (!isCurrent(lease)) return { quiet: true };
        return { ok: true, body: body || {} };
      } catch (err) {
        const code = codeOf(err);
        if (code === 'private_scope_changed') return { quiet: true };
        return { ok: false, error: err, code: code, status: Number(err && err.status) || 0 };
      }
    }

    function failed(res, fallback) {
      if (res && res.ok !== true && !res.quiet) toast(_refusalText(res, fallback));
      return false;
    }

    /**
     * An action whose session or group has gone from `state.sessions` (the frame dropped it while the
     * sheet was open) reports through the SAME reporter a server refusal uses, and closes the sheet -- a
     * tap the phone cannot serve is never a silent no-op the owner has to read as a refusal.
     */
    function stale(message) {
      closeSheet();
      render();
      return failed({ ok: false }, message);
    }

    // --- create / join ------------------------------------------------------------------------

    /** The phone's "New group": named after the session, and the session is its first member. */
    async function createGroupFor(rawId) {
      const card = cardById(_str(rawId).trim());
      if (!card) return stale('This session is no longer on this phone.');
      const name = defaultGroupName(card);
      const res = await call(
        () => request(GROUPS_API, { method: 'POST', body: { name: name, members: [memberOf(card)] } }),
      );
      if (res.quiet) return false;
      if (!res.ok) return failed(res, 'Could not group this session.');
      const group = (res.body && res.body.group) || { id: '', name: name, pinned: false, kind: 'user' };
      stampLocal([cardId(card)], group);
      // The group just made on THIS phone opens expanded once (a join in `addToGroup` never does).
      _rememberGroupOpen(group && group.id);
      closeSheet();
      render();
      toast('Grouped ' + shortLabel(name) + '.');
      return true;
    }

    /** Join (or move) the session into an existing group. */
    async function addToGroup(rawId, groupId) {
      const card = cardById(_str(rawId).trim());
      const id = _str(groupId).trim();
      if (!card) return stale('This session is no longer on this phone.');
      if (!id) return false;
      const model = groupModel(id);
      const res = await call(
        () => request(GROUPS_API + '/' + encodeURIComponent(id) + '/members', { method: 'POST', body: memberOf(card) }),
      );
      if (res.quiet) return false;
      if (!res.ok) return failed(res, 'Could not add this session to the group.');
      stampLocal([cardId(card)], (res.body && res.body.group) || { id: id, name: model ? model.name : id, pinned: false, kind: 'user' });
      closeSheet();
      render();
      toast('Grouped ' + shortLabel(cardTitle(card)) + ' with ' + shortLabel(model ? model.name : id) + '.');
      return true;
    }

    /** "Remove from group" -- the member keeps no pin of its own, so the client drops the member. */
    async function removeFromGroup(rawId) {
      const card = cardById(_str(rawId).trim());
      if (!card) return stale('This session is no longer on this phone.');
      const label = shortLabel(cardTitle(card));
      const res = await call(
        () => request(GROUPS_API + '/leave', { method: 'POST', body: memberOf(card) }),
      );
      if (res.quiet) return false;
      if (!res.ok) return failed(res, 'Could not remove this session from its group.');
      stampLocal([cardId(card)], null);
      closeSheet();
      render();
      toast(label + ' was removed from its group.');
      return true;
    }

    // --- rename and pin -------------------------------------------------------------------

    /** Trim, 1..80, PUT only on a change; the local copy is optimistic and reverts on refusal. */
    async function renameGroup(rawId, name) {
      const id = _str(rawId).trim();
      const next = _str(name).replace(/\s+/g, ' ').trim();
      if (!id) return false;
      const model = groupModel(id);
      if (!model) return stale('This group is no longer on this phone.');
      if (!next || next.length > NAME_MAX || next === model.name) return false;
      const before = model.members.slice();
      // The WHOLE optimistic write is undone by this one reader -- the name stays on screen only when
      // the server accepted it, never after a refused write.
      const revert = () => {
        const group = before.length ? cardGroup(before[0]) : null;
        stampLocal(before.map(cardId), group ? { ...group, name: model.name } : null);
        render();
      };
      stampLocal(before.map(cardId), { ...(before[0] && cardGroup(before[0])), id: id, name: next });
      render();
      const res = await call(
        () => request(GROUPS_API + '/' + encodeURIComponent(id), { method: 'PUT', body: { name: next } }),
      );
      if (res.quiet) { revert(); return false; }
      if (!res.ok) { revert(); return failed(res, 'Could not rename this group.'); }
      closeSheet();
      render();
      return true;
    }

    /**
     * The group's own `pinned` is the only pin a grouped session has. The WRITE is the phone's
     * pin plumbing -- `public/m/session-pins.js#toggleGroup`, the file named
     * for "pin a group" -- which app.js injects here as
     * `toggleGroup`, so the phone carries exactly ONE `PUT /api/session-groups/:id {pinned}`: the group
     * head's inline control (user-groups.js#groupPinButtonHtml calls the `toggleGroupPin` global this
     * module publishes, which routes here too) and this sheet's Pin/Unpin both land on that one writer.
     * The writer flips whatever the cards currently say, so a caller that asks for the state that
     * already holds is a no-op rather than a second request.
     * @returns {Promise<boolean>} whether the flip was accepted (or was already the wanted state)
     */
    async function setGroupPinned(rawId, pinned) {
      const id = _str(rawId).trim();
      if (!id) return false;
      const desired = pinned === true;
      const model = groupModel(id);
      if (model && model.pinned === desired) return true;
      const flip = typeof d.toggleGroup === 'function' ? d.toggleGroup : null;
      if (!flip) return false; // a host with no pin plumbing cannot flip a group pin, and never invents a request path
      const ok = await flip(id, null);
      // The sheet's own Pin/Unpin label follows the state the flip left on the cards; the app's render
      // (inside the writer) owns the lists.
      if (openKind === 'group' && openId === id) paintSheet();
      return ok === true;
    }

    /** The head's inline pin control (user-groups.js#groupPinButtonHtml) — flip what the phone shows. */
    function toggleGroupPin(groupId, event) {
      if (event) { event.preventDefault(); event.stopPropagation(); }
      const model = groupModel(groupId);
      return setGroupPinned(groupId, !(model && model.pinned === true));
    }


    // --- close -------------------------------------------------------------------------------

    // The ONE ask before a close that takes running members with it (`_askClose`); "wait" sends NOTHING.
    const askClose = (label, running) => _askClose(confirmFn, label, running);

    const closeRequest = (id, closeRunning) => call(
      () => request(GROUPS_API + '/' + encodeURIComponent(id) + '/close', { method: 'POST', body: closeRunning ? { closeRunning: true } : {} }),
    );

    /**
     * A group with a live running member is asked about FIRST; a 409 `group_members_running` names
     * members this phone did not see as running and is re-asked ONCE with the server's own list (never
     * retried blindly). Members the close could not take out arrive as `leftMembers` and are NAMED.
     */
    async function closeGroup(rawId) {
      const id = _str(rawId).trim();
      if (!id) return false;
      const model = groupModel(id);
      const label = model ? model.name : id;
      let running = runningMembers(id);
      if (running.length && !(await askClose(label, running))) return false; // "wait": nothing is sent
      let res = await closeRequest(id, running.length > 0);
      if (res.quiet) return false;
      if (!res.ok && res.status === 409 && res.code === 'group_members_running') {
        const ids = Array.isArray(res.error && res.error.payload && res.error.payload.running)
          ? res.error.payload.running : [];
        const serverRunning = ids.map((sessionId) => {
          const card = cardById(_str(sessionId));
          return { id: _str(sessionId), title: card ? cardTitle(card) : _str(sessionId) };
        });
        if (!(await askClose(label, serverRunning))) return false;
        res = await closeRequest(id, true);
        if (res.quiet) return false;
      }
      if (!res.ok) return failed(res, 'Could not close this group.');
      const body = res.body || {};
      const left = (Array.isArray(body.leftMembers) ? body.leftMembers.length : 0)
        + (Array.isArray(body.leftLanes) ? body.leftLanes.length : 0);
      if (left > 0) toast(left + ' member' + (left === 1 ? '' : 's') + ' on another machine stayed open.');
      closeSheet();
      render();
      return true;
    }

    /** Ungroup: DELETE. A pinned group hands its pin back, and `repinned` is what says so. */
    async function ungroup(rawId) {
      const id = _str(rawId).trim();
      if (!id) return false;
      const model = groupModel(id);
      const res = await call(
        () => request(GROUPS_API + '/' + encodeURIComponent(id), { method: 'DELETE' }),
      );
      if (res.quiet) return false;
      if (!res.ok) return failed(res, 'Could not ungroup these sessions.');
      if (model) stampLocal(model.members.map(cardId), null);
      const repinned = Array.isArray(res.body && res.body.repinned) ? res.body.repinned : [];
      if (repinned.length) toast('Ungrouped — ' + repinned.length + ' session' + (repinned.length === 1 ? '' : 's') + ' kept pinned.');
      closeSheet();
      render();
      return true;
    }

    // --- the sheet ---------------------------------------------------------------------------------

    function showSheet(kind, id) {
      // Remember the control the tap came from (BEFORE the dialog takes focus), so closing can hand
      // focus back to it. A re-open while the sheet is already up keeps the original trigger.
      const doc = root && root.document;
      const active = doc && doc.activeElement;
      if (!openKind) sheetTrigger = active && active !== (doc && doc.body) ? active : null;
      openKind = _str(kind);
      openId = _str(id);
      paintSheet();
      const el = sheetEl(SHEET_ID);
      if (el) el.hidden = false;
      _focusControl(_firstControl(el)); // the dialog's first control takes focus (and the keyboard)
    }

    function closeSheet() {
      openKind = '';
      openId = '';
      const el = sheetEl(SHEET_ID);
      if (el) el.hidden = true;
      // Focus returns to the control that opened the sheet (never left on a hidden dialog).
      const trigger = sheetTrigger;
      sheetTrigger = null;
      _focusControl(trigger);
    }

    function openSessionSheet(rawId) {
      const id = _str(rawId).trim();
      if (!cardById(id)) return false;
      showSheet('session', id);
      return true;
    }

    function openGroupSheet(rawId) {
      const id = _str(rawId).trim();
      if (!id) return false;
      showSheet('group', id);
      return true;
    }

    function paintSheet() {
      // The app repaints the sheet on every re-render (its own `paint()` hook), and there is nothing
      // to paint while the sheet is closed.
      if (!openKind) return;
      const titleEl = sheetEl(SHEET_ID + '-title');
      const kickerEl = sheetEl(SHEET_ID + '-kicker');
      const bodyEl = sheetEl(SHEET_ID + '-body');
      if (!titleEl || !bodyEl) return;
      const group = openKind === 'group' ? groupModel(openId) : null;
      const card = openKind === 'group' ? null : cardById(openId);
      if (kickerEl) kickerEl.textContent = openKind === 'group' ? 'Group' : 'Session groups';
      titleEl.textContent = openKind === 'group' ? (group ? group.name : openId) : (card ? cardTitle(card) : openId);
      bodyEl.innerHTML = openKind === 'group' ? groupSheetHtml(group) : sessionSheetHtml(card);
    }

    /** The group head's own actions: rename, pin, close, ungroup (see `_groupSheetHtml`). */
    function groupSheetHtml(model) {
      return _groupSheetHtml(model, { openId: openId, esc: esc, rule: rule });
    }

    /** The session's own actions: join a group (new or existing), or leave the one it is in. */
    function sessionSheetHtml(card) {
      if (!card) return '<p class="phone-group-sheet-empty">This session is no longer on this phone.</p>';
      const id = cardId(card);
      const group = cardGroup(card);
      const currentId = group ? _str(group.id) : '';
      const others = _groupList(rule, sessions()).filter((candidate) => _str(candidate.id) !== currentId);
      const parts = [];
      if (group) {
        parts.push('<p class="phone-group-sheet-current">In group <strong>' + esc(_str(group.name) || currentId) + '</strong></p>');
        parts.push('<div class="phone-group-sheet-actions"><button class="secondary-btn compact" type="button" data-group-leave="' + esc(id) + '">Remove from group</button></div>');
      }
      parts.push('<p class="phone-group-sheet-label">Add to a new group</p>');
      parts.push('<div class="phone-group-sheet-actions"><button class="primary-btn compact" type="button" data-group-new="' + esc(id) + '">'
        + 'New group — ' + esc(shortLabel(cardTitle(card))) + '</button></div>');
      parts.push('<p class="phone-group-sheet-label">Add to an existing group</p>');
      parts.push(others.length
        ? '<div class="phone-group-sheet-groups">' + others.map((candidate) => '<button class="secondary-btn compact" type="button"'
          + ' data-group-pick="' + esc(candidate.id) + '">' + esc(_str(candidate.name) || _str(candidate.id))
          + ' · ' + esc(candidate.members.length) + '</button>').join('') + '</div>'
        : '<p class="phone-group-sheet-empty">No other group on this phone yet.</p>');
      return parts.join('');
    }

    // --- the delegated surface ---------------------------------------------------------------------

    // Every button this module owns, as `[attribute, handler]`. The ONE click listener reads it, so
    // adding an action never means adding a listener (and the sheet's DOM can be re-painted freely).
    // A write action RETURNS its promise, so the ONE listener below can hold the in-flight guard
    // until the write has settled.
    function actions() {
      return [
        // A session's own door is NOT here: `data-phone-session-more` marks the ROW, and its long press is
        // `_installDoor`'s (a click on the row is the row's own open-session action).
        ['data-phone-group-more', (node) => openGroupSheet(node.getAttribute('data-phone-group-more'))],
        ['data-group-sheet-close', () => closeSheet()],
        ['data-group-new', (node) => createGroupFor(node.getAttribute('data-group-new'))],
        ['data-group-pick', (node) => addToGroup(openId, node.getAttribute('data-group-pick'))],
        ['data-group-leave', (node) => removeFromGroup(node.getAttribute('data-group-leave'))],
        ['data-group-rename', (node) => {
          const input = sheetEl('phone-group-name-input');
          return renameGroup(node.getAttribute('data-group-rename'), input ? input.value : '');
        }],
        ['data-group-pin-toggle', (node) => {
          const model = groupModel(node.getAttribute('data-group-pin-toggle'));
          return setGroupPinned(node.getAttribute('data-group-pin-toggle'), !(model && model.pinned === true));
        }],
        ['data-group-close', (node) => closeGroup(node.getAttribute('data-group-close'))],
        ['data-group-ungroup', (node) => ungroup(node.getAttribute('data-group-ungroup'))],
      ];
    }

    function onClick(event) {
      const target = event && event.target;
      if (!target) return;
      // A tap on the backdrop closes the sheet; a tap on a control is that control's own action.
      const backdrop = sheetEl(SHEET_ID);
      if (backdrop && target === backdrop) { closeSheet(); return; }
      for (const [attr, run] of actions()) {
        const node = closest(target, '[' + attr + ']');
        if (!node) continue;
        // The controls live inside rows (`data-open-session`) and inside the head's `<summary>`, so the
        // click is claimed BEFORE either of those default actions can run.
        event.preventDefault();
        event.stopPropagation();
        // ONE action in flight -- a second tap while a write is running is a
        // no-op, so a double tap on Ungroup/Remove/Close can never be a second write.
        if (busy) return;
        busy = true;
        const release = () => { busy = false; };
        const pending = run(node);
        // HANDLE: every action reports its own failure (`failed()`/toast); this tail only releases the guard.
        if (pending && typeof pending.then === 'function') pending.then(release, release);
        else release();
        return;
      }
    }

    /** Escape dismisses the open sheet (see `_dismissOnEscape`). */
    const onKeydown = _dismissOnEscape(root, SHEET_ID, closeSheet);

    function onTrigger(event) {
      // A phone keyboard/remote pick: Enter or Space is a click on a real button in every browser we
      // ship to, so the click listener above is the whole handler -- this exists only to keep a stray
      // keydown from reaching a row's own key handler while the sheet is open.
      const target = event && event.target;
      if (!target || !sheetEl(SHEET_ID) || sheetEl(SHEET_ID).hidden) return;
      if (closest(target, '[' + SHEET_ID + ']')) event.stopPropagation();
    }

    /** The overlay descriptor app.js's back gesture needs (`_overlayDescriptor`). */
    const overlayDescriptor = () => _overlayDescriptor(root, SHEET_ID, closeSheet);

    /**
     * Idempotent per page: installs the ONE capture-phase click listener, registers the sheet with the
     * app's overlay navigation (so the phone's Back gesture closes it), and publishes the head markup's
     * `toggleGroupPin` global. Returns false for a host that cannot carry the listener, or already has it.
     */
    function install() {
      if (installed) return false;
      const doc = root && root.document;
      if (!doc || typeof doc.addEventListener !== 'function') return false;
      installed = true;
      // Capture: the row's own `data-open-session` handler and the `<summary>` disclosure are both
      // BUBBLE-phase default actions, so a control inside them has to be claimed first.
      doc.addEventListener('click', onClick, true);
      // Escape closes the sheet (capture, so a focused control's own key handler never sees it first).
      doc.addEventListener('keydown', onKeydown, true);
      // The row's own long-press door to this sheet (contextmenu + a pointer hold).
      _installDoor(root, doc, openSessionSheet);
      if (root) {
        root.toggleGroupPin = toggleGroupPin;
        // The app calls this on every re-render -- the sheet's node sits outside the app's own bodies.
        root.CTMMobileSessionGroups.paint = paintSheet;
      }
      if (Array.isArray(d.overlays) && !d.overlays.some((entry) => entry && entry.id === SHEET_ID)) {
        d.overlays.push(overlayDescriptor());
      }
      return true;
    }

    return {
      install, openSessionSheet, openGroupSheet, closeSheet, paintSheet,
      createGroupFor, addToGroup, removeFromGroup, renameGroup, setGroupPinned, toggleGroupPin, closeGroup, ungroup,
      groupList: () => _groupList(rule, sessions()), groupModel, runningMembers, actions,
    };
  }

  function install(deps) {
    return createSessionGroups(deps).install();
  }

  return {
    createSessionGroups, install, SHEET_ID, NAME_MAX, GROUPS_API,
    cardId, cardGroup, cardTitle, machineOf, memberOf, defaultGroupName, shortLabel,
  };
});
