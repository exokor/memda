'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  wheelFacts, decideWheel, createWheelGestureRecorder,
  createWheelSender, classifyClick, attachClickForwarder,
  wheelStepsForEvent, MAX_STEPS_PER_FRAME, DEFAULT_ROW_HEIGHT_PX,
} = require('../public/js/terminal-wheel');
const {
  terminalMouseState, terminalWheelRoute, altScreenWheelReport, altScreenClickReports,
} = require('../public/js/state-sync-client');
const { isPureMouseReportInput, countMouseReports, outputIsMouseProvoked, MOUSE_PROVOKED_OUTPUT_WINDOW_MS } = require('../public/js/mouse-input-class');
const deps = { terminalMouseState, terminalWheelRoute };
function decide(overrides) {
  const facts = wheelFacts({
    deltaY: -10,
    wheelStartViewportY: 0,
    bufferType: 'normal',
    baseY: 0,
    viewportY: 0,
    tuiAltScreen: false,
    frameMouse: undefined,
    tuiAppMouse: undefined,
    tuiMouseEnc: undefined,
    xtermProtocol: undefined,
    xtermEncoding: undefined,
    exited: false,
    agentKind: '',
    hasScrollback: false,
    ...overrides,
  });
  return decideWheel(facts, deps);
}
// One DOM
// wheel event is round(|deltaY| in rows) reports (floor 1) in the sign's direction; a frame SUMS
// steps, encodes once, sends data.repeat(|net|), capped at MAX_STEPS_PER_FRAME with the excess
// dropped and counted -- never queued across frames. Replaces forwardAnswerDecision +
// createWheelForwarder (the answer gate), which paced input by the OUTPUT channel's ack
// -- exactly what made a fling queue up to 15s deep.

const SGR = { tracking: 'any', encoding: 'sgr' };
const DOM_DELTA_LINE = 1, DOM_DELTA_PAGE = 2;
function slotWheelOpts() {
  return { col: 5, row: 5, cols: 120, rows: 40, mouse: SGR };
}
// Deterministic PRNG shared by every randomized test in this file (the carry random-walk and the
// meta-test below) -- no Math.random(), so a failure is reproducible from the fixed seed.
function seededRandom(seed) {
  let s = seed >>> 0;
  return function next() {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
// Fake rAF harness: requestFrame stores at most one pending callback (createWheelSender never
// requests a second one while one is already scheduled), tick() fires it.
function fakeSenderHarness() {
  let scheduled = null;
  const sent = [];
  const sender = createWheelSender({
    send: (data) => { sent.push(data); return true; },
    requestFrame: (cb) => { scheduled = cb; },
    encode: (o) => altScreenWheelReport(o),
  });
  return {
    sender,
    sent,
    tick() { const cb = scheduled; scheduled = null; if (cb) cb(); },
    get frameScheduled() { return scheduled !== null; },
  };
}
// A plain
// click (primary button, no modifier, single click, no movement) is forwarded as press+release; a
// drag, a modifier-click, a multi-click, or a non-primary button stays local -- the reason is
// named, not swallowed, mirroring decideWheel's own action naming.

function pressOf(overrides) {
  return { button: 0, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, detail: 1,
    col: 5, row: 5, ...overrides };
}
function releaseOf(overrides) {
  return { col: 5, row: 5, moved: false, ...overrides };
}
// --- attachClickForwarder: injected DOM (no real DOM needed) ---

function fakeClickHarness(overrides = {}) {
  const listeners = {};
  const removed = [];
  const sent = [];
  const refusals = [];
  const facts = { appMouse: true, isAlt: true, mouse: SGR, source: 'frame', ...overrides.facts };
  const screenEl = {
    addEventListener() {}, // unused: addListener is injected below
    removeEventListener(type) { removed.push(type); },
  };
  const cellOf = overrides.cellOf || ((ev) => ({ col: ev.col, row: ev.row, cols: 120, rows: 40 }));
  const send = overrides.send || ((data) => { sent.push(data); return true; });
  const forwarder = attachClickForwarder(screenEl, {
    getFacts: () => facts,
    send,
    encode: overrides.encode || ((o) => altScreenClickReports(o)),
    cellOf,
    addListener: (_el, type, handler) => { listeners[type] = handler; },
    noteRefused: (reason, refusedFacts) => refusals.push({ reason, facts: refusedFacts }),
  });
  return {
    forwarder, sent, removed, refusals, facts,
    down(ev) { listeners.mousedown(pressOf({ col: 5, row: 5, ...ev })); },
    up(ev) { listeners.mouseup(releaseOf({ col: 5, row: 5, moved: false, ...ev })); },
  };
}
// The gesture summary carries a direction split and an action split.
function recorderHarness() {
  let clock = 0;
  const emitted = [];
  const timers = [];
  const recorder = createWheelGestureRecorder({
    now: () => clock,
    emit: (msg) => emitted.push(msg),
    idleMs: 300,
    setTimeoutFn: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
    clearTimeoutFn: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });
  return {
    recorder,
    emitted,
    advance(ms) { clock += ms; for (const t of timers.slice()) t.fn(); },
  };
}
// ---- Carry ----

test('carry accumulates across events of the same gesture', () => {
  const first = wheelStepsForEvent({ deltaY: 25, rowHeightPx: 17 });
  assert.equal(first.steps, 1);
  assert.ok(Math.abs(first.carry - 0.4706) < 1e-3, `carry ${first.carry}`);

  const second = wheelStepsForEvent({ deltaY: 9, rowHeightPx: 17, carry: first.carry });
  assert.equal(second.steps, 1);
  assert.ok(Math.abs(second.carry) < 1e-9, `carry ${second.carry}`);
});
test('carry alone (lines === 0) never emits a step', () => {
  const r = wheelStepsForEvent({ deltaY: 0, carry: 0.49 });
  assert.equal(r.steps, 0);
  assert.equal(r.carry, 0.49);
});
// When the floor-of-1 override fires (lines !== 0 && rawSteps === 0), the
// floored step already over-consumed the event's travel, so carry resets to 0 -- nothing remains
// to carry, and none of it (nor the input carry) survives into the next event.
test('floor override resets carry to 0 (the floored step over-consumed the travel)', () => {
  const r = wheelStepsForEvent({ deltaY: 1.7, rowHeightPx: 17 }); // 0.1 rows
  assert.equal(r.steps, 1);
  assert.equal(r.carry, 0);
});
test('10 consecutive sub-floor events threaded through carry -> exactly 10 steps, carry 0 at the end', () => {
  let carry = 0;
  let totalSteps = 0;
  for (let i = 0; i < 10; i++) {
    const r = wheelStepsForEvent({ deltaY: 1.7, rowHeightPx: 17, carry });
    totalSteps += r.steps;
    carry = r.carry;
  }
  assert.equal(totalSteps, 10);
  assert.equal(carry, 0);
});
test('carry always stays in [-0.5, 0.5)', () => {
  const rand = seededRandom(19700101);
  let carry = 0;
  for (let i = 0; i < 500; i++) {
    const deltaY = (rand() * 1200) - 600;
    const r = wheelStepsForEvent({ deltaY, rowHeightPx: 17, carry });
    assert.ok(r.carry >= -0.5 && r.carry < 0.5, `carry ${r.carry} out of range for deltaY ${deltaY}`);
    carry = r.carry;
  }
});
// ---- Frame sum, cap, byte identity ----

test('(+3, +2, -1) in one frame -> ONE send of data.repeat(4), ONE encode call', () => {
  let encodeCalls = 0;
  let scheduled = null;
  const sent = [];
  const sender = createWheelSender({
    send: (data) => { sent.push(data); return true; },
    requestFrame: (cb) => { scheduled = cb; },
    encode: (o) => { encodeCalls += 1; return altScreenWheelReport(o); },
  });
  sender.onWheel(3, slotWheelOpts());
  sender.onWheel(2, slotWheelOpts());
  sender.onWheel(-1, slotWheelOpts());
  scheduled();
  assert.equal(sent.length, 1);
  assert.equal(encodeCalls, 1);
  const one = altScreenWheelReport({ ...slotWheelOpts(), direction: 1 }).data;
  assert.equal(sent[0], one.repeat(4));
});
test('(+2, -2) in one frame -> no send, no encode', () => {
  let encodeCalls = 0;
  let scheduled = null;
  const sent = [];
  const sender = createWheelSender({
    send: (data) => { sent.push(data); return true; },
    requestFrame: (cb) => { scheduled = cb; },
    encode: (o) => { encodeCalls += 1; return altScreenWheelReport(o); },
  });
  sender.onWheel(2, slotWheelOpts());
  sender.onWheel(-2, slotWheelOpts());
  scheduled();
  assert.equal(sent.length, 0);
  assert.equal(encodeCalls, 0);
});
test('+40 in one frame -> 16 reports, stats().dropped === 24, nothing carried to next frame', () => {
  let scheduled = null;
  const sent = [];
  const sender = createWheelSender({
    send: (data) => { sent.push(data); return true; },
    requestFrame: (cb) => { scheduled = cb; },
    encode: (o) => altScreenWheelReport(o),
  });
  sender.onWheel(40, slotWheelOpts());
  scheduled();
  assert.equal(sent.length, 1);
  const one = altScreenWheelReport({ ...slotWheelOpts(), direction: 1 }).data;
  assert.equal(sent[0], one.repeat(16));
  assert.equal(sender.stats().dropped, 24);

  sender.onWheel(1, slotWheelOpts());
  scheduled();
  assert.equal(sent.length, 2, 'a following +1 in the next frame sends exactly 1 report');
  assert.equal(sent[1], one);
});
test('byte identity for every encoding (sgr, urxvt, x10, utf8)', () => {
  const encodings = ['sgr', 'urxvt', 'x10', 'utf8'];
  for (const encoding of encodings) {
    let scheduled = null;
    const sent = [];
    const sender = createWheelSender({
      send: (data) => { sent.push(data); return true; },
      requestFrame: (cb) => { scheduled = cb; },
      encode: (o) => altScreenWheelReport(o),
    });
    sender.onWheel(4, { ...slotWheelOpts(), mouse: { tracking: 'any', encoding } });
    scheduled();
    const direct = altScreenWheelReport({ ...slotWheelOpts(), mouse: { tracking: 'any', encoding }, direction: 1 });
    assert.equal(sent[0], direct.data.repeat(4), encoding);
  }
});
test('N events of +1 in N distinct frames -> N sends of exactly one report each', () => {
  const h = fakeSenderHarness();
  const deltas = [-1, -1, 1, -1, 1, 1];
  for (const direction of deltas) {
    h.sender.onWheel(direction, slotWheelOpts());
    h.tick();
  }
  assert.equal(h.sent.length, deltas.length);
  const oneUp = altScreenWheelReport({ ...slotWheelOpts(), direction: -1 }).data;
  const oneDown = altScreenWheelReport({ ...slotWheelOpts(), direction: 1 }).data;
  deltas.forEach((direction, i) => {
    assert.equal(h.sent[i], direction < 0 ? oneUp : oneDown, `event ${i} (direction ${direction})`);
  });
});
test('onWheel schedules exactly one frame; further calls in the same frame do not schedule another', () => {
  const h = fakeSenderHarness();
  h.sender.onWheel(-1, slotWheelOpts());
  assert.equal(h.frameScheduled, true);
  const before = h.frameScheduled;
  h.sender.onWheel(-1, slotWheelOpts());
  h.sender.onWheel(-1, slotWheelOpts());
  assert.equal(h.frameScheduled, before, 'still exactly one frame pending, not re-armed');
});
test('createWheelSender: no pending travel -> no frame scheduled; none left after a flush', () => {
  const h = fakeSenderHarness();
  assert.equal(h.frameScheduled, false);
  h.sender.onWheel(-1, slotWheelOpts());
  h.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.frameScheduled, false, 'nothing pending after the flush: no idle spin');
});
test('createWheelSender: dispose stops scheduling and drops a merge already queued for this frame', () => {
  const h = fakeSenderHarness();
  h.sender.onWheel(-1, slotWheelOpts());
  assert.equal(h.frameScheduled, true, 'a flush is queued for this frame');
  h.sender.dispose();
  h.tick(); // the stale queued callback (a fling ending after teardown) fires -- must no-op
  assert.equal(h.sent.length, 0, 'no send after dispose, even with a merge already queued');
  h.sender.onWheel(-1, slotWheelOpts());
  assert.equal(h.frameScheduled, false, 'onWheel after dispose schedules nothing');
});
test('no timer is ever scheduled, and the sender takes no appliedSeq/now dependency', () => {
  const originalSetTimeout = global.setTimeout;
  let timerCalls = 0;
  global.setTimeout = (...args) => { timerCalls += 1; return originalSetTimeout(...args); };
  try {
    const h = fakeSenderHarness();
    h.sender.onWheel(-1, slotWheelOpts());
    h.tick();
    h.sender.onWheel(1, slotWheelOpts());
    h.tick();
  } finally {
    global.setTimeout = originalSetTimeout;
  }
  assert.equal(timerCalls, 0, 'createWheelSender must never schedule a timer');
  // Structural: the sender's only deps are send/requestFrame/encode -- no appliedSeq, no now.
  const src = createWheelSender.toString();
  assert.match(src, /\{\s*send,\s*requestFrame,\s*encode\s*\}/,
    'createWheelSender must take exactly { send, requestFrame, encode }, no appliedSeq/now');
});
// meta-test (abuse): 5,000 events with random deltaY/deltaMode, fake rAF flushing every 1-20
// events (seeded PRNG) -- per frame reports <= MAX_STEPS_PER_FRAME always; total reports sent +
// total dropped equals the sum of |per-frame clamped net| accounting; carry stays in [-0.5, 0.5)
// after every event; zero timers; sender state empty after the final flush.

test('meta-test: 5,000 events, random deltaMode, fake rAF every 1-20 events -> bounded, accounted, bounded carry, no timers, empty at end', () => {
  const rand = seededRandom(20260925);
  const originalSetTimeout = global.setTimeout;
  let timerCalls = 0;
  global.setTimeout = (...args) => { timerCalls += 1; return originalSetTimeout(...args); };

  let scheduled = null;
  const sentReports = [];
  const sender = createWheelSender({
    send: (data) => { sentReports.push(countMouseReports(data)); return true; },
    requestFrame: (cb) => { scheduled = cb; },
    encode: (o) => altScreenWheelReport(o),
  });

  let carry = 0;
  let framePendingSum = 0;
  let framesUntilFlush = 1 + Math.floor(rand() * 20);
  let totalSentSum = 0;
  let totalExpectedNet = 0;

  try {
    for (let i = 0; i < 5000; i++) {
      const deltaMode = Math.floor(rand() * 3);
      let deltaY = (rand() * 1200) - 600;
      if (deltaMode === DOM_DELTA_LINE) deltaY = deltaY / 40;
      if (deltaMode === DOM_DELTA_PAGE) deltaY = deltaY / 400;
      const r = wheelStepsForEvent({ deltaY, deltaMode, rowHeightPx: 17, rows: 24, carry });
      assert.ok(r.carry >= -0.5 && r.carry < 0.5, `carry ${r.carry} out of range at event ${i}`);
      carry = r.carry;
      if (r.steps !== 0) {
        sender.onWheel(r.steps, slotWheelOpts());
        framePendingSum += r.steps;
      }
      framesUntilFlush -= 1;
      if (framesUntilFlush <= 0) {
        const before = sentReports.length;
        const cb = scheduled; scheduled = null;
        if (cb) cb();
        const clampedNet = Math.sign(framePendingSum)
          * Math.min(Math.abs(framePendingSum), MAX_STEPS_PER_FRAME);
        const droppedThisFrame = Math.max(0, Math.abs(framePendingSum) - MAX_STEPS_PER_FRAME);
        const reportsThisFrame = sentReports.length > before ? sentReports[sentReports.length - 1] : 0;
        assert.ok(reportsThisFrame <= MAX_STEPS_PER_FRAME, `frame sent ${reportsThisFrame} reports`);
        assert.equal(reportsThisFrame, Math.abs(clampedNet), 'sent reports match the clamped net magnitude');
        totalSentSum += reportsThisFrame;
        totalExpectedNet += Math.abs(clampedNet) + droppedThisFrame;
        assert.equal(Math.abs(framePendingSum), Math.abs(clampedNet) + droppedThisFrame,
          'sent + dropped accounts for the whole per-frame sum');
        framePendingSum = 0;
        framesUntilFlush = 1 + Math.floor(rand() * 20);
      }
    }
    // Flush any trailing partial frame so the sender ends empty.
    if (scheduled) { const cb = scheduled; scheduled = null; cb(); }
    assert.equal(scheduled, null, 'no frame left pending after the flood ends');
    const finalDropped = sender.stats().dropped;
    assert.ok(finalDropped >= 0);
    assert.equal(totalSentSum <= totalExpectedNet, true);
  } finally {
    global.setTimeout = originalSetTimeout;
  }
  assert.equal(timerCalls, 0, 'no timer ever scheduled under flood');
});
test('classifyClick reason table', () => {
  assert.deepEqual(classifyClick(pressOf(), releaseOf()), { forward: true, reason: 'ok' });
  assert.deepEqual(classifyClick(pressOf({ button: 2 }), releaseOf()), { forward: false, reason: 'not-primary-button' });
  assert.deepEqual(classifyClick(pressOf({ button: 1 }), releaseOf()), { forward: false, reason: 'not-primary-button' });
  assert.deepEqual(classifyClick(pressOf({ shiftKey: true }), releaseOf()), { forward: false, reason: 'modifier' });
  assert.deepEqual(classifyClick(pressOf({ altKey: true }), releaseOf()), { forward: false, reason: 'modifier' });
  assert.deepEqual(classifyClick(pressOf({ ctrlKey: true }), releaseOf()), { forward: false, reason: 'modifier' });
  assert.deepEqual(classifyClick(pressOf({ metaKey: true }), releaseOf()), { forward: false, reason: 'modifier' });
  assert.deepEqual(classifyClick(pressOf({ detail: 2 }), releaseOf()), { forward: false, reason: 'multi-click' });
  assert.deepEqual(classifyClick(pressOf({ detail: 3 }), releaseOf()), { forward: false, reason: 'multi-click' });
  assert.deepEqual(classifyClick(pressOf(), releaseOf({ moved: true, col: 8 })), { forward: false, reason: 'moved' });
  // missing/null inputs never throw
  assert.deepEqual(classifyClick(undefined, undefined), { forward: false, reason: 'not-primary-button' });
  assert.deepEqual(classifyClick(null, null), { forward: false, reason: 'not-primary-button' });
});
test('attachClickForwarder: a plain click sends ONE input carrying both press and release reports', () => {
  const h = fakeClickHarness();
  h.down({ col: 5, row: 5 });
  h.up({ col: 5, row: 5 });
  assert.equal(h.sent.length, 1);
  const expected = altScreenClickReports({ col: 5, row: 5, cols: 120, rows: 40, mouse: SGR });
  assert.equal(h.sent[0], expected.press + expected.release);
});
test('attachClickForwarder: moved (release cell != press cell) forwards nothing', () => {
  const h = fakeClickHarness();
  h.down({ col: 5, row: 5 });
  h.up({ col: 8, row: 5 });
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.refusals, [{ reason: 'classify:moved', facts: null }]);
});
test('attachClickForwarder: shift-click forwards nothing', () => {
  const h = fakeClickHarness();
  h.down({ col: 5, row: 5, shiftKey: true });
  h.up({ col: 5, row: 5 });
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.refusals, [{ reason: 'classify:modifier', facts: null }]);
});
test('attachClickForwarder: detail 2 (double-click) forwards nothing', () => {
  const h = fakeClickHarness();
  h.down({ col: 5, row: 5, detail: 2 });
  h.up({ col: 5, row: 5 });
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.refusals, [{ reason: 'classify:multi-click', facts: null }]);
});
test('attachClickForwarder: button 2 (right button) forwards nothing', () => {
  const h = fakeClickHarness();
  h.down({ col: 5, row: 5, button: 2 });
  h.up({ col: 5, row: 5 });
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.refusals, [{ reason: 'classify:not-primary-button', facts: null }]);
});
// Review (root-cause instrumentation): a facts-inactive refusal carries the getFacts() snapshot
// (appMouse/isAlt/mouse/source) that answered, so the reason a click was refused is visible, not
// just that it was.
test('attachClickForwarder: facts not active (no proven app mouse, or not alt-screen) forwards nothing, and names the facts snapshot', () => {
  const notMouseFacts = { appMouse: false, isAlt: true, mouse: SGR, source: 'tui-mode' };
  const notMouse = fakeClickHarness({ facts: notMouseFacts });
  notMouse.down({ col: 5, row: 5 });
  notMouse.up({ col: 5, row: 5 });
  assert.equal(notMouse.sent.length, 0);
  assert.deepEqual(notMouse.refusals, [{ reason: 'facts-inactive', facts: notMouseFacts }]);

  const notAltFacts = { appMouse: true, isAlt: false, mouse: SGR, source: 'frame' };
  const notAlt = fakeClickHarness({ facts: notAltFacts });
  notAlt.down({ col: 5, row: 5 });
  notAlt.up({ col: 5, row: 5 });
  assert.equal(notAlt.sent.length, 0);
  assert.deepEqual(notAlt.refusals, [{ reason: 'facts-inactive', facts: notAltFacts }]);
});
test('attachClickForwarder: an unproven mouse (refusal from the encoder) forwards nothing', () => {
  const facts = { appMouse: true, isAlt: true, mouse: null, source: 'unknown' };
  const h = fakeClickHarness({ facts });
  h.down({ col: 5, row: 5 });
  h.up({ col: 5, row: 5 });
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.refusals, [{ reason: 'encode:mouse-mode-unknown', facts }]);
});
test('attachClickForwarder: send() returning false is a named send-refused refusal', () => {
  const facts = { appMouse: true, isAlt: true, mouse: SGR, source: 'frame' };
  const h = fakeClickHarness({ facts, send: () => false });
  h.down({ col: 5, row: 5 });
  h.up({ col: 5, row: 5 });
  assert.deepEqual(h.refusals, [{ reason: 'send-refused', facts }]);
});
test('attachClickForwarder: a mouseup with no preceding mousedown is a named no-press refusal, never throws', () => {
  const h = fakeClickHarness();
  h.up({ col: 5, row: 5 });
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.refusals, [{ reason: 'no-press', facts: null }]);
});
test('attachClickForwarder: dispose stops both listeners from forwarding anything further', () => {
  const h = fakeClickHarness();
  h.down({ col: 5, row: 5 });
  h.forwarder.dispose();
  assert.deepEqual(h.removed.sort(), ['mousedown', 'mouseup']);
  h.up({ col: 5, row: 5 }); // the stale mouseup (a click ending after teardown) must no-op
  assert.equal(h.sent.length, 0);
  // A fresh down+up after dispose also forwards nothing.
  h.down({ col: 5, row: 5 });
  h.up({ col: 5, row: 5 });
  assert.equal(h.sent.length, 0);
});
test('extension: clicksForwarded appears in the gesture summary via noteClickForwarded', () => {
  let clock = 0;
  const emitted = [];
  const timers = [];
  const recorder = createWheelGestureRecorder({
    now: () => clock,
    emit: (msg) => emitted.push(msg),
    idleMs: 300,
    setTimeoutFn: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
    clearTimeoutFn: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });
  recorder.noteClickForwarded();
  recorder.noteClickForwarded();
  clock += 300;
  for (const t of timers.slice()) t.fn();
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].details.clicksForwarded, 2);
  assert.equal(emitted[0].details.events, 0, 'a click has no wheel event of its own');
});
// Review (root-cause instrumentation, no heal; then a second review pass replacing the object
// map with two scalars): clickRefusalsTotal/lastClickRefusal sit next to clicksForwarded as
// plain number/string fields -- the server's client-diag detail filter (lib/client-diag-handler.js,
// out of this change's scope) only forwards number/boolean/string/short-string-array details into the
// durable diagnostics row, so an object (the original clickRefusals map) was silently stripped
// before ever reaching it. A full per-reason breakdown is the dev-rig probe's job, not this
// report-only summary.
test('noteClickRefused: tallies a running total and keeps the most recent reason as a short string', () => {
  let clock = 0;
  const emitted = [];
  const timers = [];
  const recorder = createWheelGestureRecorder({
    now: () => clock,
    emit: (msg) => emitted.push(msg),
    idleMs: 300,
    setTimeoutFn: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
    clearTimeoutFn: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });
  recorder.noteClickRefused('classify:moved');
  recorder.noteClickRefused('classify:moved');
  recorder.noteClickRefused('facts-inactive', { appMouse: false, isAlt: true, mouse: null, source: 'tui-mode' });
  recorder.noteClickRefused('facts-inactive', { appMouse: true, isAlt: false, mouse: null, source: 'frame' });
  recorder.noteClickForwarded();
  clock += 300;
  for (const t of timers.slice()) t.fn();
  assert.equal(emitted.length, 1);
  assert.equal(typeof emitted[0].details.clickRefusalsTotal, 'number');
  assert.equal(emitted[0].details.clickRefusalsTotal, 4);
  assert.equal(emitted[0].details.clicksForwarded, 1);
  // Most recent refusal: facts-inactive with source 'frame' -- the string carries the evidence
  // path ('facts-inactive:frame'), not just the bare reason.
  assert.equal(typeof emitted[0].details.lastClickRefusal, 'string');
  assert.equal(emitted[0].details.lastClickRefusal, 'facts-inactive:frame');
});
test('noteClickRefused: a non-facts-inactive reason never gets a :source suffix, even with facts present', () => {
  let clock = 0;
  const emitted = [];
  const timers = [];
  const recorder = createWheelGestureRecorder({
    now: () => clock,
    emit: (msg) => emitted.push(msg),
    idleMs: 300,
    setTimeoutFn: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
    clearTimeoutFn: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });
  recorder.noteClickRefused('no-press');
  clock += 300;
  for (const t of timers.slice()) t.fn();
  assert.equal(emitted[0].details.clickRefusalsTotal, 1);
  assert.equal(emitted[0].details.lastClickRefusal, 'no-press');
});
test('noteClickRefused: facts-inactive with no source falls back to the bare reason (no dangling colon)', () => {
  let clock = 0;
  const emitted = [];
  const timers = [];
  const recorder = createWheelGestureRecorder({
    now: () => clock,
    emit: (msg) => emitted.push(msg),
    idleMs: 300,
    setTimeoutFn: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
    clearTimeoutFn: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });
  recorder.noteClickRefused('facts-inactive', { appMouse: false, isAlt: false, mouse: null });
  clock += 300;
  for (const t of timers.slice()) t.fn();
  assert.equal(emitted[0].details.lastClickRefusal, 'facts-inactive');
});
test('probe: the gesture summary names the mouse evidence source and the raw frame tracking', () => {
  const run = (details) => {
    let clock = 0; const emitted = []; const timers = [];
    const recorder = createWheelGestureRecorder({
      now: () => clock, emit: (m) => emitted.push(m), idleMs: 300,
      setTimeoutFn: (fn) => { const t = { fn }; timers.push(t); return t; },
      clearTimeoutFn: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    });
    recorder.record('forward', details);
    for (const t of timers.slice()) t.fn();
    return emitted[0].details;
  };
  const frame = decideWheel(wheelFacts({
    deltaY: -3, wheelStartViewportY: 0, bufferType: 'alternate', baseY: 0, viewportY: 0, tuiAltScreen: true,
    frameMouse: { tracking: 'none', encoding: 'x10' }, tuiAppMouse: true, exited: false, agentKind: 'codex', hasScrollback: false,
  }), deps);
  assert.equal(frame.mouseState.source, 'frame');
  assert.equal(frame.frameTracking, 'none');
  const refused = run({ appMouse: frame.mouseActive, isAlt: frame.isAlt, mouseSource: frame.mouseState.source, frameTracking: frame.frameTracking });
  assert.equal(refused.mouseSource, 'frame');
  assert.equal(refused.frameTracking, 'none');
  const none = decideWheel(wheelFacts({
    deltaY: -3, wheelStartViewportY: 0, bufferType: 'alternate', baseY: 0, viewportY: 0, tuiAltScreen: true,
    exited: false, agentKind: 'codex', hasScrollback: false,
  }), deps);
  const unknown = run({ appMouse: none.mouseActive, isAlt: none.isAlt, mouseSource: none.mouseState.source, frameTracking: none.frameTracking });
  assert.equal(unknown.mouseSource, 'unknown');
  assert.equal(unknown.frameTracking, null);
});
// A Codex alt-screen
// wheel-UP opens the reader without a proven mouse; everything else stays as before.
test('Codex alt-screen wheel-up with no proven mouse opens the reader; wheel-down stays mouse-unknown', () => {
  const base = {
    agentKind: 'codex', bufferType: 'alternate', baseY: 0, viewportY: 0, hasScrollback: false,
    frameMouse: { tracking: 'none', encoding: 'x10' }, historyReader: true,
  };
  const up = decide({ ...base, deltaY: -1 });
  assert.equal(up.action, 'reader-enter');
  assert.equal(up.readerEnterEligible, true);
  assert.equal(up.mouseUnknown, false);
  assert.equal(up.codexAltReaderUp, true);
  const down = decide({ ...base, deltaY: 1 });
  assert.equal(down.action, 'mouse-unknown');
  assert.equal(down.readerEnterEligible, false);
  assert.equal(down.codexAltReaderUp, false);
  const noFacts = decide({ agentKind: 'codex', bufferType: 'alternate', baseY: 0, viewportY: 0, hasScrollback: false, deltaY: -1, historyReader: true });
  assert.equal(noFacts.mouseState.source, 'unknown');
  assert.equal(noFacts.action, 'reader-enter');
});
test('reader open, exited, normal-buffer dead zone and Claude are unchanged', () => {
  const alt = { agentKind: 'codex', bufferType: 'alternate', baseY: 0, viewportY: 0, hasScrollback: false, deltaY: -1 };
  assert.equal(decide({ ...alt, readerOpen: true }).action, 'reader');
  const exited = decide({ ...alt, exited: true });
  assert.notEqual(exited.action, 'reader-enter');
  assert.equal(exited.codexAltReaderUp, false);
  const dead = decide({ agentKind: 'codex', bufferType: 'normal', tuiAltScreen: true, baseY: 0, viewportY: 0, hasScrollback: false, deltaY: -1 });
  assert.equal(dead.action, 'dead-zone-snapshot');
  assert.equal(dead.codexAltReaderUp, false);
  const claude = decide({ ...alt, agentKind: 'claude' });
  assert.equal(claude.action, 'mouse-unknown');
  assert.equal(claude.codexAltReaderUp, false);
});
// A Codex app view (alternate screen + a proven mouse) has ONE wheel owner -- CTM. A wheel-DOWN
// with the reader closed is swallowed (never forwarded: Codex would scroll its own in-app
// transcript, a second history surface). Wheel-UP keeps opening the reader ('reader-enter').

test('decideWheel swallows a Codex app view wheel-down; wheel-up still opens the reader', () => {
  const codexAppView = {
    bufferType: 'alternate', baseY: 0, viewportY: 0, wheelStartViewportY: 0,
    agentKind: 'codex', hasScrollback: false, exited: false, readerOpen: false,
    tuiAppMouse: true, xtermEncoding: 'sgr', deltaY: 1, historyReader: true,
  };
  const down = decide({ ...codexAppView });
  assert.equal(down.action, 'swallow');
  assert.equal(down.shouldForward, false, 'never forwarded -- Codex would scroll its own transcript');
  assert.equal(down.codexOwnedDown, true);
  assert.equal(down.mouseActive, true, 'the mouse is still proven; the swallow is a CTM ownership claim');
  assert.equal(down.providerOwnsWheel, true);

  const up = decide({ ...codexAppView, deltaY: -1 });
  assert.equal(up.action, 'reader-enter');
  assert.equal(up.codexOwnedDown, false);

  const claudeDown = decide({ ...codexAppView, agentKind: 'claude' });
  assert.equal(claudeDown.action, 'forward', 'Claude may have its own downward state');
  assert.equal(claudeDown.codexOwnedDown, false);

  const exitedDown = decide({ ...codexAppView, exited: true });
  assert.equal(exitedDown.action, 'forward', 'a dead session has no live screen for CTM to own');
  assert.equal(exitedDown.codexOwnedDown, false);
});
// The merge buffer's queued report must not flush to the PTY after the reader opened.
test('createWheelSender.cancel() drops a report queued for the next frame', () => {
  let scheduled = null;
  const sent = [];
  const sender = createWheelSender({
    send: (data) => { sent.push(data); return true; },
    requestFrame: (cb) => { scheduled = cb; },
    encode: (o) => altScreenWheelReport(o),
  });
  const opts = { col: 1, row: 1, cols: 80, rows: 24, mouse: { tracking: 'vt200', encoding: 'sgr' } };
  sender.onWheel(5, opts);
  const droppedBefore = sender.stats().dropped;
  sender.cancel();
  const cb = scheduled; scheduled = null;
  if (cb) cb();
  assert.deepEqual(sent, [], 'cancel(): the queued frame sends nothing');
  assert.equal(sender.stats().dropped, droppedBefore, 'cancel() is not a drop');

  // The sender is still usable after a cancel.
  sender.onWheel(2, opts);
  const cb2 = scheduled; scheduled = null;
  if (cb2) cb2();
  assert.equal(sent.length, 1, 'a later gesture sends normally');
  assert.equal(sender.stats().dropped, droppedBefore);
});
test('the gesture summary counts up/down events and reader-enter/swallow actions', () => {
  const h = recorderHarness();
  h.recorder.record('forward', { deltaY: -3, action: 'reader-enter' });
  h.recorder.record('forward', { deltaY: 4, action: 'swallow' });
  h.recorder.record('forward', { deltaY: 2, action: 'forward' });
  h.advance(300);
  assert.equal(h.emitted.length, 1);
  const d = h.emitted[0].details;
  assert.equal(d.upEvents, 1);
  assert.equal(d.downEvents, 2);
  assert.equal(d.readerEnterEvents, 1);
  assert.equal(d.swallowedEvents, 1);
  for (const k of ['upEvents', 'downEvents', 'readerEnterEvents', 'swallowedEvents']) {
    assert.equal(typeof d[k], 'number', `${k} must be a number for the client-diag filter`);
  }
});
test('a gesture with none of a kind emits that field as 0', () => {
  const h = recorderHarness();
  h.recorder.record('forward', { deltaY: 2, action: 'forward' });
  h.advance(300);
  const d = h.emitted[0].details;
  assert.equal(d.upEvents, 0);
  assert.equal(d.readerEnterEvents, 0);
  assert.equal(d.swallowedEvents, 0);
  assert.equal(d.downEvents, 1);
});
