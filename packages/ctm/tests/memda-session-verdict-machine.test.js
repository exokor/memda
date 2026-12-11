'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { loadMemdaSessionDependencies } = require('./helpers/load-memda-session-dependencies');

const source = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');

function loadHarness() {
  const noop = new Proxy(function () {}, { get: () => noop, apply: () => noop });
  const timers = [];
  const sends = [];
  const documentBase = {
    activeElement: null,
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const sandbox = {
    window: {}, document: new Proxy(documentBase, {
      get: (target, key) => (key in target ? target[key] : noop),
    }), navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout: (callback) => { timers.push(callback); return timers.length; },
    clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    send: (...args) => { sends.push(args); return true; },
    state: { sessions: new Map() }, escHtml: (value) => value,
    DOMPurify: { sanitize: (value) => value }, console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  loadMemdaSessionDependencies(sandbox);
  vm.runInNewContext(source, sandbox);
  return { api: sandbox.window.MemdaSession, sandbox, timers, sends };
}

function load() {
  return loadHarness().api;
}

function element(className = '') {
  const node = {
    className,
    children: [],
    parentNode: null,
    listeners: {},
    firstChild: null,
    setAttribute() {},
    addEventListener(type, callback) { this.listeners[type] = callback; },
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      this.firstChild = this.children[0] || null;
      return child;
    },
    insertBefore(child) { return this.appendChild(child); },
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((item) => item !== this);
      this.parentNode.firstChild = this.parentNode.children[0] || null;
      this.parentNode = null;
    },
    querySelector(selector) {
      const classToken = selector.startsWith('.') ? selector.slice(1) : '';
      return this.children.find((child) => String(child.className || '').split(/\s+/).includes(classToken)) || null;
    },
  };
  let text = '';
  Object.defineProperty(node, 'textContent', {
    get: () => text,
    set: (value) => { text = String(value); if (!text) node.children = []; },
  });
  return node;
}

test('projection verdict identity excludes transport request IDs', () => {
  assert.doesNotMatch(source, /var verdict = \[\s*msg\.historyRequestId/);
  assert.doesNotMatch(source, /var localVerdict = \[\s*ws\.historyRequestId/);
});

test('stale verdicts remain renderable and clear a pending reproject latch', () => {
  const api = load();
  const state = { _historyReprojectPending: true };
  api._applyHistoryProjectionMetadataForTest(state, {
    historyRequestId: 9,
    projection: {
      valid: true,
      revalidating: true,
      status: 'building',
      staleReason: 'projection_manifest_stale',
      epoch: 4,
    },
  });
  assert.equal(state._historyProjectionValid, true);
  assert.equal(state._historyReprojectPending, false);
  assert.equal(state.historyRepairWarning, 'Refreshing view…');
  assert.equal(state.historyIntegrityError, undefined);
});

test('only structural projection reasons qualify for a hard failure', () => {
  const api = load();
  assert.equal(api._isStructuralProjectionFailureForTest('invalid_transient', 'row_count_mismatch'), false);
  assert.equal(api._isStructuralProjectionFailureForTest('invalid_structural', 'dangling_display_parent'), true);
  assert.equal(api._isStructuralProjectionFailureForTest('invalid', 'duplicate_durable_identity'), true);
});

test('empty sessions do not mount a repair banner', () => {
  const { api, sandbox } = loadHarness();
  sandbox.document.createElement = (tag) => element(tag);
  const container = element('messages');

  api._showHistoryRepairWarningForTest(
    container,
    'Refreshing view…',
    'empty',
    { historyRepairState: 'rebuilding' },
    false,
  );

  assert.equal(container.querySelector('.memda-history-repair-warning'), null);
});

test('a rebuilding session escalates once and exposes Retry and Dismiss actions', () => {
  const { api, sandbox, timers } = loadHarness();
  sandbox.document.createElement = (tag) => element(tag);
  const ws = { id: 'session-1', messages: [{ role: 'user' }] };
  sandbox.state.sessions.set('session-1', { memdaState: ws });

  // Real production admission: the escalation timer and the repair helpers act
  // only through the session's bound, non-disposed historyOperationController
  // (ownsHistorySessionOwner). Bind it the way production does -- one genuine
  // getState() -- rather than stubbing a controller or a predicate.
  const bound = api.getState('session-1');
  assert.equal(bound, ws, 'getState returns the exact published workspace');
  assert.ok(ws.historyOperationController, 'getState binds the real historyOperationController');
  assert.equal(ws.historyOperationController.diagnostics().disposed, false);

  api._setHistoryRepairStateForTest(ws, 'rebuilding', 'Refreshing view…');
  const since = ws._historyRepairStateSince;
  api._setHistoryRepairStateForTest(ws, 'rebuilding', 'Refreshing view…');
  assert.equal(ws._historyRepairStateSince, since, 'same-state metadata does not reset rebuild age');
  ws._historyRepairStateSince = Date.now() - 10001;
  timers.at(-1)();
  assert.equal(ws._historyRepairEscalated, true);

  const container = element('messages');
  api._showHistoryRepairWarningForTest(container, ws.historyRepairWarning, 'session-1', ws, true);
  const banner = container.querySelector('.memda-history-repair-warning');
  assert.ok(banner);
  assert.deepEqual(banner.children.slice(1).map((child) => child.textContent), ['Retry', 'Dismiss']);
  banner.children[2].listeners.click();
  assert.equal(ws.historyRepairState, '');
  assert.equal(ws.historyRepairWarning, '');
});

test('a noop repair for an empty session clears without re-requesting history', () => {
  const { api, sandbox, sends } = loadHarness();
  const ws = {
    id: 'empty-session',
    messages: [],
    memdaTurns: [],
    _historyReprojectPending: false,
    historyRepairState: 'rebuilding',
    historyRepairWarning: 'Refreshing view…',
  };
  sandbox.state.sessions.set('empty-session', { meta: { type: 'memda' }, memdaState: ws });

  // Same genuine setup as the escalation case: publish, then let production
  // bind the real controller for this exact workspace.
  const messagesRef = ws.messages;
  const memdaTurnsRef = ws.memdaTurns;
  const bound = api.getState('empty-session');
  assert.equal(bound, ws, 'getState returns the exact published workspace');
  assert.equal(ws.messages, messagesRef, 'the original empty messages array is retained');
  assert.equal(ws.memdaTurns, memdaTurnsRef, 'the original empty turns array is retained');
  assert.equal(ws.historyRepairState, 'rebuilding', 'pre-existing repair state is retained');
  assert.ok(ws.historyOperationController, 'getState binds the real historyOperationController');
  assert.equal(ws.historyOperationController.diagnostics().disposed, false);

  assert.equal(api._requestHistoryReprojectionForTest(ws, 'empty-test'), true);
  const requestId = sends.at(-1)[0].requestId;
  sends.length = 0;

  api.handleHistoryReprojectResult({ id: 'empty-session', requestId, status: 'noop' });

  assert.equal(ws.historyRepairState, '');
  assert.equal(ws.historyRepairWarning, '');
  assert.equal(sends.length, 0);
});

test('an unpublished workspace is refused before any repair registry or latch is allocated', () => {
  const { api, sandbox, timers, sends } = loadHarness();
  const ws = { id: 'unpublished-session', messages: [], memdaTurns: [] };

  // No state.sessions entry owns this workspace, so production must refuse the
  // request before it allocates a registry, mutates the latch, arms a deadline
  // timer, or sends anything.
  const ownPropsBefore = Object.getOwnPropertyNames(ws).sort();
  const sendsBefore = sends.length;
  const timersBefore = timers.length;

  assert.equal(api._requestHistoryReprojectionForTest(ws, 'unpublished-owner'), false);

  assert.deepEqual(Object.getOwnPropertyNames(ws).sort(), ownPropsBefore, 'the refusal adds no own property');
  assert.equal(ws._historyRepairRegistry, undefined, 'no repair registry is allocated');
  assert.equal(ws._historyReprojectPending, undefined, 'the reproject latch is untouched');
  assert.equal(ws._historyReprojectRequestId, undefined, 'no reproject request id is minted');
  assert.equal(sends.length, sendsBefore, 'no request is sent');
  assert.equal(timers.length, timersBefore, 'no deadline timer is armed');

  // Contrast: the refusal is owner-specific, not a blanket false. Publishing the
  // same workspace and binding its real controller (one genuine getState) admits
  // the identical call.
  sandbox.state.sessions.set('unpublished-session', { memdaState: ws });
  assert.equal(api.getState('unpublished-session'), ws, 'getState binds the published workspace itself');
  assert.ok(ws.historyOperationController, 'the published workspace owns a real controller');
  assert.equal(api._requestHistoryReprojectionForTest(ws, 'published-owner'), true);
});

test('a mapped session facade without a workspace is never initialized by a repair result', () => {
  const { api, sandbox, timers, sends } = loadHarness();
  const facade = { id: 'facade-session', meta: { type: 'memda' } };
  sandbox.state.sessions.set('facade-session', facade);

  // A plausible repair reply, delivered for a mapped session that has no private
  // memdaState. The lookup must not initialize one (no controller, registry,
  // timer, send, or second owner).
  const ownPropsBefore = Object.getOwnPropertyNames(facade).sort();
  const sessionsBefore = sandbox.state.sessions.size;

  api.handleHistoryReprojectResult({ id: 'facade-session', requestId: 1, status: 'repaired' });

  assert.equal(Object.prototype.hasOwnProperty.call(facade, 'memdaState'), false, 'no workspace is created');
  assert.equal(facade.memdaState, undefined);
  assert.equal(facade.historyOperationController, undefined, 'no controller is attached to the facade');
  assert.equal(facade._historyRepairRegistry, undefined, 'no repair registry is attached to the facade');
  assert.deepEqual(Object.getOwnPropertyNames(facade).sort(), ownPropsBefore, 'the facade gains no own property');
  assert.equal(sandbox.state.sessions.size, sessionsBefore, 'no other session owner is created');
  assert.equal(sends.length, 0, 'no history request is sent');
  assert.equal(timers.length, 0, 'no timer is armed');
});
