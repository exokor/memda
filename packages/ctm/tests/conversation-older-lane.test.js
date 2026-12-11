'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createOlderHistoryLane, FAILURE_MESSAGE, ROOT_MARGIN } = require('../public/js/conversation-older-lane');

function flushMicrotasks() {
  return new Promise((resolve) => { setImmediate(resolve); });
}

function fakeClock(start = 0) {
  let now = start;
  let nextId = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimer(callback, delay) {
      const id = ++nextId;
      timers.set(id, { callback, deadline: now + Math.max(0, Number(delay) || 0) });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    // Advances the clock and fires every timer whose deadline has passed, in
    // deadline order — never a real wait.
    advance(ms) {
      now += ms;
      const due = Array.from(timers.entries())
        .filter(([, entry]) => entry.deadline <= now)
        .sort((left, right) => left[1].deadline - right[1].deadline);
      for (const [id, entry] of due) {
        if (!timers.has(id)) continue; // a prior callback in this batch may have cleared it
        timers.delete(id);
        entry.callback();
      }
    },
    pendingCount: () => timers.size,
  };
}

function fakeObserverFactory() {
  const instances = [];
  const factory = (callback) => {
    const instance = {
      callback,
      observed: [],
      disconnected: false,
      observe(target) { instance.observed.push(target); },
      disconnect() { instance.disconnected = true; },
    };
    instances.push(instance);
    return instance;
  };
  factory.instances = instances;
  return factory;
}

// The controller stub mirrors the production adapter (`_loadConversationOlderPage`): it resolves
// the lane's TYPED result. `oldestCursor` may be a function so a test can advance it per page.
function fakeController({ hasOlder = true, oldestCursor = 'cursor:oldest' } = {}) {
  const calls = [];
  let impl = () => Promise.resolve({ applied: true });
  return {
    calls,
    hasOlderValue: hasOlder,
    cursorValue: oldestCursor,
    hasOlder() { return this.hasOlderValue; },
    oldestCursor() { return typeof this.cursorValue === 'function' ? this.cursorValue() : this.cursorValue; },
    setImpl(next) { impl = next; },
    requestPage(lane, opts) {
      calls.push({ lane, opts });
      return impl(lane, opts);
    },
  };
}

function makeSentinel() {
  return { tagName: 'DIV' };
}

function makePlaceholder() {
  return { hidden: true };
}

// A chrome that tracks real CHILDREN, not just "the last banner appended":
// `.conversation-chrome:empty { display: none }` only applies when the chrome
// has no children, so "did the banner get REMOVED" is the load-bearing question.
function makeChrome() {
  const chrome = {
    children: [],
    querySelector(selector) {
      if (selector !== '.conversation-older-failed-banner') return null;
      return chrome.children.find(child => child.className === 'conversation-older-failed-banner') || null;
    },
    appendChild(node) {
      chrome.children.push(node);
      node.parentNode = chrome;
      node.remove = () => chrome.removeChild(node);
      return node;
    },
    removeChild(node) {
      const index = chrome.children.indexOf(node);
      if (index >= 0) chrome.children.splice(index, 1);
      node.parentNode = null;
      return node;
    },
  };
  return chrome;
}

// The production banner builder needs a DOM; this stand-in renders the same two children into the
// chrome so "is the retry row visible" is a real question about the chrome's children.
function fakeRenderBanner(target, { message, onRetry }) {
  if (!target) return;
  const existing = target.querySelector('.conversation-older-failed-banner');
  if (existing) target.removeChild(existing);
  target.appendChild({
    className: 'conversation-older-failed-banner',
    children: [{ textContent: message }, { textContent: 'Retry', click: onRetry }],
  });
}
function fakeClearBanner(target) {
  const existing = target?.querySelector('.conversation-older-failed-banner');
  if (existing) target.removeChild(existing);
}

function makeLane(overrides = {}) {
  const clock = fakeClock();
  const controller = overrides.controller || fakeController();
  const chrome = 'chrome' in overrides ? overrides.chrome : makeChrome();
  const placeholder = makePlaceholder();
  const observerFactory = fakeObserverFactory();
  const lane = createOlderHistoryLane({
    sessionId: 's1',
    controller,
    chrome,
    sentinel: makeSentinel(),
    placeholder,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    createIntersectionObserver: observerFactory,
    renderBanner: fakeRenderBanner,
    clearBanner: fakeClearBanner,
    ...(overrides.laneOptions || {}),
  });
  return { clock, controller, chrome, placeholder, observerFactory, lane, fire: (hit = true) => observerFactory.instances[0].callback([{ isIntersecting: hit }]) };
}

const banner = (chrome) => chrome.querySelector('.conversation-older-failed-banner');

test('the runway is one constant: 600px above the sentinel', () => {
  assert.equal(ROOT_MARGIN, '600px 0px 0px 0px');
  const observed = [];
  createOlderHistoryLane({
    sessionId: 's', controller: fakeController(), sentinel: makeSentinel(), placeholder: makePlaceholder(),
    createIntersectionObserver: (callback, observerOptions) => { observed.push(observerOptions); return { observe() {}, disconnect() {} }; },
  });
  assert.equal(observed[0].rootMargin, '600px 0px 0px 0px');
});

test('idle -> loading -> idle on an applied page; the placeholder shows only while loading', async () => {
  const { controller, placeholder, lane } = makeLane();
  assert.equal(lane.state, 'idle');
  let resolvePage;
  controller.setImpl(() => new Promise((resolve) => { resolvePage = resolve; }));
  const pending = lane.request();
  assert.equal(lane.state, 'loading');
  assert.equal(placeholder.hidden, false);
  resolvePage({ applied: true });
  assert.deepEqual(await pending, { applied: true });
  assert.equal(lane.state, 'idle');
  assert.equal(placeholder.hidden, true);
  assert.equal(controller.calls[0].opts.cursor, 'cursor:oldest');
});

test('an applied page that leaves no older history ends the lane', async () => {
  const { controller, lane } = makeLane();
  controller.setImpl(async () => { controller.hasOlderValue = false; return { applied: true }; });
  await lane.request();
  assert.equal(lane.state, 'end');
  assert.deepEqual(await lane.request(), { end: true });
  assert.equal(controller.calls.length, 1, 'an ended lane issues no further request');
});

test('hasOlder() false on entry is the end state, with no request', async () => {
  const { controller, lane } = makeLane({ controller: fakeController({ hasOlder: false }) });
  assert.deepEqual(await lane.request(), { end: true });
  assert.equal(lane.state, 'end');
  assert.equal(controller.calls.length, 0);
});

test('an ended lane wakes when the store reports older history again (eviction/reset)', async () => {
  const { controller, lane } = makeLane({ controller: fakeController({ hasOlder: false }) });
  await lane.request();
  assert.equal(lane.state, 'end');
  controller.hasOlderValue = true;
  await lane.request();
  assert.equal(controller.calls.length, 1);
});

test('no resident cursor (prime not landed) is not a request and not a state change', async () => {
  const { controller, lane } = makeLane({ controller: fakeController({ oldestCursor: null }) });
  const result = await lane.request();
  assert.equal(result.skipped, 'no-cursor');
  assert.equal(controller.calls.length, 0);
  assert.equal(lane.state, 'idle');
});

// Every rejection reason of the controller is a visible `failed`, never idle.
const REJECTIONS = [
  { reason: 'transient', retryable: true, retryAfterMs: 750 },
  { reason: 'stale-request', retryable: true, retryAfterMs: 0 },
  { reason: 'coverage-proof-invalid', retryable: true, retryAfterMs: 0 },
  { reason: 'generation-mismatch', retryable: false, retryAfterMs: 0 },
  { reason: 'range-invalidated', retryable: false, retryAfterMs: 0 },
  { reason: 'timeout', retryable: true, retryAfterMs: 0 },
  { reason: 'error', retryable: true, retryAfterMs: 0 },
];
for (const rejection of REJECTIONS) {
  test(`rejection "${rejection.reason}" ends in failed with the retry row (retryable=${rejection.retryable})`, async () => {
    const { clock, controller, chrome, placeholder, lane } = makeLane();
    controller.setImpl(async () => ({ failed: true, ...rejection }));
    const result = await lane.request();
    assert.deepEqual(result, { failed: true, ...rejection });
    assert.equal(lane.state, 'failed');
    assert.equal(lane.snapshot().reason, rejection.reason);
    assert.ok(banner(chrome), 'the retry row is visible');
    assert.equal(banner(chrome).children.at(-1).textContent, 'Retry');
    assert.equal(placeholder.hidden, true);
    assert.equal(clock.pendingCount(), rejection.retryable ? 1 : 0, 'auto-retry armed only for a retryable reason');
  });
}

test('untyped results and thrown errors are failures too, never a silent idle', async () => {
  for (const impl of [
    async () => false,
    async () => undefined,
    async () => ({ accepted: false, reason: 'transient' }),
    async () => { throw new Error('boom'); },
    () => { throw new Error('sync boom'); },
  ]) {
    const { controller, chrome, lane } = makeLane();
    controller.setImpl(impl);
    const result = await lane.request();
    assert.equal(result.failed, true);
    assert.equal(lane.state, 'failed');
    assert.ok(banner(chrome));
  }
});

test('a thrown 503 carries its retryAfterMs onto the ladder; a thrown 409 is not retryable', async () => {
  let { clock, controller, lane } = makeLane();
  controller.setImpl(async () => { const e = new Error('deferred'); e.status = 503; e.retryAfterMs = 12000; throw e; });
  const result = await lane.request();
  assert.equal(result.reason, 'transient');
  assert.equal(result.retryAfterMs, 12000);
  clock.advance(11999);
  assert.equal(controller.calls.length, 1);
  controller.setImpl(async () => ({ applied: true }));
  clock.advance(1);
  await flushMicrotasks();
  assert.equal(controller.calls.length, 2, 'the auto-retry waited for the server retryAfterMs');
  ({ clock, controller, lane } = makeLane());
  controller.setImpl(async () => { const e = new Error('stale'); e.status = 409; throw e; });
  const stale = await lane.request();
  assert.equal(stale.reason, 'range-invalidated');
  assert.equal(stale.retryable, false);
  assert.equal(clock.pendingCount(), 0);
});

test('a transient failure never gives up: 1,2,4,8 then 10 s forever, and a success clears the row', async () => {
  const { clock, controller, chrome, lane } = makeLane();
  controller.setImpl(async () => ({ failed: true, reason: 'transient', retryable: true, retryAfterMs: 0 }));
  await lane.request();
  const delays = [1000, 2000, 4000, 8000, 10000, 10000, 10000, 10000];
  for (const [index, delay] of delays.entries()) {
    assert.equal(lane.state, 'failed');
    assert.equal(controller.calls.length, index + 1);
    clock.advance(delay - 1);
    await flushMicrotasks();
    assert.equal(controller.calls.length, index + 1, `not before ${delay} ms`);
    clock.advance(1);
    await flushMicrotasks();
    assert.equal(controller.calls.length, index + 2, `retry ${index + 1} fired at ${delay} ms`);
  }
  controller.setImpl(async () => ({ applied: true }));
  clock.advance(10000);
  await flushMicrotasks();
  assert.equal(lane.state, 'idle');
  assert.equal(banner(chrome), null, 'the retry row is REMOVED so the chrome can collapse');
});

test('the Retry button retries immediately and cancels the pending auto-retry', async () => {
  const { clock, controller, chrome, lane } = makeLane();
  controller.setImpl(async () => ({ failed: true, reason: 'transient', retryable: true, retryAfterMs: 0 }));
  await lane.request();
  assert.equal(banner(chrome).children[0].textContent, FAILURE_MESSAGE);
  assert.equal(clock.pendingCount(), 1);
  controller.setImpl(async () => ({ applied: true }));
  await banner(chrome).children[1].click();
  await flushMicrotasks();
  assert.equal(lane.state, 'idle');
  assert.equal(controller.calls.length, 2);
  assert.equal(clock.pendingCount(), 0, 'the auto-retry timer was cancelled by the manual retry');
});

test('abort: back to idle with the intersection retained; recheck() on resume asks again', async () => {
  const { controller, chrome, lane, fire } = makeLane();
  fire(true);
  await flushMicrotasks();
  assert.equal(controller.calls.length, 1);
  // First request was applied by the default impl; now make the next one abort.
  controller.setImpl(async () => ({ failed: true, reason: 'aborted', retryable: true, retryAfterMs: 0 }));
  fire(true);
  await flushMicrotasks();
  assert.equal(lane.state, 'idle', 'aborted is not a visible failure');
  assert.equal(banner(chrome), null);
  const callsAfterAbort = controller.calls.length;
  controller.setImpl(async () => ({ applied: true }));
  lane.recheck();
  await flushMicrotasks();
  assert.ok(controller.calls.length > callsAfterAbort, 'resume re-issued the request from the retained intersection');
});

test('a sentinel still intersecting after a 1-turn page issues the next request without user scroll', async () => {
  let page = 0;
  const controller = fakeController({ oldestCursor: () => `cursor:${page}` });
  const { lane, fire } = makeLane({ controller });
  controller.setImpl(async () => {
    page += 1;
    if (page >= 5) controller.hasOlderValue = false;
    return { applied: true };
  });
  fire(true);
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(controller.calls.length, 5, 'chained page after page until the server verdict said end');
  assert.deepEqual(controller.calls.map(call => call.opts.cursor), ['cursor:0', 'cursor:1', 'cursor:2', 'cursor:3', 'cursor:4']);
  assert.equal(lane.state, 'end');
});

test('geometry is the authority: a recorded intersection the layout disproves is dropped', async () => {
  const controller = fakeController();
  const rootEl = { getBoundingClientRect: () => ({ top: 100, bottom: 700 }) };
  const sentinel = { getBoundingClientRect: () => ({ top: -3000, bottom: -2990 }) };
  const observerFactory = fakeObserverFactory();
  const lane = createOlderHistoryLane({
    sessionId: 's', controller, sentinel, placeholder: makePlaceholder(), root: rootEl,
    createIntersectionObserver: observerFactory,
  });
  observerFactory.instances[0].callback([{ isIntersecting: true }]);
  await flushMicrotasks();
  assert.equal(controller.calls.length, 0);
  sentinel.getBoundingClientRect = () => ({ top: -500, bottom: -490 });
  observerFactory.instances[0].callback([{ isIntersecting: true }]);
  await flushMicrotasks();
  assert.equal(controller.calls.length, 1, 'inside the 600 px runway it requests');
  void lane;
});

// The observer reports TRANSITIONS only. A sentinel judged outside the runway at apply time that
// later enters it because layout settled (content-visibility:auto swaps height estimates for real
// heights) reports nothing, so recheck() must trust the live geometry, not the stale recorded flag.
test('recheck asks again once layout settles the sentinel into the runway, with no new observer report', async () => {
  const controller = fakeController();
  const rootEl = { getBoundingClientRect: () => ({ top: 100, bottom: 700 }) };
  const sentinel = { getBoundingClientRect: () => ({ top: -3000, bottom: -2990 }) };
  const observerFactory = fakeObserverFactory();
  const lane = createOlderHistoryLane({
    sessionId: 's', controller, sentinel, placeholder: makePlaceholder(), root: rootEl,
    createIntersectionObserver: observerFactory,
  });
  observerFactory.instances[0].callback([{ isIntersecting: true }]);
  await flushMicrotasks();
  assert.equal(controller.calls.length, 0, 'outside the runway when judged');
  sentinel.getBoundingClientRect = () => ({ top: -400, bottom: -390 });
  lane.recheck();
  await flushMicrotasks();
  assert.equal(controller.calls.length, 1, 'the settled layout put it inside the runway');
});

test('the only dedupe is an in-flight request for the same cursor; a rejected page can be re-asked', async () => {
  const { controller, lane, fire } = makeLane();
  let release;
  controller.setImpl(() => new Promise((resolve) => { release = resolve; }));
  fire(true); fire(true); fire(true);
  const again = lane.request();
  assert.equal(controller.calls.length, 1, 'same cursor in flight: one request');
  release({ failed: true, reason: 'transient', retryable: true, retryAfterMs: 0 });
  await again;
  assert.equal(lane.state, 'failed');
  controller.setImpl(async () => ({ applied: true }));
  await lane.request();
  assert.equal(controller.calls.length, 2, 'the SAME cursor was asked for again after its rejection');
  assert.equal(controller.calls[1].opts.cursor, controller.calls[0].opts.cursor);
});

test('abuse: 200 intersections while loading produce one request per settled page', async () => {
  const { controller, lane, fire } = makeLane();
  let release;
  controller.setImpl(() => new Promise((resolve) => { release = resolve; }));
  for (let i = 0; i < 200; i += 1) fire(true);
  assert.equal(controller.calls.length, 1);
  controller.hasOlderValue = false;
  release({ applied: true });
  await flushMicrotasks();
  assert.equal(lane.state, 'end');
});

test('a 20 s hang fails as timeout, and its retry displaces the hung request', async () => {
  const { clock, controller, lane } = makeLane();
  controller.setImpl(() => new Promise(() => {}));
  const pending = lane.request();
  clock.advance(20000);
  const result = await pending;
  assert.equal(result.reason, 'timeout');
  assert.equal(lane.state, 'failed');
  controller.setImpl(async () => ({ applied: true }));
  clock.advance(1000);
  await flushMicrotasks();
  assert.equal(controller.calls.at(-1).opts.replace, true);
  assert.equal(lane.state, 'idle');
});

test('a superseded run cannot settle the lane', async () => {
  const { controller, lane } = makeLane();
  let releaseFirst;
  controller.setImpl(() => new Promise((resolve) => { releaseFirst = resolve; }));
  const first = lane.request();
  controller.cursorValue = 'cursor:other';
  controller.setImpl(async () => ({ applied: true }));
  await lane.request();
  releaseFirst({ failed: true, reason: 'transient', retryable: true, retryAfterMs: 0 });
  await first;
  assert.equal(lane.state, 'idle', 'the stale first run did not drag the lane into failed');
});

test('onStateChange publishes idle -> loading -> failed to the caller', async () => {
  const seen = [];
  const { controller, lane } = makeLane({ laneOptions: { onStateChange: (next) => seen.push(next.status) } });
  controller.setImpl(async () => ({ failed: true, reason: 'transient', retryable: false, retryAfterMs: 0 }));
  await lane.request();
  assert.deepEqual(seen, ['loading', 'failed']);
});

test('dispose() disconnects the observer and stops the ladder', async () => {
  const { clock, controller, observerFactory, lane } = makeLane();
  controller.setImpl(async () => ({ failed: true, reason: 'transient', retryable: true, retryAfterMs: 0 }));
  await lane.request();
  lane.dispose();
  assert.equal(observerFactory.instances[0].disconnected, true);
  clock.advance(60000);
  await flushMicrotasks();
  assert.equal(controller.calls.length, 1);
});

// Conversation-view turn-addressed history repro, green since a rejection must
// surface as `failed` with the retry row visible, never `idle`.
test('a transient controller rejection yields failed with the retry row, not idle', async () => {
  const { controller, chrome, lane } = makeLane();
  controller.setImpl(async () => ({ failed: true, reason: 'transient', retryable: true, retryAfterMs: 750 }));
  await lane.request();
  await flushMicrotasks();
  assert.equal(lane.state, 'failed');
  assert.ok(chrome.querySelector('.conversation-older-failed-banner'), 'the retry row is visible');
});

// The NEWER edge runs through the same lane machinery (direction parameter).
function fakeNewerController({ hasNewer = true, newestCursor = 'cursor:newest' } = {}) {
  const calls = [];
  let impl = () => Promise.resolve({ applied: true });
  return {
    calls,
    hasNewerValue: hasNewer,
    cursorValue: newestCursor,
    hasNewer() { return this.hasNewerValue; },
    newestCursor() { return this.cursorValue; },
    // A newer lane never reads the older edge.
    hasOlder() { throw new Error('newer lane read the older verdict'); },
    oldestCursor() { throw new Error('newer lane read the older cursor'); },
    setImpl(next) { impl = next; },
    requestPage(lane, opts) { calls.push({ lane, opts }); return impl(lane, opts); },
  };
}

function makeNewerLane(overrides = {}) {
  const clock = fakeClock();
  const controller = overrides.controller || fakeNewerController();
  const shown = [];
  const cleared = [];
  const states = [];
  const observerFactory = fakeObserverFactory();
  const lane = createOlderHistoryLane({
    sessionId: 's1', direction: 'newer', controller, chrome: {}, sentinel: makeSentinel(), placeholder: makePlaceholder(),
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, createIntersectionObserver: observerFactory,
    renderBanner: (_chrome, info) => shown.push(info),
    clearBanner: (_chrome, direction) => cleared.push(direction),
    onStateChange: state => states.push(state.state),
    ...(overrides.laneOptions || {}),
  });
  return { clock, controller, lane, shown, cleared, states, observerFactory, fire: (hit = true) => observerFactory.instances[0].callback([{ isIntersecting: hit }]) };
}

test('the newer lane asks the NEWEST cursor with direction=newer, uses the bottom runway, and ends on the hasNewer verdict', async () => {
  const { controller, lane, observerFactory } = makeNewerLane();
  assert.equal(lane.direction, 'newer');
  controller.setImpl(async () => { controller.hasNewerValue = false; return { applied: true }; });
  await lane.request();
  assert.equal(controller.calls[0].lane, 'newer');
  assert.equal(controller.calls[0].opts.cursor, 'cursor:newest');
  assert.equal(controller.calls[0].opts.direction, 'newer');
  assert.equal(lane.state, 'end');
  assert.ok(observerFactory.instances.length >= 1);
});

test('a newer failure is loud (retry row, ladder) and a later success clears it - never a silent false', async () => {
  const { clock, controller, lane, shown, cleared, states } = makeNewerLane();
  controller.setImpl(async () => ({ failed: true, reason: 'transient', retryable: true, retryAfterMs: 750 }));
  await lane.request();
  assert.equal(lane.state, 'failed');
  assert.equal(shown.length, 1);
  assert.equal(shown[0].direction, 'newer');
  assert.match(shown[0].message, /Newer history could not be loaded/);
  assert.equal(clock.pendingCount(), 1);
  controller.setImpl(async () => ({ applied: true }));
  clock.advance(5000);
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(lane.state, 'idle');
  assert.ok(cleared.includes('newer'));
  assert.deepEqual(states.filter(state => state === 'failed'), ['failed']);
});

test('an applied newer page calls recheck(): a sentinel still in the runway asks for the next page', async () => {
  const { controller, lane, fire } = makeNewerLane();
  let page = 0;
  controller.setImpl(async () => { page += 1; controller.cursorValue = `cursor:newest:${page}`; if (page >= 3) controller.hasNewerValue = false; return { applied: true }; });
  fire(true);
  await flushMicrotasks();
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(controller.calls.length, 3, 'the retained intersection is consumed after each applied page');
  assert.equal(lane.state, 'end');
});

test('pause() stops the retry ladder; resume() retries a failed lane now and rechecks an idle one', async () => {
  const { clock, controller, lane } = makeNewerLane();
  controller.setImpl(async () => ({ failed: true, reason: 'error', retryable: true, retryAfterMs: 0 }));
  await lane.request();
  assert.equal(clock.pendingCount(), 1);
  lane.pause();
  assert.equal(clock.pendingCount(), 0, 'the auto-retry timer is cleared');
  assert.equal(lane.paused, true);
  const callsWhilePaused = controller.calls.length;
  clock.advance(60000);
  await lane.request();
  assert.equal(controller.calls.length, callsWhilePaused, 'no request while paused');
  controller.setImpl(async () => ({ applied: true }));
  lane.resume();
  await flushMicrotasks();
  assert.equal(controller.calls.length, callsWhilePaused + 1, 'resume retries the failed lane');
  assert.equal(lane.state, 'idle');
});

test('a failure that lands while paused does not arm the ladder', async () => {
  const { clock, controller, lane } = makeNewerLane();
  let reject;
  controller.setImpl(() => new Promise((_, rej) => { reject = rej; }));
  const pending = lane.request();
  lane.pause();
  reject(new Error('late'));
  await pending;
  assert.equal(lane.state, 'failed');
  assert.equal(clock.pendingCount(), 0);
});

test('the older lane pauses the same way', async () => {
  const { clock, controller, lane } = makeLane();
  controller.setImpl(async () => ({ failed: true, reason: 'error', retryable: true, retryAfterMs: 0 }));
  await lane.request();
  lane.pause();
  assert.equal(clock.pendingCount(), 0);
  lane.dispose();
});
