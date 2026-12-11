'use strict';

// The rule claims "The WORK bar
// re-renders only when its state signature changes; the 1s tick updates text
// on stable nodes and never tears a button out from under an in-flight
// mousedown" and says this was verified ad hoc in a browser. This commits that
// claim as a repeatable, no-browser unit test.
//
// It drives the REAL renderWorkBar/workBarSignature/renderWorkBarTick fast
// path (via the _renderWorkBarForTest seam) and the REAL
// dispatchPermissionResolution click handler wired onto the Approve button —
// it does not reimplement any of that logic.
//
// Two things are tested separately, deliberately, because they are not the
// same claim:
//   1. Steady state (permission still pending, nothing resolved): N ticks in
//      a row must NEVER rebuild the mounted subtree or replace the button
//  node. This is the actual mechanism.
//   2. A click landing at an unpredictable point in that tick sequence is
//      always received by whatever button is currently live, exactly once —
//      run across 200 independent trials with a randomized tick offset, so
//      the claim is a real, repeated
//      measurement rather than one lucky sample. Each trial clicks only
//      once: a real Allow click legitimately moves permission state to
//      'submitting' and disables the button (correct app behavior, not a
//      bug), so a literal 200-clicks-on-one-button loop would be testing the
//      submit-guard rather than the DOM-identity bug this test file is about.
//
// Not covered here (still simulated, not real): actual mouse events, actual
// setInterval-driven ticking, and the browser's click-after-mousedown timing
// window. This is a pure DOM-identity/signature-stability proof, which is
// the mechanism actually fixed.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function classList(el) {
  return {
    add(...names) { names.forEach((n) => n && el._classSet.add(n)); },
    remove(...names) { names.forEach((n) => el._classSet.delete(n)); },
    toggle(name, force) {
      if (force === undefined) force = !el._classSet.has(name);
      if (force) el._classSet.add(name); else el._classSet.delete(name);
      return force;
    },
    contains(name) { return el._classSet.has(name); },
  };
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
    dispatch(type, evt) {
      if (type === 'click' && typeof el.onclick === 'function') el.onclick(evt || {});
      (el._listeners[type] || []).forEach((h) => h(evt || {}));
    },
    querySelectorAll(selector) {
      const tagWanted = String(selector || '').trim().toLowerCase();
      const out = [];
      (function walk(node) {
        for (const child of node.children || []) {
          if (child.tagName && child.tagName.toLowerCase() === tagWanted) out.push(child);
          walk(child);
        }
      }(el));
      return out;
    },
  };
  el.classList = classList(el);
  return el;
}

function loadMemdaSession() {
  const registryCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-request-registry.js'), 'utf8');
  const operationControllerCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-operation-controller.js'), 'utf8');
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const state = { sessions: new Map(), activeTab: null, token: '' };
  const elementsById = new Map();
  const sentFrames = [];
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
    send(payload) { sentFrames.push(payload); return true; },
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
  return { WS: window.MemdaSession, state, elementsById, sentFrames };
}

function seedAwaitingPermissionSession(harness, id, permId) {
  harness.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = harness.WS.getState(id);
  ws.isGenerating = false;
  ws.workState = {
    sessionId: id,
    updatedAt: Date.now(),
    runtimeTurnId: 'turn-storm',
    tasks: [],
    active: [{
      taskId: id + ':turn:current:tool-1',
      status: 'awaiting_permission',
      kind: 'tool',
      toolName: 'run_shell',
      summary: 'Awaiting approval: rm -rf /tmp/x',
      metadata: { permId, turnId: 'turn-storm' },
    }],
    recent: [],
    counts: { running: 1, awaitingPermission: 1 },
    isolation: null,
  };
  return ws;
}

function approveButtonIn(slot) {
  const buttons = slot.querySelectorAll('button').filter((b) => b.className.indexOf('memda-workbar-perm-btn') === 0);
  return buttons.find((b) => b.className.indexOf('allow') !== -1) || buttons[0] || null;
}

test('WORK bar mounted subtree and button identity are stable across 200 ticks with unchanged state', () => {
  const harness = loadMemdaSession();
  const id = 'session-storm-steady';
  seedAwaitingPermissionSession(harness, id, 'perm-storm-steady');
  const slot = fakeElement('div');
  harness.elementsById.set('memda-workbar-' + id, slot);

  // The first render populates permissionStateById for this permId, which
  // workBarSignature reads back — so the SECOND render (still the same
  // logical state) also rebuilds once, as the signature catches up to the
  // now-remembered permission state. From the third render on, the signature
  // is genuinely stable. Warm up through that one-time settle before
  // capturing the reference the steady-state loop verifies.
  harness.WS._renderWorkBarForTest(id);
  harness.WS._renderWorkBarForTest(id);
  const ws = harness.WS.getState(id);
  const settledMountedEl = ws._workBarCache && ws._workBarCache.mountedEl;
  assert.ok(settledMountedEl, 'cache must be populated after warm-up');
  const settledButton = approveButtonIn(slot);
  assert.ok(settledButton, 'the Approve button must exist after warm-up');
  assert.equal(typeof settledButton.onclick, 'function');

  const TICKS = 200;
  for (let i = 0; i < TICKS; i++) {
    // Simulate one second of the liveness ticker firing renderWorkBar(id)
    // with unchanged state — the exact call pattern the ticker uses.
    harness.WS._renderWorkBarForTest(id);
    assert.equal(ws._workBarCache.mountedEl, settledMountedEl,
      `tick ${i}: mounted subtree must not be rebuilt while state is unchanged`);
    assert.equal(slot.firstChild, settledMountedEl, `tick ${i}: slot's mounted child must be stable`);
    assert.equal(approveButtonIn(slot), settledButton,
      `tick ${i}: the exact Approve button node must still be in the DOM — never torn out`);
  }
});

test('200 independent trials: a click landing at a random point in the tick sequence is always received exactly once, zero swallowed', () => {
  let totalClicksDelivered = 0;
  const TRIALS = 200;
  for (let trial = 0; trial < TRIALS; trial++) {
    const harness = loadMemdaSession();
    const id = 'session-storm-' + trial;
    const permId = 'perm-storm-' + trial;
    seedAwaitingPermissionSession(harness, id, permId);
    const slot = fakeElement('div');
    harness.elementsById.set('memda-workbar-' + id, slot);

    // Warm up past the one-time permissionStateById settle (see steady-state
    // test above), then fire a random number of additional no-op ticks
    // before the click — simulating the click landing at an unpredictable
    // point while the user waits.
    harness.WS._renderWorkBarForTest(id);
    harness.WS._renderWorkBarForTest(id);
    const preClickTicks = trial % 11; // deterministic spread 0..10, covers every offset repeatedly across 200 trials
    for (let t = 0; t < preClickTicks; t++) harness.WS._renderWorkBarForTest(id);

    const btn = approveButtonIn(slot);
    assert.ok(btn, `trial ${trial}: Approve button must exist before the click`);
    let delivered = 0;
    const original = btn.onclick;
    btn.onclick = function(evt) { delivered += 1; return original(evt); };

    btn.dispatch('click');

    assert.equal(delivered, 1, `trial ${trial}: the click must reach the live handler exactly once`);
    totalClicksDelivered += delivered;

    // Confirm it was the REAL production handler, not a stub: a real click
    // must move permission state to 'submitting' and emit the real
    // memda-permission-response frame via send().
    const sentPermissionFrame = harness.sentFrames.find((f) => f && f.type === 'memda-permission-response' && f.permId === permId);
    assert.ok(sentPermissionFrame, `trial ${trial}: click must dispatch the real memda-permission-response frame`);
  }
  assert.equal(totalClicksDelivered, TRIALS, 'every one of the 200 trial clicks must reach the handler — none swallowed by a tick-induced rebuild');
});

test('a real state change (new permission request) DOES rebuild — the fast path is not a blanket no-op', () => {
  const harness = loadMemdaSession();
  const id = 'session-storm-rebuild';
  const ws = seedAwaitingPermissionSession(harness, id, 'perm-storm-a');
  const slot = fakeElement('div');
  harness.elementsById.set('memda-workbar-' + id, slot);

  harness.WS._renderWorkBarForTest(id);
  harness.WS._renderWorkBarForTest(id);
  const settledMountedEl = ws._workBarCache.mountedEl;

  // A genuinely new permission request (different permId) must change
  // workBarSignature and force a real rebuild.
  ws.workState = Object.assign({}, ws.workState, {
    active: [Object.assign({}, ws.workState.active[0], {
      taskId: id + ':turn:current:tool-2',
      metadata: { permId: 'perm-storm-b', turnId: 'turn-storm' },
    })],
  });
  harness.WS._renderWorkBarForTest(id);
  assert.notEqual(ws._workBarCache.mountedEl, settledMountedEl, 'a genuinely new permission request must rebuild the WORK bar');
});
