//@provides: CTMSessionGroupMenu
// The NON-DRAG path.
//
// WCAG 2.2 SC 2.5.7 says every dragging movement must also be achievable with a
// single pointer and no drag -- keyboard support alone does not satisfy it. So the group gesture has a
// menu twin, and this module builds those items:
//
//   * on an Active row: "Group with…", "Add to group…" (only while a group exists), and "Remove from
//     group" (only for a row that is already a member);
//   * on a group head: Rename, Pin/Unpin, Close group, Ungroup.
//
// It is a BUILDER, not a second implementation: every item's onclick calls the very same entry points
// the gesture calls (`CTMSessionGroupActions`, i.e. public/js/session-group-actions.js), so the two
// paths cannot drift. The module owns no state, no store and no DOM until asked to open a menu.
//
// The two parent items used
// to be inert section labels ("Group with ▸" then a flat list of up to 12 candidates), which read as
// DISABLED and buried the session the owner wanted: in a long session list the wanted row was usually past the
// 12th. Each is now ONE ENABLED item that opens the repo's own APG combobox -- `CtmModelPicker`
// (public/js/model-picker.js; the repo rule "one combobox, never a fifth copy") -- over
// EVERY groupable session, in the Active list's own order, searchable and scrollable. The candidate walk
// is still `groupCandidates`/`groupList`; only the cap moves (`groupCandidates(src, Infinity)`), so there
// is no second candidate rule and no bespoke listbox to keep in step with the menu.
//
// The RECENT row's menu
// (`recentItemsHtml` / `openRecentRowMenu`): its FIRST item is Star/Unstar, which calls the page's own
// `togglePinSession` -- the very function today's right-click ran, so the endpoint (POST
// /api/session/star) and the optimistic row update are unchanged -- followed by the same group items.
// A Recent row is not a live session, so the source's own member ref (`{id, machine}`) and group stamp
// are read from the rendered row (its `data-group-id`, its machine chip) rather than from `state`.
//
// Dual runtime exactly like public/js/core/user-groups.js: browser global + module.exports for tests.

'use strict';

var PICKER_LABEL = { group: 'Group with', join: 'Add to group' };
var PICKER_ACTION = { group: 'Group', join: 'Add' };
var PICKER_TITLE = 'Group session';
var PICKER_EMPTY = 'No other session can be grouped';
var PICKER_NO_MATCH = 'No match';
var MENU_CLASS = 'tab-context-menu';
var MENU_ID = 'session-group-context-menu';
var PAGE_MENU_ID = 'tab-context-menu';
var SOURCE_LISTS = ['session-list', 'recent-session-list'];

function _str(value) { return value == null ? '' : String(value); }

// The page's own escapers when they exist (the head markup uses them), else a local pair. Both the JS
// literal inside the onclick and the HTML attribute are escaped, so an id can never break the markup.
function _pageFn(name) {
  var scope = typeof globalThis !== 'undefined' ? globalThis : null;
  if (scope && typeof scope[name] === 'function') return scope[name];
  var win = typeof window !== 'undefined' ? window : null;
  if (win && typeof win[name] === 'function') return win[name];
  return null;
}

function _escHtml(value) {
  return _str(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function _jsArg(value) {
  return _str(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r?\n/g, '\\n');
}

function _html(value) {
  var escape = _pageFn('escHtml');
  return escape ? escape(value) : _escHtml(value);
}

/** The writers and readers the gesture uses (public/js/session-group-actions.js), read LAZILY. */
function _actions() {
  var scope = typeof globalThis !== 'undefined' ? globalThis : null;
  var api = scope && scope.CTMSessionGroupActions;
  return api && typeof api === 'object' ? api : null;
}

function _call(name) {
  var args = Array.prototype.slice.call(arguments, 1);
  var api = _actions();
  if (!api || typeof api[name] !== 'function') return Promise.resolve(null);
  return api[name].apply(api, args);
}

// The items' writers. The group items go through `openGroupPicker` (which calls the same
// `CTMSessionGroupActions` entries); "Remove from group" is the one inline handler left -- it needs no
// picker, so it calls the writer directly, exactly as the gesture's `groupOnRelease` does.
function leaveGroup(srcId) { return _call('removeFromGroup', { id: srcId }); }
// The Recent row's own variant. A Recent row may live on ANOTHER machine, and it is
// not in the page's session map, so the member ref carries the machine read off the row itself
// (lib/api/session-groups.js keys a member `(machine, ctmSessionId)`); `''` is the local machine, i.e.
// what the Active path sends today.
function leaveGroupRow(srcId, machine) { return _call('removeFromGroup', { id: srcId, machine: machine }); }
// The star item is the page's own toggle (public/index.html#togglePinSession), read lazily
// through the global, so the /api/session/star call and its optimistic row update stay in ONE place.
function toggleStar(sessionId) {
  var fn = _pageFn('togglePinSession');
  return typeof fn === 'function' ? fn(_str(sessionId).trim()) : null;
}
function renameGroupHead(groupId) { return _call('startGroupNameEdit', groupId, { selectAll: true }); }
function toggleGroupHeadPin(groupId) { return _call('toggleGroupPin', groupId); }
function closeGroupHead(groupId) { return _call('closeGroup', groupId); }
function ungroupHead(groupId) { return _call('ungroup', groupId); }

/**
 * An enabled menu item. A label with no handler used to be drawn greyed
 * (`aria-disabled="true"` + `pointer-events:none`), which is what read as a broken menu; the callers now
 * decide whether an item exists at all instead of drawing a disabled one.
 */
function _item(label, handlerHtml) {
  return '<div class="ctx-item" role="menuitem" onclick="' + _str(handlerHtml).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;') + '">' + _html(label) + '</div>';
}

// The picker opener. ONE enabled item per action, and no inline handler: the data attributes are
// read by the ONE delegated click listener below, so the item works in either menu (the page's
// `#tab-context-menu` and this module's own).
function _openItem(label, kind, src, machine) {
  return '<div class="ctx-item" role="menuitem" data-sg-open="' + _html(kind) + '"'
    + ' data-sg-src="' + _html(_str(src).trim()) + '"'
    + ' data-sg-machine="' + _html(_str(machine)) + '">' + _html(label) + '</div>';
}

/** At least one row may be group WITH (`groupCandidates` is the one candidate rule). */
function _candidateCount(src) {
  var api = _actions();
  if (!api || typeof api.groupCandidates !== 'function') return 0;
  var rows = api.groupCandidates(src, 1);
  return Array.isArray(rows) ? rows.length : 0;
}

/** The page's current groups (`groupList` is the one reader the drag path also uses). */
function _groups() {
  var api = _actions();
  if (!api || typeof api.groupList !== 'function') return [];
  var list = api.groupList();
  return Array.isArray(list) ? list : [];
}

/** The row as the page holds it, through the actions module's own page lookup (needs its meta). */
function _sessionOfId(id) {
  var api = _actions();
  var plumbing = api && api._plumbing;
  return plumbing && typeof plumbing.sessionOf === 'function' ? plumbing.sessionOf(id) : null;
}

/** The row may be grouped at all -- the actions module's own rule, never a second copy. */
function _rowIsGroupable(id) {
  var api = _actions();
  if (!api || typeof api.isGroupableRow !== 'function') return true;
  return api.isGroupableRow({ id: id, session: _sessionOfId(id) }) !== false;
}

/**
 * The Active row's group items, ready to be embedded in the page's context menu markup.
 * EVERY item is enabled: "Group with…" while the row is groupable and a candidate exists, "Add to
 * group…" only while a group exists, "Remove from group" only for a member. Nothing at all otherwise.
 * @param {string} sessionId the row's session id
 * @returns {string} HTML ('' when the row may not be grouped at all)
 */
function activeItemsHtml(sessionId) {
  var id = _str(sessionId).trim();
  var api = _actions();
  if (!id || !api) return '';
  if (!_rowIsGroupable(id)) return '';
  var own = typeof api.groupOfId === 'function' ? api.groupOfId(id) : null;
  var items = '';
  if (_candidateCount(id)) items += _openItem('Group with…', 'group', id, '');
  // No groups means no item at all -- a greyed "No groups yet" is what read as a broken menu.
  if (_groups().length) items += _openItem('Add to group…', 'join', id, '');
  if (own) items += _item('Remove from group', "CTMSessionGroupMenu.leaveGroup('" + _jsArg(id) + "')");
  return items ? '<div class="ctx-sep"></div>' + items : '';
}

/**
 * A group head's own items: Rename, Pin/Unpin, Close group, Ungroup.
 * @param {string} groupId
 * @returns {string} HTML ('' when the page's actions module is not loaded)
 */
function headItemsHtml(groupId) {
  var id = _str(groupId).trim();
  var api = _actions();
  if (!id || !api) return '';
  var model = typeof api.groupModel === 'function' ? api.groupModel(id) : null;
  var pinned = !!(model && model.pinned);
  return ''
    + _item('Rename', "CTMSessionGroupMenu.renameGroupHead('" + _jsArg(id) + "')")
    + _item(pinned ? 'Unpin' : 'Pin', "CTMSessionGroupMenu.toggleGroupHeadPin('" + _jsArg(id) + "')")
    + _item('Close group', "CTMSessionGroupMenu.closeGroupHead('" + _jsArg(id) + "')")
    + _item('Ungroup', "CTMSessionGroupMenu.ungroupHead('" + _jsArg(id) + "')");
}

// --- the head's own menu -------------------------------------------------------------------------
// The head markup is public/js/core/user-groups.js's (not this file), so the head opens
// its menu through ONE capture-phase listener here rather than through a new inline attribute.

function _doc() { return typeof document !== 'undefined' && document ? document : null; }

function _hideMenu() {
  var doc = _doc();
  if (!doc) return;
  var node = typeof doc.getElementById === 'function' ? doc.getElementById(MENU_ID) : null;
  if (node && node.parentNode) node.parentNode.removeChild(node);
  doc.removeEventListener('mousedown', _onDismissMouseDown, true);
  doc.removeEventListener('contextmenu', _onDismissContextMenu, true);
  // No window `scroll`/`resize` teardown, deliberately. Capture-phase `scroll` on the window fires for
  // EVERY scroller's activity, including the app's own: the tab bar scroll-behavior:smooth emits a scroll
  // event per animation frame, and a Recent list scrolling is enough. A menu open at the pointer was
  // therefore deleted mid-interaction -- this function, invoked by the browser as a registered listener
  // with no JS caller, removed the node 9 ms after it opened, which is the `element was detached from the
  // DOM, retrying` timeout in tests-e2e/session-groups-flow.test.js step 11. The menu is position:fixed at
  // the pointer, so neither an unrelated scroll nor a viewport resize leaves it stale. Dismissal is
  // press-driven: an outside `mousedown`, a `contextmenu` elsewhere, or closeMenus().
}

function _onDismissContextMenu(event) {
  // A right-click anywhere else closes the open menu; the head's own handler re-opens its own.
  _hideMenu();
  void event;
}

// A press INSIDE the menu is the first half of a click on one of its own items: removing the menu there
// would delete the item before the click is dispatched, so no item of this module's own menu could ever
// fire by mouse (found while making the picker clickable). Only an outside press dismisses.
function _onDismissMouseDown(event) {
  var doc = _doc();
  var menu = doc && typeof doc.getElementById === 'function' ? doc.getElementById(MENU_ID) : null;
  var target = event && event.target;
  if (menu && target && typeof menu.contains === 'function' && menu.contains(target)) return;
  _hideMenu();
}

function _headFromEvent(event) {
  var target = event && event.target;
  if (!target || typeof target.closest !== 'function') return null;
  var head = target.closest('.group-head[data-group-id]');
  if (!head) return null;
  // A system head (merge queue / fleet sync) has no menu -- the reaper owns its lifetime.
  if (typeof head.querySelector === 'function' && !head.querySelector('[data-group-close]')) return null;
  return head;
}

// ONE menu at a time (MENU_ID), positioned at the pointer and clamped into the viewport. Shared by the
// group head's menu and the Recent row's menu, so the two cannot drift.
function _openMenuAt(event, html) {
  var doc = _doc();
  if (!doc || !html) return null;
  if (event && event.preventDefault) event.preventDefault();
  if (event && event.stopPropagation) event.stopPropagation();
  _hideMenu();
  var menu = doc.createElement('div');
  menu.className = MENU_CLASS;
  menu.id = MENU_ID;
  menu.setAttribute('role', 'menu');
  menu.innerHTML = html;
  doc.body.appendChild(menu);
  var win = doc.defaultView || (typeof window !== 'undefined' ? window : null);
  var width = menu.offsetWidth || 160, height = menu.offsetHeight || 120;
  var vw = (win && win.innerWidth) || 0, vh = (win && win.innerHeight) || 0;
  var x = Number(event && event.clientX) || 0, y = Number(event && event.clientY) || 0;
  if (vw && x + width > vw) x = Math.max(0, vw - width - 4);
  // A menu taller than the viewport scrolls inside its own max-height/overflow (see
  // .tab-context-menu in public/css/app.css), so the top clamp must never go negative -- it parks the
  // menu at 4 px instead of pushing its first items off-screen.
  if (vh) y = Math.max(4, Math.min(y, vh - height - 4));
  menu.style.position = 'fixed';
  menu.style.left = x + 'px';
  menu.style.top = y + 'px';
  doc.addEventListener('mousedown', _onDismissMouseDown, true);
  doc.addEventListener('contextmenu', _onDismissContextMenu, true);
  // (No scroll/resize dismissal -- see _hideMenu: it deleted the menu out from under an open click.)
  return menu;
}

function openHeadMenu(event) {
  var head = _headFromEvent(event);
  if (!head) return null;
  var groupId = _str(head.getAttribute('data-group-id')).trim();
  return groupId ? _openMenuAt(event, headItemsHtml(groupId)) : null;
}

// --- the picker: ONE item per action, `CtmModelPicker` over EVERY candidate ---------------
// Why: the menu used to be "Group with ▸" (an inert greyed label) over a flat list capped at 12, with 94
// sessions on the page -- so the wanted session was usually not in the list at all, and the label made the
// whole section read as disabled. Each parent item now opens the repo's own APG combobox
// (public/js/model-picker.js; "one combobox, never a fifth copy") over every groupable
// session -- the SAME `groupCandidates`/`groupList` walk, asked for `Infinity` so nothing is dropped -- in
// the order the Active list renders its rows. Single-pointer throughout, so WCAG 2.2 SC 2.5.7 still holds
// without a drag, and there is no second listbox to keep in step with the menu.

/** The shared combobox, read LAZILY (`window.CtmModelPicker`, loaded before this module, index.html:2627). */
function _picker() {
  var scope = typeof globalThis !== 'undefined' ? globalThis : null;
  var api = scope && scope.CtmModelPicker;
  return api && typeof api.open === 'function' ? api : null;
}

/** The source ROW element: an attribute scan over the two lists, never a selector built from the id. */
function _rowAnchor(src) {
  var doc = _doc();
  if (!doc || typeof doc.getElementById !== 'function') return null;
  for (var l = 0; l < SOURCE_LISTS.length; l += 1) {
    var list = doc.getElementById(SOURCE_LISTS[l]);
    if (!list || typeof list.querySelectorAll !== 'function') continue;
    var rows = list.querySelectorAll('[data-session-id]');
    for (var i = 0; i < rows.length; i += 1) {
      if (_str(_attrOf(rows[i], 'data-session-id')).trim() === src) return rows[i];
    }
  }
  return null;
}

/** The "Group with" tab's rows: `groupCandidates` uncapped, mapped to the component's PickerRow shape. */
function _candidateRows(src) {
  var api = _actions();
  if (!api || typeof api.groupCandidates !== 'function') return [];
  var rows = api.groupCandidates(src, Infinity);
  return (Array.isArray(rows) ? rows : []).map(function (row) {
    var id = _str(row && row.id).trim();
    var machine = _str(row && row.machine);
    return {
      key: id, label: _str(row && row.label) || id,
      // `project · machine`, read off the row the page holds (the candidate carries the machine only).
      sublabel: [_str(_projectOfId(id)), machine].filter(Boolean).join(' · '),
      badges: [], data: { id: id, machine: machine },
    };
  });
}

/** The row's project, from the page's own session record (the same lookup the detail pane uses). */
function _projectOfId(id) {
  var session = _sessionOfId(id);
  return _str(session && session.meta && session.meta.project);
}

/** The "Add to group" tab's rows: `groupList`, mapped to the same PickerRow shape. */
function _groupRows() {
  return _groups().map(function (group) {
    var id = _str(group && group.id).trim();
    return { key: id, label: _str(group && group.name) || id, sublabel: '', badges: [], data: { id: id, machine: '' } };
  });
}

/** Applying a row runs the very writer the drag runs, and answers the `{ok}` the picker closes on. */
function _applyPickerRow(kind, src, machine, row) {
  var data = (row && row.data) || {};
  var dst = _str(data.id).trim();
  if (!dst) return Promise.resolve({ ok: false });
  var call = kind === 'join'
    ? _call('addToGroup', { id: src, machine: machine }, dst)
    : _call('createGroupFrom', { id: src, machine: machine }, { id: dst, machine: _str(data.machine) });
  return Promise.resolve(call).then(function (result) { return { ok: !!result }; });
}

/** The detail pane the component draws for the selected row: title, project, machine, status. */
function _detailNode(row) {
  var doc = _doc();
  if (!doc || typeof doc.createElement !== 'function') return null;
  var data = (row && row.data) || {};
  var session = _sessionOfId(data.id);
  var meta = (session && session.meta) || {};
  var wrap = doc.createElement('div');
  wrap.className = 'ctm-session-group-detail';
  var lines = [
    ['Title', _str(row && row.label)],
    ['Project', _str(meta.project)],
    ['Machine', _str(data.machine) || 'local'],
    ['Status', _str(meta.bucket || meta.status)],
  ];
  for (var i = 0; i < lines.length; i += 1) {
    if (!lines[i][1]) continue;
    var line = doc.createElement('div');
    line.className = 'ctm-session-group-detail-line';
    line.textContent = lines[i][0] + ': ' + lines[i][1];
    wrap.appendChild(line);
  }
  return wrap;
}

/** One picker tab: its rows come from the one walk, its apply from the one writer. */
function _pickerTab(kind, src, machine) {
  return {
    id: kind,
    label: PICKER_LABEL[kind] || PICKER_LABEL.group,
    loadRows: function () {
      return Promise.resolve({
        groups: [{ id: kind, label: '', rows: kind === 'join' ? _groupRows() : _candidateRows(src) }],
        emptyMessage: PICKER_EMPTY,
        noMatchMessage: PICKER_NO_MATCH,
      });
    },
    detail: _detailNode,
    actions: [{ id: 'apply', label: PICKER_ACTION[kind] || PICKER_ACTION.group, primary: true }],
    onApply: function (row) { return _applyPickerRow(kind, src, machine, row); },
  };
}

/**
 * Close BOTH context menus, then open `CtmModelPicker` on the source row with the two tabs
 * (`join` only while a group exists). `anchor` defaults to the source row element in `#session-list` /
 * `#recent-session-list` (attribute scan), falling back to `document.body`.
 * @param {{kind?: string, src: string, machine?: string, anchor?: Element}} opts
 * @returns {object|null} the picker handle, or null when the component (or the row) is not there
 */
function openGroupPicker(opts) {
  var options = opts && typeof opts === 'object' ? opts : {};
  var src = _str(options.src).trim();
  if (!src) return null;
  var kind = _str(options.kind) === 'join' ? 'join' : 'group';
  var machine = _str(options.machine);
  _closeMenus();
  var picker = _picker();
  if (!picker) return null;
  var doc = _doc();
  var anchor = options.anchor || _rowAnchor(src) || (doc && doc.body) || null;
  var tabs = [_pickerTab('group', src, machine)];
  if (_groups().length) tabs.push(_pickerTab('join', src, machine));
  return picker.open({ anchor: anchor, title: PICKER_TITLE, tabs: tabs, initialTab: kind });
}

/** Both context menus: this module's own (`#session-group-context-menu`) and the page's (`#tab-context-menu`). */
function _closeMenus() {
  var doc = _doc();
  _hideMenu();
  var pageHide = _pageFn('_hideTabContextMenu');
  if (typeof pageHide === 'function') { pageHide(); return; }
  var page = doc && typeof doc.getElementById === 'function' ? doc.getElementById(PAGE_MENU_ID) : null;
  if (page && page.parentNode) page.parentNode.removeChild(page);
}

/** ONE delegated click listener: any `[data-sg-open]` item opens the picker for its own row. */
function _onMenuClick(event) {
  var target = event && event.target;
  if (!target || typeof target.closest !== 'function') return;
  var opener = target.closest('[data-sg-open]');
  if (!opener) return;
  if (event.preventDefault) event.preventDefault();
  if (event.stopPropagation) event.stopPropagation();
  openGroupPicker({
    kind: _str(_attrOf(opener, 'data-sg-open')),
    src: _str(_attrOf(opener, 'data-sg-src')),
    machine: _str(_attrOf(opener, 'data-sg-machine')),
  });
}

// --- the Recent row's menu -----------------------------------------------------------
// A Recent row is not a live session, so everything the group items need about the SOURCE is read off
// the rendered row: its `data-session-id`, the `data-group-id` the row template writes when the row is
// a member, and its machine chip (session-commands.js#machineChipHtml). Never a selector built
// from the id -- an attribute scan, exactly like public/js/session-pin-order-ui.js.

function _recentListEl() {
  var doc = _doc();
  if (!doc || typeof doc.getElementById !== 'function') return null;
  var list = doc.getElementById('recent-session-list');
  return list && typeof list.querySelectorAll === 'function' ? list : null;
}

function _attrOf(node, name) { return node && typeof node.getAttribute === 'function' ? node.getAttribute(name) : null; }

/** The source row's own member context: its group stamp (or null) and the machine it runs on. */
function recentRowContext(sessionId) {
  var list = _recentListEl();
  if (!list || !sessionId) return null;
  var rows = list.querySelectorAll('.recent-item[data-session-id]');
  for (var i = 0; i < rows.length; i += 1) {
    if (_str(_attrOf(rows[i], 'data-session-id')).trim() !== sessionId) continue;
    var row = rows[i];
    var groupId = _str(_attrOf(row, 'data-group-id')).trim();
    var chip = typeof row.querySelector === 'function' ? row.querySelector('.machine-chip[data-machine-id]') : null;
    var pinned = !!(row.classList && row.classList.contains('pinned'));
    return {
      row: row,
      starred: pinned,
      machine: _str(_attrOf(chip, 'data-machine-id')).trim(),
      group: groupId ? { id: groupId, name: _str(_attrOf(row, 'data-group-name')).trim() || groupId, pinned: _str(_attrOf(row, 'data-group-pinned')) === 'true' } : null,
    };
  }
  return null;
}

/**
 * The Recent row's items, ready for the page's context menu: Star/Unstar FIRST (the same
 * page entry point today's right-click runs), then the group items. `opts` may name the row's own
 * `{starred, machine, group}` (the test path); otherwise they are read off the rendered row.
 * @param {string} sessionId
 * @param {{starred?: boolean, machine?: string, group?: object}} [opts]
 * @returns {string} HTML ('' when the row may not be grouped at all)
 */
function recentItemsHtml(sessionId, opts) {
  var id = _str(sessionId).trim();
  var api = _actions();
  if (!id || !api) return '';
  var options = opts && typeof opts === 'object' ? opts : {};
  var read = (options.group !== undefined || options.machine !== undefined || options.starred !== undefined)
    ? null : recentRowContext(id);
  var starred = options.starred !== undefined ? options.starred === true : !!(read && read.starred);
  var machine = options.machine !== undefined ? _str(options.machine)
    : (read && read.machine) || '';
  var own = options.group !== undefined ? options.group : ((read && read.group) || null);
  if (!own && typeof api.groupOfId === 'function') own = api.groupOfId(id);
  var items = '';
  // The Recent row gets the same ONE-item-per-action menu as the Active row; `machine`
  // travels with the item so the picker can send the Recent row's own member ref.
  if (_candidateCount(id)) items += _openItem('Group with…', 'group', id, machine);
  if (_groups().length) items += _openItem('Add to group…', 'join', id, machine);
  if (own) items += _item('Remove from group', "CTMSessionGroupMenu.leaveGroupRow('" + _jsArg(id) + "','" + _jsArg(machine) + "')");
  return _item(starred ? 'Unstar' : 'Star', "CTMSessionGroupMenu.toggleStar('" + _jsArg(id) + "')")
    + (items ? '<div class="ctx-sep"></div>' + items : '');
}

/**
 * Open the Recent row's menu at the pointer. Called from the row's own `oncontextmenu`
 * (public/index.html#sessionItemHtml / #renderServerSearchResults), which is why the id arrives as a
 * plain string. Returns the menu element, or null when the row is not groupable.
 */
function openRecentRowMenu(event, sessionId) {
  var id = _str(sessionId).trim();
  if (!id) return null;
  var read = recentRowContext(id);
  var html = recentItemsHtml(id, read ? { starred: read.starred, machine: read.machine, group: read.group } : {});
  return html ? _openMenuAt(event, html) : null;
}

// --- the Recent group's disclosure ----------------------------------------------
// The Recent list draws each group as a native <details>, so the open/closed state lives in the DOM.
// The state is the ONE pref the Active list owns (`group_expanded`, {[groupId]: boolean},
// default COLLAPSED, so a stored `true` is the deviation that matters), and a
// `toggle` event does not bubble -- hence ONE capture-phase listener that writes the pref back. Both
// values are stored, exactly as the DOM reports them. The page's map is `window._ctmState.groupExpanded`
// (public/index.html:3435).

function _pageState() {
  var scope = typeof globalThis !== 'undefined' ? globalThis : null;
  if (scope && scope._ctmState) return scope._ctmState;
  return (typeof state !== 'undefined' && state) ? state : null;
}

function _onRecentGroupToggle(event) {
  var target = event && event.target;
  if (!target || String(target.tagName).toUpperCase() !== 'DETAILS') return;
  if (!target.classList || !target.classList.contains('recent-group')) return;
  var id = _str(target.getAttribute('data-group-id')).trim();
  if (!id) return;
  var st = _pageState();
  if (!st) return;
  if (!st.groupExpanded || typeof st.groupExpanded !== 'object') st.groupExpanded = {};
  st.groupExpanded[id] = target.open === true;
  var save = _pageFn('savePref');
  if (typeof save === 'function') save('group_expanded', st.groupExpanded);
}

var api = {
  activeItemsHtml: activeItemsHtml,
  headItemsHtml: headItemsHtml,
  openHeadMenu: openHeadMenu,
  hideMenu: _hideMenu,
  leaveGroup: leaveGroup,
  renameGroupHead: renameGroupHead, toggleGroupHeadPin: toggleGroupHeadPin,
  closeGroupHead: closeGroupHead, ungroupHead: ungroupHead,
  // The Recent row's menu.
  recentItemsHtml: recentItemsHtml, openRecentRowMenu: openRecentRowMenu,
  recentRowContext: recentRowContext, toggleStar: toggleStar,
  leaveGroupRow: leaveGroupRow,
  // The picker (the "Group with…" / "Add to group…" items' target).
  openGroupPicker: openGroupPicker, closeMenus: _closeMenus,
};

if (typeof module !== 'undefined' && module.exports) module.exports = api;
// The page global (`window` is the browser global; the test sandbox's `window` is its own context).
// A host with no `window` still gets the API through module.exports above.
if (typeof window !== 'undefined' && window) {
  window.CTMSessionGroupMenu = api;
  // One capture-phase listener, so the head needs no new inline attribute (its markup file is frozen).
  var _document = _doc();
  if (_document && typeof _document.addEventListener === 'function') {
    _document.addEventListener('contextmenu', function (event) {
      var head = _headFromEvent(event);
      if (!head) return;
      openHeadMenu(event);
    }, true);
    // The Recent group's disclosure pref (capture, because `toggle` does not bubble).
    _document.addEventListener('toggle', _onRecentGroupToggle, true);
    // ONE delegated click listener serves BOTH menus (the page's #tab-context-menu and this
    // module's own), so the "Group with…"/"Add to group…" items need no inline handler. Capture phase:
    // the page's own inline handlers must not pre-empt it.
    _document.addEventListener('click', _onMenuClick, true);
  }
}
