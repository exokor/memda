'use strict';

// The catching-up history page.
// The client renders a catching-up history page as a quiet "Syncing — Ns behind" strip,
// escalates to a "Retry" button only on a real stall, and never treats a live
// generation bump as staleness. Uses the same vm/harness pattern as
// tests/memda-history-lifecycle.test.js (pure reducer seams) and
// tests/memda-session-running-heartbeat.test.js (fakeElement DOM + the 1s tick seam).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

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
    insertBefore(child, ref) {
      const idx = ref ? el.children.indexOf(ref) : -1;
      if (idx < 0) el.children.push(child); else el.children.splice(idx, 0, child);
      child.parentNode = el;
      return child;
    },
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
    click(type) {
      (el._listeners[type || 'click'] || []).forEach((h) => h());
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

// A controllable fake setInterval/clearInterval: captures the REAL production
// callback the ticker installs so a test can fire it on demand (with a faked
// Date.now) instead of asserting only against the pure updateHistoryCatchUpStallState
// seam. Handles are plain incrementing numbers, matching what ws._livenessTimer holds.
function makeTimerRegistry() {
  let nextId = 1;
  const intervals = new Map();
  return {
    setInterval(fn) {
      const id = nextId++;
      intervals.set(id, fn);
      return id;
    },
    clearInterval(id) { intervals.delete(id); },
    has(id) { return intervals.has(id); },
    size() { return intervals.size; },
    fire(id) {
      const fn = intervals.get(id);
      if (!fn) throw new Error('no interval registered for handle ' + id);
      fn();
    },
  };
}

// A controllable fake setTimeout/clearTimeout: captures the callback so a test
// can fire it on demand (e.g. scheduleTranscriptAttach's debounce timer) instead
// of relying on real elapsed time. Handles are 1-based indices into `calls`.
function makeTimeoutRegistry() {
  const calls = [];
  return {
    calls,
    setTimeout(fn, ms) {
      calls.push({ fn, ms, cleared: false });
      return calls.length;
    },
    clearTimeout(id) {
      const call = calls[id - 1];
      if (call) call.cleared = true;
    },
    fireLast() {
      const call = calls[calls.length - 1];
      if (!call || call.cleared) throw new Error('no pending timeout to fire');
      call.fn();
    },
  };
}

function loadHarness(options) {
  const timers = (options && options.timers) || null;
  const timeouts = (options && options.timeouts) || null;
  const registryCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-request-registry.js'), 'utf8');
  const controllerCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-operation-controller.js'), 'utf8');
  const runtimeHelpersCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-session-runtime-helpers.js'), 'utf8');
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const state = { sessions: new Map(), activeTab: null };
  const elementsById = new Map();
  const sent = [];
  const window = {
    confirm: () => true,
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
    navigator: { clipboard: {}, platform: 'MacIntel' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    Date,
    setTimeout: timeouts ? timeouts.setTimeout : (() => 0),
    clearTimeout: timeouts ? timeouts.clearTimeout : (() => {}),
    setInterval: timers ? timers.setInterval : (() => 0),
    clearInterval: timers ? timers.clearInterval : (() => {}),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    send: (message) => { sent.push(message); return true; },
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
  return { WS: window.MemdaSession, state, elementsById, sent };
}

function makeSession(harness, id) {
  harness.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = harness.WS.getState(id);
  const messagesArea = fakeElement('div');
  harness.elementsById.set('memda-messages-' + id, messagesArea);
  return { ws, messagesArea };
}

// Establishes ws.historyLifecycle (lazily created) so a test can apply envelopes
// directly onto the SAME object the real render path reads.
function ensureLifecycle(harness, id, ws) {
  harness.WS._historyPresentationForSessionForTest(id, ws);
  return ws.historyLifecycle;
}

function statusText(status) {
  return (status.children || [])
    .filter((c) => c.tagName !== 'BUTTON')
    .map((c) => c.textContent)
    .filter(Boolean)
    .join('');
}

function statusButtons(status) {
  return (status.children || []).filter((c) => c.tagName === 'BUTTON');
}

// Drives the REAL handleHistory admission path end to end: register a pending
// operation first (mirroring what the app always does before a reply can be
// admitted — see tests/memda-session-running-heartbeat.test.js's own
// requestHistory-then-handleHistory sequence), then reply with `historyRequestId`
// matching the request the controller now owns. A reply with an unregistered
// requestId (e.g. `historyRequestId: 0` on a fresh session) is rejected outright
// as request_id_missing/request_unknown, so this is not optional plumbing.
function injectHistory(harness, id, ws, msg) {
  harness.WS.requestHistory(id, 'test-history-request', { force: true });
  harness.WS.handleHistory(Object.assign({
    type: 'memda-history', id, historyRequestId: ws.historyRequestId,
  }, msg));
}

// Test-seam note: the fixture used to omit `result` entirely, so the
// client fell back to its own synthesized envelope and every strip assertion passed for the
// wrong reason. Build the `result` the wire actually carries with the REAL server code
// (lib/session-messages-projection.js, as _memdaHistoryPayload does) unless a case pins its
// own. `coverage` stays absent unless a case supplies one — the no-coverage fallback path is
// itself under test.
function catchUpFrame(overrides) {
  const frame = Object.assign({
    messages: Array.from({ length: 20 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      content: 'row ' + i,
      historyRowUuid: 'row-' + i,
    })),
    catchingUp: true,
    stale: true,
    degraded: false,
    readiness: { reason: 'rows_behind' },
    lag: { bytes: 4096, seconds: 3 },
  }, overrides);
  if (!Object.prototype.hasOwnProperty.call(frame, 'result')) {
    const projectionLib = require('../lib/session-messages-projection');
    const coverage = frame.coverage
      || projectionLib.conversationPageCoverage(frame, frame.messages);
    frame.result = projectionLib.conversationLifecycleEnvelope(
      Object.assign({}, frame, { coverage })
    ).result;
  }
  return frame;
}

function applyFrame(harness, id, ws, history, msg) {
  const items = msg.messages;
  const envelope = harness.WS._historyLifecycleEnvelopeFromMessageForTest(id, msg, items);
  const result = harness.WS._applyHistoryLifecycleEnvelopeForTest(history, envelope);
  ws.messages = items;
  ws.messageCount = items.length;
  return result;
}

// Each incoming "memda-history" frame answers its OWN client request — begin a fresh
// owned request (sequential requestId, matching the real controller's dispatch order)
// before applying it, so the envelope's historyRequestId is recognized, not rejected
// as request_unknown.
function pushFrame(harness, id, ws, history, requestId, overrides) {
  harness.WS._beginHistoryLifecycleRequestForTest(history, {
    requestId: requestId, mode: 'replace', cursor: null, requestedGeneration: 0,
  });
  const msg = catchUpFrame(Object.assign({ historyRequestId: requestId }, overrides));
  return applyFrame(harness, id, ws, history, msg);
}

// A lag-only page with no `coverage` object lands as content
// with a tail coverage and a quiet "Syncing" strip — never the gapped-page copy.
test('a lag-only catching-up page renders Syncing, not "Some messages are unavailable"', () => {
  const harness = loadHarness();
  const id = 'session-1';
  const { ws, messagesArea } = makeSession(harness, id);
  const history = ensureLifecycle(harness, id, ws);

  const result = pushFrame(harness, id, ws, history, 1);
  assert.equal(result.applied, true);
  assert.equal(history.coverage.level, 'tail');
  assert.equal(history.coverage.gaps.length, 0);
  assert.equal(history.catchUp.active, true);

  harness.WS._refreshHistoryPresentationForTest(id);
  const status = messagesArea.querySelector('.memda-history-content-status');
  assert.ok(status, 'expected the content-status strip to render');
  assert.equal(statusText(status), 'Syncing — 3s behind');
  assert.equal(statusButtons(status).length, 0, 'a quiet catching-up strip has no button');
});

// Same frame, but WITH a coverage envelope — identical outcome.
test('the same outcome holds when the server attaches a coverage envelope', () => {
  const harness = loadHarness();
  const id = 'session-2';
  const { ws, messagesArea } = makeSession(harness, id);
  const history = ensureLifecycle(harness, id, ws);

  pushFrame(harness, id, ws, history, 1, {
    coverage: {
      level: 'tail', authoritative: false, complete: false, generation: 0,
      olderCursor: null, newerCursor: null, gaps: [],
      catchingUp: true, lag: { bytes: 4096, seconds: 3 },
    },
  });
  assert.equal(history.coverage.level, 'tail');
  assert.equal(history.coverage.gaps.length, 0);
  assert.equal(history.catchUp.active, true);

  harness.WS._refreshHistoryPresentationForTest(id);
  const status = messagesArea.querySelector('.memda-history-content-status');
  assert.equal(statusText(status), 'Syncing — 3s behind');
  assert.equal(statusButtons(status).length, 0);
});

// A real gap (coverage.level 'gapped' with evidence) is unchanged.
test('a real gapped page keeps "Some messages are unavailable." and its repair button', () => {
  const harness = loadHarness();
  const id = 'session-3';
  const { ws, messagesArea } = makeSession(harness, id);
  const history = ensureLifecycle(harness, id, ws);

  pushFrame(harness, id, ws, history, 1, {
    catchingUp: false,
    stale: false,
    coverage: {
      level: 'gapped', authoritative: false, complete: false, generation: 0,
      olderCursor: null, newerCursor: null,
      gaps: [{
        evidence: 'residual_range',
        repair: { mode: 'prepend', cursor: 'older-gap-1' },
      }],
    },
  });
  assert.equal(history.coverage.level, 'gapped');

  harness.WS._refreshHistoryPresentationForTest(id);
  const status = messagesArea.querySelector('.memda-history-content-status');
  assert.equal(statusText(status), 'Some messages are unavailable.');
  const buttons = statusButtons(status);
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].textContent, 'Retry missing range');

  // Compared field-by-field: `repairRequest` is a plain object minted inside the
  // sandbox's vm realm, so deepStrictEqual's cross-realm prototype check rejects it
  // even when every own property matches.
  const repairRequest = harness.WS._historyGapRepairRequestForTest(history);
  assert.equal(repairRequest.mode, 'prepend');
  assert.equal(repairRequest.before, 'older-gap-1');
});

// Fake timers drive the stall escalation via the existing 1s liveness tick seam.
test('escalates to "History is delayed" only after a real stall, never while generating', () => {
  const harness = loadHarness();
  const id = 'session-4';
  const { ws, messagesArea } = makeSession(harness, id);
  const history = ensureLifecycle(harness, id, ws);
  harness.WS._setGeneratingForTest(id, false);

  const realNow = Date.now;
  const t0 = 1_800_000_000_000;
  try {
    Date.now = () => t0;
    pushFrame(harness, id, ws, history, 1);
    harness.WS._updateHistoryCatchUpStallStateForTest(ws, Date.now());
    harness.WS._refreshHistoryPresentationForTest(id);
    let status = messagesArea.querySelector('.memda-history-content-status');
    assert.equal(statusText(status), 'Syncing — 3s behind');
    assert.equal(statusButtons(status).length, 0);

    Date.now = () => t0 + 30_000;
    pushFrame(harness, id, ws, history, 2);
    harness.WS._updateHistoryCatchUpStallStateForTest(ws, Date.now());
    harness.WS._refreshHistoryPresentationForTest(id);
    status = messagesArea.querySelector('.memda-history-content-status');
    assert.equal(statusText(status), 'Syncing — 3s behind', 'not stalled yet at 30s');

    Date.now = () => t0 + 61_000;
    pushFrame(harness, id, ws, history, 3);
    harness.WS._updateHistoryCatchUpStallStateForTest(ws, Date.now());
    harness.WS._refreshHistoryPresentationForTest(id);
    status = messagesArea.querySelector('.memda-history-content-status');
    assert.equal(statusText(status), 'History is delayed (3s behind)');
    const buttons = statusButtons(status);
    assert.equal(buttons.length, 1);
    assert.equal(buttons[0].textContent, 'Retry');
    assert.equal(buttons[0].getAttribute('aria-label'), 'Retry Memda history refresh');

    harness.sent.length = 0;
    buttons[0].click();
    const historyRequests = harness.sent.filter((m) => m.type === 'memda-history-request');
    assert.equal(historyRequests.length, 1);
    assert.equal(historyRequests[0].reason, 'history-catchup-stalled');
    assert.equal(Object.prototype.hasOwnProperty.call(historyRequests[0], 'noCache'), false);
    // The click above dispatched a real, still-pending 'history' lane on ws's own
    // operation controller (a live request this test never replies to) — reset it so
    // the presentation below reflects the incoming frame, not a stuck loading lane.
    ws.historyOperationController = null;

    // A subsequent frame with catchingUp absent clears active/stalled/the strip.
    pushFrame(harness, id, ws, history, 4, {
      catchingUp: false, stale: false, degraded: false, readiness: {}, lag: null,
      coverage: {
        level: 'tail', authoritative: true, complete: false, generation: 0,
        olderCursor: null, newerCursor: null, gaps: [],
      },
    });
    assert.equal(history.catchUp.active, false);
    assert.equal(history.catchUp.stalled, false);
    harness.WS._refreshHistoryPresentationForTest(id);
    assert.equal(messagesArea.querySelector('.memda-history-content-status'), null);
  } finally {
    Date.now = realNow;
  }
});

test('never escalates while a turn is generating', () => {
  const harness = loadHarness();
  const id = 'session-5';
  const { ws, messagesArea } = makeSession(harness, id);
  const history = ensureLifecycle(harness, id, ws);
  harness.WS._setGeneratingForTest(id, true);

  const realNow = Date.now;
  const t0 = 1_800_100_000_000;
  try {
    Date.now = () => t0;
    pushFrame(harness, id, ws, history, 1);
    Date.now = () => t0 + 61_000;
    pushFrame(harness, id, ws, history, 2);
    harness.WS._updateHistoryCatchUpStallStateForTest(ws, Date.now());
    harness.WS._refreshHistoryPresentationForTest(id);
    const status = messagesArea.querySelector('.memda-history-content-status');
    assert.equal(statusText(status), 'Syncing — 3s behind', 'still generating — never escalates');
  } finally {
    Date.now = realNow;
  }
});

test('three consecutive frames with non-shrinking lag escalate by the frame rule before 60s', () => {
  const harness = loadHarness();
  const id = 'session-6';
  const { ws, messagesArea } = makeSession(harness, id);
  const history = ensureLifecycle(harness, id, ws);
  harness.WS._setGeneratingForTest(id, false);

  const realNow = Date.now;
  const t0 = 1_800_200_000_000;
  try {
    [0, 5_000, 10_000].forEach((offset, index) => {
      Date.now = () => t0 + offset;
      pushFrame(harness, id, ws, history, index + 1);
    });
    harness.WS._updateHistoryCatchUpStallStateForTest(ws, t0 + 10_000);
    harness.WS._refreshHistoryPresentationForTest(id);
    const status = messagesArea.querySelector('.memda-history-content-status');
    assert.equal(statusText(status), 'History is delayed (3s behind)', 'frame-rule escalation before 60s');
  } finally {
    Date.now = realNow;
  }
});

// Source pin — none of the nine automatic-refetch call sites send noCache.
test('automatic history refetches never send noCache; user/repair retries still do', () => {
  const source = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  function functionBody(name) {
    const start = source.indexOf('function ' + name + '(');
    assert.ok(start >= 0, 'expected to find function ' + name);
    let depth = 0;
    let i = source.indexOf('{', start);
    const bodyStart = i;
    for (; i < source.length; i++) {
      if (source[i] === '{') depth++;
      else if (source[i] === '}') {
        depth--;
        if (depth === 0) break;
      }
    }
    return source.slice(bodyStart, i + 1);
  }
  const automaticSites = [
    'handleConversationUpdated',
    'handleMemdaTurnTerminal',
    'handleTranscriptAppend',
    'handleWorkState',
    'scheduleReasoningParityReconcile',
    'handleHistoryReprojectResult',
    'handleResponse',
    'handleError',
    'startMemdaLivenessTicker',
    'scheduleTranscriptAttach',
  ];
  automaticSites.forEach((name) => {
    assert.equal(
      functionBody(name).includes('noCache'),
      false,
      name + ' must never send noCache from an automatic refetch'
    );
  });
  assert.ok(functionBody('requestHistoryGapRepair').includes('noCache'), 'gap repair still forces a fresh read');
  assert.ok(functionBody('_renderHistoryContentStatus').includes('noCache'), 'the user-driven error-state retry still forces a fresh read');
});

// A live generation bump is not staleness.
test('a live item with a higher generation resets the projection but is not staleness', () => {
  const harness = loadHarness();
  const id = 'session-7';
  const { ws } = makeSession(harness, id);
  const history = ensureLifecycle(harness, id, ws);
  history.canonical.itemsById['row-1'] = { id: 'row-1', content: 'known', historyIndex: 1 };
  history.canonical.orderedIds.push('row-1');
  history.coverage.generation = 1;

  const result = harness.WS._applyHistoryLifecycleEventForTest(history, {
    item: { id: 'row-2', content: 'live', historyIndex: 2 },
    generation: 2,
    timelineIdentity: null,
  });
  assert.equal(result.applied, true);
  assert.notEqual(history.freshness.state, 'catching_up');

  const view = harness.WS._deriveHistoryPresentationForTest(history);
  assert.equal(view.mode, 'content');
  assert.equal(view.stale, false, 'presentation.stale is false when freshness is not stale and there is no error');
});

// ---------------------------------------------------------------------------
// The ticker lifecycle: the pure updateHistoryCatchUpStallState
// seam above proves the stall MATH, but not that the real 1s liveness ticker actually
// starts for an idle catching-up session, or ever stops for an idle non-catching-up
// one. These drive the REAL setInterval callback startMemdaLivenessTicker installs
// (captured by a fake timer registry), with a faked Date.now, instead of calling the
// seam directly — the exact gap a reviewer flagged.
// ---------------------------------------------------------------------------

test('ticker: a catching-up frame on an idle session starts the shared 1s ticker, which escalates on its own real callback', () => {
  const timers = makeTimerRegistry();
  const harness = loadHarness({ timers });
  const id = 'session-ticker-1';
  const { ws, messagesArea } = makeSession(harness, id);
  harness.WS._setGeneratingForTest(id, false);
  assert.equal(timers.size(), 0, 'an idle session with no catch-up starts no ticker');

  const realNow = Date.now;
  const t0 = 1_900_000_000_000;
  try {
    Date.now = () => t0;
    injectHistory(harness, id, ws, {
      messages: catchUpFrame().messages, total: 20,
      catchingUp: true, stale: true, degraded: false,
      readiness: { reason: 'rows_behind' }, lag: { bytes: 4096, seconds: 3 },
    });

    assert.equal(timers.size(), 1, 'a catching-up reply on an idle session starts exactly one interval');
    assert.ok(ws._livenessTimer, 'ws._livenessTimer should hold the captured interval handle');
    assert.equal(ws.historyLifecycle.catchUp.active, true);

    // Fire the REAL interval callback at +61s — the stall check runs inside it.
    Date.now = () => t0 + 61_000;
    timers.fire(ws._livenessTimer);

    assert.equal(ws.historyLifecycle.catchUp.stalled, true);
    const status = messagesArea.querySelector('.memda-history-content-status');
    assert.equal(statusText(status), 'History is delayed (3s behind)');
  } finally {
    Date.now = realNow;
  }
});

test('ticker: a settled non-catching-up reply on an idle session lets the ticker\'s own next beat stop it', () => {
  const timers = makeTimerRegistry();
  const harness = loadHarness({ timers });
  const id = 'session-ticker-2';
  const { ws } = makeSession(harness, id);
  harness.WS._setGeneratingForTest(id, false);

  const realNow = Date.now;
  const t0 = 1_900_100_000_000;
  try {
    Date.now = () => t0;
    injectHistory(harness, id, ws, {
      messages: catchUpFrame().messages, total: 20,
      catchingUp: true, stale: true, degraded: false,
      readiness: { reason: 'rows_behind' }, lag: { bytes: 4096, seconds: 3 },
    });
    assert.equal(timers.size(), 1);
    const handle = ws._livenessTimer;

    // A later settled reply clears catchUp — the ticker itself is untouched by this
    // call (only the NEXT beat's own guard notices idle+settled and stops it).
    injectHistory(harness, id, ws, {
      messages: catchUpFrame().messages, total: 20,
      catchingUp: false, stale: false, degraded: false,
      coverage: {
        level: 'tail', authoritative: true, complete: false, generation: 0,
        olderCursor: null, newerCursor: null, gaps: [],
      },
    });
    assert.equal(ws.historyLifecycle.catchUp.active, false);
    assert.equal(timers.has(handle), true, 'the ticker is still armed right after the settled reply');

    Date.now = () => t0 + 1_000;
    timers.fire(handle);

    assert.equal(timers.has(handle), false, 'the next real beat clears the interval once idle and not catching up');
    assert.equal(ws._livenessTimer, null, 'no interval remains for an idle, non-catching-up session');
  } finally {
    Date.now = realNow;
  }
});

test('ticker: a generating session keeps the ticker regardless of catchUp; ending the turn with catchUp inactive stops it', () => {
  const timers = makeTimerRegistry();
  const harness = loadHarness({ timers });
  const id = 'session-ticker-3';
  const { ws } = makeSession(harness, id);
  const history = ensureLifecycle(harness, id, ws);

  harness.WS._setGeneratingForTest(id, true);
  assert.equal(timers.size(), 1, 'generating starts the ticker');
  const handle = ws._livenessTimer;
  assert.equal(history.catchUp.active, false, 'no catch-up in play for this session');

  const realNow = Date.now;
  const t0 = 1_900_200_000_000;
  try {
    // The real callback survives a beat while generating, even with no catch-up.
    Date.now = () => t0;
    timers.fire(handle);
    assert.equal(timers.has(handle), true, 'the ticker keeps running while generating, catchUp or not');

    // Ending the turn (catchUp still inactive) stops the ticker — this is the
    // "runs forever for an idle session" failure mode:
    // it cannot occur because either the falling edge or the next beat clears it.
    harness.WS._setGeneratingForTest(id, false);
    assert.equal(timers.has(handle), false, 'the ticker stops once the turn ends with no catch-up in play');
    assert.equal(ws._livenessTimer, null);
  } finally {
    Date.now = realNow;
  }
});

// ---------------------------------------------------------------------------
// A stale-lane frame (degraded:true, catchingUp:true, no lag) is not a catch-up
// frame: the non-shrinking-frames rule must not count lag-0 frames as a stall, and
// the Retry button predicate must not key on a stale `lastError` while the client is
// quietly syncing.
// ---------------------------------------------------------------------------

test('a stale-lane degraded frame is never a catch-up frame, even when it echoes catchingUp:true', () => {
  const harness = loadHarness();
  const id = 'session-fr2-a';
  const { ws, messagesArea } = makeSession(harness, id);
  const history = ensureLifecycle(harness, id, ws);

  pushFrame(harness, id, ws, history, 1, {
    degraded: true,
    degradedReason: 'freshness_gate',
    catchingUp: true,
    stale: true,
    readiness: { reason: 'rows_behind' },
    lag: { bytes: 4096, seconds: 3 },
  });

  assert.equal(history.catchUp.active, false, 'a stale-lane frame never activates catchUp');
  assert.equal(history.freshness.state, 'stale');

  harness.WS._refreshHistoryPresentationForTest(id);
  const status = messagesArea.querySelector('.memda-history-content-status');
  assert.equal(statusText(status), 'Conversation history may be incomplete.');
  assert.ok(!statusText(status).includes('Syncing'), 'never renders the Syncing copy for a degraded reply');
});

// A degraded reply must also leave a PRE-EXISTING active catchUp alone (neither
// re-activates nor resets it) — only a non-degraded frame may reset it.
test('a degraded frame does not reset a catchUp that was already active', () => {
  const harness = loadHarness();
  const id = 'session-fr2-a2';
  const { ws } = makeSession(harness, id);
  const history = ensureLifecycle(harness, id, ws);

  pushFrame(harness, id, ws, history, 1, { lag: { bytes: 4096, seconds: 3 } });
  assert.equal(history.catchUp.active, true);
  const before = Object.assign({}, history.catchUp);

  pushFrame(harness, id, ws, history, 2, {
    degraded: true, degradedReason: 'freshness_gate', catchingUp: true, stale: true,
  });

  assert.deepEqual(Object.assign({}, history.catchUp), before, 'a degraded reply leaves an already-active catchUp untouched');
  assert.equal(history.freshness.state, 'stale');
});

function nonShrinkingStallOutcome(lagBytesSequence) {
  const harness = loadHarness();
  const id = 'session-fr2-b-' + lagBytesSequence.join('-');
  const { ws } = makeSession(harness, id);
  const history = ensureLifecycle(harness, id, ws);
  harness.WS._setGeneratingForTest(id, false);
  const realNow = Date.now;
  const t0 = 1_900_300_000_000;
  try {
    lagBytesSequence.forEach((bytes, index) => {
      Date.now = () => t0 + index * 5_000;
      pushFrame(harness, id, ws, history, index + 1, {
        lag: { bytes, seconds: bytes > 0 ? 3 : 0 },
      });
    });
    harness.WS._updateHistoryCatchUpStallStateForTest(ws, t0 + (lagBytesSequence.length - 1) * 5_000);
    return history.catchUp.stalled;
  } finally {
    Date.now = realNow;
  }
}

test('the non-shrinking-frames rule only counts frames with real (>0) lag', () => {
  assert.equal(nonShrinkingStallOutcome([0, 0, 0]), false, 'three lag-0 frames never stall by the frame rule');
  assert.equal(nonShrinkingStallOutcome([4096, 4096, 4096]), true, 'three non-shrinking real-lag frames stall');
  assert.equal(nonShrinkingStallOutcome([4096, 2048, 4096]), false, 'a shrink resets the non-shrinking streak');
});

test('stalled copy omits "(Ns behind)" at lagSeconds 0 but keeps the Retry button', () => {
  const harness = loadHarness();
  const id = 'session-fr2-c1';
  const { ws, messagesArea } = makeSession(harness, id);
  const history = ensureLifecycle(harness, id, ws);
  history.catchUp = {
    active: true, lagBytes: 4096, lagSeconds: 0, sinceMs: 0, frames: 3,
    lastLagBytes: 4096, stalled: true, nonShrinkingFrames: 3,
  };
  ws.messages = catchUpFrame().messages;
  ws.messageCount = ws.messages.length;

  harness.WS._refreshHistoryPresentationForTest(id);
  const status = messagesArea.querySelector('.memda-history-content-status');
  assert.equal(statusText(status), 'History is delayed');
  const buttons = statusButtons(status);
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].textContent, 'Retry');
});

test('stalled copy includes "(3s behind)" when lagSeconds is 3', () => {
  const harness = loadHarness();
  const id = 'session-fr2-c2';
  const { ws, messagesArea } = makeSession(harness, id);
  const history = ensureLifecycle(harness, id, ws);
  history.catchUp = {
    active: true, lagBytes: 4096, lagSeconds: 3, sinceMs: 0, frames: 3,
    lastLagBytes: 4096, stalled: true, nonShrinkingFrames: 3,
  };
  ws.messages = catchUpFrame().messages;
  ws.messageCount = ws.messages.length;

  harness.WS._refreshHistoryPresentationForTest(id);
  const status = messagesArea.querySelector('.memda-history-content-status');
  assert.equal(statusText(status), 'History is delayed (3s behind)');
});

test('a stale history.lastError never adds a button while quietly syncing', () => {
  const harness = loadHarness();
  const id = 'session-fr2-d';
  const { ws, messagesArea } = makeSession(harness, id);
  const history = ensureLifecycle(harness, id, ws);
  history.lastError = { code: 'stale_leftover', recoverable: true };
  history.catchUp = {
    active: true, lagBytes: 4096, lagSeconds: 3, sinceMs: Date.now(), frames: 1,
    lastLagBytes: 0, stalled: false, nonShrinkingFrames: 1,
  };
  ws.messages = catchUpFrame().messages;
  ws.messageCount = ws.messages.length;

  harness.WS._refreshHistoryPresentationForTest(id);
  const status = messagesArea.querySelector('.memda-history-content-status');
  assert.equal(statusText(status), 'Syncing — 3s behind');
  assert.equal(statusButtons(status).length, 0, 'no button while active && !stalled, even with a stale lastError');
});

// A follow-up: scheduleTranscriptAttach's debounced refetch (fired
// from handleTranscriptAppend on a live transcript-append event) never sends noCache —
// it is one automatic-refetch site the source pin must cover.
test('follow-up: the debounced transcript-append refetch never sends noCache', () => {
  const timeouts = makeTimeoutRegistry();
  const harness = loadHarness({ timeouts });
  const id = 'session-transcript-attach';
  makeSession(harness, id);
  harness.state.activeTab = id;

  harness.WS.handleTranscriptAppend({ id, recordType: 'assistant' });
  assert.equal(timeouts.calls.length, 1, 'expected scheduleTranscriptAttach to arm its debounce timer');
  assert.equal(timeouts.calls[0].ms, 120, 'debounce should use TRANSCRIPT_ATTACH_DEBOUNCE_MS');

  harness.sent.length = 0;
  timeouts.fireLast();

  const historyRequests = harness.sent.filter((m) => m.type === 'memda-history-request');
  assert.equal(historyRequests.length, 1);
  assert.equal(historyRequests[0].reason, 'memda-transcript-append:assistant');
  assert.equal(Object.prototype.hasOwnProperty.call(historyRequests[0], 'noCache'), false);
  assert.ok(['append', 'replace'].includes(historyRequests[0].mode));
});

// ---------------------------------------------------------------------------
// NO STUB — the envelope is built by the REAL server code
// (lib/session-messages-projection.js, exactly as _memdaHistoryPayload does) and
// fed into the REAL client reducer. This is the seam every other harness skipped:
// the strip fixtures omitted `result`, and the server contract harness stubbed
// `_memdaHistoryPayload`, so no test ever saw a real fresh-lane catch-up frame.
const serverProjection = require('../lib/session-messages-projection');

// Mirrors server.js `_memdaHistoryPayload`: coverage from conversationPageCoverage,
// then Object.assign of conversationLifecycleEnvelope's { timeline, result }.
function realWireFrame(pageExtras) {
  const messages = Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: 'row ' + i,
    historyRowUuid: 'row-' + i,
  }));
  const page = Object.assign({
    offset: 0,
    has_more: true,
    olderCursor: 'older-1',
    messages,
  }, pageExtras);
  const coverage = serverProjection.conversationPageCoverage(page, messages);
  const envelope = serverProjection.conversationLifecycleEnvelope(
    Object.assign({}, page, { coverage, timelineIdentity: null })
  );
  return Object.assign({}, page, {
    coverage,
    timelineIdentity: null,
    timeline: envelope.timeline,
    result: envelope.result,
  });
}

// With the REAL envelope on the wire, a fresh-lane catch-up page must
// enter the catch-up state and render the quiet strip. Previously the envelope stamped
// `result.status:'degraded'` for every catch-up page and the client keyed on that alone,
// so `catchUp.active` was false and the strip read "Conversation history may be
// incomplete. [Retry]".
test('a REAL fresh-lane catch-up envelope drives the client into the catch-up state', () => {
  const harness = loadHarness();
  const id = 'session-real-catchup';
  const { ws, messagesArea } = makeSession(harness, id);
  const history = ensureLifecycle(harness, id, ws);

  const msg = realWireFrame({
    settled: false,
    stale: true,
    catchingUp: true,
    degraded: false,
    readiness: { reason: 'rows_behind' },
    lag: { bytes: 4096, seconds: 3 },
  });
  assert.equal(msg.result.status, 'degraded', 'the real envelope keeps status degraded');
  assert.equal(msg.result.transient, true, 'the real envelope marks a catch-up page transient');

  harness.WS._beginHistoryLifecycleRequestForTest(history, {
    requestId: 1, mode: 'replace', cursor: null, requestedGeneration: 0,
  });
  const applied = applyFrame(harness, id, ws, history,
    Object.assign({ historyRequestId: 1 }, msg));
  assert.equal(applied.applied, true);
  assert.equal(history.catchUp.active, true);
  assert.equal(history.freshness.state, 'catching_up');
  assert.equal(history.coverage.level, 'tail');
  assert.equal(history.coverage.gaps.length, 0);

  harness.WS._refreshHistoryPresentationForTest(id);
  const status = messagesArea.querySelector('.memda-history-content-status');
  assert.ok(status, 'expected the content-status strip to render');
  assert.ok(
    statusText(status).startsWith('Syncing —'),
    'expected a quiet Syncing strip, got: ' + statusText(status)
  );
  assert.equal(statusButtons(status).length, 0, 'a quiet catching-up strip has no button');
});

// The mirror case: the REAL envelope of a stale-lane page (a genuine miss) is NOT transient,
// so it must stay on the degraded copy with its Retry button — preserved.
test('a REAL stale-lane envelope is not a catch-up frame and keeps its Retry button', () => {
  const harness = loadHarness();
  const id = 'session-real-stale';
  const { ws, messagesArea } = makeSession(harness, id);
  const history = ensureLifecycle(harness, id, ws);

  const msg = realWireFrame({
    settled: false,
    stale: true,
    catchingUp: true,
    degraded: true,
    degradedReason: 'freshness_gate',
    readiness: { reason: 'rows_behind' },
    lag: { bytes: 4096, seconds: 3 },
  });
  assert.equal(
    Object.prototype.hasOwnProperty.call(msg.result, 'transient'), false,
    'a stale-lane page is never transient'
  );

  harness.WS._beginHistoryLifecycleRequestForTest(history, {
    requestId: 1, mode: 'replace', cursor: null, requestedGeneration: 0,
  });
  applyFrame(harness, id, ws, history, Object.assign({ historyRequestId: 1 }, msg));
  assert.equal(history.catchUp.active, false);
  assert.equal(history.freshness.state, 'stale');

  harness.WS._refreshHistoryPresentationForTest(id);
  const status = messagesArea.querySelector('.memda-history-content-status');
  assert.ok(status, 'expected the content-status strip to render');
  assert.equal(statusText(status), 'Conversation history may be incomplete.');
  assert.equal(statusButtons(status).length, 1, 'a real degraded page keeps its Retry button');
  assert.equal(statusButtons(status)[0].textContent, 'Retry');
});

// The source pin extension: index.html's visibility-return replay is an automatic
// refetch too — it must not ask for the degraded lane; the earlier path sent noCache.
test('index.html hidden-return replay never sends noCache', () => {
  const source = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  const marker = "'hidden-return'";
  const at = source.indexOf(marker);
  assert.ok(at >= 0, "expected a 'hidden-return' requestHistory call in index.html");
  const call = source.slice(source.lastIndexOf('requestHistory?.(', at), source.indexOf(')', at) + 1);
  assert.equal(
    call.includes('noCache'), false,
    'hidden-return replay must never send noCache: ' + call
  );
});

// ---------------------------------------------------------------------------
// The stale-append recovery latch must release, or the strip sticks on
// "Conversation history may be incomplete." at idle. When the client's projection
// epoch falls behind the server's, every append refetch comes back cursorStale;
// `_historyCursorRecoveryPending` is only cleared when a `history`-lane (replace)
// operation settles, so an `around` recovery reply that is itself stale must not
// drop later recoveries — a watermark-free replace has to re-sync the epoch.
// ---------------------------------------------------------------------------

function historyRequests(harness, reason) {
  return harness.sent.filter((m) => m && m.type === 'memda-history-request'
    && (!reason || m.reason === reason));
}

function durableRows(count, prefix) {
  return Array.from({ length: count }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: prefix + ' ' + i,
    historyRowUuid: prefix + '-' + i,
  }));
}

// Reply to whatever request the client last dispatched (handleHistory stamps the
// reply's mode from the operation the controller owns, so the client's own request
// mode — append/around/replace — is what the admission path sees).
function replyToLastRequest(harness, id, ws, msg) {
  const request = historyRequests(harness).slice(-1)[0];
  // Echo the v3 contract fields the server echoes, so the reply is admitted by the
  // operation the client actually owns (mode/cursor/generation/cycle must all match).
  harness.WS.handleHistory(Object.assign({
    type: 'memda-history', id, historyRequestId: request.historyRequestId,
    historyContractVersion: request.historyContractVersion,
    historyCycleId: request.historyCycleId,
    historyMode: request.historyMode,
    requestedCursor: request.historyCursor,
    requestedGeneration: request.requestedGeneration,
    requestedOrderingGeneration: request.requestedOrderingGeneration,
  }, msg));
}

function staleReply(epoch, error) {
  return {
    messages: [], total: 20, settled: true, stale: false, degraded: false,
    cursorStale: true, error: error,
    projection: { epoch: epoch },
    result: { status: 'ok', source: 'rows', reason: '' },
  };
}

test('a stale cursor-recovery reply releases the latch and re-syncs with a watermark-free replace page', () => {
  const harness = loadHarness();
  const id = 'session-recovery-latch';
  const { ws, messagesArea } = makeSession(harness, id);
  ensureLifecycle(harness, id, ws);
  const realNow = Date.now;
  const t0 = 1_900_300_000_000;
  try {
    Date.now = () => t0;

    // (1) the initial replace page at epoch E is accepted.
    harness.WS.requestHistory(id, 'memda-history-initial', { force: true });
    replyToLastRequest(harness, id, ws, {
      messages: durableRows(20, 'row'), total: 20, settled: true,
      projection: { epoch: 22180 },
      result: { status: 'ok', source: 'rows', reason: '' },
    });
    assert.equal(ws._historyProjectionEpoch, 22180);

    // (2) an automatic append refetch comes back watermark-stale at epoch E+1 with
    // zero rows: the client escalates with the `around` cursor-stale recovery page.
    harness.WS.requestHistory(id, 'memda-transcript-append:test', { force: true });
    assert.equal(historyRequests(harness, 'memda-transcript-append:test')[0].mode, 'append');
    replyToLastRequest(harness, id, ws, staleReply(22181, 'watermark_stale'));
    const around = historyRequests(harness, 'memda-history-cursor-stale');
    assert.equal(around.length, 1, 'the first stale append sends one around recovery page');
    assert.equal(around[0].mode, 'around');
    assert.equal(ws._historyCursorRecoveryPending, true);

    // (3) that around reply is ITSELF stale — the recovery must not be dropped.
    replyToLastRequest(harness, id, ws, staleReply(22181, 'cursor_stale'));
    const replace = historyRequests(harness, 'memda-history-watermark-stale');
    assert.equal(replace.length, 1, 'a stale recovery reply escalates to a replace reconcile page');
    assert.equal(replace[0].mode, 'replace');
    assert.equal(
      Object.prototype.hasOwnProperty.call(replace[0], 'historyWatermark'), false,
      'the reconcile page is watermark-free'
    );
    assert.equal(ws._historyCursorRecoveryPending, false, 'the latch is released for the replace');

    // (4) the replace reply re-syncs the epoch and clears the sticky notice.
    replyToLastRequest(harness, id, ws, {
      messages: durableRows(20, 'fresh'), total: 20, settled: true,
      projection: { epoch: 22181 },
      result: { status: 'ok', source: 'rows', reason: '' },
    });
    assert.equal(ws._historyProjectionEpoch, 22181);
    assert.equal(ws.historyLifecycle.lastError, null);
    assert.notEqual(ws.historyLifecycle.freshness.state, 'stale');
    harness.WS._refreshHistoryPresentationForTest(id);
    const status = messagesArea.querySelector('.memda-history-content-status');
    assert.equal(status ? statusText(status) : '', '', 'no sticky incomplete strip once re-synced');

    // (5) bounded: a second stale recovery inside 30s does not send another replace.
    Date.now = () => t0 + 10_000;
    harness.WS.requestHistory(id, 'memda-transcript-append:test-2', { force: true });
    replyToLastRequest(harness, id, ws, staleReply(22182, 'watermark_stale'));
    replyToLastRequest(harness, id, ws, staleReply(22182, 'cursor_stale'));
    assert.equal(
      historyRequests(harness, 'memda-history-watermark-stale').length, 1,
      'at most one recovery escalation per 30s window'
    );
  } finally {
    Date.now = realNow;
  }
});

// ---------------------------------------------------------------------------
// Re-review: now that the server stamps `result.transient:true`
// on every fresh-lane catch-up page, `handleHistory`'s fallback
// (`degraded = msg.degraded === true || resultTransient`) turned each of those pages into
// a DEGRADED one — arming the auto-retry and, for a 0-row append, the
// "unavailable" copy + HTTP fallback. A transient catch-up page is content, not a fault.
// (The case it was written for — pendingConversationEnvelope's importing push — is
// still degraded: it is transient without being a catch-up page.)
// ---------------------------------------------------------------------------

function realCatchUpFrame(rowCount, extras) {
  const messages = Array.from({ length: rowCount }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: 'row ' + i,
    historyRowUuid: 'row-' + i,
  }));
  const page = Object.assign({
    offset: 0, has_more: true, olderCursor: 'older-1', messages, total: 20,
    settled: false, stale: true, catchingUp: true, degraded: false,
    readiness: { reason: 'rows_behind' }, lag: { bytes: 4096, seconds: 3 },
    projectionEpoch: 22180, projection: { epoch: 22180 },
  }, extras);
  const coverage = serverProjection.conversationPageCoverage(page, messages);
  const envelope = serverProjection.conversationLifecycleEnvelope(
    Object.assign({}, page, { coverage, timelineIdentity: null })
  );
  assert.equal(envelope.result.transient, true, 'the real wire frame is transient');
  return Object.assign({}, page, {
    coverage, timelineIdentity: null, timeline: envelope.timeline, result: envelope.result,
  });
}

test('a transient catch-up page is content, not a degraded history (no auto-retry)', () => {
  const timeouts = makeTimeoutRegistry();
  const harness = loadHarness({ timeouts });
  const id = 'session-transient-catchup';
  const { ws } = makeSession(harness, id);
  ensureLifecycle(harness, id, ws);

  harness.WS.requestHistory(id, 'memda-history-initial', { force: true });
  replyToLastRequest(harness, id, ws, realCatchUpFrame(20));

  assert.notEqual(ws._historyDegraded, true, 'a catch-up page is not a degraded history');
  assert.ok(!ws._historyAutoRetryTimer, 'a catch-up page never arms the degraded auto-retry');
  assert.equal(ws.historyLifecycle.catchUp.active, true);
});

test('a 0-row transient catch-up append is not "history unavailable"', () => {
  const timeouts = makeTimeoutRegistry();
  const harness = loadHarness({ timeouts });
  const id = 'session-transient-empty';
  const { ws } = makeSession(harness, id);
  ensureLifecycle(harness, id, ws);

  harness.WS.requestHistory(id, 'memda-history-initial', { force: true });
  replyToLastRequest(harness, id, ws, {
    messages: durableRows(20, 'row'), total: 20, settled: true,
    projection: { epoch: 22180 },
    result: { status: 'ok', source: 'rows', reason: '' },
  });
  assert.equal(ws._historyProjectionEpoch, 22180);

  harness.WS.requestHistory(id, 'memda-transcript-append:test', { force: true });
  replyToLastRequest(harness, id, ws, realCatchUpFrame(0));

  assert.notEqual(ws.historyStatus, 'error', 'a catch-up append never presents history as unavailable');
  assert.ok(!ws.historyError, 'no unavailable copy: ' + String(ws.historyError || ''));
  assert.notEqual(ws._historyDegraded, true);
});

// ---------------------------------------------------------------------------
// A `cursor_expired` reply carries
// `resume: { mode: 'replace', projectionEpoch, orderingEpoch, newestKey, total }` —
// the client must adopt those epochs BEFORE sending a single watermark-free
// replace, never an `around` probe, and repaint on every rejection so the
// optimistic "Loading earlier messages..." strip never sticks.
// ---------------------------------------------------------------------------

function cursorExpiredReply(overrides) {
  return Object.assign({
    messages: [], settled: false, degraded: false, catchingUp: false,
    cursorStale: true, error: 'cursor_expired', expiredReason: 'ordering_changed',
    readiness: { reason: 'cursor_expired' },
    result: { status: 'ok', source: 'rows', reason: 'cursor_expired', transient: true },
  }, overrides);
}

test('cursor_expired adopts resume epochs before ONE watermark-free replace per epoch, never around', () => {
  const harness = loadHarness();
  const id = 'session-cursor-expired-a';
  const { ws } = makeSession(harness, id);
  ensureLifecycle(harness, id, ws);

  // (1) initial replace lands at epoch 100 / ordering epoch 5.
  harness.WS.requestHistory(id, 'memda-history-initial', { force: true });
  replyToLastRequest(harness, id, ws, {
    messages: durableRows(20, 'row'), total: 20, settled: true,
    projection: { epoch: 100, orderingEpoch: 5 },
    result: { status: 'ok', source: 'rows', reason: '' },
  });
  assert.equal(ws._historyProjectionEpoch, 100);
  assert.equal(ws._historyOrderingEpoch, 5);

  // (2) an append refetch is answered cursor_expired with resume epoch 101 — the
  // epoch must be adopted, and exactly one watermark-free replace request sent
  // (never `around`).
  harness.WS.requestHistory(id, 'memda-transcript-append:test1', { force: true });
  replyToLastRequest(harness, id, ws, cursorExpiredReply({
    resume: { mode: 'replace', projectionEpoch: 101, orderingEpoch: 5, newestKey: 'k1', total: 20 },
  }));
  assert.equal(ws._historyProjectionEpoch, 101, 'resume.projectionEpoch adopted');
  assert.equal(ws._historyOrderingEpoch, 5, 'resume.orderingEpoch adopted');
  const firstRecovery = historyRequests(harness, 'memda-history-cursor-expired');
  assert.equal(firstRecovery.length, 1, 'exactly one recovery request');
  assert.equal(firstRecovery[0].mode, 'replace');
  assert.equal(
    Object.prototype.hasOwnProperty.call(firstRecovery[0], 'historyWatermark'), false,
    'the recovery replace is watermark-free'
  );
  assert.notEqual(firstRecovery[0].mode, 'around', 'never an around probe');
  assert.equal(historyRequests(harness, 'memda-history-cursor-stale').length, 0);

  // (3) a second expiry reply for the SAME resume.projectionEpoch (101) — no new
  // recovery request (dedup by epoch).
  harness.WS.requestHistory(id, 'memda-transcript-append:test2', { force: true });
  replyToLastRequest(harness, id, ws, cursorExpiredReply({
    resume: { mode: 'replace', projectionEpoch: 101, orderingEpoch: 5, newestKey: 'k1', total: 20 },
  }));
  assert.equal(
    historyRequests(harness, 'memda-history-cursor-expired').length, 1,
    'a duplicate expiry for the same epoch sends no new request'
  );

  // (4) a later expiry at epoch 102 sends exactly one more.
  harness.WS.requestHistory(id, 'memda-transcript-append:test3', { force: true });
  replyToLastRequest(harness, id, ws, cursorExpiredReply({
    resume: { mode: 'replace', projectionEpoch: 102, orderingEpoch: 5, newestKey: 'k2', total: 20 },
  }));
  assert.equal(historyRequests(harness, 'memda-history-cursor-expired').length, 2);
  assert.equal(ws._historyProjectionEpoch, 102);
});

// `_historyExpiredRecoveryEpoch` used to be initialised (and reset) to
// `0` -- a real value, and the SAME value `resume.projectionEpoch: 0` carries for a session
// whose projection is invalid (missing/stale row-store manifest). That collided with the
// "one recovery per epoch" dedupe latch and silently dropped the very first (and every
// subsequent) epoch-0 expiry. The sentinel must be a value no real epoch can take.
test('a resume.projectionEpoch:0 expiry issues exactly one watermark-free replace, not zero', () => {
  const harness = loadHarness();
  const id = 'session-cursor-expired-epoch0';
  const { ws } = makeSession(harness, id);
  ensureLifecycle(harness, id, ws);

  harness.WS.requestHistory(id, 'memda-history-initial', { force: true });
  replyToLastRequest(harness, id, ws, cursorExpiredReply({
    resume: { mode: 'replace', projectionEpoch: 0, orderingEpoch: 0, newestKey: '', total: 0 },
  }));
  assert.equal(ws._historyProjectionEpoch, 0, 'resume.projectionEpoch:0 adopted');
  const recovery = historyRequests(harness, 'memda-history-cursor-expired');
  assert.equal(recovery.length, 1, 'the epoch-0 expiry must still issue exactly one recovery request');
  assert.equal(recovery[0].mode, 'replace');
  assert.notEqual(recovery[0].mode, 'around', 'never an around probe');
});

// Minor: the `msg.resume` branch in recoverRejectedHistoryPage used to fire
// for ANY rejected reply carrying `resume`, before the reason whitelist below it. Only expiry
// producers set `resume` today (theoretical today), but tightening it to the
// same reason whitelist the legacy branch already enforces costs nothing and closes the gap
// for a reply rejected for an unrelated reason (e.g. `generation_stale`) that happens to carry
// `resume`.
test('recoverRejectedHistoryPage: a resume-bearing reply rejected for a non-expiry reason does not enter recovery', () => {
  const harness = loadHarness();
  const id = 'session-cursor-expired-whitelist';
  const { ws } = makeSession(harness, id);
  ensureLifecycle(harness, id, ws);

  harness.WS.requestHistory(id, 'memda-history-initial', { force: true });
  replyToLastRequest(harness, id, ws, {
    messages: durableRows(20, 'row'), total: 20, settled: true,
    projection: { epoch: 10, orderingEpoch: 1 },
    result: { status: 'ok', source: 'rows', reason: '' },
  });

  const applied = harness.WS._recoverRejectedHistoryPageForTest(id, ws, {
    resume: { mode: 'replace', projectionEpoch: 11, orderingEpoch: 1, newestKey: 'k1', total: 20 },
  }, 'generation_stale');

  assert.equal(applied, false, 'a non-whitelisted reason must not enter the resume recovery branch');
  assert.equal(
    historyRequests(harness, 'memda-history-cursor-expired').length, 0,
    'no recovery request issued for a resume-bearing reply rejected for a non-expiry reason'
  );
});

test('prepend and newer-lane rejections repaint in the same tick — the strip never sticks on a lane that already settled', () => {
  const harness = loadHarness();
  const id = 'session-cursor-expired-b';
  const { ws, messagesArea } = makeSession(harness, id);
  ensureLifecycle(harness, id, ws);

  harness.WS.requestHistory(id, 'memda-history-initial', { force: true });
  replyToLastRequest(harness, id, ws, {
    messages: durableRows(20, 'row'), total: 20, settled: true,
    projection: { epoch: 50, orderingEpoch: 3 },
    result: { status: 'ok', source: 'rows', reason: '' },
  });

  // Older-lane (prepend) rejection: ordering epoch changed underneath the page.
  // The rejection itself also fires the existing reconcile (a fresh
  // 'history'-lane replace request), so the strip may legitimately show a
  // "pending" copy afterwards — the bug this closes is the OLDER lane's own
  // "Loading earlier messages..." copy sticking around after that lane has
  // already settled, because nothing repainted in the same tick.
  ws._histHasOlder = true;
  assert.equal(harness.WS._requestOlderHistoryForTest(id), true);
  replyToLastRequest(harness, id, ws, {
    messages: [], settled: true, degraded: false,
    projection: { epoch: 50, orderingEpoch: 9 },
    result: { status: 'ok', source: 'rows', reason: '' },
  });
  assert.equal(ws.historyOperationController.isLanePending('older'), false, 'pendingLanes.older cleared');
  let status = messagesArea.querySelector('.memda-history-content-status');
  assert.notEqual(
    status ? statusText(status) : '', 'Loading earlier messages...',
    'the strip must not stick on the older-lane copy once that lane has settled'
  );

  // Newer-lane rejection: plain epoch mismatch. Reset the controller first so the
  // still-pending 'history'-lane reconcile the prepend rejection just dispatched
  // does not leak into this lane's own assertion.
  ws.historyOperationController = null;
  ws._histHasNewer = true;
  ws._histNewerCursor = 'cursor-1';
  assert.equal(harness.WS._requestNewerHistoryForTest(id, ws), true);
  replyToLastRequest(harness, id, ws, {
    messages: [], settled: true, degraded: false,
    projection: { epoch: 999, orderingEpoch: 12 },
    result: { status: 'ok', source: 'rows', reason: '' },
  });
  assert.equal(ws.historyOperationController.isLanePending('newer'), false, 'pendingLanes.newer cleared');
  status = messagesArea.querySelector('.memda-history-content-status');
  assert.notEqual(
    status ? statusText(status) : '', 'Loading earlier messages...',
    'the strip agrees with pendingLanes in the same tick after a newer-lane rejection too'
  );
});

test('the admitted replace page answering the recovery clears every recovery latch', () => {
  const harness = loadHarness();
  const id = 'session-cursor-expired-c';
  const { ws } = makeSession(harness, id);
  ensureLifecycle(harness, id, ws);

  harness.WS.requestHistory(id, 'memda-history-initial', { force: true });
  replyToLastRequest(harness, id, ws, {
    messages: durableRows(20, 'row'), total: 20, settled: true,
    projection: { epoch: 50, orderingEpoch: 3 },
    result: { status: 'ok', source: 'rows', reason: '' },
  });

  harness.WS.requestHistory(id, 'memda-transcript-append:test', { force: true });
  replyToLastRequest(harness, id, ws, cursorExpiredReply({
    resume: { mode: 'replace', projectionEpoch: 51, orderingEpoch: 3, newestKey: 'k1', total: 20 },
  }));
  assert.equal(ws._historyExpiredRecoveryEpoch, 51);

  // The recovery's own watermark-free replace request comes back admitted.
  replyToLastRequest(harness, id, ws, {
    messages: durableRows(20, 'fresh'), total: 20, settled: true,
    projection: { epoch: 51, orderingEpoch: 3 },
    result: { status: 'ok', source: 'rows', reason: '' },
  });
  assert.equal(ws.historyLifecycle.lastError, null);
  assert.equal(ws._historyCursorRecoveryEscalatedAt, 0);
  assert.equal(ws._historyExpiredRecoveryEpoch, -1);
  assert.equal(ws._historyCursorRecoveryPending, false);
});

// This behaviour is already covered by the existing
// 'a stale cursor-recovery reply releases the latch...' test above (no `resume`
// on any of its replies) — it must stay green unmodified by the change.

test('every recoverRejectedHistoryPage( call site repaints within 6 lines', () => {
  const source = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  assert.match(source, /function recoverRejectedHistoryPage/);
  const lines = source.split('\n');
  let callSites = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].indexOf('function recoverRejectedHistoryPage') >= 0) continue;
    if (lines[i].indexOf('recoverRejectedHistoryPage(') < 0) continue;
    callSites += 1;
    const windowText = lines.slice(i, i + 7).join('\n');
    assert.ok(
      windowText.indexOf('refreshHistoryPresentation(') >= 0,
      'expected refreshHistoryPresentation( within 6 lines after the recoverRejectedHistoryPage( call at line ' + (i + 1)
    );
  }
  assert.ok(callSites >= 2, 'expected at least the prepend and append/newer/around call sites');
});

test('an admitted append with epochAdvanced and an advanced projection epoch (same ordering epoch) renders', () => {
  const harness = loadHarness();
  const id = 'session-cursor-expired-g';
  const { ws } = makeSession(harness, id);
  ensureLifecycle(harness, id, ws);

  harness.WS.requestHistory(id, 'memda-history-initial', { force: true });
  replyToLastRequest(harness, id, ws, {
    messages: durableRows(20, 'row'), total: 20, settled: true,
    projection: { epoch: 50, orderingEpoch: 3 },
    result: { status: 'ok', source: 'rows', reason: '' },
  });
  assert.equal(ws.messages.length, 20);

  harness.WS.requestHistory(id, 'memda-transcript-append:test', { force: true });
  replyToLastRequest(harness, id, ws, {
    messages: durableRows(5, 'append'), total: 25, settled: true,
    epochAdvanced: true,
    projection: { epoch: 55, orderingEpoch: 3 },
    result: { status: 'ok', source: 'rows', reason: '' },
  });

  assert.equal(ws._historyProjectionEpoch, 55, 'client epoch updated to the served projection');
  assert.equal(ws.messages.length, 25, 'the append rows rendered instead of being rejected');
});
