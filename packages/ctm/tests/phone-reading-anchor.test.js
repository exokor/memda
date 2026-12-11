'use strict';

// Unit coverage for the reading anchor's pure core
// (pickAnchor / restoreDelta) plus the selector pin — the module's ROW_SELECTOR must equal the
// array literal app.js:613-614 joins into TIMELINE_SCROLL_ANCHOR_SELECTOR, so a new row type added in
// one place fails this test instead of silently drifting.
//
// The pure core takes plain rects (no DOM), so the table cases below drive it directly. The DOM shell
// (capture()'s one-row-per-capture walk and its anchor-keeping rule) is driven through the small stub
// scroller at the bottom of this file: it needs rects, the scroll metrics, a dataset and no-op
// listeners, and nothing else.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const raw = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'reading-anchor.js'), 'utf8');
// The module is dual-mode (public/m/scroll-nav.js's shape): it publishes `module.exports` for node and
// guards its browser install behind `typeof window !== 'undefined'`, so require() is safe here.
const { CONSTANTS, pickAnchor, restoreDelta, attach } = require('../public/m/reading-anchor.js');

const APP_JS = path.join(__dirname, '..', 'public', 'm', 'app.js');

test('selectors: ROW_SELECTOR equals app.js TIMELINE_SCROLL_ANCHOR_SELECTOR', () => {
  const source = fs.readFileSync(APP_JS, 'utf8');
  // `[\s\S]*?` and not `[^\]]*`: every selector in the literal ends with `]` itself
  // ('.prompt-turn[data-mobile-turn-key]'), so a negated-`]` class would stop inside the first string.
  const match = source.match(/const TIMELINE_SCROLL_ANCHOR_SELECTOR = \[([\s\S]*?)\]\.join\(', '\)/);
  assert.ok(match, 'TIMELINE_SCROLL_ANCHOR_SELECTOR array literal is present in public/m/app.js');
  const appList = match[1].match(/'([^']*)'/g).map((s) => s.slice(1, -1));
  const joined = appList.join(', ');
  assert.equal(CONSTANTS.ROW_SELECTOR, joined);
  // The module's source spells the same list; its own three-line `+` concatenation collapses to this
  // exact string, so neither the value nor the spelling can drift from app.js.
  const collapsed = raw.replace(/'[\s]*\+[\s]*'/g, '');
  assert.ok(collapsed.includes(joined), 'the module spells the same selector');
});

test('public/m/app.js is still under its file-size freeze', () => {
  const source = fs.readFileSync(APP_JS, 'utf8');
  const lineCount = source.split('\n').length - (source.endsWith('\n') ? 1 : 0);
  const freeze = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lint', 'file-size-freeze.json'), 'utf8'));
  const frozen = freeze.files['public/m/app.js'];
  assert.equal(typeof frozen, 'number', 'public/m/app.js has a file-size freeze');
  assert.ok(lineCount <= frozen, `public/m/app.js is ${lineCount} lines, at or under its ${frozen}-line freeze`);
});

test('constants: END_ZONE_PX is the app.js 72 px rule and ROW_ATTRS are the two identity attributes', () => {
  assert.equal(CONSTANTS.END_ZONE_PX, 72);
  assert.deepEqual(CONSTANTS.ROW_ATTRS, ['data-mobile-turn-key', 'data-mobile-message-key']);
  const source = fs.readFileSync(APP_JS, 'utf8');
  assert.match(source, /scrollHeight - box\.scrollTop - box\.clientHeight < 72/);
});

test('pickAnchor: a row partly above the edge anchors on it and descends to the block at the edge', () => {
  const rows = [
    { attr: 'data-mobile-turn-key', key: 'turn-6', top: -300, bottom: -10, blocks: [{ top: -300, bottom: -10 }] },
    {
      attr: 'data-mobile-turn-key',
      key: 'turn-7',
      top: -100,
      bottom: 50,
      blocks: [
        { top: -100, bottom: -20 }, // entirely above the content edge
        { top: -20, bottom: 50 },   // straddles the edge -> the block
      ],
    },
    { attr: 'data-mobile-turn-key', key: 'turn-8', top: 50, bottom: 400, blocks: [{ top: 50, bottom: 400 }] },
  ];
  const anchor = pickAnchor({ contentTop: 0, rows, metrics: { scrollTop: 0, scrollHeight: 900, clientHeight: 400 } });
  assert.deepEqual(anchor, {
    rowAttr: 'data-mobile-turn-key',
    rowKey: 'turn-7',
    blockIndex: 1,
    blockFraction: 20 / 70, // (0 - -20) / 70
    atBottom: false,
  });
});

test('pickAnchor: the row fully above the edge is skipped, the first row below it wins', () => {
  const rows = [
    { attr: 'data-mobile-turn-key', key: 'turn-a', top: -400, bottom: -1, blocks: [] },
    { attr: 'data-mobile-message-key', key: 'msg-b', top: 10, bottom: 200, blocks: [] },
  ];
  const anchor = pickAnchor({ contentTop: 0, rows, metrics: { scrollTop: 0, scrollHeight: 800, clientHeight: 400 } });
  assert.equal(anchor.rowKey, 'msg-b');
  assert.equal(anchor.rowAttr, 'data-mobile-message-key');
  // No block straddles the edge (the row starts below it): -1, and the row itself is the block.
  assert.equal(anchor.blockIndex, -1);
  assert.equal(anchor.blockFraction, 0);
});

test('pickAnchor: no block at the edge is -1 and the fraction is 0..1 of the row', () => {
  const rows = [
    {
      attr: 'data-mobile-turn-key',
      key: 'turn-x',
      top: -40,
      bottom: 360,
      // Every block sits strictly below the content edge, so none straddles it.
      blocks: [{ top: 12, bottom: 120 }, { top: 130, bottom: 360 }],
    },
  ];
  const anchor = pickAnchor({ contentTop: 0, rows, metrics: { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 } });
  assert.equal(anchor.blockIndex, -1);
  assert.equal(anchor.blockFraction, 40 / 400); // (0 - -40) / 400
});

test('pickAnchor: atBottom is the 72 px rule, evaluated at capture time', () => {
  const rows = [{ attr: 'data-mobile-turn-key', key: 'turn-z', top: 0, bottom: 400, blocks: [] }];
  const atBottom = pickAnchor({ contentTop: 0, rows, metrics: { scrollTop: 1000, scrollHeight: 1470, clientHeight: 400 } });
  assert.equal(atBottom.atBottom, true); // gap = 70 < 72
  const away = pickAnchor({ contentTop: 0, rows, metrics: { scrollTop: 1000, scrollHeight: 1472, clientHeight: 400 } });
  assert.equal(away.atBottom, false); // gap = 72 exactly -> not < 72
  const away2 = pickAnchor({ contentTop: 0, rows, metrics: { scrollTop: 1000, scrollHeight: 1471, clientHeight: 400 } });
  assert.equal(away2.atBottom, true); // gap = 71
});

test('pickAnchor: an empty or key-less transcript yields null', () => {
  assert.equal(pickAnchor({ contentTop: 0, rows: [], metrics: { scrollTop: 0, scrollHeight: 0, clientHeight: 0 } }), null);
  assert.equal(pickAnchor({ contentTop: 0, rows: [{ attr: 'data-mobile-turn-key', key: '', top: 0, bottom: 10, blocks: [] }], metrics: { scrollTop: 0, scrollHeight: 10, clientHeight: 10 } }), null);
  assert.equal(pickAnchor(), null);
});

test('pickAnchor: at the live bottom with no row at the edge the anchor is "stay at the bottom"', () => {
  // A phone transcript carries trailing padding below its last row, so at the very bottom every row can
  // sit wholly above the content edge. Dropping the anchor there is the bug: the next resize then
  // has nothing to restore and the reader lands turns away. The metrics alone carry the position.
  const rows = [{ attr: 'data-mobile-turn-key', key: 'turn-last', top: -300, bottom: -40, blocks: [] }];
  const metrics = { scrollTop: 4744, scrollHeight: 4788, clientHeight: 44 }; // gap 0
  const anchor = pickAnchor({ contentTop: 0, rows, metrics });
  assert.deepEqual(anchor, { rowAttr: '', rowKey: '', blockIndex: -1, blockFraction: 0, atBottom: true });
  // ...and that row-less anchor is enough to re-seat the reader at the bottom once the box grows:
  // scrollTop += (scrollHeight - scrollTop) is "scrollTop = scrollHeight", which the browser clamps.
  assert.equal(
    restoreDelta({ anchor, contentTop: 0, row: null, metrics: { scrollTop: 4744, scrollHeight: 7022, clientHeight: 619 } }),
    7022 - 4744,
  );
  // Trailing space above the end zone (gap >= 72 here) is not the bottom, and still has no anchor.
  assert.equal(pickAnchor({ contentTop: 0, rows, metrics: { scrollTop: 4600, scrollHeight: 4788, clientHeight: 44 } }), null);
  // A scroller that cannot scroll keeps no position at all, even at its own end.
  assert.equal(pickAnchor({ contentTop: 0, rows, metrics: { scrollTop: 0, scrollHeight: 10, clientHeight: 10 } }), null);
});

test('restoreDelta: a present row returns the delta that re-seats the block at the content top', () => {
  const anchor = { rowAttr: 'data-mobile-turn-key', rowKey: 'turn-7', blockIndex: 0, blockFraction: 0.25, atBottom: false };
  const row = { top: 100, bottom: 400, blocks: [{ top: 100, bottom: 300 }, { top: 300, bottom: 400 }] };
  const delta = restoreDelta({ anchor, contentTop: 50, row, metrics: { scrollTop: 0, scrollHeight: 2000, clientHeight: 400 } });
  assert.equal(delta, 100); // block 0 = {100,300}; target = 100 + 0.25*200 = 150; 150 - 50 = 100
});

test('restoreDelta: blockIndex -1 falls back to the row itself', () => {
  const anchor = { rowAttr: 'data-mobile-turn-key', rowKey: 'r', blockIndex: -1, blockFraction: 0.5, atBottom: false };
  const row = { top: 100, bottom: 300, blocks: [] };
  const delta = restoreDelta({ anchor, contentTop: 0, row, metrics: { scrollTop: 0, scrollHeight: 2000, clientHeight: 400 } });
  assert.equal(delta, 200); // 100 + 0.5*200 = 200
});

test('restoreDelta: a missing row is null (nothing to do), but a reader at the bottom still sticks', () => {
  const anchor = { rowAttr: 'data-mobile-turn-key', rowKey: 'gone', blockIndex: 0, blockFraction: 0.5, atBottom: false };
  assert.equal(restoreDelta({ anchor, contentTop: 0, row: null, metrics: { scrollTop: 10, scrollHeight: 2000, clientHeight: 400 } }), null);
  const bottomAnchor = { ...anchor, atBottom: true };
  assert.equal(
    restoreDelta({ anchor: bottomAnchor, contentTop: 0, row: null, metrics: { scrollTop: 10, scrollHeight: 2000, clientHeight: 400 } }),
    1990, // scrollTop += 1990 -> scrollTop = scrollHeight (the browser clamps)
  );
});

test('restoreDelta: no anchor is null; the fraction clamps to [0,1]', () => {
  assert.equal(restoreDelta({ anchor: null, contentTop: 0, row: { top: 0, bottom: 10, blocks: [] }, metrics: {} }), null);
  const clamped = restoreDelta({
    anchor: { rowAttr: 'a', rowKey: 'k', blockIndex: -1, blockFraction: 4, atBottom: false },
    contentTop: 0,
    row: { top: 100, bottom: 200, blocks: [] },
    metrics: { scrollTop: 0, scrollHeight: 900, clientHeight: 400 },
  });
  assert.equal(clamped, 200); // clamps to fraction 1 -> target = row bottom
});

// -----------------------------------------------------------------------------------------------
// The DOM shell, through a stub scroller. Layout model: row `i` occupies `height` px starting at the
// sum of the rows above it in content coordinates, and its viewport rect is that offset plus the
// scroller's own top minus `scrollTop`. A row marked `hidden` reports the zero rect — exactly what a
// display:none `.prompt-turn.session-update-turn` reports from between its visible siblings. The
// stub also carries what the module needs — a listener registry, a frame queue and a ResizeObserver whose
// callback the test can fire — so a finger, a drag and a toolbar collapse can be driven in order. Its
// own `state.rectsRead` counts every row rect the module asked for, so the capture-cost assertion
// cannot be satisfied by the counter the module keeps for itself.
// -----------------------------------------------------------------------------------------------

const HIDDEN = Object.freeze({ height: 0, hidden: true }); // display:none -> {0,0,0,0}
const UNIFORM_ROW_HEIGHT = 100;

function makeScroller(opts) {
  const o = opts || {};
  const state = {
    rowCount: 0,
    scrollTop: o.scrollTop || 0,
    clientHeight: o.clientHeight === undefined ? 600 : o.clientHeight,
    scrollerTop: o.scrollerTop || 0,
    contentHeight: 0,
    session: o.session || 'sess-a',
    mode: o.mode || 'conversation',
    blockQueries: 0, // rows whose block list was walked (the per-row cost of a capture)
    rectsRead: 0,    // ROW rects read — the stub's own count, independent of the module's __stats
  };
  const nodes = [];
  const listeners = new Map();
  const frames = [];
  const observers = [];
  let layout = [];
  let tops = [0];
  class StubResizeObserver {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe() {}
    disconnect() {}
  }
  function makeRow(i) {
    return {
      getAttribute: (name) => (name === CONSTANTS.ROW_ATTRS[0] ? layout[i].key : null),
      getBoundingClientRect: () => {
        state.rectsRead += 1;
        // Not laid out: the platform's zero rect, which sits "above" every positive content top.
        if (layout[i].hidden) return { top: 0, bottom: 0, height: 0, left: 0, right: 0, width: 0 };
        const top = state.scrollerTop + tops[i] - state.scrollTop;
        return {
          top, bottom: top + layout[i].height, height: layout[i].height, left: 0, right: 390, width: 390,
        };
      },
      querySelectorAll: (selector) => {
        if (selector !== CONSTANTS.BLOCK_SELECTOR) return [];
        state.blockQueries += 1;
        return [{ getBoundingClientRect: () => ({ top: -20, bottom: 60, height: 80 }) }];
      },
    };
  }
  const scroller = {
    clientWidth: 390,
    get clientHeight() { return state.clientHeight; },
    get scrollHeight() { return state.contentHeight; },
    get scrollTop() { return state.scrollTop; },
    set scrollTop(value) { state.scrollTop = value; },
    get dataset() { return { timelineMode: state.mode }; },
    getBoundingClientRect() {
      return {
        top: state.scrollerTop,
        bottom: state.scrollerTop + state.clientHeight,
        height: state.clientHeight,
        left: 0,
        right: 390,
        width: 390,
      };
    },
    querySelectorAll(selector) { return selector === CONSTANTS.ROW_SELECTOR ? nodes : []; },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
  };
  /** Install a transcript: `[{height, hidden?, key?}]`. A missing key defaults to `turn-<index>`. */
  function setLayout(entries) {
    layout = entries.map((entry, i) => ({
      height: Math.max(0, Number(entry.height) || 0),
      key: entry.key === undefined ? `turn-${i}` : entry.key,
      hidden: !!entry.hidden,
    }));
    tops = [0];
    for (let i = 0; i < layout.length; i += 1) tops.push(tops[i] + layout[i].height);
    state.contentHeight = tops[layout.length];
    state.rowCount = layout.length;
    nodes.length = 0;
    for (let i = 0; i < layout.length; i += 1) nodes.push(makeRow(i));
  }
  /** A uniform transcript: `count` rows of `rowHeight`. 0 models a repaint in flight. */
  function setRowCount(count) {
    const height = o.rowHeight === undefined ? UNIFORM_ROW_HEIGHT : o.rowHeight;
    setLayout(Array.from({ length: count }, () => ({ height })));
  }
  setLayout(o.layout || Array.from({ length: o.rowCount === undefined ? 40 : o.rowCount }, () => ({
    height: o.rowHeight === undefined ? UNIFORM_ROW_HEIGHT : o.rowHeight,
  })));
  const win = {
    getComputedStyle: () => ({ borderTopWidth: '0px', paddingTop: '0px' }),
    __ctmMobileActiveSessionId: () => state.session,
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (fn) => frames.push(fn),
  };
  return {
    state,
    scroller,
    win,
    setLayout,
    setRowCount,
    /** A rect straight from the stub — the walk's own reference, not the module's count. */
    rectOf: (i) => nodes[i].getBoundingClientRect(),
    emit(type) { const fn = listeners.get(type); if (fn) fn(); },
    flushFrames() { while (frames.length) frames.shift()(); },
    /** The ResizeObserver callback, as the browser would fire it after a box change. */
    resize() { observers[observers.length - 1].callback(); },
    scrollTo(fraction) { state.scrollTop = Math.round(fraction * (scroller.scrollHeight - scroller.clientHeight)); },
  };
}

/**
 * The row the walk picks, walked here from the stub's own rects — the reference the module's bisection
 * has to reproduce, written the way the rule is written (first row with an identity that is laid out and
 * reaches past the content edge).
 */
function walkRowKey(rows, contentTop) {
  for (const row of rows) {
    const key = row.getAttribute(CONSTANTS.ROW_ATTRS[0]);
    if (!key) continue;
    const rect = row.getBoundingClientRect();
    if (rect.height <= 0 || !(rect.bottom > contentTop)) continue;
    return key;
  }
  return null;
}

/** The module's row, with the row-less anchor (rowKey '') read as "no row". */
function anchorKey(controller) {
  const held = controller.anchor();
  return held && held.rowKey ? held.rowKey : null;
}

/** Deterministic PRNG (mulberry32) so a failing random layout is reproducible. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('capture: a deep read measures blocks for exactly one row, however long the transcript is', () => {
  const s = makeScroller({ rowCount: 480, scrollTop: 0 });
  const c = attach(s.scroller, { win: s.win });
  // The primed capture sits at the top: one row crosses the edge, so exactly one row's blocks are read.
  assert.equal(c.__stats.captures, 1);
  assert.equal(c.__stats.blockRowsMeasured, 1);
  assert.equal(s.state.blockQueries, 1);

  s.scrollTo(0.8); // 379 rows above the content edge
  const measuredBefore = c.__stats.blockRowsMeasured;
  const queriesBefore = s.state.blockQueries;
  c.capture();
  assert.equal(c.__stats.captures, 2);
  assert.equal(c.__stats.blockRowsMeasured - measuredBefore, 1); // at most one row per capture
  assert.equal(s.state.blockQueries - queriesBefore, 1);
  // ...and the anchor really is the row at the edge, not the top of the transcript.
  assert.equal(s.scroller.scrollTop, 37920);
  assert.equal(c.anchor().rowKey, 'turn-379');
  assert.equal(c.anchor().blockIndex, 0); // the row's single block straddles the edge
});

test('capture: a deep read reads a logarithmic number of ROW rects, counted by the stub', () => {
  const s = makeScroller({ rowCount: 480, scrollTop: 0 });
  const c = attach(s.scroller, { win: s.win });
  s.scrollTo(0.85); // 402 rows above the content edge
  // The stub counts the rects the module asks it for, so this assertion cannot be satisfied by a
  // counter the module keeps for itself: the earlier linear walk reads 403 of them here.
  const before = s.state.rectsRead;
  c.capture();
  const read = s.state.rectsRead - before;
  assert.ok(read <= 12, `one capture read ${read} row rects (log2(480) is about 9)`);

  // ...and the chosen row is the row the plain linear walk picks, walked here from the stub's rects.
  const expected = walkRowKey(s.scroller.querySelectorAll(CONSTANTS.ROW_SELECTOR), 0);
  assert.equal(expected, 'turn-402');
  assert.equal(anchorKey(c), expected);
});

test('a row that is not laid out between visible rows keeps the anchor on the walk’s row', () => {
  // The reviewer's counterexamples: a display:none row reports {0,0,0,0} — i.e. "above" any positive
  // content top — from between two visible siblings whose bottoms are below it, so the predicate the
  // bisection reads is [T,F,T] and not monotone. The content edge sits at the top of the first visible
  // row, and the walk's row is that first row in every case.
  const scenarios = [
    ['[T,F,T]', [{ height: 200 }, HIDDEN, { height: 300 }]],
    ['[T,F,F,T]', [{ height: 200 }, HIDDEN, HIDDEN, { height: 300 }]],
    ['[T,F,T,T]', [{ height: 200 }, HIDDEN, { height: 300 }, { height: 300 }]],
  ];
  for (const [name, layout] of scenarios) {
    const s = makeScroller({ layout, scrollTop: 0, scrollerTop: 50 });
    const c = attach(s.scroller, { win: s.win });
    const rows = s.scroller.querySelectorAll(CONSTANTS.ROW_SELECTOR);
    const expected = walkRowKey(rows, 50);
    assert.equal(expected, 'turn-0', `${name}: the walk picks the first visible row`);
    c.capture();
    assert.equal(anchorKey(c), expected, `${name}: the module picks the walk's row`);
  }
});

test('a row with no identity attribute is stepped over by both the bisection and the walk', () => {
  const layout = [{ height: 200 }, HIDDEN, { height: 100, key: null }, { height: 300 }];
  const s = makeScroller({ layout, scrollTop: 0, scrollerTop: 50 });
  const c = attach(s.scroller, { win: s.win });
  const expected = walkRowKey(s.scroller.querySelectorAll(CONSTANTS.ROW_SELECTOR), 50);
  assert.equal(expected, 'turn-0');
  c.capture();
  assert.equal(anchorKey(c), expected);
});

test('200 random layouts agree with the linear walk on every list', () => {
  const rand = mulberry32(0x5EED1234);
  for (let trial = 0; trial < 200; trial += 1) {
    const count = 1 + Math.floor(rand() * 60);
    const layout = [];
    for (let i = 0; i < count; i += 1) {
      const roll = rand();
      if (roll < 0.2) layout.push({ height: 0, hidden: true });                            // display:none
      else if (roll < 0.3) layout.push({ height: 0 });                                     // empty, laid out
      else if (roll < 0.4) layout.push({ height: 1 + Math.floor(rand() * 400), key: null }); // no identity
      else layout.push({ height: 1 + Math.floor(rand() * 400) });
    }
    const total = layout.reduce((sum, row) => sum + row.height, 0);
    const scrollTop = Math.floor(rand() * total); // the content edge lands somewhere inside the content
    const scrollerTop = Math.floor(rand() * 80);
    // clientHeight 0 keeps the end zone out of the comparison: the edge never sits in the last 72 px.
    const s = makeScroller({ layout, scrollTop, scrollerTop, clientHeight: 0 });
    const c = attach(s.scroller, { win: s.win });
    const expected = walkRowKey(s.scroller.querySelectorAll(CONSTANTS.ROW_SELECTOR), scrollerTop);
    c.capture();
    assert.equal(anchorKey(c), expected, `trial ${trial}: ${JSON.stringify(layout)}, scrollTop ${scrollTop}`);
  }
});

test('capture: a transient read that finds no row keeps the anchor; only an explicit clear drops it', () => {
  const s = makeScroller({ rowCount: 40, scrollTop: 3000 });
  const c = attach(s.scroller, { win: s.win });
  const held = c.anchor();
  assert.ok(held, 'the primed capture holds an anchor');
  assert.equal(held.rowKey, 'turn-30');

  // A repaint in flight: the scroller reports no measurable rows at all. That is not a reading
  // position, so the anchor the reader had must survive it.
  s.setRowCount(0);
  c.capture();
  assert.deepEqual(c.anchor(), held);
  assert.equal(c.__stats.blockRowsMeasured, 1, 'no row was measured, so the counter did not move');

  // A session change is the one thing that resets the anchor, empty read or not.
  s.state.session = 'sess-b';
  c.capture();
  assert.equal(c.anchor(), null);
});

test('a resize under the finger adopts the finger’s position instead of restoring the old row', () => {
  const s = makeScroller({ rowCount: 200, scrollTop: 0 });
  const c = attach(s.scroller, { win: s.win });
  assert.equal(c.anchor().rowKey, 'turn-0');

  // The finger goes down and drags four screens down. The module ignores the scrolls it produces, so the
  // anchor still names the row the finger started on.
  s.emit('touchstart');
  s.scroller.scrollTop = 4000;
  s.emit('scroll');
  s.flushFrames();
  assert.equal(c.anchor().rowKey, 'turn-0', 'no capture ran while the finger was down');

  // The toolbar collapses under the finger: the box changes and the observer fires mid-gesture.
  s.state.clientHeight = 700;
  s.resize();
  assert.equal(c.__stats.deferred, 1, 'the restore waited for the finger');

  s.emit('touchend');
  s.flushFrames(); // touchend, then one frame
  assert.equal(c.__stats.restores, 0, 'nothing was written back');
  assert.equal(s.scroller.scrollTop, 4000, 'scrollTop was left exactly where the finger put it');
  assert.equal(c.anchor().rowKey, 'turn-40', 'the anchor adopted the screen the reader is on');
});

test('a resize that lands after the finger lifts adopts the finger’s position too', () => {
  const s = makeScroller({ rowCount: 200, scrollTop: 0 });
  const c = attach(s.scroller, { win: s.win });
  assert.equal(anchorKey(c), 'turn-0');

  // The finger drags four screens down and lifts. The scroll path remembers the drag; the capture
  // `touchend` scheduled has not run yet.
  s.emit('touchstart');
  s.scroller.scrollTop = 4000;
  s.emit('scroll');
  s.emit('touchend');
  assert.equal(c.__stats.captures, 1, 'the drag has not been captured yet');

  // The toolbar collapse lands in exactly that gap: the observer fires before the next frame.
  s.state.clientHeight = 700;
  s.resize();
  assert.equal(c.__stats.restores, 0, 'the resize did not write the pre-drag anchor back');
  assert.equal(s.scroller.scrollTop, 4000, 'scrollTop was left where the finger put it');
  assert.equal(anchorKey(c), 'turn-40', 'the resize adopted the finger’s position');

  s.flushFrames(); // the capture `touchend` scheduled; capturing again is idempotent
  assert.equal(s.scroller.scrollTop, 4000, 'still nothing written back');
  assert.equal(anchorKey(c), 'turn-40');
});

test('selectors: BLOCK_SELECTOR equals the render spec’s block literal', () => {
  const spec = fs.readFileSync(
    path.join(__dirname, 'rendering', 'scenarios', 'mobile-landscape.spec.js'), 'utf8',
  );
  const declaration = spec.match(/const BLOCK_SELECTOR = ([^;]+);/);
  assert.ok(declaration, 'the render spec declares its own BLOCK_SELECTOR');
  // The spec may spell it as one literal or as `+`-joined literals; collapse the joins either way.
  const literal = declaration[1].replace(/'[\s]*\+[\s]*'/g, '').match(/'([^']*)'/);
  assert.ok(literal, 'the spec spells the block selector as a string literal');
  assert.equal(CONSTANTS.BLOCK_SELECTOR, literal[1]);
});
