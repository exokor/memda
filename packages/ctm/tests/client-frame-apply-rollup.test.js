'use strict';

// The frame-apply rollup is browser-leg instrumentation ONLY -- it changes no delivery
// behaviour. One `frame-apply-rollup` client-diag beacon per window, and none when the
// window is idle. The rollup helpers live in public/js/state-sync-client/parts/01-verify-frame.js
// (02-note-episode, which owns applyFrame, was at its function-size ceiling) and 02 calls
// `P.verifyFrame._noteFrameApplyRollup` from its `_writeAndComplete` success edge; the page
// installs the singleton on window.__ctmFrameApplyRollup.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const StateSyncClient = require('../public/js/state-sync-client');

const {
  createFrameApplyRollup,
  frameApplyRollupEnabled,
  frameApplySessionVisible,
  FRAME_APPLY_ROLLUP_WINDOW_MS,
} = globalThis.__StateSyncClientCore.parts.verifyFrame;

function makeWindow(overrides = {}) {
  const sent = [];
  const win = {
    sent,
    send: (msg) => { sent.push(msg); return true; },
    _ctmState: { activeTab: 's1' },
    isSessionVisibleInSplit: () => false,
    __ctmClientMemoryProbe: () => ({ liveTerminals: 7 }),
    ...overrides,
  };
  return win;
}

function makeTerm() {
  return { cols: 10, rows: 5, write: (data, done) => { done(); } };
}

test('3 visible + 5 hidden applies and 2 long tasks in one window send exactly one beacon; idle sends none', () => {
  const win = makeWindow();
  let tick = null;
  const observers = [];
  class FakePerformanceObserver {
    constructor(cb) { this.cb = cb; this.observed = null; this.disconnected = false; observers.push(this); }
    observe(opts) { this.observed = opts; }
    disconnect() { this.disconnected = true; }
  }

  const rollup = createFrameApplyRollup({
    window: win,
    windowMs: FRAME_APPLY_ROLLUP_WINDOW_MS,
    setIntervalFn: (fn) => { tick = fn; return { unref() {} }; },
    clearIntervalFn: () => {},
    PerformanceObserver: FakePerformanceObserver,
  });
  rollup.start();
  assert.equal(typeof tick, 'function', 'the rollup starts its own window timer');
  assert.equal(observers.length, 1, 'one long-task observer is created where supported');
  assert.deepEqual(observers[0].observed, { type: 'longtask', buffered: false });

  rollup.noteApplied('s1', 10, true);
  rollup.noteApplied('s1', 12.6, true);
  rollup.noteApplied('s1', 7.4, true);
  rollup.noteApplied('h1', 4, false);
  rollup.noteApplied('h1', 4, false);
  rollup.noteApplied('h2', 5, false);
  rollup.noteApplied('h2', 5, false);
  rollup.noteApplied('h3', 2, false);
  observers[0].cb({ getEntries: () => [{ duration: 120 }, { duration: 80.4 }] });

  tick();
  assert.equal(win.sent.length, 1, 'exactly one beacon per window');
  const beacon = win.sent[0];
  assert.equal(beacon.type, 'client-diag');
  assert.equal(beacon.event, 'frame-apply-rollup');
  assert.equal(beacon.id, 's1');
  assert.deepEqual(beacon.details, {
    visibleFrames: 3,
    visibleApplyMs: 30,
    hiddenFrames: 5,
    hiddenApplyMs: 20,
    hiddenSessions: 3,
    longTasks: 2,
    longTaskMs: 200,
    liveTerminals: 7,
    windowMs: 60000,
  });

  tick();
  assert.equal(win.sent.length, 1, 'an idle window stays silent');
  rollup.stop();
});

test('a throwing beacon never breaks applyFrame', () => {
  const previous = global.window;
  global.window = makeWindow({ __ctmFrameApplyRollup: { noteApplied() { throw new Error('beacon boom'); } } });
  try {
    const writes = [];
    const acks = [];
    const term = { cols: 10, rows: 5, write: (data, done) => { writes.push(data); done(); } };
    const action = StateSyncClient.applyFrame(
      { _id: 's1' }, term, { seq: 1, baseSeq: 0, ansiPatch: 'PATCH', rows: 5, cols: 10 },
      { sendAck: (n) => acks.push(n) });
    assert.equal(action, 'apply');
    assert.deepEqual(writes, ['PATCH']);
    assert.deepEqual(acks, [1]);
  } finally {
    if (previous === undefined) delete global.window; else global.window = previous;
  }
});

test('a throwing window.send never escapes the rollup flush', () => {
  const win = makeWindow({ send: () => { throw new Error('send boom'); } });
  const rollup = createFrameApplyRollup({
    window: win,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
  });
  rollup.start();
  rollup.noteApplied('s1', 5, true);
  assert.doesNotThrow(() => rollup.flush());
  assert.equal(rollup.counters().visibleFrames, 0, 'counters reset even when the send throws');
  rollup.stop();
});

test('frameApplySessionVisible is the active-tab / split-pane predicate, gated by document visibility', () => {
  const win = { _ctmState: { activeTab: 'a' }, isSessionVisibleInSplit: (id) => id === 'b' };
  assert.equal(frameApplySessionVisible('a', win), true, 'the active tab is visible');
  assert.equal(frameApplySessionVisible('b', win), true, 'a split pane is visible');
  assert.equal(frameApplySessionVisible('c', win), false, 'neither active nor in the split');
  assert.equal(frameApplySessionVisible('', win), false, 'no session id is not visible');
  assert.equal(
    frameApplySessionVisible('a', { ...win, document: { visibilityState: 'hidden' } }),
    false,
    'a hidden document can never be visible');
});

test('the beacon is off ONLY for an explicit CTM_CLIENT_FRAME_ROLLUP === "0"', () => {
  assert.equal(frameApplyRollupEnabled(null), false);
  assert.equal(frameApplyRollupEnabled({}), true);
  assert.equal(frameApplyRollupEnabled({ __CTM_FLAGS: {} }), true);
  assert.equal(frameApplyRollupEnabled({ __CTM_FLAGS: { CTM_CLIENT_FRAME_ROLLUP: undefined } }), true);
  assert.equal(frameApplyRollupEnabled({ __CTM_FLAGS: { CTM_CLIENT_FRAME_ROLLUP: '1' } }), true);
  assert.equal(frameApplyRollupEnabled({ __CTM_FLAGS: { CTM_CLIENT_FRAME_ROLLUP: '0' } }), false);
});

test('with the flag off, applyFrame installs no rollup and sends nothing', () => {
  const previous = global.window;
  const win = makeWindow({ __CTM_FLAGS: { CTM_CLIENT_FRAME_ROLLUP: '0' } });
  global.window = win;
  try {
    const action = StateSyncClient.applyFrame(
      { _id: 's1' }, makeTerm(), { seq: 1, baseSeq: 0, ansiPatch: 'PATCH', rows: 5, cols: 10 }, {});
    assert.equal(action, 'apply');
    assert.equal(win.__ctmFrameApplyRollup, undefined, 'no rollup object is created while disabled');
    assert.equal(win.sent.length, 0, 'no beacon goes out while disabled');
  } finally {
    if (previous === undefined) delete global.window; else global.window = previous;
  }
});

test('applyFrame installs the rollup and classifies each applied frame visible vs hidden', () => {
  const previous = global.window;
  const win = makeWindow({ isSessionVisibleInSplit: (id) => id === 'split1' });
  global.window = win;
  let rollup = null;
  try {
    const apply = (session) => StateSyncClient.applyFrame(
      session, makeTerm(), { seq: 1, baseSeq: 0, ansiPatch: 'X', rows: 5, cols: 10 }, {});
    apply({ _id: 's1' });      // active tab -> visible
    apply({ _id: 'split1' });  // split pane -> visible
    apply({ _id: 'h1' });      // neither -> hidden

    rollup = win.__ctmFrameApplyRollup;
    assert.ok(rollup, 'the page installs window.__ctmFrameApplyRollup from the apply path');
    const counters = rollup.counters();
    assert.equal(counters.visibleFrames, 2);
    assert.equal(counters.hiddenFrames, 1);
    assert.equal(counters.hiddenSessions, 1);
    assert.equal(counters.longTasks, 0);
    assert.ok(counters.visibleApplyMs >= 0 && counters.hiddenApplyMs >= 0);

    rollup.flush();
    assert.equal(win.sent.length, 1);
    assert.equal(win.sent[0].event, 'frame-apply-rollup');
    assert.equal(win.sent[0].details.visibleFrames, 2);
    assert.equal(win.sent[0].details.hiddenFrames, 1);
    assert.equal(win.sent[0].details.hiddenSessions, 1);
    assert.equal(win.sent[0].details.liveTerminals, 7);
  } finally {
    if (rollup) rollup.stop();
    if (previous === undefined) delete global.window; else global.window = previous;
  }
});
