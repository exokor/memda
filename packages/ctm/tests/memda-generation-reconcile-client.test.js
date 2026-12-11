'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function makeElement() {
  const children = [];
  return {
    hidden: true,
    className: '',
    textContent: '',
    get firstChild() { return children[0] || null; },
    appendChild(child) { children.push(child); return child; },
    removeChild(child) {
      const index = children.indexOf(child);
      if (index >= 0) children.splice(index, 1);
      return child;
    },
    addEventListener() {},
    setAttribute() {},
  };
}

function loadMemdaSession({ reconcileFlag } = {}) {
  const registryCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-request-registry.js'), 'utf8');
  const operationControllerCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-operation-controller.js'), 'utf8');
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const state = { sessions: new Map(), activeTab: null };
  const sent = [];
  const clearedIntervals = [];
  const banner = makeElement();
  let now = 100_000;

  class FakeDate extends Date {
    static now() { return now; }
  }

  const window = { confirm: () => true };
  if (reconcileFlag !== undefined) window.CTM_MEMDA_GEN_RECONCILE = reconcileFlag;
  const document = {
    activeElement: null,
    visibilityState: 'visible',
    getElementById(id) {
      return id === 'memda-interrupted-banner-session-1' ? banner : null;
    },
    createElement: makeElement,
    addEventListener() {},
  };
  const sandbox = {
    window,
    document,
    navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    Date: FakeDate,
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval(handle) { clearedIntervals.push(handle); },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    send(message) { sent.push(message); },
    state,
    escHtml: String,
    DOMPurify: { sanitize: String },
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(registryCode, context);
  vm.runInContext(operationControllerCode, context);
  vm.runInContext(code, context);
  return {
    WS: window.MemdaSession,
    state,
    sent,
    banner,
    clearedIntervals,
    setNow(value) { now = value; },
  };
}

function seedGeneratingSession(harness, startedAt = 80_000) {
  harness.state.sessions.set('session-1', { id: 'session-1', meta: { type: 'memda' } });
  const ws = harness.WS.getState('session-1');
  ws.isGenerating = true;
  ws._turnStartedAt = startedAt;
  ws._livenessTimer = 42;
  ws._retryState = { attempt: 2 };
  ws.messages = [{
    role: 'system',
    liveActivity: true,
    timestamp: startedAt,
    metadata: { terminal: { status: 'failed', reason: 'provider_error' } },
  }];
  return ws;
}

test('default-on reconciliation clears stale generation from authoritative idle work state', () => {
  const harness = loadMemdaSession();
  const ws = seedGeneratingSession(harness);

  harness.WS.handleWorkState({ id: 'session-1', state: { tasks: [], counts: {} } });

  assert.equal(ws.isGenerating, false);
  assert.equal(ws._livenessTimer, null);
  assert.equal(ws._retryState, null);
  assert.deepEqual(harness.clearedIntervals, [42]);
  const historyRequests = harness.sent.filter((frame) => frame.type === 'memda-history-request');
  assert.equal(historyRequests.length, 1);
  assert.equal(historyRequests[0].reason, 'memda-generation-reconcile');
  // An automatic
  // refetch never asks for the degraded lane — noCache is not sent at all.
  assert.equal(Object.prototype.hasOwnProperty.call(historyRequests[0], 'noCache'), false);
  assert.equal(harness.banner.hidden, false, 'interrupted banner is re-evaluated after clearing');
});

test('reconciliation does not clear at or before ten seconds', () => {
  const harness = loadMemdaSession();
  harness.setNow(90_000);
  const ws = seedGeneratingSession(harness, 80_000);

  harness.WS.handleWorkState({ id: 'session-1', state: { tasks: [] } });

  assert.equal(ws.isGenerating, true);
  assert.equal(ws._livenessTimer, 42);
  assert.equal(harness.sent.length, 0);
});

test('each authoritative active status prevents generation reconciliation', () => {
  for (const status of ['running', 'queued', 'stopping', 'awaiting_permission']) {
    const harness = loadMemdaSession();
    const ws = seedGeneratingSession(harness);

    harness.WS.handleWorkState({ id: 'session-1', state: { tasks: [{ status }] } });

    assert.equal(ws.isGenerating, true, `${status} remains active`);
    assert.equal(harness.sent.length, 0, `${status} does not force history refresh`);
  }
});

test('active work counts, including snake-case permission counts, prevent reconciliation', () => {
  for (const counts of [
    { running: 1 },
    { queued: 1 },
    { stopping: 1 },
    { awaiting_permission: 1 },
  ]) {
    const harness = loadMemdaSession();
    const ws = seedGeneratingSession(harness);

    harness.WS.handleWorkState({ id: 'session-1', state: { tasks: [], counts } });

    assert.equal(ws.isGenerating, true, `${Object.keys(counts)[0]} count remains active`);
    assert.equal(harness.sent.length, 0);
  }
});

test('explicit false kill switch preserves legacy generating behavior', () => {
  const harness = loadMemdaSession({ reconcileFlag: false });
  const ws = seedGeneratingSession(harness);

  harness.WS.handleWorkState({ id: 'session-1', state: { tasks: [] } });

  assert.equal(ws.isGenerating, true);
  assert.equal(ws._livenessTimer, 42);
  assert.equal(harness.sent.length, 0);
});
