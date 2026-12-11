'use strict';

// The wake-first-tick client.
// Pure/injected tests for public/js/core/wake-first-tick.js — every seam (send, memory sampler,
// LoAF ring, timers, clock) is injected, so there is no DOM, no real timer and no CI sleep.

const assert = require('node:assert/strict');
const test = require('node:test');
const { createWakeFirstTickReporter } = require('../public/js/core/wake-first-tick');

function harness(overrides = {}) {
  const sent = [];
  const timeouts = [];
  const loafEntries = [];
  const state = {
    memory: { used: 10, total: 20 },
    now: 100_000,
    perf: 5_000,
  };
  const reporter = createWakeFirstTickReporter({
    send: (msg) => sent.push(msg),
    getActiveSessionId: () => 'sess-1',
    getMemory: () => state.memory,
    getLoafEntries: () => loafEntries,
    now: () => state.now,
    perfNow: () => state.perf,
    setTimeoutFn: (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length; },
    liveTerminalCount: () => 60,
    demotedTerminalCount: () => 0,
    ...overrides,
  });
  return { reporter, sent, timeouts, loafEntries, state };
}

test('sinceVisibleMs() is -1 until the page has become visible', () => {
  const h = harness();
  assert.equal(h.reporter.sinceVisibleMs(), -1);
  h.reporter.onVisible(100_000);
  h.state.now = 102_500;
  assert.equal(h.reporter.sinceVisibleMs(), 2_500);
});

test('one wake cycle sends exactly one row: hiddenForMs, summed per-observer ms, the overlapping LoAF entry, and heap before/after', () => {
  const h = harness();
  h.reporter.onHidden(50_000);
  h.state.memory = { used: 1_000, total: 4_000 };
  h.reporter.onVisible(68_000);
  h.state.memory = { used: 3_000, total: 4_000 };

  // A non-overlapping entry (ends well before the tick started) must NOT be chosen, even though
  // it is listed first and the ring is scanned in order.
  h.loafEntries.push(
    { startTime: 100, duration: 300, pauseDuration: 5 },
    { startTime: 1_500, duration: 2_000, pauseDuration: 300, blockingDuration: 2_000, renderStart: 33, scripts: [{ fn: 'minor', source: 'x.js', invoker: 'TimerHandler', invokerType: 'user-callback', charPos: 12, forcedStyleAndLayoutDuration: 7 }] },
    { startTime: 1_100, duration: 27_000, pauseDuration: 21_000, blockingDuration: 27_000, renderStart: 99, scripts: [{ fn: 'runTick', source: 'sweep-registry.js', invoker: 'TimerHandler', invokerType: 'user-callback', charPos: 94, forcedStyleAndLayoutDuration: 11 }] },
  );

  h.reporter.handleTick({
    firstAfterVisible: true,
    observers: [{ name: 'terminal-presentation-runtime', ms: 120.4 }, { name: 'visible-session-readiness', ms: 27_871.2 }],
    startedAtPerf: 1_000,
    endedAtPerf: 30_000,
  });

  assert.equal(h.sent.length, 0, 'nothing is sent before the settle window elapses');
  assert.equal(h.timeouts.length, 1);
  assert.equal(h.timeouts[0].ms, 1_500);
  h.timeouts[0].fn();

  assert.equal(h.sent.length, 1);
  const row = h.sent[0];
  assert.equal(row.type, 'client-diag');
  assert.equal(row.id, 'sess-1');
  assert.equal(row.event, 'wake-first-tick');
  assert.equal(row.details.hiddenForMs, 18_000);
  assert.equal(row.details.tickMs, 27_992, 'sum of the per-observer ms, rounded');
  assert.deepEqual(row.details.observers, [
    { name: 'terminal-presentation-runtime', ms: 120 },
    { name: 'visible-session-readiness', ms: 27_871 },
  ]);
  assert.equal(row.details.loaf.dur, 27_000, 'the LARGEST overlapping entry wins');
  assert.equal(row.details.loaf.fn, 'runTick');
  assert.equal(row.details.loaf.src, 'sweep-registry.js');
  assert.equal(row.details.loaf.pauseMs, 21_000);
  assert.equal(row.details.loaf.blockingMs, 27_000);
  assert.equal(row.details.loaf.frameDurMs, 27_000);
  assert.equal(row.details.loaf.renderStartMs, 99);
  assert.equal(row.details.loaf.invoker, 'TimerHandler');
  assert.equal(row.details.loaf.invokerType, 'user-callback');
  assert.equal(row.details.loaf.charPos, 94);
  assert.equal(row.details.loaf.forcedLayoutMs, 11);
  assert.deepEqual(row.details.loaf.scripts, [{
    fn: 'runTick', src: 'sweep-registry.js', dur: 0, forcedLayoutMs: 11,
    invoker: 'TimerHandler', invokerType: 'user-callback', charPos: 94,
  }]);
  assert.deepEqual(row.details.memBefore, { used: 1_000, total: 4_000 });
  assert.deepEqual(row.details.memAfter, { used: 3_000, total: 4_000 });
  assert.equal(row.details.liveTerminals, 60);
  assert.equal(row.details.demotedTerminals, 0);
});

test('a second tick without a new onVisible sends nothing (one row per visible transition)', () => {
  const h = harness();
  h.reporter.onHidden(50_000);
  h.reporter.onVisible(68_000);
  h.reporter.handleTick({ firstAfterVisible: true, observers: [{ name: 'a', ms: 5 }], startedAtPerf: 0, endedAtPerf: 10 });
  h.timeouts[0].fn();
  assert.equal(h.sent.length, 1);

  h.reporter.handleTick({ firstAfterVisible: true, observers: [{ name: 'a', ms: 5 }], startedAtPerf: 20, endedAtPerf: 30 });
  assert.equal(h.timeouts.length, 1, 'the second tick must not arm another settle timer');
  assert.equal(h.sent.length, 1);
});

test('a tick that is NOT the first after visible is ignored', () => {
  const h = harness();
  h.reporter.onVisible(68_000);
  h.reporter.handleTick({ firstAfterVisible: false, observers: [{ name: 'a', ms: 5 }], startedAtPerf: 0, endedAtPerf: 10 });
  assert.equal(h.timeouts.length, 0);
  assert.equal(h.sent.length, 0);
});

test('no overlapping LoAF entry yields loaf: null, and hiddenForMs is 0 without a hidden transition', () => {
  const h = harness();
  h.reporter.onVisible(68_000);
  h.loafEntries.push({ startTime: 100, duration: 300 });
  h.reporter.handleTick({ firstAfterVisible: true, observers: [{ name: 'a', ms: 9 }], startedAtPerf: 5_000, endedAtPerf: 6_000 });
  h.timeouts[0].fn();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].details.loaf, null);
  assert.equal(h.sent[0].details.hiddenForMs, 0);
});

test('a missing performance.memory sampler degrades to null rather than throwing', () => {
  const h = harness({ getMemory: () => null });
  h.reporter.onVisible(68_000);
  h.reporter.handleTick({ firstAfterVisible: true, observers: [{ name: 'a', ms: 9 }], startedAtPerf: 0, endedAtPerf: 10 });
  h.timeouts[0].fn();
  assert.equal(h.sent[0].details.memBefore, null);
  assert.equal(h.sent[0].details.memAfter, null);
});

test('a throwing send never escapes the settle callback', () => {
  const h = harness({ send: () => { throw new Error('socket gone'); } });
  h.reporter.onVisible(68_000);
  h.reporter.handleTick({ firstAfterVisible: true, observers: [{ name: 'a', ms: 9 }], startedAtPerf: 0, endedAtPerf: 10 });
  assert.doesNotThrow(() => h.timeouts[0].fn());
});

// The wake row carries a client-clock timeline so the question "which of resume / visibility
// handler / first rAF / first WS message trails display-on the most" can be answered from the row alone.

function timelineHarness() {
  const rafCallbacks = [];
  const h = harness({
    requestAnimationFrame: (callback) => { rafCallbacks.push(callback); return rafCallbacks.length; },
  });
  return { ...h, rafCallbacks };
}

test('the timeline records resume / sampler / rAF / ws stamps for the episode', () => {
  const h = timelineHarness();
  h.reporter.onHidden(1_000);
  h.reporter.onResume(5_000);
  h.reporter.noteVisibilitySample('visible', 6_000);
  h.reporter.noteWsMessage(7_000);
  h.reporter.onVisible(9_000);
  h.state.now = 9_050;
  assert.equal(h.rafCallbacks.length, 1, 'onVisible schedules exactly one animation frame');
  h.rafCallbacks[0]();
  h.reporter.noteWsMessage(9_100);
  h.reporter.noteWsMessage(9_200);
  h.state.now = 9_500;

  h.reporter.handleTick({
    firstAfterVisible: true,
    observers: [{ name: 'visible-session-readiness', ms: 12 }],
    startedAtPerf: 0,
    endedAtPerf: 10,
  });
  assert.equal(h.sent.length, 0, 'nothing is sent before the settle window elapses');
  h.timeouts[0].fn();

  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0].details.timeline, {
    hiddenAt: 1_000,
    resumeAt: 5_000,
    visibleObservedAt: 6_000,
    visibleHandlerAt: 9_000,
    firstRafAt: 9_050,
    firstWsMessageAt: 9_100,
    lastWsMessageAtVisible: 7_000,
    sentAt: 9_500,
  });
});

test('the rAF / ws stamps that arrive during the 1,500ms settle window are included', () => {
  const h = timelineHarness();
  h.reporter.onHidden(1_000);
  h.reporter.onVisible(2_000);
  h.reporter.handleTick({ firstAfterVisible: true, observers: [{ name: 'a', ms: 5 }], startedAtPerf: 0, endedAtPerf: 10 });

  // Both land after handleTick armed the timer, i.e. before the send.
  h.state.now = 2_400;
  h.rafCallbacks[0]();
  h.reporter.noteWsMessage(2_500);
  h.state.now = 2_600;
  h.timeouts[0].fn();

  assert.deepEqual(h.sent[0].details.timeline, {
    hiddenAt: 1_000, resumeAt: 0, visibleObservedAt: 0, visibleHandlerAt: 2_000,
    firstRafAt: 2_400, firstWsMessageAt: 2_500, lastWsMessageAtVisible: 0, sentAt: 2_600,
  });
});

test('a second episode starts from a clean timeline, and a hidden sampler never sets visibleObservedAt', () => {
  const h = timelineHarness();
  h.reporter.onHidden(1_000);
  h.reporter.onResume(2_000);
  h.reporter.noteVisibilitySample('visible', 3_000);
  h.reporter.noteWsMessage(3_500);
  h.reporter.onVisible(4_000);
  h.state.now = 4_100;
  h.rafCallbacks[0]();
  h.reporter.noteWsMessage(4_200);
  h.reporter.handleTick({ firstAfterVisible: true, observers: [{ name: 'a', ms: 5 }], startedAtPerf: 0, endedAtPerf: 10 });
  h.state.now = 4_300;
  h.timeouts[0].fn();
  assert.deepEqual(h.sent[0].details.timeline, {
    hiddenAt: 1_000, resumeAt: 2_000, visibleObservedAt: 3_000, visibleHandlerAt: 4_000,
    firstRafAt: 4_100, firstWsMessageAt: 4_200, lastWsMessageAtVisible: 3_500, sentAt: 4_300,
  });

  // Second episode.
  h.reporter.onHidden(10_000);
  h.reporter.noteVisibilitySample('hidden', 11_000);
  h.reporter.onVisible(12_000);
  h.reporter.handleTick({ firstAfterVisible: true, observers: [{ name: 'a', ms: 5 }], startedAtPerf: 0, endedAtPerf: 10 });
  h.state.now = 12_100;
  h.timeouts[1].fn();
  assert.deepEqual(h.sent[1].details.timeline, {
    hiddenAt: 10_000, resumeAt: 0, visibleObservedAt: 0, visibleHandlerAt: 12_000,
    firstRafAt: 0, firstWsMessageAt: 0, lastWsMessageAtVisible: 0, sentAt: 12_100,
  });
  assert.equal(h.rafCallbacks.length, 2, 'the new episode schedules its own single frame');
});

test('without a hidden episode the timeline is all zeros (and an unarmed reporter still works)', () => {
  const h = timelineHarness();
  h.reporter.onResume(500);
  h.reporter.noteWsMessage(600);
  h.reporter.noteVisibilitySample('visible', 700);
  h.reporter.onVisible(800);
  h.state.now = 900;
  h.rafCallbacks[0]();
  h.reporter.handleTick({ firstAfterVisible: true, observers: [{ name: 'a', ms: 5 }], startedAtPerf: 0, endedAtPerf: 10 });
  h.state.now = 1_000;
  h.timeouts[0].fn();
  assert.deepEqual(h.sent[0].details.timeline, {
    hiddenAt: 0, resumeAt: 0, visibleObservedAt: 0, visibleHandlerAt: 800,
    firstRafAt: 900, firstWsMessageAt: 0, lastWsMessageAtVisible: 0, sentAt: 1_000,
  });
});

// The wake row's LoAF entry
// carried only the first MAX_SCRIPTS (10) scripts, so a 23s frame whose scripts were one rAF
// callback queued 1,000+ times looked like "10 scripts, ~117ms". The sent row now also states the
// true totals computed from the RAW `e.scripts`.
test('the sent loaf entry carries the true script count/sum/repeat over the RAW script list', () => {
  const h = harness();
  h.reporter.onHidden(50_000);
  h.reporter.onVisible(68_000);

  const scripts = [];
  for (let i = 0; i < 20; i += 1) {
    scripts.push(i < 10
      // Raw LoAF script entries name the offset `sourceCharPosition`; `name` stands in for a
      // script with no sourceURL.
      ? { sourceURL: 'stream-view.js', sourceCharPosition: 1206128, duration: 1, invoker: 'requestAnimationFrame' }
      : { name: 'anonymous', sourceCharPosition: 2000 + i, duration: 2 });
  }
  h.loafEntries.push({ startTime: 1_000, duration: 23_439, styleAndLayoutStart: 12.6, scripts });

  h.reporter.handleTick({ firstAfterVisible: true, observers: [{ name: 'a', ms: 5 }], startedAtPerf: 1_000, endedAtPerf: 30_000 });
  h.timeouts[0].fn();

  const loaf = h.sent[0].details.loaf;
  assert.equal(loaf.scriptsAllCount, 20);
  assert.equal(loaf.scriptsAllSumMs, 10 + 10 * 2, '10 x 1ms + 10 x 2ms over ALL raw scripts');
  assert.equal(loaf.dominantRepeat, 10, 'ten scripts share (sourceURL, sourceCharPosition)');
  assert.equal(loaf.styleLayoutStartMs, 13);
  assert.equal(loaf.scripts.length, 10, 'the kept list is still capped at MAX_SCRIPTS');
});

test('a sent row with a single raw script reports a repeat group of one', () => {
  const h = harness();
  h.reporter.onVisible(68_000);
  h.loafEntries.push({
    startTime: 1_000, duration: 27_000,
    scripts: [{ sourceURL: 'a.js', sourceCharPosition: 5, duration: 3 }],
  });
  h.reporter.handleTick({ firstAfterVisible: true, observers: [{ name: 'a', ms: 5 }], startedAtPerf: 1_000, endedAtPerf: 30_000 });
  h.timeouts[0].fn();
  const loaf = h.sent[0].details.loaf;
  assert.equal(loaf.scriptsAllCount, 1);
  assert.equal(loaf.scriptsAllSumMs, 3);
  assert.equal(loaf.dominantRepeat, 1, 'a single script is trivially its own group of one');
  assert.equal(loaf.styleLayoutStartMs, 0);
});

test('raw scripts with no charPos (or a negative one) never form a repeat group', () => {
  const h = harness();
  h.reporter.onVisible(68_000);
  h.loafEntries.push({
    startTime: 1_000, duration: 27_000,
    scripts: [
      { sourceURL: 'a.js', duration: 5 },                        // no sourceCharPosition at all
      { sourceURL: 'a.js', sourceCharPosition: -1, duration: 5 }, // explicit "unknown"
      { sourceURL: 'a.js', sourceCharPosition: -1, duration: 5 },
    ],
  });
  h.reporter.handleTick({ firstAfterVisible: true, observers: [{ name: 'a', ms: 5 }], startedAtPerf: 1_000, endedAtPerf: 30_000 });
  h.timeouts[0].fn();
  const loaf = h.sent[0].details.loaf;
  assert.equal(loaf.scriptsAllCount, 3);
  assert.equal(loaf.scriptsAllSumMs, 15);
  assert.equal(loaf.dominantRepeat, 0, 'position-less scripts have no identity to group on');
});

test('the new methods are exported next to the existing ones', () => {
  const h = harness();
  for (const name of ['onHidden', 'onVisible', 'onResume', 'noteVisibilitySample', 'noteWsMessage', 'handleTick', 'sinceVisibleMs']) {
    assert.equal(typeof h.reporter[name], 'function', `${name} must be exported`);
  }
});

// The row gains two
// ADDITIVE backlog sections — this call site's request/frame counters and the page-wide hidden rAF
// accounting. Both are optional seams: absent, throwing or non-object readings omit the key
// entirely, so a row from a build without the instrumentation keeps its exact shape.

function cycle(h) {
  h.reporter.onVisible(68_000);
  h.reporter.handleTick({ firstAfterVisible: true, observers: [{ name: 'a', ms: 5 }], startedAtPerf: 1_000, endedAtPerf: 2_000 });
  h.timeouts[0].fn();
  return h.sent[0].details;
}

test('both backlog seams are carried verbatim on the row when they return plain objects', () => {
  const tabNav = { requests: 500, requestsHidden: 500, runs: 1, runMsMax: 31_400, runMsSum: 31_400 };
  const rafHidden = {
    calls: 5_000, hiddenCalls: 5_000, sampled: 2_000, sitesOverflow: 12, sites: [['js/app/tabbar.js:120', 4_000]],
  };
  const h = harness({ getTabNavStats: () => tabNav, getRafHidden: () => rafHidden });
  const details = cycle(h);
  assert.deepEqual(details.tabNav, tabNav);
  assert.deepEqual(details.rafHidden, rafHidden);
});

test('an absent seam omits both keys; the row keeps its prior field set', () => {
  const h = harness();
  const details = cycle(h);
  assert.equal('tabNav' in details, false);
  assert.equal('rafHidden' in details, false);
  assert.deepEqual(Object.keys(details), [
    'hiddenForMs', 'tickMs', 'observers', 'loaf', 'memBefore', 'memAfter',
    'liveTerminals', 'demotedTerminals', 'timeline',
  ]);
});

test('a throwing seam or a non-object reading omits that key without costing the row', () => {
  const h = harness({
    getTabNavStats: () => { throw new Error('counter read blew up'); },
    getRafHidden: () => 'nope',
  });
  const details = cycle(h);
  assert.equal(h.sent.length, 1, 'the row still goes out');
  assert.equal('tabNav' in details, false, 'a throwing seam omits the key');
  assert.equal('rafHidden' in details, false, 'a non-object reading omits the key');
  assert.equal(details.tickMs, 5);
});

test('only the object-returning seam is carried (null / array readings are not objects here)', () => {
  const h = harness({ getTabNavStats: () => null, getRafHidden: () => ({ calls: 1 }) });
  const details = cycle(h);
  assert.equal('tabNav' in details, false);
  assert.deepEqual(details.rafHidden, { calls: 1 });
});

test('the seams are read inside the settle callback, so the counts are the episode-final ones', () => {
  let tabNav = { requests: 1, requestsHidden: 1, runs: 0, runMsMax: 0, runMsSum: 0 };
  const h = harness({ getTabNavStats: () => tabNav });
  h.reporter.onVisible(68_000);
  h.reporter.handleTick({ firstAfterVisible: true, observers: [{ name: 'a', ms: 5 }], startedAtPerf: 1_000, endedAtPerf: 2_000 });
  tabNav = { requests: 500, requestsHidden: 500, runs: 1, runMsMax: 31_400, runMsSum: 31_400 };
  h.timeouts[0].fn();
  assert.deepEqual(h.sent[0].details.tabNav, tabNav);
});
