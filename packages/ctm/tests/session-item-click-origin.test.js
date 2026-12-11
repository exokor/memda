'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const publicDir = path.join(__dirname, '..', 'public');
const indexSource = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
const runtimeSource = fs.readFileSync(path.join(publicDir, 'js', 'terminal', 'runtime-20.js'), 'utf8');

function extract(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  const end = source.indexOf(endNeedle, start);
  assert.ok(start >= 0 && end > start, `could not extract ${startNeedle}`);
  return source.slice(start, end);
}

const clickFn = extractFunctionSource(indexSource, 'sessionItemClick', { sourcePath: path.join(publicDir, 'index.html') }).text;
const freshnessFn = extractFunctionSource(runtimeSource, '_activeSessionPointerActivationIsFresh', { sourcePath: path.join(publicDir, 'js', 'terminal', 'runtime-20.js') }).text;
const tabPointerDown = extract(indexSource, 'tab.onpointerdown = function(e) {', '\n    tab.onclick = function(e)');
const interactiveTargetFn = extractFunctionSource(indexSource, '_activeSessionInteractiveTarget', { sourcePath: path.join(publicDir, 'index.html') }).text;
const rowTargetFn = extractFunctionSource(indexSource, '_activeSessionRowTarget', { sourcePath: path.join(publicDir, 'index.html') }).text;
const sidebarPointerDownFn = extractFunctionSource(indexSource, 'handleActiveSessionListPointerDown', { sourcePath: path.join(publicDir, 'index.html') }).text;

function originTarget(origin) {
  return {
    closest(selector) {
      return selector === (origin === 'sidebar' ? '#session-list' : '#tabbar') ? {} : null;
    },
  };
}

function createHarness({ warm }) {
  const calls = [];
  const prewarms = [];
  const tab = {};
  const row = {
    getAttribute: () => 's1',
    contains: () => false,
  };
  const list = {
    contains: () => true,
  };
  const sidebarTarget = {
    closest(selector) {
      return selector === '.session-item[data-session-id]' ? row : null;
    },
  };
  const context = {
    id: 's1',
    tab,
    Date: { now: () => 10_000 },
    _sessionPointerDownActivation: null,
    _sessionClickTimer: null,
    clearTimeout() {},
    document: { getElementById: () => list },
    state: { sessions: new Map([['s1', {}]]) },
    _warmSessionSwitchEligible: () => warm,
    requestLifecyclePrewarm(id, intent) { prewarms.push({ id, intent }); },
    activateTab(id) { calls.push(id); },
  };
  vm.runInNewContext(
    `${freshnessFn}\n${interactiveTargetFn}\n${rowTargetFn}\n${sidebarPointerDownFn}\n${clickFn}\n${tabPointerDown}\nthis.click = sessionItemClick; this.pointerDown = tab.onpointerdown; this.sidebarPointerDown = handleActiveSessionListPointerDown;`,
    context,
  );
  return { calls, context, prewarms, sidebarTarget, tab };
}

test('sidebar pointerdown and its same-origin click activate exactly once', () => {
  const { calls, context, prewarms, sidebarTarget } = createHarness({ warm: true });
  context.sidebarPointerDown({ button: 0, target: sidebarTarget });
  assert.deepEqual(calls, ['s1']);
  assert.deepEqual(prewarms, [{ id: 's1', intent: 'sidebar-mousedown' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(context._sessionPointerDownActivation)), {
    id: 's1', at: 10_000, origin: 'sidebar',
  });
  context.click('s1', { currentTarget: originTarget('sidebar') });
  assert.deepEqual(calls, ['s1']);
});

test('warm tab pointerdown activates immediately and its same-origin click dedupes', () => {
  const { calls, context } = createHarness({ warm: true });
  context.pointerDown({ button: 0 });
  assert.deepEqual(calls, ['s1']);
  assert.deepEqual(JSON.parse(JSON.stringify(context._sessionPointerDownActivation)), {
    id: 's1', at: 10_000, origin: 'tabbar',
  });
  context.click('s1', { currentTarget: originTarget('tabbar') });
  assert.deepEqual(calls, ['s1']);
});

test('a fresh sidebar activation cannot suppress a tabbar click', () => {
  const { calls, context } = createHarness({ warm: true });
  context._sessionPointerDownActivation = { id: 's1', at: 9_900, origin: 'sidebar' };
  context.click('s1', { currentTarget: originTarget('tabbar') });
  assert.deepEqual(calls, ['s1']);
});

test('cold tab pointerdown only prewarms; its click activates once', () => {
  const { calls, context, prewarms } = createHarness({ warm: false });
  context.pointerDown({ button: 0 });
  assert.deepEqual(calls, []);
  assert.deepEqual(prewarms, [{ id: 's1', intent: 'tab-pointerdown' }]);
  assert.equal(context._sessionPointerDownActivation, null);
  context.click('s1', { currentTarget: originTarget('tabbar') });
  assert.deepEqual(calls, ['s1']);
});

test('a close control pointerdown never activates or prewarms its background tab', () => {
  const closeTarget = {
    closest(selector) { return selector === '.close-tab' ? {} : null; },
  };
  for (const warm of [true, false]) {
    const { calls, context, prewarms } = createHarness({ warm });
    context.pointerDown({ button: 0, target: closeTarget });
    assert.deepEqual(calls, [], `warm=${warm}: close pointerdown must not activate`);
    assert.deepEqual(prewarms, [], `warm=${warm}: close pointerdown must not prewarm`);
    assert.equal(context._sessionPointerDownActivation, null,
      `warm=${warm}: close pointerdown must not create an activation dedupe record`);
  }
});
