// @test-inputs: ../public/index.html ../public/js/core/session-selectors.js ../public/js/terminal/runtime-01.js ../public/js/core/session-commands.js ../public/js/index/
'use strict';

// The parked-failure card.
//
// After a wake refusal that carries `code` + `error`
//        (`session-lifecycle-result{ok:false, code:'context_unavailable', error:'Could not prepare
//        the session launch: …'}`) the parked card shows that sentence under "Resume failed — …",
//        the Resume button stays ENABLED, and a second identical paint does not rebuild the card --
//        while a DIFFERENT lifecycle detail still does (the memo key carries the failure).
//
// Loaded for real (no re-implementation): `public/js/core/session-selectors.js` and
// `public/js/terminal/runtime-01.js` in full, plus the four page functions that own the two client
// seams (`onSessionLifecycleEvent` / `onSessionLifecycleResult` / `_applySessionLifecycleState` from
// public/index.html, `_resumeClientSessionId` from public/js/core/session-commands.js). Only the
// projection SINK (`_presentationStore`), the surrounding UI effects, and `document` are stubbed.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource } = require('./helpers/source-slice');

const root = path.join(__dirname, '..');
const INDEX_HTML = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const SESSION_SELECTORS = fs.readFileSync(path.join(root, 'public', 'js', 'core', 'session-selectors.js'), 'utf8');
const RUNTIME_01 = fs.readFileSync(path.join(root, 'public', 'js', 'terminal', 'runtime-01.js'), 'utf8');
const SESSION_COMMANDS = fs.readFileSync(path.join(root, 'public', 'js', 'core', 'session-commands.js'), 'utf8');

function pageFunction(name) {
  const extracted = extractFunctionSource(INDEX_HTML, name, { kind: 'function' });
  assert.ok(extracted && extracted.text, `${name} must exist in public/index.html`);
  return extracted.text;
}

function commandFunction(name) {
  const extracted = extractFunctionSource(SESSION_COMMANDS, name, { kind: 'function' });
  assert.ok(extracted && extracted.text, `${name} must exist in public/js/core/session-commands.js`);
  return extracted.text;
}

// A DOM small enough to read: exactly the element surface `_paintSessionLifecycleCard` touches, plus
// a rebuild counter so "the card was not rebuilt" is observable.
function makeElement(tag) {
  const el = {
    tagName: String(tag || '').toUpperCase(),
    className: '',
    children: [],
    attributes: {},
    dataset: {},
    listeners: {},
    textContent: '',
    disabled: false,
    parentNode: null,
    replaceCount: 0,
    append(...nodes) { for (const node of nodes) { node.parentNode = el; el.children.push(node); } },
    appendChild(node) { el.append(node); return node; },
    replaceChildren(...nodes) { el.replaceCount += 1; el.children.length = 0; el.append(...nodes); },
    setAttribute(name, value) { el.attributes[name] = String(value); },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(el.attributes, name) ? el.attributes[name] : null; },
    addEventListener(type, fn) { (el.listeners[type] = el.listeners[type] || []).push(fn); },
  };
  return el;
}

function findByClass(el, className) {
  if (!el) return null;
  if (el.className === className) return el;
  for (const child of el.children || []) {
    const hit = findByClass(child, className);
    if (hit) return hit;
  }
  return null;
}

function createHarness() {
  const projections = [];
  const presentation = new Map();
  const toasts = [];
  const sandbox = {};

  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.console = console;
  sandbox.document = { createElement: makeElement };
  sandbox.state = { sessions: new Map() };
  sandbox.toast = (message) => { toasts.push(message); };

  // The projection sink `_projectSessionLifecycle` writes into. The entry object identity is stable
  // per projection, exactly as the real store's is, so the painter's memo is exercised for real.
  sandbox._presentationStore = {
    updateSessionPresentation(id, patch) {
      const next = { ...(presentation.get(id) || {}), ...patch };
      presentation.set(id, next);
      projections.push({ id, ...patch });
    },
    getSessionState: id => presentation.get(id) || null,
    setActiveSession() {},
    removeSession() {},
  };

  // Surrounding page effects the two lifecycle entry points call. None of them is under test here.
  sandbox._clearSessionRestoreUiState = () => {};
  sandbox._dismissLoadingOverlay = () => {};
  sandbox._setSessionLifecycleBanner = () => {};
  sandbox._setSessionRestoreUiState = () => {};
  sandbox._setSessionWakingUi = () => {};
  sandbox._clearSessionLifecycle = () => {};
  sandbox._invalidateLifecycleRunningState = () => {};
  sandbox._projectSessionLifecycle = () => {};
  sandbox.renderSessionList = () => {};
  sandbox.renderTabs = () => {};

  vm.createContext(sandbox);
  vm.runInContext([
    SESSION_SELECTORS,
    RUNTIME_01,
    commandFunction('_resumeClientSessionId'),
    pageFunction('_applySessionLifecycleState'),
    pageFunction('onSessionLifecycleEvent'),
    pageFunction('onSessionLifecycleResult'),
  ].join('\n'), sandbox, { filename: 'lifecycle-parked-failure-card-harness.js' });

  return {
    sandbox, projections, toasts,
    last: () => projections[projections.length - 1],
    entry: (id) => sandbox._presentationStore.getSessionState(id),
    session: (id) => sandbox.state.sessions.get(id),
  };
}

function addSession(harness, id) {
  const session = { _id: id, id, meta: {}, clients: [] };
  harness.sandbox.state.sessions.set(id, session);
  return session;
}

const FAILURE_MESSAGE = 'Could not prepare the session launch: Session context is unavailable.';
const FAILURE_REPLY = {
  type: 'session-lifecycle-result', action: 'wake', id: 's1', ok: false, status: 'failed',
  code: 'context_unavailable', error: FAILURE_MESSAGE,
};
const FAILED_DETAIL = 'Resume failed — ' + FAILURE_MESSAGE + ' Try again, or check the machine.';

// ---------------------------------------------------------------------------------------------
// The refusal projects onto the parked card
// ---------------------------------------------------------------------------------------------

describe('a refused Resume says why on the parked card', () => {
  test('the release keeps the server\'s sentence and marks the entry failed', () => {
    const h = createHarness();
    const session = addSession(h, 's1');
    session._lifecycleWakeRequestedAt = Date.now(); // the user clicked Resume; the latch is set

    h.sandbox.onSessionLifecycleResult(FAILURE_REPLY);

    const entry = h.last();
    assert.equal(entry.id, 's1');
    assert.equal(entry.lifecycle, 'parked');
    assert.equal(entry.detail.failed, true, 'the entry names the failure, so the memo key sees it');
    assert.equal(entry.detail.blocked, false, 'a prepare failure is not a capacity refusal');
    assert.equal(entry.detail.detail, FAILED_DETAIL);
    assert.equal(session._lifecycleWakeRequestedAt, 0, 'the resume latch is released');
  });

  test('the painted card carries the sentence and an ENABLED Resume button', () => {
    const h = createHarness();
    const session = addSession(h, 's1');
    session._lifecycleWakeRequestedAt = Date.now();

    h.sandbox.onSessionLifecycleResult(FAILURE_REPLY);
    const entry = h.entry('s1');
    const overlay = makeElement('div');
    h.sandbox._paintSessionLifecycleCard(overlay, session, entry);

    assert.equal(overlay.dataset.lifecycleState, 'parked');
    assert.equal(overlay.dataset.blocked, 'false');
    assert.equal(overlay.dataset.wakeRequested, 'false');
    const detail = findByClass(overlay, 'session-lifecycle-overlay-detail');
    assert.ok(detail, 'the card has a detail row');
    assert.equal(detail.textContent, FAILED_DETAIL, 'the text is set with textContent, never innerHTML');
    assert.match(detail.textContent, /Could not prepare the session launch: Session context is unavailable\./);
    assert.match(detail.textContent, /Try again, or check the machine\./);
    const resume = findByClass(overlay, 'session-lifecycle-resume');
    assert.ok(resume, 'the card has a Resume button');
    assert.equal(resume.disabled, false, 'the user can retry immediately');
    assert.equal(resume.textContent, 'Resume session');
  });

  test('the toast names the real reason (no more "unknown error")', () => {
    const h = createHarness();
    addSession(h, 's1');
    h.sandbox.onSessionLifecycleResult(FAILURE_REPLY);
    assert.equal(h.toasts.length, 1);
    assert.match(h.toasts[0], /Session lifecycle action failed: Could not prepare the session launch/);
    assert.doesNotMatch(h.toasts[0], /unknown error/);
  });

  test('re-painting the SAME entry does not rebuild the card, and a new detail does', () => {
    const h = createHarness();
    const session = addSession(h, 's1');
    session._lifecycleWakeRequestedAt = Date.now();

    h.sandbox.onSessionLifecycleResult(FAILURE_REPLY);
    const failedEntry = h.entry('s1');
    const overlay = makeElement('div');
    h.sandbox._paintSessionLifecycleCard(overlay, session, failedEntry);
    const builtOnce = overlay.replaceCount;
    const firstCard = overlay.children[0];
    assert.ok(firstCard, 'the first paint built a card');

    // The same entry object again (a repaint of an unchanged state) must be a memo hit.
    h.sandbox._paintSessionLifecycleCard(overlay, session, failedEntry);
    assert.equal(overlay.replaceCount, builtOnce, 'an identical entry does not rebuild the card');
    assert.equal(overlay.children[0], firstCard, 'the same card element is still mounted');

    // A DIFFERENT detail (the next ordinary parked projection) must rebuild -- the memo key is the
    // failure, so a stale failed card can never survive a state change.
    h.sandbox._projectSessionParked(session, { idleMin: 5 });
    h.sandbox._paintSessionLifecycleCard(overlay, session, h.entry('s1'));
    assert.equal(overlay.replaceCount, builtOnce + 1, 'a changed detail repaints');
    assert.doesNotMatch(findByClass(overlay, 'session-lifecycle-overlay-detail').textContent, /Resume failed/);
  });
});

// ---------------------------------------------------------------------------------------------
// Everything else keeps the plain parked card
// ---------------------------------------------------------------------------------------------

describe('only a refusal that carries a reason changes the card', () => {
  test('a failure with no error string is the plain parked card', () => {
    const h = createHarness();
    const session = addSession(h, 's1');
    session._lifecycleWakeRequestedAt = Date.now();

    h.sandbox.onSessionLifecycleResult({ type: 'session-lifecycle-result', action: 'wake', id: 's1', ok: false, status: 'failed' });

    const entry = h.last();
    assert.equal(entry.detail.failed, undefined, 'no failure detail is claimed');
    assert.doesNotMatch(entry.detail.detail || '', /Resume failed/);
    assert.equal(session._lifecycleWakeRequestedAt, 0);
  });

  test('a non-string error is ignored (never rendered as [object Object])', () => {
    const h = createHarness();
    addSession(h, 's1');
    h.sandbox.onSessionLifecycleResult({ ...FAILURE_REPLY, error: { code: 'context_unavailable' } });
    const entry = h.last();
    assert.equal(entry.detail.failed, undefined);
    assert.doesNotMatch(entry.detail.detail || '', /Resume failed/);
  });

  test('the live_session_cap refusal keeps its own blocked card', () => {
    const h = createHarness();
    addSession(h, 's1');
    h.sandbox.onSessionLifecycleResult({
      type: 'session-lifecycle-result', action: 'wake', id: 's1', ok: false, status: 'failed',
      code: 'live_session_cap', liveCount: 59, maxLiveSessions: 50,
      blockers: [{ reason: 'running', count: 2 }],
      error: 'CTM is at its live-session limit (59/50) and no session can be parked: 2 working',
    });
    const entry = h.last();
    assert.equal(entry.detail.blocked, true);
    assert.equal(entry.detail.failed, undefined, 'the cap card is not the failed-resume card');
    assert.doesNotMatch(entry.detail.detail, /Resume failed/);
    assert.match(entry.detail.detail, /59\/50/);
  });

  test('a successful wake never reaches the parked projection', () => {
    const h = createHarness();
    addSession(h, 's1');
    h.sandbox.onSessionLifecycleResult({ type: 'session-lifecycle-result', action: 'wake', id: 's1', ok: true, status: 'started' });
    assert.equal(h.projections.length, 0);
  });
});
