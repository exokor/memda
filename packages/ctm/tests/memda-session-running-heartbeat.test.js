'use strict';

// A silent running turn (isGenerating, but no new CONTENT part for
// MEMDA_NO_OUTPUT_HEARTBEAT_MS = 20s) must show a no-output heartbeat row in
// the WORK bar — never mistaking a transport `provider heartbeat`
// (stream_ping/noteMemdaActivity tick) for real content, and reusing the
// existing 1s liveness ticker (renderWorkBar/renderWorkBarTick) rather than a
// second timer. Drives the REAL renderWorkBar/workBarSignature fast-path via
// the _renderWorkBarForTest seam — same harness style as
// tests/memda-workbar-click-storm.test.js and
// tests/memda-generation-reconcile-client.test.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function pad2(n) { return n < 10 ? '0' + n : String(n); }
function expectedClock(ms) {
  const d = new Date(ms);
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

function matchesClass(el, cls) {
  return String(el.className || '').split(/\s+/).includes(cls);
}

function findByClass(node, cls) {
  for (const child of node.children || []) {
    if (matchesClass(child, cls)) return child;
    const found = findByClass(child, cls);
    if (found) return found;
  }
  return null;
}

function fakeElement(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    className: '',
    style: {},
    attributes: {},
    dataset: {},
    hidden: false,
    textContent: '',
    title: '',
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
    querySelector(selector) {
      const cls = String(selector || '').replace(/^\./, '');
      return findByClass(el, cls);
    },
    querySelectorAll() { return []; },
  };
  el.classList = {
    add(...names) { names.forEach((n) => n && el._classSet.add(n)); },
    remove(...names) { names.forEach((n) => el._classSet.delete(n)); },
    contains(name) { return el._classSet.has(name); },
  };
  return el;
}

function loadHarness() {
  const registryCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-request-registry.js'), 'utf8');
  const controllerCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-operation-controller.js'), 'utf8');
  const runtimeHelpersCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-session-runtime-helpers.js'), 'utf8');
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const state = { sessions: new Map(), activeTab: null };
  const elementsById = new Map();
  const window = {
    confirm: () => true,
    // Force the plain-DOM fallback branch in renderWorkBar (no
    // AgentUIPrimitives shared wrapper) so this test's minimal fake DOM is
    // enough to build the full subtree.
    CTM_AGENT_UI_FLAGS: { sharedRenderer: false },
  };
  const document = {
    activeElement: null,
    visibilityState: 'visible',
    getElementById(id) { return elementsById.get(id) || null; },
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
    clearInterval() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    send() { return true; },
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
  return { WS: window.MemdaSession, state, elementsById };
}

test('no-output heartbeat: appears at 20s, ignores a provider heartbeat, clears on content and on terminal', () => {
  const realNow = Date.now;
  let currentTime = 1_770_000_000_000; // fixed base — assertions compute the expected clock from it
  Date.now = () => currentTime;
  try {
    const harness = loadHarness();
    const id = 'session-1';
    harness.state.sessions.set(id, { id, meta: { type: 'memda' } });
    const slot = fakeElement('div');
    harness.elementsById.set('memda-workbar-' + id, slot);

    const t0 = currentTime;
    harness.WS._setGeneratingForTest(id, true);
    const ws = harness.WS.getState(id);
    assert.equal(ws._lastContentPartAt, t0, 'heartbeat clock starts at turn-open when nothing has streamed yet');

    // t0 + 19s: below MEMDA_NO_OUTPUT_HEARTBEAT_MS — no row.
    currentTime = t0 + 19_000;
    harness.WS._renderWorkBarForTest(id);
    assert.equal(slot.querySelector('.memda-workbar-heartbeat'), null, 'no row before 20s');

    // t0 + 20s: row appears with the exact copy.
    currentTime = t0 + 20_000;
    harness.WS._renderWorkBarForTest(id);
    const row20 = slot.querySelector('.memda-workbar-heartbeat');
    assert.ok(row20, 'expected the heartbeat row at 20s');
    assert.equal(row20.textContent, 'Working — no output for 20s (started ' + expectedClock(t0) + ')');

    // t0 + 25s: a transport `provider heartbeat` (stream_ping) touches
    // _lastActivityAt/_lastAppliedEventAt but must NOT reset the no-output
    // clock — the row keeps counting from t0, not from t0+25s.
    currentTime = t0 + 25_000;
    ws._lastActivityAt = currentTime;
    ws._lastAppliedEventAt = currentTime;
    harness.WS._renderWorkBarForTest(id);
    const row25 = slot.querySelector('.memda-workbar-heartbeat');
    assert.ok(row25, 'provider heartbeat must not remove the row');
    assert.equal(row25.textContent, 'Working — no output for 25s (started ' + expectedClock(t0) + ')',
      'provider heartbeat must not reset the no-output clock');

    // t0 + 30s: a real content part lands — the row is removed.
    currentTime = t0 + 30_000;
    harness.WS._noteMemdaContentPartForTest(ws);
    harness.WS._renderWorkBarForTest(id);
    assert.equal(slot.querySelector('.memda-workbar-heartbeat'), null, 'a content part must remove the row');

    // Re-arm silence, confirm the row can come back, then the terminal removes it.
    currentTime = t0 + 51_000;
    harness.WS._renderWorkBarForTest(id);
    assert.ok(slot.querySelector('.memda-workbar-heartbeat'), 'heartbeat re-arms after fresh silence');

    harness.WS._setGeneratingForTest(id, false);
    harness.WS._renderWorkBarForTest(id);
    assert.equal(slot.querySelector('.memda-workbar-heartbeat'), null, 'the terminal removes the row');
  } finally {
    Date.now = realNow;
  }
});

// Review fix (minor, third stamp site): a history reload mid-turn
// (e.g. a reconnect that missed the live event) must reconcile the silence
// clock from the newest applied row's OWN timestamp — never "now", which
// would falsely hide real staleness or reset it.
test('no-output heartbeat: a history reload mid-turn stamps the newest row time, not "now"', () => {
  const realNow = Date.now;
  let currentTime = 1_770_100_000_000;
  Date.now = () => currentTime;
  try {
    const harness = loadHarness();
    const id = 'session-reload';
    harness.state.sessions.set(id, { id, meta: { type: 'memda' } });

    const t0 = currentTime;
    harness.WS._setGeneratingForTest(id, true);
    const ws = harness.WS.getState(id);
    harness.WS.requestHistory(id, 'reload-test', { force: true });

    // Silence continues to t0+40s with no live content part applied — the
    // reloaded row happened at t0+22s, not "now". History rows carry ISO
    // string timestamps in production (lib/memda-ctm-history.js), never a
    // raw number — feed one here so this test actually exercises the real
    // parse path instead of the numeric shortcut `Number(ISO)` silently
    // accepts as 0.
    currentTime = t0 + 40_000;
    harness.WS.handleHistory({
      type: 'memda-history', id,
      historyRequestId: ws.historyRequestId,
      messages: [{ role: 'assistant', content: 'tool ran', historyRowUuid: 'reload-row-1', timestamp: new Date(t0 + 22_000).toISOString() }],
      total: 1,
      coverage: {
        level: 'complete', authoritative: true, complete: true, generation: 1,
        olderCursor: null, newerCursor: null, gaps: [],
      },
    });

    assert.equal(ws._lastContentPartAt, t0 + 22_000,
      'a history reload mid-turn stamps the newest row\'s own timestamp, not "now"');
  } finally {
    Date.now = realNow;
  }
});

test('noOutputHeartbeatLine (pure): null while not generating or before the threshold', () => {
  const harness = loadHarness();
  const WS = harness.WS;
  assert.equal(WS._noOutputHeartbeatLineForTest(null, 1000), null);
  assert.equal(WS._noOutputHeartbeatLineForTest({ isGenerating: false, turnStartedAt: 1000 }, 5000), null);
  assert.equal(WS._noOutputHeartbeatLineForTest({ isGenerating: true, turnStartedAt: 1000, lastContentPartAt: 1000 }, 1000 + 19_999), null);
  const line = WS._noOutputHeartbeatLineForTest({ isGenerating: true, turnStartedAt: 1000, lastContentPartAt: 1000 }, 1000 + 20_000);
  assert.equal(line, 'Working — no output for 20s (started ' + expectedClock(1000) + ')');
});
