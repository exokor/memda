'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const Controller = require('../public/js/conversation-timeline-controller');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// A contract-v4 TurnRecord and a normalized v4 page (see lib/conversation-page-v4.js).
function turn(ordinal, options = {}) {
  const key = String(ordinal).padStart(4, '0');
  return {
    turnId: options.turnId || `t${key}`, ordinal, kind: 'human',
    firstPositionKey: `${key}|a`, cursor: `${key}|a|t${key}|2`, startedAtMs: 1000 + ordinal, endedAtMs: 1000 + ordinal,
    rowCount: 2, byteCount: 10 + ordinal,
    prompt: { stableKey: `p${key}`, text: `prompt ${ordinal}`, createdAtMs: 1000 + ordinal, provenance: 'human' },
    entries: [{ kind: 'answer', stableKeys: [`a${key}`], text: `answer ${ordinal}`, createdAtMs: 1001 + ordinal,
      final: true, hiddenReasoningCount: 0 }],
  };
}

function page(ordinals, options = {}) {
  return {
    contractVersion: 4, status: options.status || 'ready', generation: options.generation || '2',
    turns: ordinals.map(ordinal => turn(ordinal)),
    hasOlder: options.hasOlder === true, hasNewer: options.hasNewer === true,
    turnCount: options.turnCount ?? ordinals.length,
    ...(options.extra || {}),
  };
}

const titles = window => window.turns.map(item => item.turnId);

test('the controller owns no sentinel observer - both history edges belong to their lanes', () => {
  const observed = [];
  const controller = Controller.createConversationTimelineController({
    sessionId: 'sentinel-targets',
    createIntersectionObserver: () => ({ observe(target) { observed.push(target); }, disconnect() {} }),
  });
  controller.activate({ beforeSentinel: { name: 'before' }, afterSentinel: { name: 'after-sentinel' } });
  assert.deepEqual(observed, []);
  assert.equal(controller.diagnostics().activeObserverCount, undefined);
  controller.dispose('test');
});

test('hasOlder() is true until a server verdict; oldestCursor() is the oldest resident turn edge', () => {
  const controller = Controller.createConversationTimelineController({ sessionId: 'older-edge' });
  controller.activate({});
  assert.equal(controller.hasOlder(), true, 'no verdict yet: treated as true');
  assert.equal(controller.oldestCursor(), null, 'nothing resident to page from');
  controller.deliverPage(page([3, 4], { hasOlder: true, extra: { olderCursor: 'k3|t0003|2' } }));
  assert.equal(controller.hasOlder(), true);
  assert.equal(controller.oldestCursor(), '0003|a|t0003|2', 'the first resident turn\'s own cursor');
  assert.equal(controller.oldestOrdinal(), 3);
  controller.deliverPage(page([1, 2, 3], { hasOlder: false }), { requestContext: { direction: 'older' } });
  assert.equal(controller.hasOlder(), false, 'the server said so');
  assert.equal(controller.atBeginning(), true);
  assert.equal(controller.oldestCursor(), '0001|a|t0001|2', 'the oldest resident turn\'s own cursor');
  controller.dispose('test');
});

test('a re-primed tail page never moves an older verdict that older pages advanced', () => {
  const controller = Controller.createConversationTimelineController({ sessionId: 'verdict' });
  controller.activate({});
  controller.deliverPage(page([8, 9], { hasOlder: true }));
  controller.deliverPage(page([6, 7, 8], { hasOlder: false }), { requestContext: { direction: 'older' } });
  assert.equal(controller.hasOlder(), false);
  controller.deliverPage(page([8, 9], { hasOlder: true }), { requestContext: { direction: 'prime' } });
  assert.equal(controller.hasOlder(), false, 'the tail page does not contain the oldest resident turn');
  controller.dispose('test');
});

test('a newer page leaves the older verdict untouched', () => {
  const controller = Controller.createConversationTimelineController({ sessionId: 'newer' });
  controller.activate({});
  controller.deliverPage(page([1, 2], { hasOlder: false, hasNewer: true }));
  controller.deliverPage(page([3, 4], { hasOlder: true, hasNewer: false }), { requestContext: { direction: 'newer' } });
  assert.equal(controller.hasOlder(), false);
  assert.equal(controller.hasNewer(), false);
  controller.dispose('test');
});

test('range invalidation is a typed non-retryable rejection that preserves resident turns', () => {
  const controller = Controller.createConversationTimelineController({ sessionId: 'invalidated' });
  controller.activate({});
  controller.deliverPage(page([1, 2]));
  const result = controller.deliverPage({ contractVersion: 4, status: 'range-invalidated', reprimeAround: 1, turns: [] });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'range-invalidated');
  assert.equal(result.retryable, false);
  assert.equal(result.reprimeAround, 1);
  assert.equal(controller.diagnostics().residentTurnCount, 2);
  assert.equal(controller.diagnostics().rangeInvalidationCount, 1);
  controller.dispose('test');
});

test('a transient (degraded) envelope is rejected before any merge', () => {
  const controller = Controller.createConversationTimelineController({ sessionId: 'transient' });
  controller.activate({});
  controller.deliverPage(page([1]));
  const result = controller.deliverPage({ transient: true, retryAfterMs: 1500, turns: [] });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'transient');
  assert.equal(result.retryAfterMs, 1500);
  assert.equal(controller.diagnostics().residentTurnCount, 1);
  controller.dispose('test');
});

test('an older/newer page from a different generation is rejected; a prime resets atomically', () => {
  const renders = [];
  const controller = Controller.createConversationTimelineController({
    sessionId: 'generation', render: window => renders.push(titles(window)),
  });
  controller.activate({});
  controller.deliverPage(page([1, 2], { generation: '2' }));
  const stale = controller.deliverPage(page([0], { generation: '3' }), { requestContext: { direction: 'older' } });
  assert.deepEqual([stale.accepted, stale.reason, stale.retryable], [false, 'generation-mismatch', false]);
  assert.deepEqual(renders.at(-1), ['t0001', 't0002'], 'the rejected page published nothing');
  const primed = controller.deliverPage(page([5, 6], { generation: '3' }), { requestContext: { direction: 'prime' } });
  assert.equal(primed.accepted, true);
  assert.deepEqual(titles(primed.renderWindow), ['t0005', 't0006'], 'old turns were dropped with the old generation');
  assert.equal(controller.diagnostics().generationResetCount, 1);
  assert.equal(controller.diagnostics().anchor.followTail, true);
  controller.dispose('test');
});

test('a stale request sequence is rejected without touching the store', async () => {
  const task = deferred();
  const controller = Controller.createConversationTimelineController({
    sessionId: 'stale-seq', fetchPage: () => task.promise,
  });
  controller.activate({});
  const first = controller.requestPage('latest');
  const second = controller.requestPage('latest', { replace: true });
  task.resolve(page([1]));
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.reason, 'aborted');
  assert.equal(b.accepted, true);
  assert.equal(controller.diagnostics().residentTurnCount, 1);
  controller.dispose('test');
});

test('suspend keeps the anchored turn; resume re-publishes it without a repair fetch', async () => {
  const fetches = [];
  const renders = [];
  const controller = Controller.createConversationTimelineController({
    sessionId: 'anchor-resume',
    fetchPage: async request => { fetches.push(request); return page([9]); },
    render: window => renders.push(titles(window)),
  });
  controller.activate({});
  controller.deliverPage(page([1, 2, 3, 4], { hasOlder: false }));
  controller.setAnchor({ messageId: 'a0002', pixelOffset: 27, followTail: false });
  assert.equal(controller.diagnostics().anchor.turnId, 't0002', 'the row key resolves to its turn');
  controller.suspend();
  assert.doesNotThrow(() => controller.resume({}));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetches.length, 0);
  assert.ok(renders.at(-1).includes('t0002'));
  assert.equal(controller.diagnostics().anchor.messageId, 'a0002');
  controller.dispose('test');
});

test('a tail re-read while the reader is detached keeps the window and the anchor, and records newer activity', async () => {
  const renders = [];
  const newer = [];
  const controller = Controller.createConversationTimelineController({
    sessionId: 'detached-prime',
    render: window => renders.push(titles(window)),
    onNewerAvailable: info => newer.push(info.source),
  });
  controller.activate({});
  controller.deliverPage(page([1, 2], { hasOlder: true, hasNewer: true }), { requestContext: { direction: 'around' } });
  controller.setAnchor({ messageId: 'a0001', pixelOffset: 27, followTail: false });
  controller.suspend();
  // The session grew while hidden: the tail re-read is far past this window.
  const result = controller.deliverPage(page([10, 11]));
  assert.equal(result.detached, true);
  assert.equal(result.renderWindow, null);
  assert.deepEqual(newer, ['page']);
  assert.equal(controller.store.turnIdForKey('a0001'), 't0001', 'the resident turns are still there');
  controller.resume({});
  assert.deepEqual(renders.at(-1), ['t0001', 't0002'], 'the reader stays where they were');
  assert.equal(controller.diagnostics().anchor.followTail, false);
  assert.equal(controller.diagnostics().anchorFallbackCount, 0);
  assert.equal(controller.hasNewer(), true);
  controller.dispose('test');
});

test('a forced prime (the Latest affordance) does replace the detached window', () => {
  const renders = [];
  const controller = Controller.createConversationTimelineController({
    sessionId: 'forced-prime', render: window => renders.push(titles(window)),
  });
  controller.activate({});
  controller.deliverPage(page([1, 2], { hasNewer: true }), { requestContext: { direction: 'around' } });
  controller.setAnchor({ messageId: 'a0001', followTail: false });
  const result = controller.deliverPage(page([10, 11]), { requestContext: { direction: 'prime', force: true } });
  assert.equal(result.accepted, true);
  assert.deepEqual(renders.at(-1), ['t0010', 't0011']);
  controller.dispose('test');
});

test('a tail re-read at the tail (anchor follows, no newer) is the normal prime', () => {
  const renders = [];
  const controller = Controller.createConversationTimelineController({
    sessionId: 'tail-prime', render: window => renders.push(titles(window)),
  });
  controller.activate({});
  controller.deliverPage(page([1, 2]));
  controller.deliverPage(page([10, 11]));
  assert.deepEqual(renders.at(-1), ['t0010', 't0011']);
  controller.dispose('test');
});

test('live rows are not folded into a detached window; they count as newer activity', () => {
  const renders = [];
  const unseen = [];
  const newer = [];
  const controller = Controller.createConversationTimelineController({
    sessionId: 'detached-live', render: window => renders.push(window),
    onUnseenNew: info => unseen.push(info.turnId),
    onNewerAvailable: info => newer.push(info.source),
  });
  controller.activate({});
  controller.deliverPage(page([1, 2], { hasNewer: true }), { requestContext: { direction: 'around' } });
  const rendersBefore = renders.length;
  const delivery = controller.deliverLive({ turnId: '', stableKey: 'live-1', kind: 'assistant_progress', text: 'streaming', createdAtMs: 9000 });
  assert.equal(delivery.deferred, true);
  assert.equal(delivery.changed, false);
  assert.equal(controller.store.turnById('t0002').entries[0].text, 'answer 2', 'old turn 2 is untouched');
  const prompt = controller.deliverLive({ turnId: 'new-turn', stableKey: 'p', kind: 'user_prompt', provenance: 'human', text: 'next', createdAtMs: 9001 });
  assert.equal(prompt.deferred, true);
  assert.equal(controller.store.turnById('new-turn'), null, 'no provisional card after a hole');
  assert.equal(renders.length, rendersBefore);
  assert.deepEqual(unseen, [null, 'new-turn']);
  assert.deepEqual(newer, ['live', 'live']);
  assert.equal(controller.diagnostics().newerActivityCount, 2);
  controller.dispose('test');
});

test('a live row never evicts the turn the reader is on', () => {
  const controller = Controller.createConversationTimelineController({
    sessionId: 'evict-anchor', storeOptions: { maxResidentTurns: 3 }, render: () => {},
  });
  controller.activate({});
  controller.deliverPage(page([1, 2, 3]));
  controller.setAnchor({ messageId: 'a0001', followTail: false });
  controller.deliverLive({ turnId: 'brand-new', stableKey: 'p', kind: 'user_prompt', provenance: 'human', text: 'next', createdAtMs: 999999 });
  assert.ok(controller.store.turnById('t0001'), 'the anchor turn survives');
  controller.dispose('test');
});

test('abortLanes aborts every lane except the named prefix; a stale older page is not-adjacent', async () => {
  const signals = {};
  const controller = Controller.createConversationTimelineController({
    sessionId: 'jump-abort',
    render: () => {},
    fetchPage: ({ lane, signal }) => { signals[lane] = signal; return new Promise(() => {}); },
  });
  controller.activate({});
  controller.deliverPage(page([900, 901], { hasOlder: true }));
  const staleCursor = controller.oldestCursor();
  void controller.requestPage('older:x', { cursor: staleCursor, direction: 'older' });
  void controller.requestPage('around:t0050', { around: 't0050', direction: 'around' });
  controller.abortLanes('around');
  assert.equal(signals['older:x'].aborted, true);
  assert.equal(signals['around:t0050'].aborted, false);
  controller.deliverPage(page([50, 51], { hasOlder: true, hasNewer: true }), { requestContext: { direction: 'around' } });
  const late = controller.deliverPage(page([890, 891]), { requestContext: { direction: 'older', edge: staleCursor } });
  assert.equal(late.accepted, false);
  assert.equal(late.reason, 'not-adjacent');
  assert.deepEqual(controller.store.turnWindow().map(item => item.turnId), ['t0050', 't0051']);
  controller.dispose('test');
});

test('abortLanes leaves the tail (latest) lane alone; a jump cannot turn an in-flight prime into a failure', () => {
  const signals = {};
  const controller = Controller.createConversationTimelineController({
    sessionId: 'jump-spares-latest', render: () => {},
    fetchPage: ({ lane, signal }) => { signals[lane] = signal; return new Promise(() => {}); },
  });
  controller.activate({});
  void controller.requestPage('latest', { direction: 'prime' });
  void controller.requestPage('older:x', { cursor: 'c', direction: 'older' });
  controller.abortLanes('');
  assert.equal(signals.latest.aborted, false, 'the tail read survives (the detached anchor makes it harmless)');
  assert.equal(signals['older:x'].aborted, true);
  controller.dispose('test');
});

test('a detached tail page of another generation is rejected without clearing or moving the anchor; around keeps the place', () => {
  const controller = Controller.createConversationTimelineController({ sessionId: 'detached-generation', render: () => {} });
  controller.activate({});
  controller.deliverPage(page([1, 2, 3], { generation: '2', hasNewer: true }), { requestContext: { direction: 'around' } });
  controller.setAnchor({ turnId: 't0002', followTail: false });
  const rejected = controller.deliverPage(page([10, 11], { generation: '3' }), { requestContext: { direction: 'prime' } });
  assert.deepEqual([rejected.accepted, rejected.reason, rejected.anchorTurnId], [false, 'generation-mismatch', 't0002']);
  assert.equal(controller.diagnostics().residentTurnCount, 3, 'the window was not cleared');
  assert.deepEqual(controller.diagnostics().anchor, { messageId: null, turnId: 't0002', pixelOffset: 0, followTail: false });
  assert.equal(controller.diagnostics().generation, '2', 'the stored generation did not move');
  // The re-prime around the anchor turn lands on the new generation and keeps the reader off the tail.
  const around = controller.deliverPage(page([2, 3], { generation: '3', hasNewer: true }), { requestContext: { direction: 'around' } });
  assert.equal(around.accepted, true);
  assert.equal(controller.diagnostics().generation, '3');
  assert.equal(controller.diagnostics().anchor.followTail, false);
  assert.equal(controller.diagnostics().anchor.turnId, 't0002');
  // A forced prime (Latest) still resets to the tail on a new generation.
  const latest = controller.deliverPage(page([20, 21], { generation: '4' }), { requestContext: { direction: 'prime', force: true } });
  assert.equal(latest.accepted, true);
  assert.equal(controller.diagnostics().anchor.followTail, true);
  controller.dispose('test');
});

test('no page is fetched while the controller is suspended, and the lifecycle hook tells the lanes', async () => {
  const fetches = [];
  const lifecycle = [];
  const controller = Controller.createConversationTimelineController({
    sessionId: 'hidden-fetch', render: () => {},
    fetchPage: request => { fetches.push(request.lane); return Promise.resolve(page([1])); },
    onLifecycle: state => lifecycle.push(state),
  });
  controller.activate({});
  controller.suspend();
  const refused = await controller.requestPage('older:c', { cursor: 'c', direction: 'older' });
  assert.equal(refused.accepted, false);
  assert.deepEqual(fetches, []);
  controller.resume({});
  assert.deepEqual(lifecycle, ['active', 'suspended', 'active']);
  await controller.requestPage('latest', {});
  assert.deepEqual(fetches, ['latest']);
  controller.dispose('test');
});

test('projection revisions expose one completion barrier', async () => {
  const projection = deferred();
  const controller = Controller.createConversationTimelineController({
    sessionId: 'projection-barrier', render: () => projection.promise,
  });
  const window = controller.activate({});
  let completed = false;
  const waiting = controller.waitForProjection(window.revision).then(result => { completed = true; return result; });
  await Promise.resolve();
  assert.equal(completed, false);
  projection.resolve({ committed: true, revision: window.revision });
  assert.deepEqual(await waiting, { committed: true, revision: window.revision });
});

test('refresh debt remains dormant while suspended and re-arms once on resume', () => {
  const timers = [];
  const refreshes = [];
  const controller = Controller.createConversationTimelineController({
    sessionId: 'lifecycle-refresh',
    setTimer(callback, delay) {
      const timer = { callback, delay, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) { timer.cleared = true; },
    onRefreshDebt(debt) { refreshes.push(debt); },
  });
  controller.activate({});
  controller.scheduleRefresh({ reason: 'row-import-pending', retryAfterMs: 750 });
  assert.equal(timers.length, 1);
  controller.suspend();
  assert.equal(timers[0].cleared, true);
  timers[0].callback();
  assert.equal(refreshes.length, 0);
  assert.equal(controller.diagnostics().refreshDebt.reason, 'row-import-pending');
  controller.resume({});
  assert.equal(timers.length, 2);
  timers[1].callback();
  assert.deepEqual(refreshes, [{ reason: 'row-import-pending', retryAfterMs: 750 }]);
  assert.equal(controller.diagnostics().refreshDebt, null);
  assert.equal(controller.diagnostics().hiddenRetryFireCount, 0);
});

test('request lanes coalesce duplicates and do not cross-cancel', async () => {
  const pending = new Map();
  const calls = [];
  const controller = Controller.createConversationTimelineController({
    sessionId: 's1', instanceId: 1,
    fetchPage: ({ lane, signal }) => {
      calls.push({ lane, signal });
      const task = deferred();
      pending.set(lane, task);
      return task.promise;
    },
  });
  controller.activate({});
  const latestA = controller.requestPage('latest');
  const latestB = controller.requestPage('latest');
  const older = controller.requestPage('older:cursor-a', { direction: 'older' });
  assert.equal(latestA, latestB);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].signal.aborted, false);
  assert.equal(calls[1].signal.aborted, false);
  pending.get('latest').resolve(page([2, 3], { hasOlder: true }));
  pending.get('older:cursor-a').resolve(page([1, 2], { hasOlder: false }));
  await Promise.all([latestA, older]);
  assert.deepEqual(controller.diagnostics().requestLanes, {});
  assert.equal(controller.diagnostics().pendingRequestCount, 0);
});

test('new same-lane request aborts the older sequence after explicit replacement', async () => {
  const tasks = [];
  const controller = Controller.createConversationTimelineController({
    sessionId: 's2', instanceId: 1,
    fetchPage: ({ signal }) => { const task = deferred(); tasks.push({ ...task, signal }); return task.promise; },
  });
  controller.activate({});
  const first = controller.requestPage('latest');
  const second = controller.requestPage('latest', { replace: true });
  assert.equal(tasks[0].signal.aborted, true);
  tasks[0].resolve(page([1]));
  tasks[1].resolve(page([2]));
  await Promise.all([first, second]);
  assert.equal(controller.store.turnById('t0001'), null);
  assert.equal(controller.store.turnById('t0002').ordinal, 2);
});

test('suspend aborts requests without compacting while resume can render again', async () => {
  const task = deferred();
  let signal;
  const renders = [];
  const controller = Controller.createConversationTimelineController({
    sessionId: 's3', instanceId: 1,
    fetchPage: (request) => { signal = request.signal; return task.promise; },
    render: window => renders.push(window),
  });
  controller.activate({});
  controller.deliverPage(page([1]));
  controller.requestPage('latest');
  controller.suspend('hidden');
  assert.equal(signal.aborted, true);
  assert.equal(controller.diagnostics().lifecycle, 'suspended');
  const renderCount = renders.length;
  controller.deliverLive({ turnId: 't0001', stableKey: 'a-live', kind: 'assistant_progress', text: 'more' });
  assert.equal(renders.length, renderCount, 'a suspended surface projects nothing');
  controller.resume({});
  assert.ok(renders.length > renderCount);
  assert.match(renders.at(-1).turns[0].entries[0].text, /more/, 'the live row was kept in the store meanwhile');
});

test('dispose releases requests, timers, store, and registry entry, and tells the owner', () => {
  const disposed = [];
  const registry = Controller.createConversationTimelineRegistry();
  const controller = registry.getOrCreate('s4', 9, { onDispose: info => disposed.push(info.reason) });
  controller.activate({});
  controller.deliverPage(page([1]));
  registry.dispose('s4', 'tab-destroyed');
  assert.equal(registry.diagnostics().controllerCount, 0);
  assert.equal(controller.diagnostics().residentTurnCount, 0);
  assert.deepEqual(disposed, ['tab-destroyed']);
  assert.throws(() => controller.deliverLive({ stableKey: 'late', kind: 'assistant_final', text: 'x' }), /disposed/);
});

test('identical synced delivery owns one deadline through the controller', () => {
  let now = 1_000;
  const timers = [];
  const controller = Controller.createConversationTimelineController({
    sessionId: 's5', instanceId: 1, now: () => now,
    setTimer(callback, delay) { const timer = { callback, deadline: now + delay, cleared: false }; timers.push(timer); return timer; },
    clearTimer(timer) { timer.cleared = true; },
  });
  controller.activate({});
  controller.transitionLoading({ state: 'synced', message: 'Up to date' });
  now = 1_900;
  controller.transitionLoading({ state: 'synced', message: 'Up to date' });
  assert.equal(timers.length, 1);
  assert.equal(controller.diagnostics().statusTimer.deadline, 2_800);
  now = 2_800;
  timers[0].callback();
  assert.equal(controller.diagnostics().loadingState, 'idle');
});

test('request results preserve the source page and publish the window turns', async () => {
  const sourcePage = page([1, 2]);
  const controller = Controller.createConversationTimelineController({
    sessionId: 's6', instanceId: 1, fetchPage: async () => ({ ...sourcePage, sourcePage }),
  });
  controller.activate({});
  const result = await controller.requestPage('latest');
  assert.equal(result.sourcePage, sourcePage);
  assert.deepEqual(titles(result.renderWindow), ['t0001', 't0002']);
  assert.deepEqual(result.changedTurnIds.sort(), ['t0001', 't0002']);
});

test('a live row re-publishes the window naming the changed turn, and reports unseen activity when anchored', () => {
  const renders = [];
  const contexts = [];
  const unseen = [];
  const controller = Controller.createConversationTimelineController({
    sessionId: 's7', instanceId: 1, maxTurns: 2,
    render: (window, context) => { renders.push(window); contexts.push(context); },
    onUnseenNew: result => unseen.push(result.turnId),
  });
  controller.activate({});
  controller.deliverPage(page([1, 2]));
  controller.setAnchor({ messageId: 'a0001', pixelOffset: 0, followTail: false });
  const delivery = controller.deliverLive({ turnId: 't0002', stableKey: 'live-1', kind: 'assistant_progress', text: 'live text' });
  assert.equal(delivery.accepted, true);
  assert.equal(delivery.changed, true);
  assert.equal(delivery.renderWindow.turns.length, 2, 'bounded by maxTurns');
  assert.deepEqual(contexts.at(-1).changedTurnIds, ['t0002']);
  assert.equal(contexts.at(-1).reason, 'live');
  assert.deepEqual(unseen, ['t0002']);
  const noop = controller.deliverLive({ turnId: 't0002', stableKey: 'a0002', kind: 'assistant_final', text: 'answer 2' });
  assert.equal(noop.changed, false, 'a row the server already folded is a duplicate, not a re-render');
  assert.equal(renders.length, contexts.length);
});

test('hydration replaces the served text in the store and republishes', () => {
  const renders = [];
  const controller = Controller.createConversationTimelineController({
    sessionId: 's8', render: window => renders.push(window),
  });
  controller.activate({});
  controller.deliverPage(page([1]));
  const before = renders.length;
  assert.equal(controller.hydrateRecord('a0001', 'the full text'), true);
  assert.equal(renders.length, before + 1);
  assert.equal(renders.at(-1).turns[0].entries[0].text, 'the full text');
  assert.equal(controller.hydrateRecord('missing', 'x'), false);
});

// A stale async landing (an elided `entries=` expansion, an overflow `message-content` hydration)
// has to ask "is my controller still the current one for this session?" WITHOUT creating or
// adopting one: a lookup that mints a controller would let an obsolete row re-own the session and
// displace the live replacement surface.
test('the registry exposes a non-allocating get(sessionId) lookup', () => {
  const registry = Controller.createConversationTimelineRegistry();
  assert.equal(typeof registry.get, 'function',
    'registry.get(sessionId) is the non-allocating lookup the stale-landing guards need');

  assert.equal(registry.get('lookup-sid'), null, 'a lookup never mints a controller');
  assert.equal(registry.diagnostics().controllerCount, 0, 'and never counts one');

  const created = registry.getOrCreate('lookup-sid', 7, {});
  assert.strictEqual(registry.get('lookup-sid'), created, 'the exact controller object');
  assert.strictEqual(registry.get('  lookup-sid  '), created, 'the lookup normalizes the session id');
  assert.equal(registry.diagnostics().controllerCount, 1);

  registry.dispose('lookup-sid', 'tab-destroyed');
  assert.equal(registry.diagnostics().controllerCount, 0);
  assert.equal(registry.get('lookup-sid'), null, 'a disposed session has no current controller');
  assert.equal(registry.diagnostics().controllerCount, 0, 'and a lookup never resurrects one');

  const first = registry.getOrCreate('lookup-sid', 7, {});
  const replacement = registry.getOrCreate('lookup-sid', 8, {});
  assert.notStrictEqual(replacement, first, 'a new surface instance replaces the controller');
  assert.equal(first.diagnostics().lifecycle, 'disposed');
  assert.strictEqual(registry.get('lookup-sid'), replacement, 'get returns the replacement');
  assert.equal(registry.diagnostics().controllerCount, 1);
  registry.dispose('lookup-sid', 'test');
});

// The Conversation tab's async hydration landings are owned by createConversationHydrationActions: a
// landing may write back only into the EXACT turn object it started for, and a genuine failure of the
// landing's own work must still be reported. These tests pin that boundary from the caller's side —
// the registry, the controller, the store and the row are the real ones.
test('hydration actions report a render failure their own expansion caused (self-replacement is not staleness)', async () => {
  assert.equal(typeof Controller.createConversationHydrationActions, 'function',
    'the controller module exports the hydration-actions factory');
  const sid = 'hydration-actions-self-replace';
  const cursor = 'hyd-self|00001|b';
  const sentinelError = new Error('render exploded after the entries landed');
  const registry = Controller.createConversationTimelineRegistry();
  const controller = registry.getOrCreate(sid, 1, {
    render: (projectionWindow, context) => {
      if (context?.reason === 'entries-expanded') throw sentinelError;
      return { committed: true, revision: projectionWindow.revision };
    },
  });
  try {
    controller.activate({});
    controller.deliverPage({
      ...page([1]),
      turns: [{ ...turn(1), turnId: 't1', elided: { count: 1, bytes: 50, entriesCursor: cursor } }],
    });
    assert.ok(controller.store.turnById('t1').elided, 'the resident turn is the elided one');
    assert.strictEqual(registry.get(sid), controller, 'the registry holds this controller as current');

    const row = { disabled: true, textContent: 'Loading 1 entry…' };
    const reports = [];
    const actions = Controller.createConversationHydrationActions({
      sessionId: sid,
      getController: () => registry.get(sid),
      fetchEntries: async () => [
        { kind: 'answer', stableKeys: ['hyd-self-earlier'], text: 'an earlier answer', createdAtMs: 1001, final: false, hiddenReasoningCount: 0 },
      ],
      reportError: (...args) => reports.push(args),
    });

    await actions.expandEntries({ turnId: 't1', entriesCursor: cursor, row });

    assert.equal(controller.store.turnById('t1')._expanded, true,
      'the expansion itself landed in the store: its own write is what makes the captured turn object stale');
    assert.equal(reports.length, 1, 'the render failure is reported exactly once');
    assert.strictEqual(reports[0][0], sentinelError, 'with the EXACT error object the render callback threw');
    assert.equal(reports[0][1], 't1', 'and the raw turn id');
    assert.equal(row.disabled, false, 'the row is re-armed');
    assert.equal(row.textContent, 'Could not load entries. Retry', 'with the existing retry copy');
  } finally {
    registry.dispose(sid, 'test');
  }
});

test('hydration actions preserve a raw missing turn id when no controller is current', async () => {
  const row = { disabled: true, textContent: 'Loading 1 entry…' };
  const reports = [];
  let fetches = 0;
  const actions = Controller.createConversationHydrationActions({
    sessionId: 'hydration-actions-unowned',
    getController: () => null,
    fetchEntries: async () => { fetches += 1; return []; },
    reportError: (...args) => reports.push(args),
  });

  await actions.expandEntries({ entriesCursor: 'hyd-unowned|00001|b', row });

  assert.equal(fetches, 0, 'with no controller nothing is fetched');
  assert.equal(reports.length, 1, 'the unowned failure is reported, not silently dropped');
  assert.equal(reports[0].length, 2, 'the reporter is called as (error, turnId)');
  assert.equal(reports[0][1], undefined,
    'the RAW missing turn id is preserved: undefined, never coerced to null');
  assert.ok(reports[0][0] instanceof Error, 'the reported value is an Error');
  assert.equal(reports[0][0].message, 'conversation timeline unavailable');
  assert.equal(row.disabled, false, 'the row is re-armed');
  assert.equal(row.textContent, 'Could not load entries. Retry', 'with the existing retry copy');
});

test('hydration actions expand a turn whose explicit turn id is numeric 0', async () => {
  const sid = 'hydration-actions-numeric-zero';
  const cursor = 'hyd-zero|00001|b';
  const registry = Controller.createConversationTimelineRegistry();
  const controller = registry.getOrCreate(sid, 1, {
    render: projectionWindow => ({ committed: true, revision: projectionWindow.revision }),
  });
  try {
    controller.activate({});
    controller.deliverPage({
      ...page([1]),
      turns: [{ ...turn(1), turnId: '0', elided: { count: 1, bytes: 50, entriesCursor: cursor } }],
    });
    assert.equal(controller.store.turnById('0').turnId, '0', 'the store holds the normalized string id');

    const row = { disabled: true, textContent: 'Loading 1 entry…' };
    const cursors = [];
    const reports = [];
    const actions = Controller.createConversationHydrationActions({
      sessionId: sid,
      getController: () => registry.get(sid),
      fetchEntries: async cursorArgument => {
        cursors.push(cursorArgument);
        return [{ kind: 'answer', stableKeys: ['hyd-zero-earlier'], text: 'an earlier answer', createdAtMs: 1001, final: false, hiddenReasoningCount: 0 }];
      },
      reportError: (...args) => reports.push(args),
    });

    await actions.expandEntries({ turnId: 0, entriesCursor: cursor, row });

    assert.deepEqual(cursors, [cursor], 'the entries cursor reached the fetcher');
    assert.deepEqual(reports, [], 'numeric 0 is a real turn id, not a missing one');
    const settled = controller.store.turnById('0');
    assert.equal(settled.elided, undefined, 'the elided marker is consumed');
    assert.equal(settled._expanded, true);
    assert.deepEqual(settled.entries.map(entry => (entry.stableKeys || [entry.stableKey])[0]),
      ['hyd-zero-earlier', 'a0001'], 'both entries, in position order');
    assert.equal(row.disabled, true, 'the row was never re-armed: the landing succeeded');
  } finally {
    registry.dispose(sid, 'test');
  }
});
