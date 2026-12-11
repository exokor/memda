/* Pinned session ordering: handle-only drag (shared Pointer Events primitive) and native movement
controls. The drag state
holds keys, the pointer is captured on #session-list, and the drop indicator lives outside the list,
so a row re-render, sideways drift or a focus change mid-drag cannot end the drag. */
(function (window, document) {
  'use strict';
  if (!window || !document || !document.createElement) return;
  var model = window.CTMActivePinOrderModel;
  if (!model || typeof model.createActivePinOrderController !== 'function') return;
  var root = window;
  var GRIP_ATTR = 'data-pin-order', GRIP_CLASS = 'pin-order-grip', PANEL_ID = 'pin-order-move-panel';
  var SAVED_MSG = 'Pinned session order saved.';
  var state = { focus: null, panel: null };
  var reorder = null;
  function escHtml(v) {
    if (typeof root.escHtml === 'function') return root.escHtml(v);
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }
  function appState() { return window._ctmState || (typeof root.getState === 'function' ? root.getState() : null); }
  function metaOf(s) { return (s && (s.meta || s.session_meta)) || {}; }
  function isPinned(s) { var m = metaOf(s); return !!(m.lifecyclePinned ?? m.lifecycle_pinned); }
  function isWorker(s) { var m = metaOf(s); return m.agentRole === 'worker' || m.agent_role === 'worker'; }
  /* A TL LANE row is never a pinned ROOT here -- the program HEAD holds the pin (its EM row, or
     the synthetic head when the EM is off-list). The read is the task's own: the row's own program
     stamp, role lowercased, exactly as program-groups.js#memberAttention tests a lane. Without it a
     lane row that ever carried `lifecyclePinned` would be ranked (and saved by a drag) under a key
     no program root answers to. */
  function isProgramLane(s) { var p = metaOf(s).program; return String((p && p.role) || '').trim().toLowerCase() === 'tl'; }
  function lexical(a, b) { a = String(a); b = String(b); return a < b ? -1 : a > b ? 1 : 0; }
  function tabCmp(a, b) { return typeof root.tabOrderSortCmp === 'function' ? root.tabOrderSortCmp(a, b) || 0 : 0; }
  function groupOf(s) { var g = metaOf(s).group; return g && typeof g === 'object' && String(g.id || '').trim() ? g : null; }
  /* A grouped session's pin is the GROUP's
     (`row.group.pinned`), so its own row is never a pinned root here -- the group head takes its place,
     keyed `group:<id>`. That entry is written by the CLIENT, at the transferred member's own index
     (`_transferPinToGroup` in public/js/core/session-group-gesture-actions.js -- nothing in lib/ or
     server/ writes `active_pin_order` at all). One pseudo-entry per pinned group, in the order the session
     map yields it; the controller's own compare() then orders it like any other root. */
  function pinnedGroupEntries() {
    var st = appState(), seen = Object.create(null), out = [];
    if (!st || !st.sessions) return out;
    for (var pair of Array.from(st.sessions.entries())) {
      var g = groupOf(pair[1]);
      if (!g || g.pinned !== true) continue;
      var gid = String(g.id).trim();
      if (seen[gid]) continue;
      seen[gid] = true;
      out.push(['group:' + gid, { meta: { lifecyclePinned: true, group: g } }]);
    }
    return out;
  }
  function rootEntries() {
    var st = appState();
    var rows = st && st.sessions
      ? Array.from(st.sessions.entries()).filter(function (entry) { return isPinned(entry[1]) && !isWorker(entry[1]) && !groupOf(entry[1]) && !isProgramLane(entry[1]); })
      : [];
    return rows.concat(pinnedGroupEntries());
  }
  function compareRoots(a, b) { return controller.compare(a, b, tabCmp) || lexical(a[0], b[0]); }
  function rootIds() { return rootEntries().sort(compareRoots).map(function (entry) { return entry[0]; }); }
  function visibleGrips() { var list = document.getElementById('session-list'); return list && list.querySelectorAll ? list.querySelectorAll('[' + GRIP_ATTR + ']') : []; }
  function visibleGripIds() { var n = visibleGrips(), out = []; for (var i = 0; i < n.length; i++) out.push(n[i].getAttribute(GRIP_ATTR)); return out; }
  function findGrip(id) { var n = visibleGrips(); for (var i = 0; i < n.length; i++) if (n[i].getAttribute(GRIP_ATTR) === String(id)) return n[i]; return null; } // attribute scan, never a selector built from the id
  // A grip's block is the `.session-group` node it lives in -- a session row's, or
  // the group HEAD's own wrapper, which carries `data-group-id` instead of `data-session-id`.
  function rootGroup(handle) { return handle && handle.closest ? handle.closest('.session-group[data-session-id], .session-group[data-group-id]') : null; }
  function focusGrip(node) { if (!node || typeof node.focus !== 'function') return; try { node.focus({ preventScroll: true }); } catch (e) { node.focus(); } }
  function saveOrder(ids) { // STRICT: HTTP ok AND body.ok === true, else { ok: false }
    var bad = { ok: false };
    return Promise.resolve().then(function () {
      return typeof root.savePref === 'function' ? root.savePref('active_pin_order', ids.slice()) : null;
    }).then(function (res) {
      var httpOk = !!res && res.ok === true && (res.status == null || (res.status >= 200 && res.status < 300));
      if (!httpOk || typeof res.json !== 'function') return bad;
      return res.json().then(function (b) { return { ok: !!(b && b.ok === true) }; }, function () { return bad; });
    }).catch(function () { return bad; });
  }
  function renderList() { return typeof root.renderSessionList === 'function' ? root.renderSessionList(true) : undefined; }
  function groupNameOf(gid) { /* a `group:<id>` root is announced by its NAME, never by its raw key */
    var entries = pinnedGroupEntries();
    for (var i = 0; i < entries.length; i++) if (entries[i][0] === 'group:' + gid) return String(entries[i][1].meta.group.name || gid);
    return gid;
  }
  function announceSaved() {
    var ids = rootIds(), id = state.movingId, session = appState()?.sessions.get(id);
    var label = String(id || '').indexOf('group:') === 0 ? groupNameOf(String(id).slice(6))
      : (session?.meta?.title || session?.meta?.label || id);
    root.CTMActiveSessionPin?.announce(id && ids.includes(id)
      ? 'Moved ' + label + ' to position ' + (ids.indexOf(id) + 1) + ' of ' + ids.length + ' pinned sessions.' : SAVED_MSG);
  }
  function reportError(message) { root.CTMActiveSessionPin?.reportError(message); }
  var controller = model.createActivePinOrderController({
    getState: appState, getRoots: rootIds, save: saveOrder, render: renderList, announce: announceSaved, reportError: reportError
  });
  function gripHtml(id, label, pinnedRoot) { // pinned roots only
    if (!pinnedRoot) return '';
    var ready = !!(controller && typeof controller.ready === 'function' && controller.ready());
    var blocked = !ready || controller.pending() || rootEntries().length < 2;
    var text = label == null || label === '' ? id : label;
    return '<button type="button" class="' + GRIP_CLASS + '" ' + GRIP_ATTR + '="' + escHtml(id) + '" data-reorder-handle' +
      ' aria-disabled="' + (blocked ? 'true' : 'false') + '"' +
      ' aria-busy="' + (controller.pending() ? 'true' : 'false') + '" aria-label="Reorder pinned session ' + escHtml(text) + '"' +
      ' aria-expanded="false" aria-controls="pin-order-move-panel" title="Drag to reorder, or click for move controls">' +
      '<svg viewBox="0 0 10 16" width="10" height="16" aria-hidden="true" focusable="false"><circle cx="2.5" cy="2.5" r="1.2"/><circle cx="7.5" cy="2.5" r="1.2"/><circle cx="2.5" cy="8" r="1.2"/><circle cx="7.5" cy="8" r="1.2"/><circle cx="2.5" cy="13.5" r="1.2"/><circle cx="7.5" cy="13.5" r="1.2"/></svg>' +
      '</button>';
  }
  function syncPanel(panel, at, total) { // disable only at a visible boundary
    var btns = panel.getElementsByTagName('button');
    for (var i = 0; i < btns.length; i++) {
      var up = btns[i].getAttribute('data-move') === 'up', off = at < 0 || (up ? at <= 0 : at >= total - 1);
      btns[i].disabled = off;
      btns[i].setAttribute('aria-disabled', off ? 'true' : 'false');
    }
  }
  function positionPanel(panel, grip) { // position: fixed, clamped into the viewport
    var r = grip.getBoundingClientRect(), vw = window.innerWidth || 0, vh = window.innerHeight || 0;
    var w = panel.offsetWidth || 132, h = panel.offsetHeight || 68, top = Math.round(r.top + r.height + 6);
    if (vh && top + h > vh - 8) top = Math.max(8, Math.round(r.top - h - 6));
    var left = vw ? Math.max(8, Math.min(Math.round(r.left), Math.max(8, vw - w - 8))) : Math.round(r.left);
    panel.style.position = 'fixed'; panel.style.top = top + 'px'; panel.style.left = left + 'px';
  }
  function openPanel(id) { // native buttons in native Tab order — never an ARIA menu
    closePanel({ restoreFocus: false });
    var grip = findGrip(id);
    if (!grip) return null;
    var visible = visibleGripIds(), at = visible.indexOf(String(id)), panel = document.createElement('div');
    panel.id = PANEL_ID; panel.className = 'pin-order-panel'; panel.setAttribute('role', 'group');
    panel.setAttribute('aria-label', grip.getAttribute('aria-label') || 'Reorder pinned session');
    panel.innerHTML = '<button type="button" class="pin-order-move" data-move="up">Move up</button>' +
      '<button type="button" class="pin-order-move" data-move="down">Move down</button>';
    document.body.appendChild(panel);
    state.panel = { id: String(id), node: panel, opener: grip };
    grip.setAttribute('aria-expanded', 'true');
    syncPanel(panel, at, visible.length);
    positionPanel(panel, grip);
    return panel;
  }
  function closePanel(opts) { // restore the grip only when the panel owned focus
    var p = state.panel;
    if (!p) return;
    state.panel = null;
    findGrip(p.id)?.setAttribute('aria-expanded', 'false');
    var active = document.activeElement, owned = !active || active === document.body || (p.node.contains && p.node.contains(active));
    if (p.node.parentNode) p.node.parentNode.removeChild(p.node);
    if (opts && opts.restoreFocus === false) return;
    var grip = owned ? (findGrip(p.id) || p.opener) : null;
    if (grip && grip.isConnected) focusGrip(grip);
  }
  function captureFocus() { // beforeRender
    var a = document.activeElement, ok = a && a !== document.body && a.hasAttribute && a.hasAttribute(GRIP_ATTR);
    state.focus = ok ? { id: a.getAttribute(GRIP_ATTR), node: a } : null;
  }
  function restoreFocus() { // afterRender: never steal focus from an input
    var f = state.focus;
    state.focus = null;
    if (!f) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    var grip = findGrip(f.id);
    if (grip) focusGrip(grip);
  }
  async function commitMove(id, target, edge) {
    if (!controller.ready() || controller.pending()) return false;
    var grip = findGrip(id);
    closePanel({ restoreFocus: false });
    if (grip) focusGrip(grip);
    state.movingId = id;
    var succeeded;
    try { succeeded = await controller.move(id, target, edge); } finally { state.movingId = null; }
    var active = document.activeElement, now = findGrip(id);
    if (now && (active === document.body || active === grip || active === now)) {
      focusGrip(now);
      if (succeeded) now.scrollIntoView({ block: 'nearest' });
    }
    return succeeded;
  }
  function performMove(id, direction) {
    var visible = visibleGripIds(), at = visible.indexOf(id), target = visible[direction === 'up' ? at - 1 : at + 1];
    return target ? commitMove(id, target, direction === 'up' ? 'before' : 'after') : Promise.resolve(false);
  }
function isGrip(n) { return !!(n && n.hasAttribute && n.hasAttribute(GRIP_ATTR)); }
function gripIdOf(n) { return n && n.getAttribute ? n.getAttribute(GRIP_ATTR) : null; }
function canDragNow() { return !!(controller && typeof controller.ready === 'function' && controller.ready() && typeof controller.pending === 'function' && !controller.pending() && visibleGripIds().length > 1); }
// One sibling inside a pinned GROUP's block. A member row is the row
// whose own session carries THIS group's stamp (data-depth cannot tell a member from the next root, and
// the map is the authority); an unstamped worker row/toggle hanging under one is included, as the session
// walk below includes its own lead's workers. A program head drawn for an EM-less member ends the block.
function groupBlockRow(node, groupId) {
  var row = node.querySelector ? node.querySelector('.session-item') : null;
  if (!row) return false;
  var id = String(row.getAttribute('data-session-id') || '');
  var stamp = id ? groupStampOfSession(sessionOfId(id)) : null;
  if (stamp) return String(stamp.id).trim() === groupId;
  return !!(row.classList && row.classList.contains('worker'));
}
function pinnedBlock(grip) {
  var first = rootGroup(grip);
  if (!first) return null;
  var id = String(gripIdOf(grip) || ''), grouped = id.indexOf(GROUP_HEAD_PREFIX) === 0;
  // Worker toggles and rows are keyed siblings, not descendants of the lead row.
  var last = first;
  for (var next = first.nextElementSibling; next; next = next.nextElementSibling) {
    if (next.matches('.session-group-sep,.active-list-more')) break;
    if (grouped) {
      if (!groupBlockRow(next, id.slice(GROUP_HEAD_PREFIX.length))) break;
    } else {
      if (next.querySelector('.session-item:not(.worker)')) break;
      if (next.matches('.worker-toggle') && next.getAttribute('data-parent-id') !== id) break;
    }
    last = next;
  }
  var top = first.getBoundingClientRect(), bottom = last.getBoundingClientRect();
  return { top: top.top, bottom: bottom.bottom, left: top.left, width: top.width };
}
function focusFirstButton() {
  var p = state.panel; if (!p || !p.node) return;
  var b = p.node.getElementsByTagName('button');
  for (var i = 0; i < b.length; i++) if (!b[i].disabled) { focusGrip(b[i]); return; }
}
function updatePanelBounds() { var p = state.panel, g = p && findGrip(p.id); if (p && p.node && g && typeof positionPanel === 'function') positionPanel(p.node, g); }
function toggleGripPanel(id) { // the one grip-click behaviour: the move panel
  if (!canDragNow()) return;
  if (state.panel && state.panel.id === String(id)) closePanel({ restoreFocus: true });
  else if (openPanel(id)) focusFirstButton();
}
// One controller on #session-list, armed lazily if the list is not in the DOM yet.
// getItems maps the visible grips to their pinned BLOCK (a lead plus its visible workers), in DOM order.
function reorderItems() {
  var grips = visibleGrips(), out = [];
  for (var i = 0; i < grips.length; i++) {
    var id = gripIdOf(grips[i]), block = pinnedBlock(grips[i]);
    if (id == null || !block) continue;
    out.push({ key: String(id), rect: block });
  }
  return out;
}
function ensureReorder() {
  if (reorder) return reorder;
  var api = root.CTMListReorder, list = document.getElementById('session-list');
  if (!api || typeof api.attach !== 'function' || !list) return null;
  reorder = api.attach(list, {
    handleSelector: '[' + GRIP_ATTR + ']',
    keyOf: gripIdOf,
    getItems: reorderItems,
    canStart: function () { return canDragNow(); },
    sourceNodeOf: function (id) { return rootGroup(findGrip(id)); },
    onStart: function () { closePanel({ restoreFocus: false }); },
    onDrop: function (source, target, edge) { commitMove(source, target, edge); },
    onClick: function (id) { toggleGripPanel(String(id)); }
  });
  return reorder;
}
function onDocumentClick(ev) {
  var grip = ev.target?.closest?.('[' + GRIP_ATTR + ']') || null;
  if (grip) {
    ev.stopPropagation(); ev.preventDefault();
    // A keyboard activation ("click" with detail 0) never went through pointerdown/up, so it is
    // handled here. Every pointer click is the reorder controller's onClick, exactly once.
    if (ev.detail !== 0) return;
    toggleGripPanel(String(gripIdOf(grip)));
    return;
  }
  var move = ev.target && ev.target.closest ? ev.target.closest('.pin-order-move') : null;
  if (move) {
    ev.stopPropagation(); ev.preventDefault();
    var dir = move.getAttribute('data-move');
    if (state.panel?.node.contains(move) && !move.disabled && (dir === 'up' || dir === 'down')) performMove(state.panel.id, dir);
    return;
  }
  if (state.panel && !(state.panel.node && state.panel.node.contains && state.panel.node.contains(ev.target))) closePanel({ restoreFocus: false });
}
function onGripGesture(ev) { if (isGrip(ev.target)) { ev.stopPropagation(); ev.preventDefault(); } } // no activation, no rename
function onKeydown(ev) {
  if (ev.key === 'Escape' && ((reorder && reorder.active()) || (groupDrag && groupDrag.active()) || state.panel)) {
    ev.stopPropagation(); ev.preventDefault();
    if (reorder) reorder.cancel();
    if (groupDrag) groupDrag.cancel();
    closePanel({ restoreFocus: true });
    return;
  }
  if (!ev.altKey || (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') || !isGrip(ev.target)) return;
  ev.stopPropagation(); ev.preventDefault();
  performMove(gripIdOf(ev.target), ev.key === 'ArrowUp' ? 'up' : 'down');
}
function onViewportChange() { if (state.panel) closePanel({ restoreFocus: true }); } // scroll / resize
/* --- The GROUP drag ---------------
   A SECOND controller on the same #session-list. Its handle is a row BODY (`.session-item[data-session-id]`)
   rather than a grip, it never reorders (only the `into` band acts), and its keys are session ids plus
   `group:<id>` for a group head -- the same two namespaces the server's `active_pin_order` uses.

   Who may be dragged, and onto what:
     * a ROOT row of a groupable session (a plain session, or a program EM -- the program joins as one unit);
     * a MEMBER row of a group (dragging it out of the group removes it);
     * never a TL lane, a worker/sub-agent row, a live one-off, a service child or a system head;
     * dropping onto a group head, or onto any row of a group, JOINS that group; dropping a root onto
       another root CREATES a group named after the target.
   Every decision is read from the live DOM + the live session map at event time, so a re-render mid-gesture
   changes nothing but the rects. */
var GROUP_HEAD_PREFIX = 'group:';
var GROUP_DRAG_HANDLE = '.session-item[data-session-id]';
// The collapsed Active
// list's own "Show N more" disclosure is a group-drag `into` target keyed `more`. Dwelling on it (the
// same 450 ms dwell, with the "a moving list suspends aiming" gate) SPRING-LOADS the list open --
// setActiveListExpanded(true, {persist:false}) -- so a hidden unpinned row can be reached mid-drag;
// releasing on it is never a decision. It is a direct child of #session-list, rendered AFTER the rows.
var MORE_KEY = 'more';
// A row-wide handle must not arm on the row's own controls (the pin grip, the ×, a prompt badge).
var GROUP_DRAG_IGNORE = 'button,input,textarea,select,a,[contenteditable="true"],.close-btn,.session-pin,.prompt-badge,.session-attention-dismiss,[data-group-close],.session-prompts';
var groupDrag = null;

function groupActions() { return root.CTMSessionGroupActions || null; }
function sessionOfId(id) {
  var st = appState();
  return st && st.sessions && typeof st.sessions.get === 'function' ? st.sessions.get(String(id)) : null;
}
function groupStampOfSession(s) {
  var meta = (s && ((s.meta && typeof s.meta === 'object') ? s.meta : s)) || {};
  var g = meta.group;
  return g && typeof g === 'object' && String(g.id || '').trim() ? g : null;
}
// ONE rule, the actions module's, when it is loaded (it always is on the page).
function isGroupableSession(s) {
  var acts = groupActions();
  if (acts && typeof acts.isGroupableRow === 'function') return acts.isGroupableRow({ session: s }) === true;
  return false;
}
function rowBlocks() {
  var list = document.getElementById('session-list');
  var out = [];
  if (!list || !list.children) return out;
  for (var i = 0; i < list.children.length; i++) {
    var el = list.children[i];
    if (el && el.classList && el.classList.contains('session-group')) out.push(el);
  }
  return out;
}
// A block's drag key: `group:<id>` for a USER group head, the session id for a row. A system head
// and any other chrome block answer null, so they are never an item, a source or an into target.
function keyOfBlock(el) {
  if (!el || !el.getAttribute) return null;
  var gid = String(el.getAttribute('data-group-id') || '').trim();
  if (gid) {
    var closable = el.querySelector ? el.querySelector('[data-group-close]') : null;
    return closable ? GROUP_HEAD_PREFIX + gid : null;
  }
  var id = String(el.getAttribute('data-session-id') || '').trim();
  return id || null;
}
function blockForKey(key) { // attribute scan, never a selector built from the id
  var want = String(key == null ? '' : key);
  var blocks = rowBlocks();
  for (var i = 0; i < blocks.length; i++) if (keyOfBlock(blocks[i]) === want) return blocks[i];
  return null;
}
function depthOfBlock(el) {
  var row = el && el.querySelector ? el.querySelector('.session-item[data-session-id]') : null;
  if (!row) return -1;
  var depth = Number(row.getAttribute('data-depth'));
  return isFinite(depth) ? depth : -1;
}
// The collapsed disclosure ONLY -- after the list expands, the button reads "Show fewer"
// with aria-expanded="true" and is no longer a target. Attribute scan, never a selector built from an id.
function moreButton() {
  var list = document.getElementById('session-list');
  if (!list || !list.children) return null;
  for (var i = 0; i < list.children.length; i++) {
    var el = list.children[i];
    if (el && el.classList && el.classList.contains('active-list-more') && el.getAttribute('aria-expanded') === 'false') return el;
  }
  return null;
}
function dragKeyInfo(key) {
  var k = String(key == null ? '' : key);
  if (!k) return null;
  if (k === MORE_KEY) return moreButton() ? { key: MORE_KEY, kind: 'more' } : null;
  if (k.indexOf(GROUP_HEAD_PREFIX) === 0) {
    // Only a USER group head has a key; a system head (no ×, the reaper's) answers null here and
    // is therefore never an item, a source or an into target.
    if (!blockForKey(k)) return null;
    return { key: k, kind: 'group', groupId: k.slice(GROUP_HEAD_PREFIX.length), depth: -1 };
  }
  var session = sessionOfId(k);
  if (!session) return null;
  var group = groupStampOfSession(session);
  return { key: k, kind: 'session', id: k, session: session, groupId: group ? String(group.id).trim() : '', depth: depthOfBlock(blockForKey(k)) };
}
function groupItems() { // one rect per block the hit-test may land on, in DOM order
  var blocks = rowBlocks(), out = [];
  for (var i = 0; i < blocks.length; i++) {
    var key = keyOfBlock(blocks[i]);
    if (!key || typeof blocks[i].getBoundingClientRect !== 'function') continue;
    var r = blocks[i].getBoundingClientRect();
    out.push({ key: key, rect: { top: r.top, bottom: r.bottom, left: r.left, width: r.width } });
  }
  // The collapsed "Show N more" disclosure is the LAST item (it is drawn after the rows). A hidden
  // button (display:none) has no rect and contributes nothing, so it is never a target.
  var more = moreButton();
  if (more && typeof more.getBoundingClientRect === 'function') {
    var mr = more.getBoundingClientRect();
    if (mr && mr.bottom > mr.top) out.push({ key: MORE_KEY, rect: { top: mr.top, bottom: mr.bottom, left: mr.left, width: mr.width } });
  }
  return out;
}
function groupCanStart(key) {
  var info = dragKeyInfo(key);
  if (!info || info.kind !== 'session') return false;
  if (!isGroupableSession(info.session)) return false;
  return info.depth === 0 || !!info.groupId; // a root, or a member being moved/removed
}
function groupAcceptsInto(srcKey, dstKey) {
  var src = dragKeyInfo(srcKey), dst = dragKeyInfo(dstKey);
  if (!src || !dst || src.kind !== 'session' || src.key === dst.key) return false;
  if (!isGroupableSession(src.session)) return false;
  if (dst.kind === 'more') return true;                                  // Spring-load the collapsed list
  if (dst.kind === 'group') return src.groupId !== dst.groupId;          // join the head's group
  if (!dst.session || !isGroupableSession(dst.session)) return false;     // lane / worker / one-off / service
  if (dst.groupId) return src.groupId !== dst.groupId;                    // join any row of group G
  return src.depth === 0 && dst.depth === 0;                              // root onto root: CREATE
}
function groupOnInto(srcKey, dstKey) {
  var acts = groupActions();
  var dst = dragKeyInfo(dstKey);
  if (!acts || !dst || dst.kind === 'more') return; // Arming "Show N more" expands; releasing writes nothing
  if (dst.kind === 'group' || dst.groupId) {
    if (typeof acts.addToGroup === 'function') acts.addToGroup({ id: srcKey }, dst.groupId);
    return;
  }
  if (typeof acts.createGroupFrom === 'function') acts.createGroupFrom({ id: srcKey }, { id: dst.id });
}
// The primitive refuses a slot for the SOURCE row (list-reorder-drag.js#computeSlot)
// so a member pressed and released a few px down -- never leaving its own row -- reports no slot at all
// exactly like a release in the empty space below the list. The release point is what tells them apart
// inside the source block's own rect the gesture never left the row, and calls that a no-op.
function releasedOverSource(el, info) {
  if (!el || !info || typeof info.y !== 'number') return false;
  var rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  return !!rect && info.y >= rect.top && info.y <= rect.bottom;
}
// A member released OFF its own group leaves the group. A release inside the group is a no-op.
function groupOnRelease(srcKey, info) {
  var acts = groupActions();
  var src = dragKeyInfo(srcKey);
  if (!acts || !src || src.kind !== 'session' || !src.groupId) return;
  if (info && info.into) return;
  var slotKey = info && info.slot ? info.slot.targetKey : null;
  if (slotKey === MORE_KEY) return; // A release on the "Show N more" disclosure is never a decision
  if (slotKey) {
    var dst = dragKeyInfo(slotKey);
    if (dst && dst.groupId === src.groupId) return;
  }
  if (releasedOverSource(blockForKey(srcKey), info)) return; // released over its OWN row: not a decision
  if (typeof acts.removeFromGroup === 'function') acts.removeFromGroup({ id: src.id });
}
function ensureGroupDrag() {
  if (groupDrag) return groupDrag;
  var reorderApi = root.CTMListReorder, list = document.getElementById('session-list');
  if (!reorderApi || typeof reorderApi.attach !== 'function' || !list) return null;
  groupDrag = reorderApi.attach(list, {
    handleSelector: GROUP_DRAG_HANDLE,
    ignoreSelector: GROUP_DRAG_IGNORE,
    keyOf: function (el) { return el && el.getAttribute ? (String(el.getAttribute('data-session-id') || '') || null) : null; },
    getItems: groupItems,
    canStart: groupCanStart,
    sourceNodeOf: blockForKey,
    // This controller passes NO onDrop -- the before/after edges mean
    // nothing to a group gesture, which either joins the row under the pointer or is not a decision at
    // all -- so the primitive makes the WHOLE row the `into` band (list-reorder-drag.js#intoFull). A
    // release past the last row is still the trailing `after` slot, which is the `onRelease` path below
    // ("remove from group") and is unchanged.
    //
    // Arming the collapsed "Show N more" (450 ms dwell) spring-loads the list open WITHOUT
    // persisting the owner's preference. The drag continues -- the controller holds keys and re-reads
    // rects, so the newly rendered rows are live targets on the very next pointer move.
    intoSlot: {
      dwellMs: 450, acceptsInto: groupAcceptsInto, onInto: groupOnInto,
      onArmed: function (srcKey, dstKey) {
        if (dstKey === MORE_KEY && typeof root.setActiveListExpanded === 'function') root.setActiveListExpanded(true, { persist: false });
      },
    },
    onRelease: groupOnRelease,
  });
  return groupDrag;
}
function groupDragApi() {
  return {
    ensure: ensureGroupDrag, active: function () { return !!(groupDrag && groupDrag.active()); },
    cancel: function () { return groupDrag ? groupDrag.cancel() : undefined; },
    items: groupItems, info: dragKeyInfo, keyOfBlock: keyOfBlock, blockForKey: blockForKey,
    canStart: groupCanStart, acceptsInto: groupAcceptsInto, onInto: groupOnInto, onRelease: groupOnRelease,
  };
}
var api = {
  handleHtml: gripHtml, beforeRender: captureFocus,
  hydrate: function (value) { if (reorder) reorder.cancel(); closePanel({ restoreFocus: false }); return controller.hydrate(value); },
  order: controller.order, compare: controller.compare, ready: controller.ready, pending: controller.pending,
  move: commitMove, performMove: performMove, groupDrag: groupDragApi(),
  afterRender: function () {
    restoreFocus();
    var r = ensureReorder(); if (r) r.refresh(); // Re-apply the reorder-dragging indicator after a render
    var g = ensureGroupDrag(); if (g) g.refresh(); // The group drag re-reads the new row rects
    if (state.panel) {
      if (!findGrip(state.panel.id)) closePanel({ restoreFocus: true });
      else { findGrip(state.panel.id).setAttribute('aria-expanded', 'true'); syncPanel(state.panel.node, visibleGripIds().indexOf(state.panel.id), visibleGripIds().length); updatePanelBounds(); }
    }
    var blocked = !controller.ready() || controller.pending() || visibleGripIds().length < 2;
    for (var grip of visibleGrips()) grip.setAttribute('aria-disabled', String(blocked));
  }
};
ensureReorder(); // the list is in the DOM by the time this script runs; afterRender retries if it is not
ensureGroupDrag(); // The row-body group drag, armed the same way
document.addEventListener('click', onDocumentClick, true);
document.addEventListener('dblclick', onGripGesture, true); document.addEventListener('contextmenu', onGripGesture, true);
document.addEventListener('keydown', onKeydown, true);
window.addEventListener('scroll', onViewportChange, true); window.addEventListener('resize', onViewportChange, true);
window.CTMActivePinOrder = api;
})(window, document);
