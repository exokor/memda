/* Shared Pointer Events reorder primitive.
   Classic script; no dependencies. Exposes window.CTMListReorder and, under Node, module.exports.

   Why pointer events rather than HTML5 drag and drop: a native drop is refused unless every dragover is
   cancelled, and a render that replaces the drag source node kills the native drag for good.
   This controller holds KEYS, never nodes: every pointermove re-reads the live item rects through
   opts.getItems(), so a render mid-drag cannot change the outcome. It captures the pointer on the container
   (which renders never replace) and hit-tests on Y only, so sideways drift out of the list is harmless. */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module && module.exports) { module.exports = api; }
  if (root) { root.CTMListReorder = api; }
})(typeof globalThis === 'object' && globalThis ? globalThis : null, function () {
  'use strict';

  var DEFAULT_HANDLE_IGNORE = 'button,input,textarea,select,a,[contenteditable="true"]';
  var DEFAULT_THRESHOLD_PX = 4;
  var DEFAULT_EDGE_ZONE_PX = 40;
  var DEFAULT_MAX_SCROLL_PX = 12;
  // How long the pointer must stay in ONE row's `into` band before a drop there means
  // "group with this row". Firefox measured ~4.7% of drag-created tab groups cancelled immediately,
  // so the band alone is not enough -- the dwell is what makes the gesture
  // deliberate, and the caller's Undo toast is the second net.
  var DEFAULT_DWELL_MS = 450;

  function num(v) { return typeof v === 'number' && isFinite(v) ? v : 0; }
  function keyOfKey(v) { return v == null ? null : String(v); }

  // Normalize [{key, rect}] to the {key, top, bottom} shape computeSlot walks.
  function toSlotItems(list) {
    var out = [];
    if (!list || typeof list.length !== 'number') return out;
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      if (!it) continue;
      var r = it.rect || it;
      var top = num(r.top);
      var bottom = r.bottom != null ? num(r.bottom) : top + num(r.height);
      out.push({ key: keyOfKey(it.key), top: top, bottom: bottom, left: num(r.left), width: num(r.width) });
    }
    return out;
  }

  function indexOfKey(items, key) {
    for (var i = 0; i < items.length; i++) if (items[i] && keyOfKey(items[i].key) === key) return i;
    return -1;
  }

  // Pure. Y only, never X. null for an empty list, for the source's own slot, and for the two
  // no-op slots either side of the source (before the item right after it, after the item right before it).
  //
  // With `opts.into === true` every row is split by Y into three bands -- the top 25% is
  // `before`, the middle 50% is `into`, the bottom 25% is `after`. The bands tile the list (a gap between
  // two rows belongs to the row below it), so the before/after answers are the same ones the mid-point
  // rule below gives; only the middle half is new. Without the option the old mid-point rule runs
  // unchanged, so every existing caller and test is unaffected.
  //
  // The option is declared as the fourth real parameter (it used to be read through `arguments[3]`
  // to keep `computeSlot.length` at 3); the primitive's own suite asserts arity 4
  // (tests/list-reorder-drag.test.js, "X is not an input"). A 3-argument call behaves exactly as before.
  //
  // A controller
  // that carries no `onDrop` has no use for the before/after edges -- the group drags either join the row
  // under the pointer or are not a decision at all -- and a 25%-tall middle band on a 36 px row is an
  // 18 px target that nothing paints until the dwell has already fired. `opts.intoFull` makes the WHOLE
  // row the `into` band: the first row whose bottom is still below the pointer owns it (gaps tile to the
  // row below, exactly as the band rule tiles them), and past the last row the answer is still the
  // trailing `after` slot the group releases read as "remove from group". `attach` derives the flag ONCE
  // (see `intoFull` there); the pin-reorder controller has `onDrop` and keeps the 25/50/25 table.
  function computeSlot(items, clientY, sourceKey, opts) {
    if (!items || !items.length) return null;
    var src = keyOfKey(sourceKey);
    var withInto = !!(opts && opts.into === true);
    var intoFull = withInto && !!(opts && opts.intoFull === true);
    var y = num(clientY);
    var slot = null;
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it) continue;
      var top = num(it.top), bottom = num(it.bottom);
      if (withInto) {
        if (intoFull) {
          if (y >= bottom) continue;                   // past this row's box: the next row's turn
          slot = { targetKey: keyOfKey(it.key), edge: 'into' };
          break;
        }
        var height = Math.max(0, bottom - top);
        if (y > bottom - height * 0.25) continue;      // past this row's bottom band: the next row's turn
        slot = { targetKey: keyOfKey(it.key), edge: y < top + height * 0.25 ? 'before' : 'into' };
        break;
      }
      if ((top + bottom) / 2 > y) { slot = { targetKey: keyOfKey(it.key), edge: 'before' }; break; }
    }
    if (!slot) {
      var last = items[items.length - 1];
      if (!last) return null;
      slot = { targetKey: keyOfKey(last.key), edge: 'after' };
    }
    if (slot.targetKey == null || slot.targetKey === src) return null;
    if (slot.edge === 'into') return slot; // the source is the only row an `into` slot is refused for
    var at = indexOfKey(items, src);
    if (at >= 0) {
      if (slot.edge === 'before' && at + 1 < items.length && keyOfKey(items[at + 1].key) === slot.targetKey) return null;
      if (slot.edge === 'after' && at - 1 >= 0 && keyOfKey(items[at - 1].key) === slot.targetKey) return null;
    }
    return slot;
  }

  // Pure; returns a new array. Unknown key or source===target returns a copy.
  function applyMove(keys, sourceKey, targetKey, edge) {
    var out = Array.isArray(keys) ? keys.slice() : [];
    var src = keyOfKey(sourceKey), tgt = keyOfKey(targetKey);
    if (src == null || tgt == null || src === tgt) return out;
    if (out.indexOf(src) < 0 || out.indexOf(tgt) < 0) return out;
    out.splice(out.indexOf(src), 1);
    var at = out.indexOf(tgt);
    out.splice(edge === 'after' ? at + 1 : at, 0, src);
    return out;
  }

  function matchesSelector(node, selector) {
    if (!node || !selector || typeof node.matches !== 'function') return false;
    try { return node.matches(selector); } catch (e) { return false; /* expected: an unsupported selector never arms a drag */ }
  }

  // Nearest ancestor (the container included) that actually scrolls vertically.
  function scrollParentOf(win, node) {
    for (var n = node; n && n.nodeType === 1; n = n.parentElement) {
      var style = win.getComputedStyle ? win.getComputedStyle(n) : null;
      var overflowY = style && style.overflowY;
      if ((overflowY === 'auto' || overflowY === 'scroll') && n.scrollHeight > n.clientHeight) return n;
    }
    return null;
  }

  // cleanup() drops the drag's contextmenu listener before the browser's contextmenu arrives, so a
  // one-shot swallows it (no row menu after a right-click cancel); disarmed by the next pointerdown, like
  // attach()'s click swallow. No timer.
  function createMenuSwallow(win) {
    var handler = null;
    function release() {
      if (!handler) return;
      win.removeEventListener('contextmenu', handler, true);
      win.removeEventListener('pointerdown', release, true);
      handler = null;
    }
    function arm() {
      release();
      handler = function (ev) { ev.preventDefault(); ev.stopPropagation(); release(); };
      win.addEventListener('contextmenu', handler, true);
      win.addEventListener('pointerdown', release, true);
    }
    return { arm: arm, release: release };
  }

  function attach(container, opts) {
    var o = opts || {};
    var doc = container.ownerDocument;
    var win = doc.defaultView || doc.parentWindow;
    var handleSelector = o.handleSelector || '[data-reorder-handle]';
    var ignoreSelector = o.ignoreSelector === undefined ? DEFAULT_HANDLE_IGNORE : o.ignoreSelector;
    var threshold = o.thresholdPx == null ? DEFAULT_THRESHOLD_PX : o.thresholdPx;
    var zone = o.edgeZonePx == null ? DEFAULT_EDGE_ZONE_PX : o.edgeZonePx;
    var maxScroll = o.maxScrollPx == null ? DEFAULT_MAX_SCROLL_PX : o.maxScrollPx;
    // `{dwellMs, acceptsInto(srcKey, dstKey), onInto(srcKey, dstKey), onArmed(srcKey, dstKey)}`.
    // Absent => this controller has no `into` behaviour at all and the middle-band answer is never used.
    var intoOpts = o.intoSlot && typeof o.intoSlot === 'object' ? o.intoSlot : null;
    // The before/after edges exist for a REORDER -- `onDrop(key, target, edge)` is the only reader
    // of them. A controller attached with `intoSlot` and NO `onDrop` (both group drags: an `into` write or
    // nothing) has no use for a 25 px band, so its whole row is the `into` target. Decided ONCE here, not
    // per pointer move, so one controller can never mix the two tables.
    var intoFull = !!(intoOpts && typeof o.onDrop !== 'function');
    var dwellMs = intoOpts && typeof intoOpts.dwellMs === 'number' && isFinite(intoOpts.dwellMs)
      ? Math.max(0, intoOpts.dwellMs)
      : DEFAULT_DWELL_MS;
    // The dwell timer is injected (`setTimeout`/`clearTimeout` options) so a test can drive it with mock
    // timers instead of sleeping; the window's own pair is the default.
    var setTimer = typeof o.setTimeout === 'function' ? o.setTimeout
      : (win && typeof win.setTimeout === 'function' ? win.setTimeout.bind(win) : null);
    var clearTimer = typeof o.clearTimeout === 'function' ? o.clearTimeout
      : (win && typeof win.clearTimeout === 'function' ? win.clearTimeout.bind(win) : null);

    var drag = null;        // { key, pointerId, startX, startY, x, y, active, slot, armed, source, capture }
    var indicator = null;
    var draggingNode = null;
    var intoNode = null;        // the row node currently carrying .group-drop-target
    var pendingNode = null;     // the row node currently carrying .group-drop-pending
    var dwellTimer = null;      // the pending 450 ms dwell
    var dwellPending = null;    // the row key that dwell is for
    var scrollRaf = null;
    var swallowHandler = null;
    var swallowDblHandler = null;
    var menuSwallow = createMenuSwallow(win);
    var destroyed = false;

    function readItems() { return toSlotItems(typeof o.getItems === 'function' ? o.getItems() : []); }

    function findByKey(items, key) {
      for (var i = 0; i < items.length; i++) if (items[i].key === key) return items[i];
      return null;
    }

    function ensureIndicator() {
      if (indicator && indicator.isConnected) return indicator;
      indicator = doc.createElement('div');
      indicator.className = 'reorder-drop-indicator';
      doc.body.appendChild(indicator);
      return indicator;
    }

    function clearIndicator() {
      if (indicator && indicator.parentNode) indicator.parentNode.removeChild(indicator);
      indicator = null;
    }

    function defaultSourceNode(key) {
      var nodes = container.querySelectorAll ? container.querySelectorAll(handleSelector) : [];
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        if (typeof o.keyOf === 'function' && keyOfKey(o.keyOf(el)) === key) {
          return (el.closest && el.closest('[data-reorder-item]')) || el;
        }
      }
      return null;
    }

    function sourceNodeOf(key) {
      var node = typeof o.sourceNodeOf === 'function' ? o.sourceNodeOf(key) : defaultSourceNode(key);
      return node && node.nodeType === 1 ? node : null;
    }

    function paintDragging() {
      var node = drag ? sourceNodeOf(drag.key) : null;
      if (draggingNode && draggingNode !== node) draggingNode.classList.remove('reorder-dragging');
      if (node && node.classList) node.classList.add('reorder-dragging');
      draggingNode = node;
    }

    function paintIndicator(items, slot) {
      // An `into` drop draws no insertion line -- the armed row carries the outline instead.
      if (!slot || slot.edge === 'into') { clearIndicator(); return; }
      var item = findByKey(items, slot.targetKey);
      if (!item) { clearIndicator(); return; }
      var el = ensureIndicator();
      el.style.left = item.left + 'px';
      el.style.width = item.width + 'px';
      el.style.top = (slot.edge === 'before' ? item.top : item.bottom) + 'px';
    }

    // Auto-scroll frames go through the shared one-frame-per-owner slot (public/js/core/frame-slot.js,
    // loaded earlier), so hidden-tab rAF accounting covers them.
    var frameOwner = {};
    function cancelScroll() {
      if (scrollRaf != null && typeof cancelOwnerFrame === 'function') cancelOwnerFrame(frameOwner, 'scroll');
      scrollRaf = null;
    }

    function scrollDirection(el) {
      var r = el.getBoundingClientRect();
      var depth = 0, dir = 0;
      if (drag.y < r.top + zone) { depth = r.top + zone - drag.y; dir = -1; }
      else if (drag.y > r.bottom - zone) { depth = drag.y - (r.bottom - zone); dir = 1; }
      if (depth <= 0) return null;
      // ceil(12 * depth / 40) px per frame. depth is capped at the zone, so a pointer far outside the
      // list scrolls at the zone's own rate rather than accelerating without bound.
      var px = Math.max(1, Math.ceil(maxScroll * Math.min(depth, zone) / zone));
      return { el: el, delta: px * dir };
    }

    function tickScroll() {
      scrollRaf = null;
      if (!drag || !drag.active || !drag.scroll) return;
      var el = drag.scroll.el, before = el.scrollTop;
      el.scrollTop += drag.scroll.delta;
      // An auto-scroll frame tells updateSlot WHY it ran. `scrolled` is false at the end of the list
      // (the browser clamps the write), which is exactly the moment the list stops moving and aiming may
      // resume -- so the caller must not assume "a frame ran" means "the list moved".
      updateSlot({ scrolled: el.scrollTop !== before });
    }

    function scheduleScroll() {
      if (scrollRaf != null || !drag || !drag.scroll || typeof requestOwnerFrame !== 'function') return;
      scrollRaf = requestOwnerFrame(frameOwner, 'scroll', tickScroll) || null;
    }

    // The ONE predicate for "the row under the pointer accepts this drag". It is consulted by
    // `applyInto` and by nothing else: the scroll zone must never ask it.
    function intoCandidate(slot) {
      if (!drag || !intoOpts || !slot || slot.edge !== 'into') return null;
      return acceptsInto(drag.key, slot.targetKey) ? keyOfKey(slot.targetKey) : null;
    }

    // Auto-scroll is NOT gated on the drop target. The first attempt suppressed it whenever
    // `intoCandidate` was truthy; with a ~38 px row pitch that left ~9.5 px scroll strips per row, so a
    // long unpinned tail (which sits at the bottom fold, behind 23 pinned roots) became unreachable by
    // drag. The list scrolls from anywhere in the 40 px zone; what the moving list costs is the dwell
    // (in `applyInto`), never the scroll.
    function applyScrollZone() {
      if (!drag || !drag.active) { drag && (drag.scroll = null); cancelScroll(); return; }
      var el = scrollParentOf(win, container);
      var zoneInfo = el ? scrollDirection(el) : null;
      drag.scroll = zoneInfo;
      if (zoneInfo) scheduleScroll(); else cancelScroll();
    }

    // `cause` is how a caller that is not a pointer move explains itself: `{scrolled: true}` comes from an
    // auto-scroll frame that moved the list. Every other caller passes nothing.
    function updateSlot(cause) {
      if (!drag || !drag.active) return;
      var items = readItems();
      drag.slot = computeSlot(items, drag.y, drag.key, { into: !!intoOpts, intoFull: intoFull });
      paintDragging();
      paintIndicator(items, drag.slot);
      applyInto(drag.slot, !!(cause && cause.scrolled));
      // A re-render replaces the row NODE while the KEY stays armed (a known regression): repaint the
      // outline onto whatever node now carries that key. The pending row is repainted the same way.
      if (drag.armed) paintIntoMarker(sourceNodeOf(drag.armed));
      if (dwellPending) paintPendingMarker(sourceNodeOf(dwellPending));
      applyScrollZone();
    }

    // --- The `into` band, its dwell and its outline ------------------------------------------

    function paintIntoMarker(node) {
      var next = node && node.nodeType === 1 && node.classList ? node : null;
      if (intoNode && intoNode !== next && intoNode.classList) intoNode.classList.remove('group-drop-target');
      if (next) next.classList.add('group-drop-target');
      intoNode = next;
    }

    // The pending half of the same marker. The dwell gives no feedback of its own, so the row under
    // the pointer is painted the moment it becomes the candidate, and `group-drop-target` replaces it
    // when the dwell expires.
    function paintPendingMarker(node) {
      var next = node && node.nodeType === 1 && node.classList ? node : null;
      if (pendingNode && pendingNode !== next && pendingNode.classList) pendingNode.classList.remove('group-drop-pending');
      if (next) next.classList.add('group-drop-pending');
      pendingNode = next;
    }

    function acceptsInto(srcKey, dstKey) {
      if (!intoOpts) return false;
      if (typeof intoOpts.acceptsInto === 'function') return intoOpts.acceptsInto(srcKey, dstKey) === true;
      return true; // no rule given: every other row in the list is a legal target
    }

    function armInto(key) {
      if (!drag) return;
      drag.armed = key;
      paintIntoMarker(sourceNodeOf(key));
      paintPendingMarker(null); // the armed outline replaces the pending one on the same node
      if (typeof intoOpts.onArmed === 'function') intoOpts.onArmed(drag.key, key);
    }

    function clearDwell() {
      if (dwellTimer !== null && clearTimer) clearTimer(dwellTimer);
      dwellTimer = null;
      dwellPending = null;
      if (drag) drag.armed = null;
      paintPendingMarker(null);
      paintIntoMarker(null);
    }

    // The dwell: `into` arms only after the pointer has stayed in ONE row's band for `dwellMs`. Moving to
    // another row (or out of every band) restarts it, so a pass-through never groups by accident.
    //
    // `listMoving` is an auto-scroll frame that changed `scrollTop`. A list in motion changes what is
    // under a stationary pointer, so aiming is suspended: any pending dwell (and any armed row) is dropped
    // and none is started. The candidate itself is still recomputed from live layout by the caller --
    // the next frame, or the next pointer move, arms against whatever the rows say then.
    function applyInto(slot, listMoving) {
      if (!intoOpts || !drag) return;
      if (listMoving) { clearDwell(); dwellPending = null; return; }
      var candidate = intoCandidate(slot);
      if (candidate === drag.armed) return;
      if (candidate === dwellPending && dwellTimer !== null) return;
      clearDwell();
      dwellPending = candidate;
      paintPendingMarker(candidate == null ? null : sourceNodeOf(candidate));
      if (candidate == null) return;
      if (!setTimer) { armInto(candidate); return; } // no timer source: arm at once rather than never
      dwellTimer = setTimer(function () {
        dwellTimer = null;
        if (drag && drag.active && dwellPending === candidate) armInto(candidate);
      }, dwellMs);
    }

    // Exactly one synthetic click — and its dblclick — dies after a real drag.
    //
    // The two handlers are disarmed SEPARATELY: a dblclick is always delivered AFTER the click it doubles,
    // so dropping the dblclick handler in the click handler would kill the guard in exactly the sequence it
    // exists for (drag -> click -> dblclick opens a rename on a row the user only dragged). The click
    // handler therefore releases only itself; both die on the next pointerdown, which every fresh gesture
    // (and every real click) starts with, so a deliberate later double-click is never affected.
    function swallowNextClick() {
      swallowHandler = function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        releaseClickSwallow();
      };
      swallowDblHandler = function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
      };
      container.addEventListener('click', swallowHandler, true);
      container.addEventListener('dblclick', swallowDblHandler, true);
      // No timer: a click the browser never delivers (release outside the window) is disarmed by the next
      // pointerdown, which every real click starts with.
      win.addEventListener('pointerdown', releaseSwallow, true);
    }

    function releaseClickSwallow() {
      if (!swallowHandler) return;
      container.removeEventListener('click', swallowHandler, true);
      swallowHandler = null;
    }

    function releaseSwallow() {
      releaseClickSwallow();
      if (swallowDblHandler) {
        container.removeEventListener('dblclick', swallowDblHandler, true);
        swallowDblHandler = null;
      }
      win.removeEventListener('pointerdown', releaseSwallow, true);
    }

    function cleanup() {
      var d = drag;
      drag = null;
      releaseDetach();
      cancelScroll();
      clearIndicator();
      clearDwell();
      if (draggingNode) { draggingNode.classList.remove('reorder-dragging'); draggingNode = null; }
      if (doc.documentElement) doc.documentElement.classList.remove('reorder-active');
      if (d && d.capture && container.releasePointerCapture) {
        try {
          if (typeof container.hasPointerCapture !== 'function' || container.hasPointerCapture(d.pointerId)) {
            container.releasePointerCapture(d.pointerId);
          }
        } catch (e) { /* expected: capture already gone with the element */ }
      }
      return d;
    }

    function releaseDetach() {
      win.removeEventListener('pointermove', onPointerMove, true);
      win.removeEventListener('pointerup', onPointerUp, true);
      win.removeEventListener('pointercancel', onPointerCancel, true);
      win.removeEventListener('lostpointercapture', onLostPointerCapture, true);
      win.removeEventListener('contextmenu', onContextMenuDuringDrag, true);
    }

    function activate(ev) {
      drag.active = true;
      drag.x = ev.clientX;
      drag.y = ev.clientY;
      if (doc.documentElement) doc.documentElement.classList.add('reorder-active');
      try { container.setPointerCapture(ev.pointerId); drag.capture = true; }
      catch (e) { drag.capture = false; /* expected: a detached container cannot capture; window listeners still deliver */ }
      if (typeof o.onStart === 'function') o.onStart(drag.key);
      updateSlot();
    }

    function onPointerDown(ev) {
      if (destroyed || drag) return;
      if (ev.button !== 0 || ev.isPrimary === false) return;
      var target = ev.target;
      var handle = target && target.closest ? target.closest(handleSelector) : null;
      if (!handle || !container.contains(handle)) return;
      // An interactive control INSIDE the handle (a row-wide handle's buttons, inputs, links) never arms a drag.
      for (var n = target; ignoreSelector && n && n !== handle; n = n.parentElement) if (matchesSelector(n, ignoreSelector)) return;
      var key = typeof o.keyOf === 'function' ? o.keyOf(handle) : null;
      if (key == null) return;
      drag = { key: keyOfKey(key), pointerId: ev.pointerId, startX: ev.clientX, startY: ev.clientY,
        x: ev.clientX, y: ev.clientY, active: false, slot: null, scroll: null, capture: false };
      win.addEventListener('pointermove', onPointerMove, true);
      win.addEventListener('pointerup', onPointerUp, true);
      win.addEventListener('pointercancel', onPointerCancel, true);
      win.addEventListener('lostpointercapture', onLostPointerCapture, true);
      win.addEventListener('contextmenu', onContextMenuDuringDrag, true);
    }

    function onPointerMove(ev) {
      if (!drag || ev.pointerId !== drag.pointerId) return;
      // A chorded right button fires no pointerdown (W3C Pointer Events 3), only this `buttons` bit.
      if (ev.buttons & 2) {
        if (drag.active) { menuSwallow.arm(); cancel(); } else { cleanup(); }
        return;
      }
      drag.x = ev.clientX;
      drag.y = ev.clientY;
      if (!drag.active) {
        var dx = ev.clientX - drag.startX, dy = ev.clientY - drag.startY;
        if ((dx * dx) + (dy * dy) < threshold * threshold) return;
        if (typeof o.canStart === 'function' && !o.canStart(drag.key)) { cleanup(); return; } // Not draggable right now
        activate(ev);
        return;
      }
      updateSlot();
    }

    function onPointerUp(ev) {
      if (!drag || ev.pointerId !== drag.pointerId) return;
      drag.x = ev.clientX;
      drag.y = ev.clientY;
      var key = drag.key, active = drag.active, y = drag.y;
      var items = readItems();
      var slot = active ? computeSlot(items, drag.y, key, { into: !!intoOpts, intoFull: intoFull }) : null;
      // A drop inside the band BEFORE the dwell armed does nothing; an armed `into` is the only
      // thing that reports the target, and it reports it exactly once, here.
      var intoKey = active && drag.armed && slot && slot.edge === 'into' && drag.armed === keyOfKey(slot.targetKey) ? drag.armed : null;
      var droppable = !!(active && slot && slot.edge !== 'into' && findByKey(items, key) && findByKey(items, slot.targetKey));
      cleanup();
      if (active) {
        swallowNextClick(); // Exactly one synthetic click dies after a real drag
        if (intoKey) {
          if (intoOpts && typeof intoOpts.onInto === 'function') intoOpts.onInto(key, intoKey);
        } else if (droppable && typeof o.onDrop === 'function') o.onDrop(key, slot.targetKey, slot.edge);
        // A release that named no row (list space outside the group) is still a decision the caller
        // may act on -- the group drag reads it as "Remove from group"; nothing else passes onRelease.
        // `y` is the release point: a `null` slot means either "outside every row" or "inside the SOURCE
        // row itself" (computeSlot refuses a slot for the source), and only the caller can tell those
        // apart (a release still over the dragged row is not a decision).
        if (typeof o.onRelease === 'function') o.onRelease(key, { into: intoKey, dropped: droppable, slot: slot, y: y });
        if (typeof o.onEnd === 'function') o.onEnd(!!(intoKey || droppable));
        return;
      }
      if (typeof o.onClick === 'function') o.onClick(key, ev);
    }

    function onPointerCancel(ev) {
      if (!drag || ev.pointerId !== drag.pointerId) return;
      cleanup();
      if (typeof o.onEnd === 'function') o.onEnd(false);
    }

    function onLostPointerCapture(ev) {
      if (!drag || !drag.active || ev.pointerId !== drag.pointerId) return;
      cleanup(); // capture lost while the drag is live (removal of the capture element): no drop
      if (typeof o.onEnd === 'function') o.onEnd(false);
    }

    // A contextmenu during a live drag (any platform order) cancels it and opens no menu; a pending press keeps its menu.
    function onContextMenuDuringDrag(ev) {
      if (!drag || !drag.active) return;
      ev.preventDefault();
      ev.stopPropagation();
      cancel();
    }

    function onKeyDown(ev) {
      if (!drag || !drag.active || ev.key !== 'Escape') return;
      ev.stopPropagation();
      ev.preventDefault();
      cancel();
    }

    function onWindowBlur(ev) {
      if (!drag || !drag.active) return;
      if (ev.target !== win) return; // element blurs and focus moves never end a drag
      cancel();
    }

    function cancel() {
      var active = !!(drag && drag.active);
      cleanup();
      if (active && typeof o.onEnd === 'function') o.onEnd(false);
    }

    function refresh() {
      if (!drag || !drag.active) return;
      updateSlot();
    }

    container.addEventListener('pointerdown', onPointerDown);
    doc.addEventListener('keydown', onKeyDown, true);
    win.addEventListener('blur', onWindowBlur, false);

    return {
      active: function () { return !!(drag && drag.active); },
      cancel: cancel,
      refresh: refresh,
      destroy: function () {
        if (destroyed) return;
        destroyed = true;
        cleanup();
        releaseSwallow(); // a torn-down controller must not keep swallowing clicks
        menuSwallow.release(); // nor a cancelled drag's context menu
        container.removeEventListener('pointerdown', onPointerDown);
        doc.removeEventListener('keydown', onKeyDown, true);
        win.removeEventListener('blur', onWindowBlur, false);
      }
    };
  }

  return { computeSlot: computeSlot, applyMove: applyMove, attach: attach };
});
