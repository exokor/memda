// @ts-check
'use strict';

// The phone's "tap the By-prompt turn to fold/unfold its responses" gesture guard
// (public/m/prompt-turn-tap.js). The pure decision rule is driven here with plain numbers;
// the DOM half is exercised for the two acceptance branches: a click after travel is
// refused, a click after a still press is delivered.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const REPO = path.resolve(__dirname, '..');
// A literal specifier: a computed `path.join(...)` require is a dynamic-require-lint site, and the
// baseline for it only shrinks (round-4 fix — the file it loads is the sibling public/m module).
const tap = require('../public/m/prompt-turn-tap.js');

const { CONSTANTS, isTapGesture, bindTurnTap } = tap;

test('CONSTANTS: the three thresholds the rule names are frozen (10 px / 1 px / 500 ms)', () => {
  assert.equal(CONSTANTS.MOVE_TOLERANCE_PX, 10);
  assert.equal(CONSTANTS.SCROLL_TOLERANCE_PX, 1);
  assert.equal(CONSTANTS.LONG_PRESS_MS, 500);
  assert.ok(Object.isFrozen(CONSTANTS));
});

test('isTapGesture: a still press is a tap — the whole card body is a toggle target', () => {
  assert.equal(isTapGesture({ downX: 100, downY: 200, upX: 100, upY: 200, scrollTopDown: 0, scrollTopUp: 0 }), true);
  // Sub-threshold travel (a finger wobble) is still a tap.
  assert.equal(isTapGesture({ downX: 100, downY: 200, upX: 108, upY: 204, scrollTopDown: 0, scrollTopUp: 0 }), true);
});

test('isTapGesture: travel beyond the 10 px tolerance is a drag, never a tap', () => {
  // Exactly on the tolerance is a tap; one pixel past it is not.
  assert.equal(isTapGesture({ downX: 0, downY: 0, upX: 10, upY: 0, scrollTopDown: 0, scrollTopUp: 0 }), true);
  assert.equal(isTapGesture({ downX: 0, downY: 0, upX: 0, upY: 11, scrollTopDown: 0, scrollTopUp: 0 }), false);
  // Diagonal travel is measured as distance, not per-axis: 8/8 = 11.31 px > 10.
  assert.equal(isTapGesture({ downX: 0, downY: 0, upX: 8, upY: 8, scrollTopDown: 0, scrollTopUp: 0 }), false);
  // A vertical flick (a scroll starting on the card) travels far.
  assert.equal(isTapGesture({ downX: 195, downY: 400, upX: 195, upY: 120, scrollTopDown: 300, scrollTopUp: 300 }), false);
});

test('isTapGesture: a press during which the transcript scrolled is not a tap', () => {
  // Small travel, but the scroller moved: the reader scrolled, they did not tap.
  assert.equal(isTapGesture({ downX: 100, downY: 200, upX: 102, upY: 201, scrollTopDown: 500, scrollTopUp: 560 }), false);
  assert.equal(isTapGesture({ downX: 100, downY: 200, upX: 102, upY: 201, scrollTopDown: 500, scrollTopUp: 499 }), true);
  // Absent scroll readings are not evidence of a scroll — fail open.
  assert.equal(isTapGesture({ downX: 1, downY: 1, upX: 1, upY: 1 }), true);
});

test('isTapGesture: a press held 500 ms or longer is a long press, never a tap', () => {
  const still = { downX: 100, downY: 200, upX: 100, upY: 200, scrollTopDown: 0, scrollTopUp: 0 };
  // 499 ms is still a tap; exactly 500 ms is not; 700 ms (a selection hold) is not.
  assert.equal(isTapGesture({ ...still, downAt: 1000, upAt: 1499 }), true);
  assert.equal(isTapGesture({ ...still, downAt: 1000, upAt: 1500 }), false);
  assert.equal(isTapGesture({ ...still, downAt: 1000, upAt: 1700 }), false);
  // Missing / non-finite timestamps are not evidence of a long press — fail open.
  assert.equal(isTapGesture(still), true);
  assert.equal(isTapGesture({ ...still, downAt: NaN, upAt: 5000 }), true);
  assert.equal(isTapGesture({ ...still, downAt: 1000, upAt: undefined }), true);
});

test('isTapGesture: no observed press is never suppressed (keyboard / programmatic activation)', () => {
  assert.equal(isTapGesture(null), true);
  assert.equal(isTapGesture(undefined), true);
  assert.equal(isTapGesture({}), true);
  // A recorded press with unusable coordinates is not evidence of a drag either.
  assert.equal(isTapGesture({ downX: NaN, downY: 1, upX: 1, upY: 1 }), true);
});

test('isTapGesture is pure — it does not mutate the gesture it is given', () => {
  const gesture = { downX: 1, downY: 2, upX: 3, upY: 4, scrollTopDown: 5, scrollTopUp: 6, downAt: 7, upAt: 8 };
  const snapshot = JSON.stringify(gesture);
  isTapGesture(gesture);
  assert.equal(JSON.stringify(gesture), snapshot);
});

// ── the DOM half: one acceptance per branch, with a minimal fake element ──────────────────────────

function fakeHeader() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      listeners.set(type, (listeners.get(type) || []).filter((entry) => entry !== fn));
    },
    dispatch(type, event) {
      for (const fn of [...(listeners.get(type) || [])]) fn(event);
    },
    listenerCount(type) { return (listeners.get(type) || []).length; },
  };
}

test('bindTurnTap: a still press reaches onTap; a travelled press and a scrolled press do not', () => {
  const header = fakeHeader();
  const scroller = { scrollTop: 300 };
  const taps = [];
  const unbind = bindTurnTap(header, { scroller, onTap: (ev) => taps.push(ev) });
  assert.equal(typeof unbind, 'function');

  // A still press.
  header.dispatch('pointerdown', { button: 0, clientX: 100, clientY: 200 });
  header.dispatch('click', { clientX: 100, clientY: 200 });
  assert.equal(taps.length, 1, 'a still press is a tap');

  // A travelled press (drag-select).
  header.dispatch('touchstart', { touches: [{ clientX: 100, clientY: 200 }] });
  header.dispatch('click', { clientX: 130, clientY: 200 });
  assert.equal(taps.length, 1, 'a drag is not a tap');

  // A press during which the transcript scrolled.
  header.dispatch('pointerdown', { button: 0, clientX: 100, clientY: 200 });
  scroller.scrollTop = 360;
  header.dispatch('click', { clientX: 101, clientY: 201 });
  assert.equal(taps.length, 1, 'a scroll that started on the card is not a tap');

  // A non-primary mouse button never records a press.
  header.dispatch('pointerdown', { button: 2, clientX: 10, clientY: 10 });
  header.dispatch('click', { clientX: 999, clientY: 999 });
  assert.equal(taps.length, 2, 'a right-click is not a drag, so the click is not suppressed by it');

  unbind();
  assert.equal(header.listenerCount('click'), 0, 'unbind removes the click listener');
  assert.equal(header.listenerCount('pointerdown'), 0);
  assert.equal(header.listenerCount('touchstart'), 0);
});

test('bindTurnTap: a motionless press held past LONG_PRESS_MS does not reach onTap', () => {
  const header = fakeHeader();
  const scroller = { scrollTop: 0 };
  const taps = [];
  bindTurnTap(header, { scroller, onTap: (ev) => taps.push(ev) });

  // Motionless, but held 700 ms: pointerdown at t=1000, click at t=1700 — selection intent.
  header.dispatch('pointerdown', { button: 0, clientX: 100, clientY: 200, timeStamp: 1000 });
  header.dispatch('click', { clientX: 100, clientY: 200, timeStamp: 1700 });
  assert.equal(taps.length, 0, 'a long press is selection intent, not a fold');

  // The same touch press held only 120 ms is still a tap.
  header.dispatch('touchstart', { touches: [{ clientX: 100, clientY: 200 }], timeStamp: 2000 });
  header.dispatch('click', { clientX: 100, clientY: 200, timeStamp: 2120 });
  assert.equal(taps.length, 1, 'a short press is a tap');
});

test('bindTurnTap: a missing header or onTap is a no-op, not a throw', () => {
  assert.equal(typeof bindTurnTap(null, { onTap() {} }), 'function');
  const header = fakeHeader();
  assert.equal(typeof bindTurnTap(header, {}), 'function');
  assert.equal(header.listenerCount('click'), 0);
});

test('registration: index.html, sw.js and the boot watch list all carry prompt-turn-tap.js', () => {
  const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');
  const html = read('public/m/index.html');
  const sw = read('public/m/sw.js');
  const init12 = read('server/init/12.js');

  assert.match(html, /<script src="\/m\/prompt-turn-tap\.js\?v=__CTM_MOBILE_ASSET__"><\/script>/);
  // Loaded BEFORE app.js, whose wireMobilePromptTurns binds every turn header through the global.
  assert.ok(html.indexOf('<script src="/m/prompt-turn-tap.js') < html.indexOf('<script src="/m/app.js'), 'loaded before app.js');
  assert.match(sw, /'\/m\/prompt-turn-tap\.js\?v=__CTM_MOBILE_ASSET__'/);
  assert.match(init12, /'packages\/ctm\/public\/m\/prompt-turn-tap\.js'/);
});
