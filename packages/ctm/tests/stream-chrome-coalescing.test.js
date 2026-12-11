'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { extractFunctionSource } = require('./helpers/source-slice');

const indexPath = path.join(__dirname, '..', 'public', 'index.html');
const html = readDashboardClientSource(path.join(__dirname, '..'));

function sourceBetween(startMarker, endMarker) {
  const functionName = /function\s+([A-Za-z_$][\w$]*)/.exec(startMarker)?.[1];
  if (functionName) return extractFunctionSource(html, functionName, { kind: 'function' }).text;
  const start = html.indexOf(startMarker);
  const end = html.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `missing source range ${startMarker}`);
  return html.slice(start, end);
}

function loadOutputScheduler() {
  const declarations = [
    'STREAM_CHROME_OUTPUT_FLOW_WINDOW_MS',
    'STREAM_CHROME_OUTPUT_ORDER_MIN_INTERVAL_MS',
    'STREAM_CHROME_OUTPUT_QUIET_TRAILING_MS',
  ].map(name => html.match(new RegExp(`const ${name}\\s*=\\s*\\d+\\s*;`))?.[0] || '').join('\n');
  return new Function(
    `${declarations}
    ${extractFunctionSource(html, '_createOutputOrderingScheduler', { kind: 'function' }).text}
    return {
      create: _createOutputOrderingScheduler,
      flowWindowMs: STREAM_CHROME_OUTPUT_FLOW_WINDOW_MS,
      minIntervalMs: STREAM_CHROME_OUTPUT_ORDER_MIN_INTERVAL_MS,
      quietTrailingMs: STREAM_CHROME_OUTPUT_QUIET_TRAILING_MS,
    };`
  )();
}

function fakeClock() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();
  return {
    now: () => now,
    setTimeout(fn, delay) {
      const id = nextId++;
      tasks.set(id, { at: now + Math.max(0, Number(delay) || 0), fn });
      return id;
    },
    clearTimeout(id) {
      tasks.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = Array.from(tasks.entries())
          .filter(([, task]) => task.at <= target)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        tasks.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = target;
    },
    pending: () => tasks.size,
  };
}

test('output-driven ordering coalesces to 500ms and trails quiet by at most 1s', () => {
  const api = loadOutputScheduler();
  const clock = fakeClock();
  const renders = [];
  const statuses = [];
  const scheduler = api.create({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    renderOrdering: reason => renders.push({ at: clock.now(), reason }),
    refreshStatus: sessionId => statuses.push({ at: clock.now(), sessionId }),
  });

  for (let elapsed = 0; elapsed < 10_000; elapsed += 100) {
    scheduler.noteOutput('s1');
    clock.advance(100);
  }
  const quietAt = clock.now();
  clock.advance(api.quietTrailingMs);

  assert.equal(statuses.length, 100, 'badges remain immediate per output update');
  assert.ok(renders.length <= 25, `expected <=25 ordering renders, got ${renders.length}`);
  for (let i = 1; i < renders.length; i += 1) {
    assert.ok(
      renders[i].at - renders[i - 1].at >= api.minIntervalMs,
      `ordering renders were ${renders[i].at - renders[i - 1].at}ms apart`,
    );
  }
  const trailing = renders.filter(entry => entry.at >= quietAt).at(-1);
  assert.ok(trailing, 'expected a trailing ordering render');
  assert.ok(trailing.at - quietAt <= api.quietTrailingMs);
  assert.equal(api.flowWindowMs, 2000);
});

test('stream chrome kill switch restores immediate legacy output ordering call', () => {
  const source = extractFunctionSource(html, '_scheduleOutputDrivenSessionListRender', { kind: 'function' }).text;
  let legacyRenders = 0;
  let scheduled = 0;
  const api = new Function(
    '_streamChromeCoalesceEnabled',
    'renderSessionList',
    '_outputOrderingScheduler',
    `${source}
    return _scheduleOutputDrivenSessionListRender;`,
  )(
    () => false,
    () => { legacyRenders += 1; },
    { noteOutput() { scheduled += 1; } },
  );

  api('s1');
  assert.equal(legacyRenders, 1);
  assert.equal(scheduled, 0);
});

test('quiet trailing ordering runs while terminal owns input without delaying status', () => {
  const api = loadOutputScheduler();
  const clock = fakeClock();
  const renders = [];
  let statuses = 0;
  const scheduler = api.create({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    canRenderOrdering: () => false,
    renderOrdering: reason => renders.push({ at: clock.now(), reason }),
    refreshStatus: () => { statuses += 1; },
  });

  scheduler.noteOutput('s1');
  clock.advance(api.quietTrailingMs - 1);
  assert.equal(statuses, 1);
  assert.deepEqual(renders, []);

  clock.advance(1);
  assert.deepEqual(renders, [{ at: api.quietTrailingMs, reason: 'quiet' }]);
});

function loadTabPatcher() {
  return new Function(
    `${sourceBetween(
      'function _patchKeyedTabUnits(',
      '\nlet _renderTabsTimer',
    )}
    return _patchKeyedTabUnits;`
  )();
}

function fakeContainer() {
  const container = {
    children: [],
    get firstChild() {
      return this.children[0] || null;
    },
    get firstElementChild() {
      return this.children[0] || null;
    },
    insertBefore(node, before) {
      const oldIndex = this.children.indexOf(node);
      if (oldIndex >= 0) this.children.splice(oldIndex, 1);
      const index = before ? this.children.indexOf(before) : -1;
      this.children.splice(index >= 0 ? index : this.children.length, 0, node);
      node.parentNode = this;
      return node;
    },
    replaceChild(next, previous) {
      const index = this.children.indexOf(previous);
      assert.ok(index >= 0);
      this.children[index] = next;
      previous.parentNode = null;
      next.parentNode = this;
      return previous;
    },
    removeChild(node) {
      const index = this.children.indexOf(node);
      if (index >= 0) this.children.splice(index, 1);
      node.parentNode = null;
      return node;
    },
  };
  return container;
}

function fakeTabNode(key, creates) {
  return {
    key,
    parentNode: null,
    visualHash: '',
    created: creates,
    get nextElementSibling() {
      if (!this.parentNode) return null;
      const index = this.parentNode.children.indexOf(this);
      return index >= 0 ? this.parentNode.children[index + 1] || null : null;
    },
  };
}

test('keyed tabs preserve nodes across visual changes and replace only structural changes', () => {
  const patch = loadTabPatcher();
  const container = fakeContainer();
  let creates = 0;
  let visualPatches = 0;
  const createNode = unit => fakeTabNode(unit.key, ++creates);
  const patchVisual = (node, unit) => {
    visualPatches += 1;
    node.visualHash = unit.visualHash;
  };

  patch(container, [
    { key: 'a', structuralHash: 'a:one', visualHash: 'idle' },
    { key: 'b', structuralHash: 'b:one', visualHash: 'idle' },
  ], createNode, patchVisual);
  const [firstA, firstB] = container.children;

  patch(container, [
    { key: 'a', structuralHash: 'a:one', visualHash: 'running' },
    { key: 'b', structuralHash: 'b:one', visualHash: 'idle' },
  ], createNode, patchVisual);
  assert.equal(container.children[0], firstA);
  assert.equal(container.children[1], firstB);
  assert.equal(firstA.visualHash, 'running');
  assert.equal(creates, 2);

  patch(container, [
    { key: 'a', structuralHash: 'a:renamed', visualHash: 'running' },
    { key: 'b', structuralHash: 'b:one', visualHash: 'waiting' },
  ], createNode, patchVisual);
  assert.notEqual(container.children[0], firstA);
  assert.equal(container.children[1], firstB);
  assert.equal(firstB.visualHash, 'waiting');
  assert.equal(creates, 3);
  assert.ok(visualPatches >= 4);
});

test('keyed tab reorder is linear and preserves all existing nodes', () => {
  const patch = loadTabPatcher();
  const container = fakeContainer();
  let creates = 0;
  let inserts = 0;
  const originalInsertBefore = container.insertBefore;
  container.insertBefore = function(...args) {
    inserts += 1;
    return originalInsertBefore.apply(this, args);
  };
  const createNode = unit => fakeTabNode(unit.key, ++creates);
  const units = Array.from({ length: 200 }, (_, index) => ({
    key: `s${index}`,
    structuralHash: `s${index}:one`,
    visualHash: 'idle',
  }));
  patch(container, units, createNode, () => {});
  const firstNodes = new Map(container.children.map(node => [node.key, node]));
  inserts = 0;
  const reversed = units.slice().reverse();
  patch(container, reversed, createNode, () => {});

  assert.deepEqual(container.children.map(node => node.key), reversed.map(unit => unit.key));
  assert.equal(creates, 200);
  assert.ok(inserts <= 200, `expected at most one move per tab, got ${inserts}`);
  for (const node of container.children) assert.equal(node, firstNodes.get(node.key));
});

test('stream chrome kill switch dispatches renderTabs to the untouched legacy renderer', () => {
  const source = sourceBetween(
    'function renderTabs(force)',
    '\n// Option B: in single-pane mode',
  );
  const calls = [];
  const render = new Function(
    '_streamChromeCoalesceEnabled',
    '_renderTabsLegacy',
    `${source}
    return renderTabs;`,
  )(
    () => false,
    force => {
      calls.push(force);
      return 'legacy';
    },
  );

  assert.equal(render(true), 'legacy');
  assert.deepEqual(calls, [true]);
});

function loadSweepPolicy() {
  return new Function(
    `${['_streamChromeWriterHealthHasObligations', '_streamChromeShouldRunWriterHealthSweep', '_streamChromeShouldRunStatusSweep']
      .map(name => extractFunctionSource(html, name, { kind: 'function' }).text).join('\n')}
    return {
      hasObligations: _streamChromeWriterHealthHasObligations,
      shouldRun: _streamChromeShouldRunWriterHealthSweep,
      shouldRunStatus: _streamChromeShouldRunStatusSweep,
    };`
  )();
}

test('hidden sweep policy skips idle work, preserves queued writes, and ignores retired activation recovery state', () => {
  const policy = loadSweepPolicy();
  const idle = { writer: { queue: '', scheduled: false, _chunking: false, followMode: true } };
  assert.equal(policy.shouldRunStatus(true, true), false);
  assert.equal(policy.shouldRun(idle, true, true), false);
  assert.equal(policy.shouldRun(idle, true, false), true, 'kill switch restores legacy sweep');
  assert.equal(policy.shouldRun({ writer: { queue: 'bytes', followMode: true } }, true, true), true);
  assert.equal(policy.shouldRun({
    writer: { queue: '', followMode: true },
    _activationHealPending: 1,
  }, true, true), false);
  assert.equal(policy.shouldRun({
    writer: { queue: '', followMode: false, _userScrollLocked: true },
  }, true, true), true);
});

function loadQueueHelpers() {
  return new Function(
    `${['_queueBarRenderSignature', '_createQueueBarRenderController']
      .map(name => extractFunctionSource(html, name, { kind: 'function' }).text).join('\n')}
    return {
      signature: _queueBarRenderSignature,
      createController: _createQueueBarRenderController,
    };`
  )();
}

test('queue bar signature covers active view, revision, status, waiting, and items', () => {
  const { signature } = loadQueueHelpers();
  const base = {
    sessionId: 's1',
    revision: 4,
    mode: 'manual',
    status: 'running',
    currentIndex: 0,
    waitingMessage: '',
    waitingReason: '',
    items: [{ id: 'i1', status: 'pending', title: 'One', text: 'body', type: 'inline' }],
  };
  const original = signature('s1', false, base);
  const variants = [
    ['s2', false, base],
    ['s1', true, base],
    ['s1', false, { ...base, revision: 5 }],
    ['s1', false, { ...base, mode: 'auto' }],
    ['s1', false, { ...base, status: 'paused' }],
    ['s1', false, { ...base, currentIndex: 1 }],
    ['s1', false, { ...base, waitingMessage: 'wait' }],
    ['s1', false, { ...base, waitingReason: 'approval' }],
    ['s1', false, { ...base, items: [{ ...base.items[0], status: 'sent' }] }],
  ];
  for (const args of variants) assert.notEqual(signature(...args), original);
});

test('queue bar controller coalesces 100ms and immediate renders cancel stale work', () => {
  const { createController } = loadQueueHelpers();
  const clock = fakeClock();
  let signature = 'a';
  const renders = [];
  const controller = createController({
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    signature: () => signature,
    render: () => renders.push({ at: clock.now(), signature }),
  });

  controller.request();
  signature = 'b';
  controller.request();
  clock.advance(99);
  assert.equal(renders.length, 0);
  clock.advance(1);
  assert.deepEqual(renders, [{ at: 100, signature: 'b' }]);

  signature = 'c';
  controller.request();
  signature = 'expanded';
  controller.flushNow();
  assert.equal(renders.at(-1).signature, 'expanded');
  clock.advance(100);
  assert.equal(renders.filter(entry => entry.signature === 'c').length, 0);
});

test('queue bar kill switch calls the legacy renderer synchronously', () => {
  const source = sourceBetween(
    'function renderQueueBar(',
    '\nconst _queueBarRenderController',
  );
  let legacy = 0;
  let coalesced = 0;
  const render = new Function(
    '_streamChromeCoalesceEnabled',
    '_renderQueueBarNow',
    '_queueBarRenderController',
    `${source}
    return renderQueueBar;`,
  )(
    () => false,
    () => { legacy += 1; },
    {
      request() { coalesced += 1; },
      flushNow() { coalesced += 1; },
    },
  );

  render();
  assert.equal(legacy, 1);
  assert.equal(coalesced, 0);
});

// --- tab navigation refresh: one pending rAF slot ---
function loadTabNavRefresh() {
  // The pending slot is a top-level `let`, so it is not part of the extracted function text.
  const declaration = html.match(/let\s+_tabNavRefreshPending\s*=\s*null\s*;/)?.[0] || '';
  // The report-only counters and their snapshot/reset helpers likewise live outside the
  // extracted function, next to the pending slot.
  const statsDeclaration = html.match(/const\s+_tabNavStats\s*=\s*\{[^}]*\}\s*;/)?.[0] || '';
  const source = extractFunctionSource(html, 'scheduleTabNavigationRefresh', { kind: 'function' }).text;
  const snapshotSource = extractFunctionSource(html, '_tabNavStatsSnapshot', { kind: 'function' }).text;
  const resetSource = extractFunctionSource(html, '_tabNavStatsReset', { kind: 'function' }).text;
  return new Function(
    'document',
    'state',
    'requestAnimationFrame',
    'scrollActiveTabIntoView',
    'updateTabNavigationState',
    'performance',
    `let _tabbarAutoScrollSelectionId = null;
    let _tabbarScrollInteractionEpoch = 0;
    ${declaration}
    ${statsDeclaration}
    ${source}
    ${snapshotSource}
    ${resetSource}
    return {
      schedule: scheduleTabNavigationRefresh,
      bumpEpoch() { _tabbarScrollInteractionEpoch += 1; },
      autoScrollId: () => _tabbarAutoScrollSelectionId,
      epoch: () => _tabbarScrollInteractionEpoch,
      stats: _tabNavStatsSnapshot,
      resetStats: _tabNavStatsReset,
    };`
  );
}

function tabNavHarness({ active = 'A', hidden = false, now = null } = {}) {
  const held = [];
  const scrollCalls = [];
  let rafId = 0;
  let updates = 0;
  let onUpdate = null;
  let activeId = active;
  const document = {
    hidden,
    getElementById(id) {
      if (id !== 'tabbar-scroll') return null;
      return {
        querySelector(selector) {
          if (selector !== '.tab.active' || activeId === null) return null;
          return { dataset: { sessionId: activeId } };
        },
      };
    },
  };
  const api = loadTabNavRefresh()(
    document,
    { activeTab: 'state-fallback' },
    fn => { held.push(fn); rafId += 1; return rafId; },
    id => scrollCalls.push(id),
    () => { updates += 1; if (onUpdate) onUpdate(); },
    { now: now || (() => 0) },
  );
  return {
    api,
    held,
    scrollCalls,
    updates: () => updates,
    setActive: id => { activeId = id; },
    setOnUpdate: fn => { onUpdate = fn; },
    // Runs every callback pending when flush() started; a callback that re-schedules
    // leaves its fresh callback in `held`.
    flush() {
      const pending = held.splice(0, held.length);
      for (const fn of pending) fn();
      return pending.length;
    },
  };
}

test('tab navigation refresh coalesces 500 requests into one pending rAF callback', () => {
  const nav = tabNavHarness({ active: 'A' });
  for (let i = 0; i < 500; i += 1) nav.api.schedule();
  assert.equal(nav.held.length, 1, `expected exactly 1 pending rAF callback, held ${nav.held.length}`);
});

test('flushing the coalesced tab navigation frame updates tab state exactly once', () => {
  const nav = tabNavHarness({ active: 'A' });
  for (let i = 0; i < 500; i += 1) nav.api.schedule();
  assert.equal(nav.updates(), 0, 'no work before the frame runs');
  nav.flush();
  assert.equal(nav.updates(), 1, 'the single frame updates tab navigation state once');
  assert.equal(nav.held.length, 0, 'the slot is empty after the frame ran');
});

test('coalesced tab navigation frame auto-scrolls to the latest requested active id', () => {
  const nav = tabNavHarness({ active: 'A' });
  nav.api.schedule();
  nav.setActive('B');
  nav.api.schedule();
  assert.equal(nav.held.length, 1);
  nav.flush();
  assert.deepEqual(nav.scrollCalls, ['B'], 'the latest auto-scroll request owns the frame');
  assert.equal(nav.updates(), 1);
});

test('a scroll interaction after the request suppresses the coalesced auto-scroll but not the state update', () => {
  const nav = tabNavHarness({ active: 'A' });
  nav.api.schedule();
  nav.setActive('B');
  nav.api.schedule();
  assert.deepEqual(nav.scrollCalls, []);
  nav.api.bumpEpoch();
  nav.flush();
  assert.deepEqual(nav.scrollCalls, [], 'the queued frame must not fight the user gesture');
  assert.equal(nav.updates(), 1, 'state refresh still runs');
});

test('a request made inside the running tab navigation frame schedules a fresh frame', () => {
  const nav = tabNavHarness({ active: 'A' });
  nav.setOnUpdate(() => nav.api.schedule());
  nav.api.schedule();
  assert.equal(nav.held.length, 1);
  nav.flush();
  assert.equal(nav.updates(), 1);
  assert.equal(nav.held.length, 1, 'the slot is cleared before the work, so a nested request queues a new frame');
});

test('a single tab navigation request keeps the original behavior', () => {
  const nav = tabNavHarness({ active: 'A' });
  nav.api.schedule();
  assert.equal(nav.held.length, 1);
  nav.flush();
  assert.deepEqual(nav.scrollCalls, ['A'], 'selection changed, so the strip scrolls to it');
  assert.equal(nav.updates(), 1);

  nav.api.schedule();
  assert.equal(nav.held.length, 1, 'a request after the frame still schedules');
  nav.flush();
  assert.deepEqual(nav.scrollCalls, ['A'], 'unchanged selection must not snap the strip');
  assert.equal(nav.updates(), 2);

  const empty = tabNavHarness({ active: null });
  empty.api.schedule();
  assert.equal(empty.held.length, 1);
  empty.flush();
  assert.deepEqual(empty.scrollCalls, [], 'no active tab means no auto-scroll');
  assert.equal(empty.updates(), 1);
});

// --- report-only counters ---
// 500 hidden requests flush as exactly one frame; the counters say how many requests the hidden page
// made, how many of them were made while hidden, and how long the one frame that finally ran took.
// Counters only — the coalescing assertions above must keep holding unchanged.

test('500 hidden requests flush as {requests: 500, requestsHidden: 500, runs: 1}', () => {
  let t = 1_000;
  const nav = tabNavHarness({ active: 'A', hidden: true, now: () => t });
  for (let i = 0; i < 500; i += 1) nav.api.schedule();
  assert.deepEqual(nav.api.stats(), {
    requests: 500, requestsHidden: 500, runs: 0, runMsMax: 0, runMsSum: 0,
  }, 'requests are counted at call time, before any frame runs');
  assert.equal(nav.held.length, 1, 'the 500 requests still coalesce to one pending frame');

  nav.setOnUpdate(() => { t = 16_123.6; }); // the frame itself is the long one
  nav.flush();
  assert.deepEqual(nav.api.stats(), {
    requests: 500, requestsHidden: 500, runs: 1, runMsMax: 15_124, runMsSum: 15_124,
  }, 'one frame ran, and its duration is rounded into runMsMax/runMsSum');
});

test('requests made while visible count in requests but never in requestsHidden', () => {
  const nav = tabNavHarness({ active: 'A', hidden: false });
  for (let i = 0; i < 3; i += 1) nav.api.schedule();
  nav.flush();
  assert.deepEqual(nav.api.stats(), { requests: 3, requestsHidden: 0, runs: 1, runMsMax: 0, runMsSum: 0 });

  nav.api.schedule();
  nav.api.schedule();
  nav.flush();
  assert.deepEqual(nav.api.stats(), { requests: 5, requestsHidden: 0, runs: 2, runMsMax: 0, runMsSum: 0 },
    'runs accumulates one per flushed frame');
});

test('runMsMax keeps the worst frame while runMsSum accumulates every frame', () => {
  const frames = [10, 31_400.4, 5];
  let t = 0;
  let index = 0;
  const nav = tabNavHarness({ active: 'A', now: () => t });
  nav.setOnUpdate(() => { t += frames[index]; index += 1; });
  for (let i = 0; i < frames.length; i += 1) {
    nav.api.schedule();
    nav.flush();
  }
  assert.deepEqual(nav.api.stats(), {
    requests: 3, requestsHidden: 0, runs: 3, runMsMax: 31_400, runMsSum: 31_415,
  });
});

test('_tabNavStatsReset zeroes all five counters (the visible->hidden episode reset)', () => {
  const nav = tabNavHarness({ active: 'A', hidden: true });
  nav.api.schedule();
  nav.flush();
  assert.equal(nav.api.stats().runs, 1);
  nav.api.resetStats();
  assert.deepEqual(nav.api.stats(), { requests: 0, requestsHidden: 0, runs: 0, runMsMax: 0, runMsSum: 0 });
});

test('the visibilitychange hidden branch resets both episodes, and the reporter carries both seams', () => {
  const hiddenBranch = sourceBetween("if (document.visibilityState !== 'visible') {", '\n  // visibility->visible is one of the three page-wake facts');
  assert.match(hiddenBranch, /window\.__ctmRafHidden\?\.beginEpisode\(\);/,
    'the hidden rAF accounting must start a new episode on the visible->hidden transition');
  assert.match(hiddenBranch, /_tabNavStatsReset\(\);/,
    'the tab-nav counters must be zeroed on the same transition');
  assert.match(html, /getTabNavStats: \(\) => _tabNavStatsSnapshot\(\),/,
    'the wake beacon reads the tab-nav counters through a seam');
  assert.match(html, /getRafHidden: \(\) => window\.__ctmRafHidden\?\.snapshot\(\) \|\| null,/,
    'the wake beacon reads the hidden rAF accounting through a seam');
});

test('the accounting module is loaded, and installed, before any app inline script runs', () => {
  const loadIndex = html.indexOf('<script src="js/core/raf-hidden-accounting.js');
  const installIndex = html.indexOf('window.__ctmRafHidden = window.CTMRafHiddenAccounting.createRafHiddenAccounting(');
  const markedIndex = html.indexOf('/js/vendor/marked-15.0.12.min.js');
  assert.ok(loadIndex >= 0, 'the module script tag must be present');
  assert.ok(installIndex > loadIndex, 'install() must run after the module defines its global');
  assert.ok(markedIndex > installIndex, 'both must precede the first app script');
  assert.match(html.slice(installIndex, installIndex + 300), /isHidden: \(\) => document\.hidden/);
  assert.match(html.slice(installIndex, installIndex + 400), /\.install\(window\);/);
});
