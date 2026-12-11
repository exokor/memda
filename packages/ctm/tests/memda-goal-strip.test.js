'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function element(tag = 'div') {
  const node = {
    tagName: tag.toUpperCase(),
    children: [],
    dataset: {},
    style: {},
    hidden: false,
    className: '',
    textContent: '',
    attributes: {},
    _listeners: {},
    get firstChild() { return this.children[0] || null; },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    removeChild(child) { this.children.splice(this.children.indexOf(child), 1); return child; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    addEventListener(name, handler) { this._listeners[name] = handler; },
    click() { if (this.onclick) this.onclick({}); if (this._listeners.click) this._listeners.click({}); },
    querySelector(selector) {
      const className = selector.charAt(0) === '.' ? selector.slice(1) : '';
      let found = null;
      (function walk(current) {
        for (const child of current.children || []) {
          if (className && String(child.className || '').split(/\s+/).includes(className)) { found = child; return; }
          walk(child); if (found) return;
        }
      }(this));
      return found;
    },
  };
  node.classList = {
    toggle(name, force) {
      const names = new Set(String(node.className || '').split(/\s+/).filter(Boolean));
      const enabled = force === undefined ? !names.has(name) : !!force;
      if (enabled) names.add(name); else names.delete(name);
      node.className = Array.from(names).join(' ');
      return enabled;
    },
    contains(name) {
      return String(node.className || '').split(/\s+/).includes(name);
    },
  };
  return node;
}

function loadHarness() {
  const state = { sessions: new Map(), token: 'ui-token' };
  const elements = new Map();
  const fetches = [];
  const sandbox = {
    window: { confirm: () => true, CTM_AGENT_UI_FLAGS: { sharedRenderer: false } },
    document: {
      activeElement: null, visibilityState: 'visible',
      createElement: element,
      getElementById: (id) => elements.get(id) || null,
      addEventListener() {},
    },
    navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    Date,
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    fetch: async (url, options) => { fetches.push({ url, options }); return { ok: true, json: async () => ({ data: {} }) }; },
    send: () => true,
    state,
    escHtml: String,
    DOMPurify: { sanitize: String },
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/memda-history-request-registry.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/memda-history-operation-controller.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/memda-goal-projection.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8'), context);
  return { WS: sandbox.window.MemdaSession, state, elements, fetches };
}

function goal(version, overrides = {}) {
  return {
    goalId: 'goal-1', sessionId: 'session-1', version, objectiveVersion: 2,
    status: 'active', phase: 'evaluating', objective: 'Fix history without losing live state.',
    requirements: { satisfied: 1, total: 2, failed: [{ requirementId: 'test', text: 'Run tests', reason: 'verification_failed' }] },
    attempts: [{ number: 2, status: 'finished', stopKind: 'no_tool_answer', objectiveVersion: 2 }],
    attempt: { number: 2, count: 2, status: 'finished', stopKind: 'no_tool_answer' },
    verification: { status: 'failed', reason: 'command_failed', attemptNo: 2 },
    blocker: { code: 'verification_failed', recoveryActions: ['rerun_verification'] },
    updatedAtMs: version * 100,
    ...overrides,
  };
}

test('Goal strip keeps newer live truth across stale history and exposes the signed-off durable details', () => {
  const harness = loadHarness();
  harness.state.sessions.set('session-1', { id: 'session-1', meta: { type: 'memda' } });
  const slot = element();
  const banner = element();
  harness.elements.set('memda-goal-strip-session-1', slot);
  harness.elements.set('memda-interrupted-banner-session-1', banner);

  harness.WS.handleWorkState({ id: 'session-1', reason: 'live', state: { goal: goal(8), tasks: [], counts: {} } });
  harness.WS.handleWorkState({ id: 'session-1', reason: 'history', state: { goal: goal(7, { status: 'paused', phase: 'idle', objective: 'stale' }), tasks: [], counts: {} } });

  const ws = harness.WS.getState('session-1');
  assert.equal(ws.goalProjection.version, 8);
  assert.equal(ws.goalProjection.status, 'active');
  assert.equal(slot.dataset.goalVersion, '8');
  assert.equal(slot.dataset.goalStatus, 'active');
  assert.equal(slot.querySelector('.memda-goal-status').textContent, 'Evaluating');
  assert.match(slot.querySelector('.memda-goal-requirements').textContent, /1 of 2/);
  assert.match(slot.querySelector('.memda-goal-verification').textContent, /Failed/);
  assert.match(slot.querySelector('.memda-goal-attempt').textContent, /Attempt 2/);
  assert.equal(banner.hidden, true, 'durable goal truth replaces the stale interrupted banner');
});

test('blocked Goal strip resumes the same goal/version through the durable control route', async () => {
  const harness = loadHarness();
  harness.state.sessions.set('session-1', { id: 'session-1', meta: { type: 'memda' } });
  const slot = element();
  harness.elements.set('memda-goal-strip-session-1', slot);
  harness.elements.set('memda-interrupted-banner-session-1', element());
  harness.WS.handleWorkState({ id: 'session-1', state: { goal: goal(9, { status: 'blocked', phase: 'idle' }), tasks: [], counts: {} } });

  const resume = slot.querySelector('.memda-goal-primary-action');
  assert.equal(resume.textContent, 'Resume');
  resume.click();
  await new Promise(setImmediate);

  assert.equal(harness.fetches[0].url, '/api/memda/coding/goals/goal-1/resume');
  assert.deepEqual(JSON.parse(harness.fetches[0].options.body), {
    ctmSessionId: 'session-1',
    expectedVersion: 9,
    idempotencyKey: 'ui-resume:goal-1:v9',
  });
});
