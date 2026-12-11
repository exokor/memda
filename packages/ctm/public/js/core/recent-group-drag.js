//@provides: CTMRecentGroupDrag
// The RECENT list's row-body GROUP drag.
//
// The Active list got the row-body group gesture
// (public/js/session-pin-order-ui.js#ensureGroupDrag); the Recent list never did, so a closed
// session could only be grouped through the context menu. This module attaches the ONE shared pointer
// primitive (public/js/list-reorder-drag.js#CTMListReorder) to `#recent-session-list` with the very
// same shape the Active adapter uses -- a SECOND gesture is never invented here:
//
//   * the handle is a row BODY (`.recent-item[data-session-id]`), and a press on the row's own
//     controls (the ★ pin handle, a button, a link, an input) never arms it;
//   * items are every VISIBLE Recent row plus every `details.recent-group > summary`, keyed
//     `group:<id>` -- the two namespaces the Active list uses;
//   * `canStart` is true for row ids only: a group head is a TARGET, never a source;
//   * the `into` band -- the WHOLE row (this controller passes no onDrop, so the primitive's
//     before/after edges have no reader: a group gesture joins the row under the pointer or is not a
//     decision at all), still gated by the 450 ms dwell -- JOINS a group through its summary or through
//     any of its rows, and CREATES a group on another root row. A row of the SOURCE's own group
//     is not a target, and a grouped member dragged onto a plain root row is not accepted either
//     (the rule: `create` needs two roots).
//
// A Recent row is not a live session, so the source's own member ref (`{id, machine}`) and its group
// stamp are read off the RENDERED row through the menu module's own reader,
// `CTMSessionGroupMenu.recentRowContext(id)` -- never a second copy of that rule. The writes are
// the ONE pair of writers every path calls: `CTMSessionGroupActions.createGroupFrom` /
// `.addToGroup`.
//
// The ★ is the Recent pin-reorder handle: the row's native HTML5 drag attributes moved onto the
// `.pin-icon` span (public/index.html#sessionItemHtml), and `.pin-icon` is in `ignoreSelector`, so the
// two gestures never share a pointer -- a press on the ★ reorders the pin list and arms nothing here,
// and a press on the row body arms this controller and can never start a native drag.
//
// The list RE-RENDERS (public/index.html#renderRecentSessions and #renderServerSearchResults both
// assign `#recent-session-list.innerHTML`), and the controller holds KEYS rather than nodes, so a
// render mid-gesture must re-read the rects. Rather than reach into the page's two render functions
// (the file is line-frozen, and a hook in one of them would miss the other), this module watches its
// own container: ONE `MutationObserver` on `#recent-session-list` ({childList: true}) calls
// `.refresh()` -- the same thing `CTMActivePinOrder.afterRender` does for the Active list.
//
// Dual runtime exactly like public/js/core/session-group-menu.js: browser global + module.exports.
// Nothing here throws on a page (or a test sandbox) that has no DOM -- every entry point reads the
// page lazily and degrades to a no-op.

'use strict';

var LIST_ID = 'recent-session-list';
var ROW_SELECTOR = '.recent-item[data-session-id]';
// The group's own disclosure head is an item too -- a `group:<id>` key, exactly like the Active
// list's group head. Only the USER-group disclosure (`details.recent-group`); a program head
// (`details.recent-program`) is not a group and is deliberately not an item.
var SUMMARY_SELECTOR = 'details.recent-group > summary';
var ITEM_SELECTOR = ROW_SELECTOR + ', ' + SUMMARY_SELECTOR;
var GROUP_PREFIX = 'group:';
var DWELL_MS = 450; // The primitive's own default, restated so the table reads as one rule
// The row BODY is the handle, so the row's own controls must be stepped over (the ★ is the pin
// reorder's handle -- and a click on a button/link inside a row is never a drag).
var HANDLE_SELECTOR = ROW_SELECTOR;
var IGNORE_SELECTOR = 'button,input,a,.pin-icon,[contenteditable="true"]';

function _str(value) { return value == null ? '' : String(value); }

function _global(name) {
  var scope = typeof globalThis !== 'undefined' ? globalThis : null;
  return scope ? scope[name] : null;
}

function _doc() { return typeof document !== 'undefined' && document ? document : null; }

function _list() {
  var doc = _doc();
  return doc && typeof doc.getElementById === 'function' ? doc.getElementById(LIST_ID) : null;
}

/** The shared pointer primitive (public/js/list-reorder-drag.js), read LAZILY. */
function _reorder() {
  var api = _global('CTMListReorder');
  return api && typeof api.attach === 'function' ? api : null;
}

/** The one Recent row-context reader, read LAZILY. */
function _menu() {
  var api = _global('CTMSessionGroupMenu');
  return api && typeof api.recentRowContext === 'function' ? api : null;
}

/** The one pair of writers, read LAZILY. */
function _actions() {
  var api = _global('CTMSessionGroupActions');
  return api && typeof api === 'object' ? api : null;
}

function _attr(node, name) {
  return node && typeof node.getAttribute === 'function' ? node.getAttribute(name) : null;
}

function _isSummary(el) { return !!el && _str(el.tagName).toLowerCase() === 'summary'; }

/** The drag key of one item node: `group:<id>` for a group's summary, else the row's session id. */
function keyOfItem(el) {
  if (!el) return null;
  if (_isSummary(el)) {
    var gid = _str(_attr(el.parentElement, 'data-group-id')).trim();
    return gid ? GROUP_PREFIX + gid : null;
  }
  var id = _str(_attr(el, 'data-session-id')).trim();
  return id || null;
}

/**
 * One `{key, rect}` per VISIBLE item, in document order -- every `.recent-item[data-session-id]`
 * and every `details.recent-group > summary`. A collapsed `<details>`'s member rows have no layout
 * (an all-zero rect), so they are skipped: only what is really on screen can be aimed at.
 */
function items() {
  var list = _list();
  if (!list || typeof list.querySelectorAll !== 'function') return [];
  var nodes = list.querySelectorAll(ITEM_SELECTOR);
  var out = [];
  for (var i = 0; i < nodes.length; i += 1) {
    var key = keyOfItem(nodes[i]);
    if (!key) continue;
    if (typeof nodes[i].getBoundingClientRect !== 'function') continue;
    var r = nodes[i].getBoundingClientRect();
    if (!r || r.bottom <= r.top) continue;
    out.push({ key: key, rect: { top: r.top, bottom: r.bottom, left: r.left, width: r.width } });
  }
  return out;
}

/** The item's node, by ATTRIBUTE SCAN (never a selector built from the id), like the Active adapter. */
function itemNodeFor(key) {
  var want = _str(key);
  var list = _list();
  if (!want || !list || typeof list.querySelectorAll !== 'function') return null;
  var nodes = list.querySelectorAll(ITEM_SELECTOR);
  for (var i = 0; i < nodes.length; i += 1) if (keyOfItem(nodes[i]) === want) return nodes[i];
  return null;
}

/** The source row's own member ref parts, read off the rendered row (`recentRowContext`). */
function _rowContext(id) {
  var menu = _menu();
  return menu ? menu.recentRowContext(_str(id)) : null;
}

function _groupOfRow(id) {
  var ctx = _rowContext(id);
  return ctx && ctx.group ? _str(ctx.group.id).trim() : '';
}

function _machineOfRow(id) {
  var ctx = _rowContext(id);
  return ctx ? _str(ctx.machine) : '';
}

/** Only a ROW id may start the gesture -- a `group:<id>` head is a target, never a source. */
function canStart(key) {
  var k = _str(key);
  return !!k && k.indexOf(GROUP_PREFIX) !== 0;
}

/**
 * `dst !== src`, and then -- a group head accepts any source that is not already in it; a
 * row of group G accepts any source not already in G; a plain root row accepts another ROOT only
 * (two roots are what `createGroupFrom` needs).
 */
function acceptsInto(srcKey, dstKey) {
  var src = _str(srcKey), dst = _str(dstKey);
  if (!src || !dst || src === dst) return false;
  if (src.indexOf(GROUP_PREFIX) === 0) return false; // a group head is never a source
  var srcGroup = _groupOfRow(src);
  if (dst.indexOf(GROUP_PREFIX) === 0) return srcGroup !== dst.slice(GROUP_PREFIX.length);
  var dstGroup = _groupOfRow(dst);
  if (dstGroup) return srcGroup !== dstGroup;
  return !srcGroup;
}

/** The armed `into` is the write -- join the target's group, or create a group with the target. */
function onInto(srcKey, dstKey) {
  var acts = _actions();
  if (!acts) return;
  var src = _str(srcKey), dst = _str(dstKey);
  if (!src || !dst) return;
  var srcRef = { id: src, machine: _machineOfRow(src) };
  if (dst.indexOf(GROUP_PREFIX) === 0) {
    var gid = dst.slice(GROUP_PREFIX.length);
    if (gid && typeof acts.addToGroup === 'function') acts.addToGroup(srcRef, gid);
    return;
  }
  var dstGroup = _groupOfRow(dst);
  if (dstGroup) {
    if (typeof acts.addToGroup === 'function') acts.addToGroup(srcRef, dstGroup);
    return;
  }
  if (typeof acts.createGroupFrom === 'function') {
    acts.createGroupFrom(srcRef, { id: dst, machine: _machineOfRow(dst) });
  }
}

var controller = null;
var observer = null;

/** Attach ONCE, lazily: the container is stable (only its children are re-rendered). */
function ensure() {
  if (controller) return controller;
  var api = _reorder(), list = _list();
  if (!api || !list || typeof list.addEventListener !== 'function') return null;
  controller = api.attach(list, {
    handleSelector: HANDLE_SELECTOR,
    ignoreSelector: IGNORE_SELECTOR,
    keyOf: function (el) { return _str(_attr(el, 'data-session-id')).trim() || null; },
    getItems: items,
    canStart: canStart,
    sourceNodeOf: itemNodeFor,
    intoSlot: { dwellMs: DWELL_MS, acceptsInto: acceptsInto, onInto: onInto },
  });
  return controller;
}

/** The regression guard: re-read the live rects (a no-op unless a drag is running). */
function refresh() {
  var c = ensure();
  if (c) c.refresh();
}

/** ONE observer on the container: every Recent render (both render functions) re-reads the rects. */
function observe() {
  if (observer) return observer;
  var doc = _doc(), list = _list();
  var Obs = (typeof MutationObserver !== 'undefined' && MutationObserver) || _global('MutationObserver');
  if (!doc || !list || typeof Obs !== 'function') return null;
  observer = new Obs(function () { refresh(); });
  observer.observe(list, { childList: true });
  return observer;
}

var api = {
  ensure: ensure, refresh: refresh, observe: observe,
  items: items, keyOfItem: keyOfItem, itemNodeFor: itemNodeFor,
  canStart: canStart, acceptsInto: acceptsInto, onInto: onInto,
  active: function () { return !!(controller && controller.active()); },
  cancel: function () { return controller ? controller.cancel() : undefined; },
  destroy: function () {
    if (observer && typeof observer.disconnect === 'function') observer.disconnect();
    observer = null;
    if (controller && typeof controller.destroy === 'function') controller.destroy();
    controller = null;
  },
};

if (typeof module !== 'undefined' && module.exports) module.exports = api;
// The page global (`window` is the browser global; the test sandbox's `window` is its own context).
if (typeof window !== 'undefined' && window) {
  window.CTMRecentGroupDrag = api;
  // The list is in the DOM by the time this script runs (public/index.html:393 < :2743); the observer
  // retries the attach if it ever is not, so a later render still finds a controller.
  ensure();
  observe();
}
