'use strict';

// A failed Memda turn must say "Run failed" with its cause
// everywhere the card/chip/banner render it — not "Run interrupted", which
// stays reserved for stopped_user/stopped_early/interrupted_infra/cancelled.
// Loads memda-session.js under vm — same pattern as
// memda-terminal-presentation.test.js / memda-workbar-click-storm.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function fakeElement(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    className: '',
    style: {},
    attributes: {},
    hidden: false,
    textContent: '',
    children: [],
    _classSet: new Set(),
    _listeners: {},
    get firstChild() { return el.children[0] || null; },
    appendChild(child) { el.children.push(child); child.parentNode = el; return child; },
    removeChild(child) {
      const idx = el.children.indexOf(child);
      if (idx >= 0) el.children.splice(idx, 1);
      return child;
    },
    setAttribute(name, value) { el.attributes[name] = String(value); },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(el.attributes, name) ? el.attributes[name] : null; },
    removeAttribute(name) { delete el.attributes[name]; },
    addEventListener(type, handler) {
      el._listeners[type] = el._listeners[type] || [];
      el._listeners[type].push(handler);
    },
  };
  el.classList = {
    add(...names) { names.forEach((n) => n && el._classSet.add(n)); },
    remove(...names) { names.forEach((n) => el._classSet.delete(n)); },
    contains(name) { return el._classSet.has(name); },
  };
  return el;
}

function loadDomHarness() {
  const registryCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-request-registry.js'), 'utf8');
  const controllerCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-operation-controller.js'), 'utf8');
  const runtimeHelpersCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-session-runtime-helpers.js'), 'utf8');
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const state = { sessions: new Map(), activeTab: null };
  const sent = [];
  const clearedIntervals = [];
  const banner = fakeElement('div');
  const window = { confirm: () => true };
  const document = {
    activeElement: null,
    visibilityState: 'visible',
    getElementById(id) {
      return id === 'memda-interrupted-banner-session-1' ? banner : null;
    },
    createElement: fakeElement,
    addEventListener() {},
  };
  const sandbox = {
    window,
    document,
    navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    Date,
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
  vm.runInContext(controllerCode, context);
  vm.runInContext(runtimeHelpersCode, context);
  vm.runInContext(code, context);
  return { WS: window.MemdaSession, state, sent, banner, clearedIntervals };
}

function loadPure() {
  const registryCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-request-registry.js'), 'utf8');
  const controllerCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-operation-controller.js'), 'utf8');
  const runtimeHelpersCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-session-runtime-helpers.js'), 'utf8');
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const noopProxy = new Proxy(function () {}, { get: () => noopProxy, apply: () => noopProxy });
  const docStub = new Proxy({}, { get: () => noopProxy });
  const sandbox = {
    window: {}, document: docStub, navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    send: () => {}, state: { sessions: new Map() }, escHtml: (s) => s, DOMPurify: { sanitize: (s) => s },
    console,
  };
  sandbox.globalThis = sandbox; sandbox.self = sandbox;
  vm.runInNewContext(registryCode, sandbox);
  vm.runInNewContext(controllerCode, sandbox);
  vm.runInNewContext(runtimeHelpersCode, sandbox);
  vm.runInNewContext(code, sandbox);
  return sandbox.window.MemdaSession;
}

// ---- title/label ----

test('failed/cli_auth_failed: title reads "Run failed — Codex could not authenticate…"', () => {
  const WS = loadPure();
  const p = WS._terminalPresentationForTest({ status: 'failed', reason: 'cli_auth_failed' });
  assert.equal(p.family, 'failed');
  assert.match(p.title, /^Run failed — Codex could not authenticate/);
});

test('failed/agent_runtime_failed: title reads "Run failed — the run failed before a final response"', () => {
  const WS = loadPure();
  const p = WS._terminalPresentationForTest({ status: 'failed', reason: 'agent_runtime_failed' });
  assert.equal(p.title, 'Run failed — the run failed before a final response');
});

test('interrupted_infra: label/title stay "Run interrupted"', () => {
  const WS = loadPure();
  const p = WS._terminalPresentationForTest({ status: 'interrupted_infra', detectedBy: 'watchdog' });
  assert.equal(p.label, 'Run interrupted');
  assert.match(p.title, /^Run interrupted/);
});

test('stopped_user: unchanged — "You stopped this run"', () => {
  const WS = loadPure();
  const p = WS._terminalPresentationForTest({ status: 'stopped_user', reason: 'user_stop' });
  assert.equal(p.label, 'You stopped this run');
  assert.equal(p.title, 'You stopped this run');
});

// The request-invariant `failed` subtype has
// its own hardcoded presentation object (terminalIsRequestInvariant branch)
// that used to say label:'Run interrupted' while its status:'failed' made
// the banner button read "Retry run" — heading and button disagreed. Its
// label must also be "Run failed" (custom title text stays as-is).
test('failed + request-invariant: label is "Run failed" (heading/button parity)', () => {
  const WS = loadPure();
  const p = WS._terminalPresentationForTest({
    status: 'failed',
    reason: 'request_validation_failed',
    providerError: { type: 'request_invariant' },
  });
  assert.equal(p.status, 'failed');
  assert.equal(p.label, 'Run failed');
  assert.equal(p.title, 'Memda stopped before sending an invalid provider request.');
});

// ---- tool-card chip labels ----

test('settleTerminalToolCalls: a failed terminal settles unfinished calls to error/"Failed", "Thinking failed"', () => {
  const WS = loadPure();
  const calls = [
    { name: 'run_shell', status: 'working' },
    { name: 'think', tool: 'think', status: 'working' },
  ];
  WS._settleTerminalToolCallsForTest(calls, 'Nothing is running now.', 'failed');
  assert.equal(calls[0].status, 'error');
  assert.equal(WS._toolStatusLabelForTest(calls[0]), 'Failed');
  assert.equal(calls[1].status, 'error');
  assert.equal(calls[1].summary, 'Thinking failed');
});

for (const status of ['stopped_user', 'stopped_early', 'interrupted_infra', 'cancelled', 'legacy']) {
  test(`settleTerminalToolCalls: ${status} keeps 'interrupted'/"Thinking interrupted"`, () => {
    const WS = loadPure();
    const calls = [
      { name: 'run_shell', status: 'working' },
      { name: 'think', tool: 'think', status: 'working' },
    ];
    WS._settleTerminalToolCallsForTest(calls, 'Nothing is running now.', status);
    assert.equal(calls[0].status, 'interrupted');
    assert.equal(WS._toolStatusLabelForTest(calls[0]), 'Interrupted');
    assert.equal(calls[1].summary, 'Thinking interrupted');
  });
}

// ---- A duration figure always carries its noun ("took" /
// "answered in") and a space before the unit. ----

test('fmtLatency labels the assistant-turn latency ("answered in N s/ms")', () => {
  const WS = loadPure();
  assert.equal(WS._fmtLatencyForTest(10400), 'answered in 10.4 s');
  assert.equal(WS._fmtLatencyForTest(420), 'answered in 420 ms');
  // A missing latency stays empty; 0 is an explicit value the guard keeps.
  assert.equal(WS._fmtLatencyForTest(undefined), '');
  assert.equal(WS._fmtLatencyForTest(null), '');
  assert.equal(WS._fmtLatencyForTest(0), 'answered in 0 ms');
});

test('tool status chip labels its duration with "took" and a spaced unit', () => {
  const WS = loadPure();
  assert.equal(WS._toolStatusLabelForTest({ status: 'done', duration_ms: 1500 }), 'took 1.5 s');
  assert.equal(WS._toolStatusLabelForTest({ status: 'done', duration_ms: 250 }), 'took 250 ms');
  assert.equal(WS._extractDurationLabelForTest({ duration_ms: 1500 }), 'took 1.5 s');
  assert.equal(WS._extractDurationLabelForTest({ duration_ms: 250 }), 'took 250 ms');
  // The result_summary branch keeps the same spaced form.
  assert.equal(WS._extractDurationLabelForTest({ result_summary: 'Completed in 379ms' }), 'took 379 ms');
  assert.equal(WS._extractDurationLabelForTest({ result_summary: 'Completed in 25s' }), 'took 25 s');
  assert.equal(WS._extractDurationLabelForTest(null), '');
});

// ---- Banner button text ----

function seedInterruptedBanner(harness, terminal, startedAt = 80_000) {
  harness.state.sessions.set('session-1', { id: 'session-1', meta: { type: 'memda' } });
  const ws = harness.WS.getState('session-1');
  ws.isGenerating = true;
  ws._turnStartedAt = startedAt;
  ws._livenessTimer = 42;
  ws.messages = [{
    role: 'system',
    liveActivity: true,
    timestamp: startedAt,
    metadata: { terminal },
  }];
  return ws;
}

function resumeButton(banner) {
  return banner.children.find((child) => child.className === 'memda-interrupted-banner-resume');
}

test('banner: a failed run shows "Retry run" / aria-label "Retry failed Memda run"', () => {
  const harness = loadDomHarness();
  seedInterruptedBanner(harness, { status: 'failed', reason: 'agent_runtime_failed' });
  harness.WS.handleWorkState({ id: 'session-1', state: { tasks: [], counts: {} } });

  const button = resumeButton(harness.banner);
  assert.ok(button, 'expected the resume/retry button to render');
  assert.equal(button.textContent, 'Retry run');
  assert.equal(button.getAttribute('aria-label'), 'Retry failed Memda run');
});

test('banner: failed + request-invariant shows "Retry run" (heading/button parity)', () => {
  const harness = loadDomHarness();
  seedInterruptedBanner(harness, {
    status: 'failed',
    reason: 'request_validation_failed',
    providerError: { type: 'request_invariant' },
  });
  harness.WS.handleWorkState({ id: 'session-1', state: { tasks: [], counts: {} } });

  const button = resumeButton(harness.banner);
  assert.ok(button, 'expected the resume/retry button to render');
  assert.equal(button.textContent, 'Retry run');
  assert.equal(button.getAttribute('aria-label'), 'Retry failed Memda run');
});

test('banner: interrupted_infra keeps "Continue run" / aria-label "Continue interrupted Memda run"', () => {
  const harness = loadDomHarness();
  seedInterruptedBanner(harness, { status: 'interrupted_infra', detectedBy: 'watchdog' });
  harness.WS.handleWorkState({ id: 'session-1', state: { tasks: [], counts: {} } });

  const button = resumeButton(harness.banner);
  assert.ok(button, 'expected the resume/retry button to render');
  assert.equal(button.textContent, 'Continue run');
  assert.equal(button.getAttribute('aria-label'), 'Continue interrupted Memda run');
});

test('banner: stopped_user keeps "Continue run" (unchanged)', () => {
  const harness = loadDomHarness();
  seedInterruptedBanner(harness, { status: 'stopped_user', reason: 'user_stop' });
  harness.WS.handleWorkState({ id: 'session-1', state: { tasks: [], counts: {} } });

  const button = resumeButton(harness.banner);
  assert.ok(button, 'expected the resume/retry button to render');
  assert.equal(button.textContent, 'Continue run');
});
