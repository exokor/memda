'use strict';

// Shared Pointer Events reorder primitive.
// The pure slot/move math is here. The browser half of the contract
// is covered by tests/rendering/scenarios/session-lifecycle.spec.js against the pinned-session adapter.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');
const api = require('../public/js/list-reorder-drag.js');

// [a: 0-20 (mid 10), b: 20-40 (mid 30), c: 40-60 (mid 50)] in visual order.
const item = (key, top, bottom) => ({ key, top, bottom });
const three = () => [item('a', 0, 20), item('b', 20, 40), item('c', 40, 60)];

test('exports the pure functions and attach', () => {
  assert.strictEqual(typeof api.computeSlot, 'function');
  assert.strictEqual(typeof api.applyMove, 'function');
  assert.strictEqual(typeof api.attach, 'function');
});

test('computeSlot: an empty list has no slot', () => {
  assert.strictEqual(api.computeSlot([], 10, 'a'), null);
  assert.strictEqual(api.computeSlot([], 10, null), null);
  assert.strictEqual(api.computeSlot(null, 10, 'a'), null);
});

test('computeSlot: one item is the source in every slot, so it never has a slot of its own', () => {
  const one = [item('a', 0, 20)];
  assert.strictEqual(api.computeSlot(one, -10, 'a'), null); // above its midpoint
  assert.strictEqual(api.computeSlot(one, 5, 'a'), null);
  assert.strictEqual(api.computeSlot(one, 15, 'a'), null);
  assert.strictEqual(api.computeSlot(one, 100, 'a'), null); // below its midpoint
});

test('computeSlot: one item resolves its two edges for an outside source', () => {
  const one = [item('a', 0, 20)];
  assert.deepStrictEqual(api.computeSlot(one, 9, 'z'), { targetKey: 'a', edge: 'before' });
  assert.deepStrictEqual(api.computeSlot(one, 10, 'z'), { targetKey: 'a', edge: 'after' }); // midpoint is not "before"
  assert.deepStrictEqual(api.computeSlot(one, 11, 'z'), { targetKey: 'a', edge: 'after' });
});

test('computeSlot: the pointer above every item is "before the first"', () => {
  for (const src of ['b', 'c']) {
    assert.deepStrictEqual(api.computeSlot(three(), -50, src), { targetKey: 'a', edge: 'before' });
  }
  assert.strictEqual(api.computeSlot(three(), -50, 'a'), null, 'the first item has no slot above itself');
});

test('computeSlot: the pointer below every item is "after the last"', () => {
  for (const src of ['a', 'b', 'c']) {
    const slot = api.computeSlot(three(), 500, src);
    if (src === 'c') assert.strictEqual(slot, null, 'the last item has no slot below itself');
    else assert.deepStrictEqual(slot, { targetKey: 'c', edge: 'after' });
  }
});

test('computeSlot: source first', () => {
  assert.strictEqual(api.computeSlot(three(), 5, 'a'), null, 'own slot (before itself)');
  assert.strictEqual(api.computeSlot(three(), 15, 'a'), null, 'no-op slot: before the item right after the source');
  assert.strictEqual(api.computeSlot(three(), 25, 'a'), null, 'still the no-op slot, past b\'s midpoint gap');
  assert.deepStrictEqual(api.computeSlot(three(), 35, 'a'), { targetKey: 'c', edge: 'before' });
  assert.deepStrictEqual(api.computeSlot(three(), 55, 'a'), { targetKey: 'c', edge: 'after' });
});

test('computeSlot: source middle', () => {
  assert.deepStrictEqual(api.computeSlot(three(), 5, 'b'), { targetKey: 'a', edge: 'before' });
  assert.strictEqual(api.computeSlot(three(), 25, 'b'), null, 'own slot');
  assert.strictEqual(api.computeSlot(three(), 35, 'b'), null, 'no-op slot: before the item right after the source');
  assert.strictEqual(api.computeSlot(three(), 45, 'b'), null, 'still the no-op slot');
  assert.deepStrictEqual(api.computeSlot(three(), 55, 'b'), { targetKey: 'c', edge: 'after' });
});

test('computeSlot: source last', () => {
  assert.deepStrictEqual(api.computeSlot(three(), 5, 'c'), { targetKey: 'a', edge: 'before' });
  assert.deepStrictEqual(api.computeSlot(three(), 25, 'c'), { targetKey: 'b', edge: 'before' });
  assert.strictEqual(api.computeSlot(three(), 35, 'c'), null, 'own slot');
  assert.strictEqual(api.computeSlot(three(), 45, 'c'), null, 'own slot');
  assert.strictEqual(api.computeSlot(three(), 55, 'c'), null, 'own slot (after itself)');
});

test('computeSlot: X is not an input — drift never changes the slot', () => {
  // Added the optional 4th `opts` (the `into` bands) and read it through `arguments[3]` to keep this
  // at 3; the declared arity is 4 now.
  assert.strictEqual(api.computeSlot.length, 4, 'computeSlot(items, clientY, sourceKey, opts)');
  const wide = three().map((row) => ({ ...row, left: -9000, width: 12000, x: 12345 }));
  assert.deepStrictEqual(api.computeSlot(wide, 35, 'a'), { targetKey: 'c', edge: 'before' });
  const narrow = three().map((row) => ({ ...row, left: 0, width: 1 }));
  assert.deepStrictEqual(api.computeSlot(narrow, 35, 'a'), { targetKey: 'c', edge: 'before' });
});

test('applyMove: exact before/after semantics', () => {
  assert.deepStrictEqual(api.applyMove(['a', 'b', 'c'], 'c', 'a', 'before'), ['c', 'a', 'b']);
  assert.deepStrictEqual(api.applyMove(['a', 'b', 'c'], 'a', 'c', 'before'), ['b', 'a', 'c']);
  assert.deepStrictEqual(api.applyMove(['a', 'b', 'c'], 'a', 'c', 'after'), ['b', 'c', 'a']);
  assert.deepStrictEqual(api.applyMove(['a', 'b', 'c'], 'b', 'c', 'after'), ['a', 'c', 'b']);
  assert.deepStrictEqual(api.applyMove(['a', 'b', 'c'], 'b', 'a', 'before'), ['b', 'a', 'c']);
});

test('applyMove: unknown keys and source===target return a copy, never the same array', () => {
  const keys = ['a', 'b', 'c'];
  for (const out of [
    api.applyMove(keys, 'nope', 'a', 'before'),
    api.applyMove(keys, 'a', 'nope', 'before'),
    api.applyMove(keys, 'a', 'a', 'after'),
  ]) {
    assert.deepStrictEqual(out, ['a', 'b', 'c']);
    assert.notStrictEqual(out, keys);
  }
  assert.deepStrictEqual(api.applyMove(undefined, 'a', 'b', 'before'), []);
});

test('applyMove: never mutates its input', () => {
  const keys = ['a', 'b', 'c'];
  const out = api.applyMove(keys, 'c', 'a', 'before');
  assert.deepStrictEqual(keys, ['a', 'b', 'c']);
  assert.deepStrictEqual(out, ['c', 'a', 'b']);
});

test('source shape: the pinned-session adapter no longer uses native drag and drop', () => {
  const source = fs.readFileSync(path.join(ROOT, 'public', 'js', 'session-pin-order-ui.js'), 'utf8');
  for (const needle of ['draggable=', "'dragstart'", "'dragover'", "'drop'", "'dragend'"]) {
    assert.ok(!source.includes(needle), `session-pin-order-ui.js must not contain ${needle}`);
  }
  assert.ok(source.includes('data-reorder-handle'), 'the grip carries the shared handle attribute');
  assert.ok(source.includes('CTMListReorder'), 'the adapter drives the shared primitive');
});

// --- Scrolling suspends aiming, and auto-scroll is never gated on the drop target -----
//
// Report 2026-11-18: dragging one session onto another (and holding) does not create a group, and
// unpinned sessions cannot be dragged at all. Reproduced on a dev instance (Playwright, real
// pointer events, 23 pinned roots as in the report). Root cause: while a group drag runs,
// the primitive's 40 px edge auto-scroll moves rows under a STATIONARY pointer, so `computeSlot` names a
// different band every frame, `applyInto` restarts the 450 ms dwell each time, `armed` stays null, no POST
// is sent, and the row the owner wants is carried away by the scroll. The rows that failed were exactly
// the ones in the band -- and 23 pinned roots push the unpinned tail to the bottom fold, which is why the
// gesture looked broken for unpinned rows and fine mid-list.
//
// The first attempt suppressed the scroll whenever the pointer was over an accepted row. That trades one
// dead zone for another: the `into` band is the middle half of a ~38 px row, so auto-scroll would only run
// from ~9.5 px strips per row and the tail would become unreachable instead. The change splits the two rules:
//
//   auto-scroll is never gated on the drop target: `applyScrollZone` does not consult the candidate.
//   A scroll frame that CHANGED scrollTop suspends aiming -- any pending dwell (and any armed row) is
//        dropped and none is started. The frame that did not move the list (it is at its end) runs the
//        dwell exactly as a pointer move does.
//
// Drive the three states of that rule through the real controller; the geometry sweep covers the rest.

const EDGE_ZONE_PX = 40;      // list-reorder-drag.js#DEFAULT_EDGE_ZONE_PX
const DWELL_MS = 450;         // list-reorder-drag.js#DEFAULT_DWELL_MS
const FRAME_MS = 16;          // one animation frame
const SCROLLER_BOTTOM = 400;  // the scroll parent's own box; its bottom 40 px are the scroll zone
const SCROLLER_HEIGHT = 400;  // clientHeight
const MAX_SCROLL_TOP = 3600;  // the "at its end" state: scrollHeight (4000) - clientHeight (400)

/**
 * Where the primitive's own band contract puts a pointer at `y`, re-derived from the band table
 * (Top 25% `before`, middle 50% `into`, the bottom 25% belongs to the next row) and NOT from
 * computeSlot -- a property test that asked computeSlot what to expect would prove nothing. Rows tile the
 * list at `pitch` from 0, so the answer is analytic: row i is the first row whose bottom-minus-a-quarter
 * still holds y, and the pointer is `into` once it is past that row's own top quarter.
 */
function bandAt(y, pitch, count) {
  const idx = Math.ceil((y + pitch * 0.25) / pitch) - 1;
  if (idx < 0) return { index: 0, key: 'r0', edge: 'before' };
  if (idx >= count) return { index: count - 1, key: `r${count - 1}`, edge: 'after' };
  return { index: idx, key: `r${idx}`, edge: y < idx * pitch + pitch * 0.25 ? 'before' : 'into' };
}

/**
 * A DOM just big enough for `attach()`: a scrollable ancestor whose `scrollTop` really clamps (so "the
 * list is at its end" is a property of the harness, not a stub -- that clamping is what the `scrolled`
 * flag reads), one container, and `count` rows laid out at `pitch`. Frames and dwell timers are both fake:
 * `requestOwnerFrame`/`cancelOwnerFrame` are installed as globals (one pending frame per owner, the
 * contract public/js/core/frame-slot.js gives) and `setTimeout` is a queue the test advances by hand.
 */
function makeHarness(options) {
  const o = options || {};
  const pitch = o.pitch == null ? 38 : o.pitch;
  const count = o.count == null ? 20 : o.count;
  const sourceKey = o.sourceKey || 'r0';
  const acceptsInto = typeof o.acceptsInto === 'function' ? o.acceptsInto : () => true;
  const rows = [];
  for (let i = 0; i < count; i += 1) rows.push({ key: `r${i}`, top: i * pitch, bottom: (i + 1) * pitch });

  const listeners = new Map();
  const on = (node, type, fn) => {
    if (!listeners.has(node)) listeners.set(node, new Map());
    const byType = listeners.get(node);
    if (!byType.has(type)) byType.set(type, []);
    byType.get(type).push(fn);
  };
  const off = (node, type, fn) => {
    const byType = listeners.get(node);
    if (!byType || !byType.has(type)) return;
    byType.set(type, byType.get(type).filter((f) => f !== fn));
  };
  const emit = (node, type, event) => {
    for (const fn of ((listeners.get(node) || new Map()).get(type) || []).slice()) fn(event);
  };
  const classes = () => {
    const set = new Set();
    return { add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c) };
  };
  const node = (extra) => Object.assign({
    nodeType: 1, isConnected: true, style: {}, classList: classes(), parentNode: null,
    // `this`, never the factory: every call makes a new object, and a closure over the factory would
    // register every listener on the factory instead of on the node that emitted.
    addEventListener(type, fn) { on(this, type, fn); },
    removeEventListener(type, fn) { off(this, type, fn); },
  }, extra || {});

  let now = 0;
  let nextTimerId = 1;
  const timers = new Map();          // id -> {at, fn}
  const pendingFrames = new Map();   // frameOwner -> fn
  let nextFrameId = 1;
  const previousOwnerFrame = globalThis.requestOwnerFrame;
  const previousCancelOwnerFrame = globalThis.cancelOwnerFrame;
  globalThis.requestOwnerFrame = (owner, name, fn) => {
    pendingFrames.set(owner, fn);   // one pending frame per owner: a re-schedule replaces the old one
    nextFrameId += 1;
    return nextFrameId;
  };
  globalThis.cancelOwnerFrame = (owner) => { pendingFrames.delete(owner); };

  let scrollTopValue = Math.max(0, Math.min(MAX_SCROLL_TOP, o.scrollTop || 0));
  const scroller = node({
    scrollHeight: MAX_SCROLL_TOP + SCROLLER_HEIGHT, clientHeight: SCROLLER_HEIGHT,
    getBoundingClientRect: () => ({ top: 0, bottom: SCROLLER_BOTTOM, left: 0, width: 500 }),
  });
  Object.defineProperty(scroller, 'scrollTop', {
    get() { return scrollTopValue; },
    set(value) { scrollTopValue = Math.max(0, Math.min(MAX_SCROLL_TOP, value)); },
    enumerable: true, configurable: true,
  });
  const container = node({ parentElement: scroller, contains: () => true });
  const handle = node({ parentElement: container });
  const pressTarget = node({});
  pressTarget.closest = () => handle;

  const win = {
    addEventListener: (type, fn) => on(win, type, fn),
    removeEventListener: (type, fn) => off(win, type, fn),
    getComputedStyle: () => ({ overflowY: 'auto' }),
    setTimeout: (fn, ms) => { const id = nextTimerId; nextTimerId += 1; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    innerWidth: 1200, innerHeight: 800,
  };
  const doc = {
    defaultView: win,
    documentElement: node({}),
    body: node({
      appendChild: (child) => { child.parentNode = doc.body; return child; },
      removeChild: (child) => { if (child) child.parentNode = null; return child; },
    }),
    createElement: () => node({}),
    addEventListener: (type, fn) => on(doc, type, fn),
    removeEventListener: (type, fn) => off(doc, type, fn),
  };
  container.ownerDocument = doc;

  const arms = [];
  const intos = [];
  const drops = [];
  const releases = [];
  const starts = [];
  const ends = [];
  const clicks = [];
  // One stable node per row KEY, so a class assertion (`group-drop-pending` / `group-drop-target`) has a
  // subject that survives more than one `sourceNodeOf` call -- the contract the real adapters feed.
  const nodeOf = new Map();
  for (const row of rows) nodeOf.set(row.key, node({}));

  const attachOpts = {
    getItems: () => rows,
    sourceNodeOf: (key) => nodeOf.get(String(key)) || null,
    keyOf: () => sourceKey,
    canStart: () => true,
    intoSlot: {
      dwellMs: DWELL_MS,
      acceptsInto: acceptsInto,
      onArmed: (src, dst) => arms.push(dst),
      onInto: (src, dst) => intos.push(dst),
    },
    onRelease: (src, info) => releases.push([src, info]),
    // The drag lifecycle reports the cancel path needs (onEnd(false) exactly once, no onStart on a
    // press that never crossed the threshold). Existing tests never looked at these two, so they are new.
    onStart: (src) => starts.push(src),
    onEnd: (ok) => ends.push(ok),
    onClick: (src, ev) => clicks.push([src, ev]),
    setTimeout: win.setTimeout,
    clearTimeout: win.clearTimeout,
  };
  // `onDrop` is what keeps the 25/50/25 table (the before/after edges only a REORDER reads). The
  // group drags pass none and get the whole row as `into`; the band table is pinned, so ask for one.
  if (o.withDrop) attachOpts.onDrop = (src, target, edge) => drops.push([src, target, edge]);
  const controller = api.attach(container, attachOpts);

  // `buttons` is the Pointer Events chord mask (2 = secondary/right). Every earlier call site leaves it
  // undefined, which is `undefined & 2 === 0`, so the chord check never fires for them.
  const pointerEvent = (y, buttons, button) => ({
    button: button == null ? 0 : button, buttons: buttons, isPrimary: true, pointerId: 1,
    clientX: 10, clientY: y, target: pressTarget,
    preventDefault() {}, stopPropagation() {},
  });

  function runDueTimers() {
    for (;;) {
      let dueId = null;
      let due = null;
      for (const [id, entry] of timers) if (entry.at <= now && (due === null || entry.at < due.at)) { dueId = id; due = entry; }
      if (dueId === null) return;
      timers.delete(dueId);
      due.fn();
    }
  }

  return {
    rows, arms, intos, drops, releases, starts, ends, clicks, controller, nodeOf,
    scrollTop: () => scrollTopValue,
    /** `.reorder-active` lives on the document root; the row classes live on the row nodes. */
    rootHas(name) { return doc.documentElement.classList.contains(name); },
    rowHas(key, name) { return nodeOf.get(String(key)).classList.contains(name); },
    /** A genuine pointerdown: capture on the window first, then the container's own listener. */
    pressDown(y, buttons) {
      const ev = pointerEvent(y, buttons == null ? 1 : buttons);
      emit(win, 'pointerdown', ev);
      emit(container, 'pointerdown', ev);
    },
    /** The chorded second button never fires pointerdown -- it arrives as a `buttons` bit here. */
    moveWithRightButton(y) { emit(win, 'pointermove', pointerEvent(y, 3, 2)); },
    /** A window contextmenu; reports whether the primitive suppressed it, and how many times. */
    contextMenu() {
      const ev = {
        type: 'contextmenu', button: 2, buttons: 2, defaultPrevented: false, propagationStopped: false,
        preventDefaultCount: 0,
        preventDefault() { ev.defaultPrevented = true; ev.preventDefaultCount += 1; },
        stopPropagation() { ev.propagationStopped = true; },
      };
      emit(win, 'contextmenu', ev);
      return ev;
    },
    /** Press, then one 10 px move: past the 4 px activation threshold, with the pointer finishing at `y`. */
    beginDragAt(y) {
      emit(container, 'pointerdown', pointerEvent(y - 10));
      emit(win, 'pointermove', pointerEvent(y));
      assert.strictEqual(controller.active(), true, 'the drag activated');
    },
    move(y) { emit(win, 'pointermove', pointerEvent(y)); },
    release(y) { emit(win, 'pointerup', pointerEvent(y)); },
    /** Run the pending frames one at a time, one frame of clock each; reports whether each moved the list. */
    pumpFrames(n) {
      const moved = [];
      for (let i = 0; i < n && pendingFrames.size > 0; i += 1) {
        const [owner, fn] = pendingFrames.entries().next().value;
        pendingFrames.delete(owner);
        now += FRAME_MS;
        const before = scrollTopValue;
        fn();
        runDueTimers();
        moved.push(scrollTopValue !== before);
      }
      return moved;
    },
    /** Move the clock with no pointer events at all, firing whatever the dwell queued in between. */
    advance(ms) { now += ms; runDueTimers(); },
    restore() {
      controller.destroy();
      pendingFrames.clear();
      timers.clear();
      if (previousOwnerFrame === undefined) delete globalThis.requestOwnerFrame; else globalThis.requestOwnerFrame = previousOwnerFrame;
      if (previousCancelOwnerFrame === undefined) delete globalThis.cancelOwnerFrame; else globalThis.cancelOwnerFrame = previousCancelOwnerFrame;
    },
  };
}

test('while the auto-scroll moves the list under a stationary pointer, nothing arms', () => {
  const h = makeHarness({ pitch: 38, count: 20, scrollTop: 0 });
  try {
    // The scroller is 0..400, so its bottom zone is y > 360; y=390 sits at offset 18 of a 38 px row that
    // starts at 380 -- inside that row's middle (`into`) band, which accepts the drag.
    assert.deepStrictEqual(bandAt(390, 38, 20), { index: 10, key: 'r10', edge: 'into' },
      'the fixture really does put an ACCEPTED `into` candidate under the pointer');
    h.beginDragAt(390);
    const moved = h.pumpFrames(40);
    assert.strictEqual(moved.length, 40, 'the frame chain kept re-scheduling itself for all 40 frames');
    assert.ok(moved.every(Boolean), 'scrollTop increased on every one of them');
    assert.ok(h.scrollTop() > 0, 'the list really moved');
    assert.deepStrictEqual(h.arms, [], 'armed stayed null throughout');
    h.release(390);
    assert.deepStrictEqual(h.intos, [], 'and a release while the list is still moving groups with nothing');
  } finally {
    h.restore();
  }
});

test('the same pointer, with the list pinned at its end, arms the row under it', () => {
  const h = makeHarness({ pitch: 38, count: 20, scrollTop: MAX_SCROLL_TOP });
  try {
    h.beginDragAt(390);
    const moved = h.pumpFrames(40);
    assert.ok(moved.length > 0, 'the pointer is still in the zone, so frames keep coming');
    assert.ok(moved.every((m) => m === false), 'the list is at its end: no frame changes scrollTop');
    assert.deepStrictEqual(h.arms, ['r10'], 'the dwell ran to completion and armed r10');
    h.release(390);
    assert.deepStrictEqual(h.intos, ['r10'], 'and the release reports the armed row exactly once');
  } finally {
    h.restore();
  }
});

test('a pointer move out of the zone arms 450 ms later, with no further events', () => {
  const h = makeHarness({ pitch: 38, count: 20, scrollTop: 0 });
  try {
    h.beginDragAt(390);
    const moved = h.pumpFrames(10);
    assert.strictEqual(moved.length, 10, 'ten scroll frames ran');
    assert.ok(moved.every(Boolean), 'each of them moved the list (an accepted candidate never stops it)');
    assert.deepStrictEqual(h.arms, [], 'the moving list armed nothing');
    const scrolledTo = h.scrollTop();
    h.move(200); // out of the zone (the zone is the bottom 40 px) and onto r5 (190..228, middle band)
    assert.strictEqual(h.scrollTop(), scrolledTo, 'leaving the zone stopped the scroll');
    assert.deepStrictEqual(h.arms, [], 'the move itself arms nothing: the dwell restarts on the new row');
    h.advance(DWELL_MS + FRAME_MS);
    assert.deepStrictEqual(h.arms, ['r5'], 'the row under the pointer arms 450 ms later');
    h.release(200);
    assert.deepStrictEqual(h.intos, ['r5'], 'and the release reports it once');
  } finally {
    h.restore();
  }
});

// (meta): the two rules are properties of the geometry, not of one fixture. Every combination of
// pointer offset inside and outside the 40 px zone, row pitch and scroll state must satisfy both:
//   Arm happens iff the list is not moving AND the pointer is in an accepted middle band
//   A scroll frame is scheduled iff the pointer is in the zone -- the scheduler never consults the
//        drop target (nor whether the list still has room to move)
test('(meta): the arm and the scroll frame hold for every offset × pitch × scroll state', () => {
  const pitches = [30, 38, 44, 67];
  const offsets = Array.from({ length: EDGE_ZONE_PX }, (_, i) => i); // 0..39 px above the scroller's bottom
  const states = ['moving', 'at end'];
  let gridCases = 0;
  let counterCases = 0;

  for (const pitch of pitches) {
    for (const state of states) {
      for (const offset of offsets) {
        gridCases += 1;
        const y = SCROLLER_BOTTOM - offset;
        const band = bandAt(y, pitch, 20);
        const accepted = band.edge === 'into' && band.key !== 'r0'; // r0 is the drag source: never its own target
        const expectArm = state === 'at end' && accepted;
        const label = `pitch=${pitch} offset=${offset} y=${y} state=${state} band=r${band.index}/${band.edge}`;
        // The 25/50/25 table is the contract of a controller WITH an onDrop (the pin reorder); a
        // group controller (no onDrop) aims at the whole row. This property is about the band table.
        const h = makeHarness({ pitch, count: 20, withDrop: true, scrollTop: state === 'at end' ? MAX_SCROLL_TOP : 0 });
        try {
          h.beginDragAt(y);
          const moved = h.pumpFrames(40);
          assert.ok(moved.length > 0, `${label}: the pointer is in the zone, so a scroll frame was scheduled`);
          assert.ok(moved.every((m) => m === (state === 'moving')), `${label}: the list moved exactly when it could`);
          assert.deepStrictEqual(h.arms, expectArm ? [band.key] : [],
            `${label}: arm iff the list is not moving and the pointer is in an accepted middle band`);
          h.release(y);
          assert.deepStrictEqual(h.intos, expectArm ? [band.key] : [], `${label}: onInto follows the arm`);
        } finally {
          h.restore();
        }
      }
    }
    for (const offset of [EDGE_ZONE_PX, EDGE_ZONE_PX * 2]) {
      counterCases += 1;
      const y = SCROLLER_BOTTOM - offset;
      const band = bandAt(y, pitch, 20);
      const label = `pitch=${pitch} offset=${offset} y=${y} out-of-zone`;
      const h = makeHarness({ pitch, count: 20, withDrop: true, scrollTop: 0 });
      try {
        h.beginDragAt(y);
        assert.deepStrictEqual(h.pumpFrames(40), [], `${label}: no frame is scheduled outside the zone`);
        h.advance(DWELL_MS + FRAME_MS);
        assert.deepStrictEqual(h.arms, band.edge === 'into' && band.key !== 'r0' ? [band.key] : [],
          `${label}: the dwell itself is untouched by scroll scheduling`);
      } finally {
        h.restore();
      }
    }
  }

  assert.strictEqual(gridCases, 320, '40 offsets x 4 pitches x 2 scroll states');
  assert.strictEqual(counterCases, 8, 'the outside-the-zone side of the "iff"');
});

// ==================================================================================================
// (report 2026-11-20: dragging a session onto another session does not work): the group
// drags have no onDrop, so the primitive gives them the WHOLE row as the `into` band, and paints the
// candidate row while the 450 ms dwell runs.
//
// The report: the gesture WORKED (POST /api/session-groups -> 201) but only when the pointer was held
// still inside the MIDDLE 50% of a 36 px row -- an 18 px band with no feedback until it armed. A natural
// drop lands in the top/bottom 25% (`before`/`after`), which the group controllers ignore, so every
// pair the report tried did nothing. The three tests below are the failing side of that; they
// fail on the primitive before the change (no band over the whole row, no pending class at all).
// ==================================================================================================

// r5 is 190..228 at the harness pitch: 10% is y=194, 90% is y=224, the middle is y=209.
const r5Top = (frac) => Math.round(190 + 38 * frac);

test('a group-style controller (intoSlot, no onDrop) arms on the WHOLE row -- 10% and 90% both mean `into`', () => {
  const h = makeHarness({ count: 20, scrollTop: 0 }); // no `withDrop`: exactly the group adapters' shape
  try {
    for (const frac of [0.1, 0.9]) {
      const y = r5Top(frac);
      const armed = h.arms.length, into = h.intos.length;
      h.beginDragAt(y);
      assert.deepStrictEqual(h.arms.length, armed, `frac=${frac}: the dwell is pending, so nothing has armed yet`);
      h.advance(DWELL_MS + 1);
      assert.deepStrictEqual(h.arms.slice(armed), ['r5'], `frac=${frac}: a pointer at ${frac * 100}% of r5's height arms r5`);
      h.release(y);
      assert.deepStrictEqual(h.intos.slice(into), ['r5'], `frac=${frac}: and the release reports r5 exactly once`);
    }
  } finally {
    h.restore();
  }
});

test('a pin-reorder style controller (with onDrop) keeps today`s 25/50/25 bands at 10/50/90%', () => {
  // The pure table first, on the LAST row (its bottom 25% is the trailing `after` slot).
  assert.deepStrictEqual(api.computeSlot(three(), 42, 'z', { into: true }), { targetKey: 'c', edge: 'before' });
  assert.deepStrictEqual(api.computeSlot(three(), 50, 'z', { into: true }), { targetKey: 'c', edge: 'into' });
  assert.deepStrictEqual(api.computeSlot(three(), 58, 'z', { into: true }), { targetKey: 'c', edge: 'after' });

  // And through a controller that really carries an onDrop: the before band is a REORDER (onDrop), the
  // middle band is the dwell + onInto, and neither leaks into the other.
  const h = makeHarness({ count: 20, withDrop: true, scrollTop: 0 });
  try {
    h.beginDragAt(190);       // press inside r5, then aim at its top quarter
    h.move(r5Top(0.1));
    h.advance(DWELL_MS + 1);
    assert.deepStrictEqual(h.arms, [], 'the top quarter starts no dwell (the pin reorder needs no dwell)');
    h.release(r5Top(0.1));
    assert.deepStrictEqual(h.drops, [['r0', 'r5', 'before']], 'the top quarter is `before r5`, and onDrop gets it');
    assert.deepStrictEqual(h.intos, [], 'and it is never also an `into`');

    h.beginDragAt(190);       // a fresh gesture, aimed at the middle
    h.move(r5Top(0.5));
    h.advance(DWELL_MS + 1);
    assert.deepStrictEqual(h.arms, ['r5'], 'the middle half still arms after the 450 ms dwell');
    h.release(r5Top(0.5));
    assert.deepStrictEqual(h.intos, ['r5'], 'and the release is the `into` write, not a reorder');
    assert.deepStrictEqual(h.drops, [['r0', 'r5', 'before']], 'onDrop was not called a second time');
  } finally {
    h.restore();
  }
});

test('the candidate row is painted `group-drop-pending` before the dwell, `group-drop-target` after, and both are cleared', () => {
  const h = makeHarness({ count: 20, scrollTop: 0 });
  const cls = (key, name) => h.nodeOf.get(key).classList.contains(name);
  try {
    h.beginDragAt(r5Top(0.5));
    assert.strictEqual(cls('r5', 'group-drop-pending'), true, 'the row under the pointer is visibly pending at once');
    assert.strictEqual(cls('r5', 'group-drop-target'), false, 'but not armed yet');

    h.advance(DWELL_MS);
    assert.strictEqual(cls('r5', 'group-drop-target'), true, 'the dwell armed it');
    assert.strictEqual(cls('r5', 'group-drop-pending'), false, 'and the armed outline replaced the pending one');

    h.release(r5Top(0.5));
    assert.strictEqual(cls('r5', 'group-drop-target'), false, 'a release clears the armed outline');
    assert.strictEqual(cls('r5', 'group-drop-pending'), false, 'and the pending one with it');

    // Leaving the row before the dwell moves the pending paint (and leaves nothing behind).
    h.beginDragAt(r5Top(0.5));
    h.move(100); // r2 (76..114)
    assert.strictEqual(cls('r5', 'group-drop-pending'), false, 'the row the pointer left is unmarked');
    assert.strictEqual(cls('r2', 'group-drop-pending'), true, 'the new candidate carries the pending paint');
    h.controller.cancel();
    assert.strictEqual(cls('r2', 'group-drop-pending'), false, 'a cancel clears it too');
    assert.strictEqual(cls('r2', 'group-drop-target'), false);
  } finally {
    h.restore();
  }
});

test('a release below the last row is still the trailing `after` slot, and still calls onRelease', () => {
  const h = makeHarness({ count: 20, scrollTop: 0 });
  try {
    h.beginDragAt(r5Top(0.5));
    h.release(900); // past r19 (ends at 722): the group drag reads this as "remove from group"
    assert.strictEqual(h.releases.length, 1, 'exactly one release report');
    const info = h.releases[0][1];
    assert.deepStrictEqual(info.slot, { targetKey: 'r19', edge: 'after' }, 'the trailing `after` slot survives');
    assert.strictEqual(info.into, null, 'no row was joined');
    assert.deepStrictEqual(h.drops, [], 'and a controller with no onDrop is never asked to reorder');
  } finally {
    h.restore();
  }
});

// ==================================================================================================
// (report 2026-11-20: during a drag, pressing the right mouse button should cancel the
// drag).
//
// W3C Pointer Events 3: a second button pressed on an already-down pointer fires NO pointerdown
// -- the chorded press is delivered as a `pointermove` whose `buttons` mask has bit 2 set (the left
// button still being down makes it 3). The file's only button test was the start guard
// (onPointerDown `ev.button !== 0`), so a right button held mid-drag did nothing at all. The fix cancels on
// that pointermove; the cancel swallows the one contextmenu it would otherwise let through.
// ==================================================================================================

test('pointermove with buttons:3 cancels a live armed drag once, with no drop and no markers left', () => {
  const h = makeHarness({ count: 20, scrollTop: 0 });
  try {
    h.beginDragAt(r5Top(0.5));
    h.advance(DWELL_MS);
    assert.deepStrictEqual(h.arms, ['r5'], 'the drag is live with r5 armed (the `into` outline is up)');
    assert.strictEqual(h.rowHas('r5', 'group-drop-target'), true, 'and the armed row is painted');
    assert.strictEqual(h.controller.active(), true);

    h.moveWithRightButton(r5Top(0.5)); // the chorded right button: no pointerdown, just this move

    assert.strictEqual(h.controller.active(), false, 'the drag is cancelled');
    assert.deepStrictEqual(h.ends, [false], 'onEnd(false) fired exactly once');
    assert.deepStrictEqual(h.intos, [], 'no onInto');
    assert.deepStrictEqual(h.drops, [], 'no onDrop');
    assert.deepStrictEqual(h.releases, [], 'no onRelease');
    assert.strictEqual(h.rowHas('r5', 'group-drop-target'), false, 'the armed outline is cleared');
    assert.strictEqual(h.rowHas('r5', 'group-drop-pending'), false, 'and the pending paint with it');
    assert.strictEqual(h.rowHas('r0', 'reorder-dragging'), false, '.reorder-dragging is cleared');
    assert.strictEqual(h.rootHas('reorder-active'), false, '.reorder-active is cleared');
  } finally {
    h.restore();
  }
});

test('the pointerup after the cancel does nothing, and exactly one contextmenu is swallowed', () => {
  const h = makeHarness({ count: 20, scrollTop: 0 });
  try {
    h.beginDragAt(r5Top(0.5));
    h.advance(DWELL_MS);
    h.moveWithRightButton(r5Top(0.5));
    assert.deepStrictEqual(h.ends, [false], 'cancelled');

    h.release(r5Top(0.5)); // the released left button still delivers its pointerup
    assert.deepStrictEqual(h.ends, [false], 'no second onEnd');
    assert.deepStrictEqual(h.releases, [], 'and no drop report');

    const first = h.contextMenu();
    assert.strictEqual(first.defaultPrevented, true, 'the drag`s own contextmenu is swallowed');
    assert.strictEqual(first.propagationStopped, true, 'and does not reach the row`s own handler');
    assert.strictEqual(first.preventDefaultCount, 1, 'exactly once');

    const second = h.contextMenu();
    assert.strictEqual(second.defaultPrevented, false, 'the one-shot swallow is gone');

    h.pressDown(r5Top(0.5), 1); // a fresh gesture: the next pointerdown disarms any leftover swallow
    const third = h.contextMenu();
    assert.strictEqual(third.defaultPrevented, false, 'after a pointerdown a contextmenu is not prevented');
  } finally {
    h.restore();
  }
});

test('a contextmenu arriving while the drag is still live is prevented and cancels the drag', () => {
  const h = makeHarness({ count: 20, scrollTop: 0 });
  try {
    h.beginDragAt(r5Top(0.5));
    h.advance(DWELL_MS);
    assert.strictEqual(h.controller.active(), true);

    const ev = h.contextMenu(); // a platform that orders contextmenu before the chorded pointermove

    assert.strictEqual(ev.defaultPrevented, true, 'prevented');
    assert.strictEqual(ev.propagationStopped, true, 'and stopped');
    assert.strictEqual(h.controller.active(), false, 'the live drag is cancelled');
    assert.deepStrictEqual(h.ends, [false], 'onEnd(false) exactly once');
    h.release(r5Top(0.5));
    assert.deepStrictEqual(h.ends, [false], 'and the following pointerup adds nothing');
  } finally {
    h.restore();
  }
});

test('a pending press (under threshold) with buttons:3 is dropped, with no onStart and no swallow', () => {
  const h = makeHarness({ count: 20, scrollTop: 0 });
  try {
    h.pressDown(r5Top(0.5), 1); // press, no move: still under the 4 px activation threshold
    assert.strictEqual(h.controller.active(), false);

    h.moveWithRightButton(r5Top(0.5));

    assert.deepStrictEqual(h.starts, [], 'no onStart: the press never activated');
    assert.deepStrictEqual(h.ends, [], 'and no onEnd: there was no drag to cancel');
    assert.strictEqual(h.controller.active(), false);

    const ev = h.contextMenu();
    assert.strictEqual(ev.defaultPrevented, false, 'the row menu still opens on a press that never dragged');

    h.release(r5Top(0.5));
    assert.deepStrictEqual(h.ends, [], 'and the release of a dropped press reports nothing');
    assert.deepStrictEqual(h.clicks, [], 'the press is gone entirely, not turned into a click');
  } finally {
    h.restore();
  }
});
