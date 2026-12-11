/* Active pin-order model: pure ordering helpers plus a save-confirmed controller.
   Classic script; exposes module.exports and window.CTMActivePinOrderModel. */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module && module.exports) { module.exports = api; }
  if (root) { root.CTMActivePinOrderModel = api; }
})(typeof globalThis === 'object' && globalThis ? globalThis : null, function () {
  'use strict';

  /* An entry key is any non-empty string, deliberately:
     A PINNED GROUP is placed in this order as `group:<groupId>` -- the entry the CLIENT writes at the
     transferred member's index when a joined member's pin is transferred to its group (the server saves
     only `ui_pinned_sessions`). So nothing here may narrow a key to a session-id shape, and
     moveActivePinOrder's allRoots check already treats the two alike. */
  function isId(value) { return typeof value === 'string' && value.length > 0; }

  function normalizeActivePinOrder(value) {
    if (!Array.isArray(value)) { return []; }
    var seen = Object.create(null);
    var out = [];
    for (var i = 0; i < value.length; i += 1) {
      var id = value[i];
      if (!isId(id) || seen[id] === true) { continue; }
      seen[id] = true;
      out.push(id);
    }
    return out;
  }

  function withCurrentIds(saved, allRoots) {
    var order = normalizeActivePinOrder(saved);
    var roots = normalizeActivePinOrder(allRoots);
    for (var i = 0; i < roots.length; i += 1) {
      if (order.indexOf(roots[i]) === -1) { order.push(roots[i]); }
    }
    return order;
  }

  function sameOrder(left, right) {
    if (left.length !== right.length) { return false; }
    for (var i = 0; i < left.length; i += 1) {
      if (left[i] !== right[i]) { return false; }
    }
    return true;
  }

  function moveActivePinOrder(saved, allRoots, source, target, edge) {
    var position = edge === undefined ? 'before' : edge;
    if (position !== 'before' && position !== 'after') { return null; }
    if (!isId(source) || !isId(target) || source === target) { return null; }
    if (!Array.isArray(allRoots) || allRoots.indexOf(source) === -1
      || allRoots.indexOf(target) === -1) { return null; }
    var before = withCurrentIds(saved, allRoots);
    var from = before.indexOf(source);
    var after = before.slice();
    after.splice(from, 1);
    var at = after.indexOf(target);
    if (from === -1 || at === -1) { return null; }
    after.splice(position === 'after' ? at + 1 : at, 0, source);
    return sameOrder(before, after) ? null : after;
  }

  /* One session is one entry; two would rank it twice. Both group pin-order writers below de-duplicate
     their member list through here, so the arithmetic never has to care. */
  function uniqueIds(values) {
    var out = [];
    var list = Array.isArray(values) ? values : [];
    for (var i = 0; i < list.length; i += 1) {
      var id = typeof list[i] === 'string' ? list[i].trim() : '';
      if (id && out.indexOf(id) < 0) { out.push(id); }
    }
    return out;
  }

  /* The FORWARD direction -- the pin the server has just moved ONTO the group. The order held a
     transferred member at some index and must now hold `group:<id>` there, so the head takes the slot the
     member held instead of ranking LAST in Pinned (`compare` above ranks a key it does not know `-1`).
     The write has to happen CLIENT-side: `active_pin_order` has NO server writer at all (the transfer,
     lib/api/session-groups.js#transferMemberPins, touches `ui_pinned_sessions` only), and the four comments
     that claimed otherwise were the mismatch.
     A transferred member the order does not hold (a pref this client never saw, or an id transferred on
     another machine) leaves the group the entry it already has -- the inverse rule -- so the caller's
     `null` branch runs `restoreFromGroup` instead of writing a dangling `group:<id>`.
     Returns the next order, or null when no member of `memberIds` is in the order at all (nothing to
     transfer). */
  function transferToGroup(order, groupKey, memberIds) {
    var current = normalizeActivePinOrder(order);
    var key = isId(groupKey) ? groupKey : '';
    var ids = uniqueIds(memberIds);
    if (!key || !ids.length) { return null; }
    var at = -1;
    for (var i = 0; i < ids.length && at < 0; i += 1) { at = current.indexOf(ids[i]); }
    if (at < 0) { return null; }
    var out = [];
    for (var j = 0; j < current.length; j += 1) {
      if (j === at) { out.push(key); continue; }
      var entry = current[j];
      if (entry === key) { continue; }            /* one entry per group, never two */
      if (ids.indexOf(entry) >= 0) { continue; }  /* the members lose the slots the group now speaks for */
      out.push(entry);
    }
    return out;
  }

  /* The UNDO direction: the group's pin entry in `active_pin_order` becomes the members whose pin it
     took, AT THE SAME INDEX (appended when the group had no entry) -- never a second, duplicate key.
     Idempotent, because the caller may run it again on an order it has already settled: null when the group
     has no entry and every member already sits in the order, so the caller writes nothing rather than a
     second copy of the same id. */
  function restoreFromGroup(order, groupKey, memberIds) {
    var current = normalizeActivePinOrder(order);
    var key = isId(groupKey) ? groupKey : '';
    var ids = uniqueIds(memberIds);
    if (!key || !ids.length) { return null; }
    var at = current.indexOf(key);
    if (at < 0) {
      var held = true;
      for (var k = 0; k < ids.length; k += 1) { if (current.indexOf(ids[k]) < 0) { held = false; } }
      if (held) { return null; }
    }
    var rest = [], cut = null;
    for (var m = 0; m < current.length; m += 1) {
      if (m === at) { cut = rest.length; }
      var entry = current[m];
      if (entry === key || ids.indexOf(entry) >= 0) { continue; }
      rest.push(entry);
    }
    return cut == null ? rest.concat(ids) : rest.slice(0, cut).concat(ids, rest.slice(cut));
  }

  function createActivePinOrderController(deps) {
    var api = deps || {};
    var STATIC_ERROR = 'Could not save pinned session order. Try again.';
    var saved = [], hydrated = false, busy = false, revision = 0;

    function stateRef() { return typeof api.getState === 'function' ? api.getState() : null; }

    function readRoots() {
      var roots = typeof api.getRoots === 'function' ? api.getRoots() : null;
      return normalizeActivePinOrder(roots);
    }

    function paint() {
      if (typeof api.render === 'function') { api.render(); }
    }

    function order() { return saved.slice(); }
    function ready() { return hydrated; }
    function pending() { return busy; }

    function hydrate(value) {
      saved = normalizeActivePinOrder(value);
      hydrated = true;
      revision += 1;
      return order();
    }

    function rank(entry) {
      return Array.isArray(entry) && typeof entry[0] === 'string' ? saved.indexOf(entry[0]) : -1;
    }

    function compare(a, b, fallback) {
      var ra = rank(a), rb = rank(b);
      if (ra === -1 && rb === -1) { return typeof fallback === 'function' ? fallback(a, b) : 0; }
      if (ra === -1) { return 1; }
      if (rb === -1) { return -1; }
      return ra === rb ? 0 : (ra < rb ? -1 : 1);
    }

    async function move(source, target, edge) {
      if (!hydrated || busy) { return false; }
      var roots = readRoots();
      var proposed = moveActivePinOrder(saved, roots, source, target, edge);
      if (proposed === null) { return false; }
      var startRef = stateRef(), startRevision = revision;
      var committed = false, failed = false;
      busy = true;
      try {
        paint();
        var response = null, failure = null;
        try {
          response = await api.save(proposed.slice());
        } catch (err) {
          failure = err;
        }
        var latest = readRoots();
        var current = stateRef() === startRef && revision === startRevision
          && latest.indexOf(source) !== -1 && latest.indexOf(target) !== -1;
        if (current && failure === null && !!response && response.ok === true) {
          saved = proposed.slice();
          revision += 1;
          committed = true;
        } else if (current) {
          failed = true;
        }
        if (committed && typeof api.announce === 'function') { api.announce(proposed.slice()); }
      } finally {
        busy = false;
        paint();
      }
      if (failed && typeof api.reportError === 'function') { api.reportError(STATIC_ERROR); }
      return committed;
    }

    return { hydrate: hydrate, order: order, ready: ready, pending: pending,
      compare: compare, move: move };
  }

  return { normalizeActivePinOrder: normalizeActivePinOrder,
    moveActivePinOrder: moveActivePinOrder,
    transferToGroup: transferToGroup,
    restoreFromGroup: restoreFromGroup,
    createActivePinOrderController: createActivePinOrderController };
});
