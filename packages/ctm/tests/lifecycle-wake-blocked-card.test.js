// @test-inputs: ../public/index.html ../public/js/core/session-selectors.js ../public/js/terminal/runtime-01.js ../public/js/core/session-commands.js ../public/js/index/
'use strict';

//
// After `session-wake-blocked` and then `session-lifecycle-result{ok:false,
//        code:'live_session_cap', …}`, the projected parked state is still `blocked:true` and its
//        detail names the live-session limit and the top blocker; the Resume button stays enabled.
// A failed wake WITHOUT that code still re-projects the plain parked card.
//
// Loaded for real (no re-implementation): `public/js/core/session-selectors.js` and
// `public/js/terminal/runtime-01.js` in full, plus the four page functions that own the two
// client seams (`onSessionLifecycleEvent` / `onSessionLifecycleResult` /
// `_applySessionLifecycleState` from public/index.html, `_resumeClientSessionId` from
// public/js/core/session-commands.js). Only the projection SINK (`_presentationStore`), the
// surrounding UI effects, and `document` are stubbed.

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

// A DOM small enough to read: exactly the element surface `_paintSessionLifecycleCard` touches.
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
    append(...nodes) { for (const node of nodes) { node.parentNode = el; el.children.push(node); } },
    appendChild(node) { el.append(node); return node; },
    replaceChildren(...nodes) { el.children.length = 0; el.append(...nodes); },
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

  // The projection sink `_projectSessionLifecycle` writes into.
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
  ].join('\n'), sandbox, { filename: 'lifecycle-wake-blocked-card-harness.js' });

  return {
    sandbox, projections, toasts,
    last: () => projections[projections.length - 1],
    session: (id) => sandbox.state.sessions.get(id),
  };
}

function addSession(harness, id) {
  const session = { _id: id, id, meta: {}, clients: [] };
  harness.sandbox.state.sessions.set(id, session);
  return session;
}

const CAP_MESSAGE = {
  type: 'session-lifecycle-result', action: 'wake', id: 's1', ok: false, status: 'failed',
  code: 'live_session_cap', liveCount: 59, maxLiveSessions: 50,
  blockers: [{ reason: 'active-tab', count: 3 }, { reason: 'running', count: 2 }, { reason: 'pinned', count: 1 }, { reason: 'mystery', count: 9 }],
  error: 'CTM is at its live-session limit (59/50) and no session can be parked: 3 open in a browser, 2 working, 1 pinned',
};

// ---------------------------------------------------------------------------------------------
// A blocked card survives the typed refusal
// ---------------------------------------------------------------------------------------------

describe('the blocked card survives the typed refusal', () => {
  test('session-wake-blocked then the live_session_cap reply keeps blocked:true and the numbers', () => {
    const h = createHarness();
    const session = addSession(h, 's1');
    session._lifecycleWakeRequestedAt = Date.now(); // the user clicked Resume; the latch is set

    h.sandbox.onSessionLifecycleEvent({ type: 'session-wake-blocked', id: 's1', code: 'live_session_cap', liveCount: 59, maxLiveSessions: 50, blockers: CAP_MESSAGE.blockers });

    const notice = h.last();
    assert.equal(notice.id, 's1');
    assert.equal(notice.lifecycle, 'parked');
    assert.equal(notice.detail.blocked, true, 'the notice paints the blocked card');
    assert.equal(notice.detail.detail,
      'CTM is at its live-session limit (59/50). 3 open in a browser, 2 working, 1 pinned. Park another session, then resume this one.',
      'top-3 blockers, labelled, in the server\'s order');
    assert.equal(session._lifecycleWakeRequestedAt, 0, 'the notice releases the resume latch');

    // The typed refusal arrives next -- and must NOT erase the blocked card.
    h.sandbox.onSessionLifecycleResult(CAP_MESSAGE);

    const refusal = h.last();
    assert.equal(refusal.id, 's1');
    assert.equal(refusal.lifecycle, 'parked');
    assert.equal(refusal.detail.blocked, true, 'the refusal keeps the blocked card');
    assert.equal(refusal.detail.detail,
      'CTM is at its live-session limit (59/50). 3 open in a browser, 2 working, 1 pinned. Park another session, then resume this one.');
    assert.equal(session._lifecycleWakeRequestedAt, 0, 'the latch stays released');
  });

  test('the painted card carries the detail and an ENABLED Resume button', () => {
    const h = createHarness();
    addSession(h, 's1');
    h.sandbox.onSessionLifecycleEvent({ type: 'session-wake-blocked', id: 's1', liveCount: 59, maxLiveSessions: 50, blockers: CAP_MESSAGE.blockers });
    h.sandbox.onSessionLifecycleResult(CAP_MESSAGE);

    const entry = h.sandbox._presentationStore.getSessionState('s1');
    const overlay = makeElement('div');
    h.sandbox._paintSessionLifecycleCard(overlay, h.session('s1'), entry);

    assert.equal(overlay.dataset.blocked, 'true');
    assert.equal(overlay.dataset.lifecycleState, 'parked');
    const detail = findByClass(overlay, 'session-lifecycle-overlay-detail');
    assert.ok(detail, 'the card has a detail row');
    assert.match(detail.textContent, /59\/50/);
    assert.match(detail.textContent, /3 open in a browser/);
    const resume = findByClass(overlay, 'session-lifecycle-resume');
    assert.ok(resume, 'the card has a Resume button');
    assert.equal(resume.disabled, false, 'the user can retry after parking something');
    assert.equal(resume.textContent, 'Resume session');
  });

  test('a refusal with no blockers still names the limit (and falls back to the raw reason code)', () => {
    const h = createHarness();
    addSession(h, 's1');
    h.sandbox.onSessionLifecycleResult({
      ...CAP_MESSAGE, blockers: [{ reason: 'unheard-of-reason', count: 4 }],
    });
    const entry = h.last();
    assert.equal(entry.detail.blocked, true);
    assert.equal(entry.detail.detail,
      'CTM is at its live-session limit (59/50). 4 unheard-of-reason. Park another session, then resume this one.');
  });

  test('an empty blocker list still produces the limit sentence', () => {
    const h = createHarness();
    addSession(h, 's1');
    h.sandbox.onSessionLifecycleResult({ ...CAP_MESSAGE, blockers: [] });
    assert.equal(h.last().detail.detail,
      'CTM is at its live-session limit (59/50). Park another session, then resume this one.');
  });
});

// ---------------------------------------------------------------------------------------------
// Every other failed wake re-projects the plain parked card
// ---------------------------------------------------------------------------------------------

describe('every other failed wake still re-projects the plain parked card', () => {
  test('a failure with no code does not stay blocked', () => {
    const h = createHarness();
    const session = addSession(h, 's1');
    session._lifecycleWakeRequestedAt = Date.now();

    h.sandbox.onSessionLifecycleEvent({ type: 'session-wake-blocked', id: 's1', liveCount: 59, maxLiveSessions: 50, blockers: CAP_MESSAGE.blockers });
    assert.equal(h.last().detail.blocked, true);

    h.sandbox.onSessionLifecycleResult({ type: 'session-lifecycle-result', action: 'wake', id: 's1', ok: false, status: 'failed' });

    const entry = h.last();
    assert.equal(entry.detail.blocked, false, 'no code -> the plain parked card');
    assert.doesNotMatch(entry.detail.detail || '', /59\/50/);
    assert.doesNotMatch(entry.detail.detail || '', /live-session limit/);
    assert.equal(session._lifecycleWakeRequestedAt, 0);
  });

  test('a different failure code is not the cap refusal either', () => {
    const h = createHarness();
    addSession(h, 's1');
    h.sandbox.onSessionLifecycleResult({ type: 'session-lifecycle-result', action: 'wake', id: 's1', ok: false, status: 'failed', code: 'session_not_found' });
    assert.equal(h.last().detail.blocked, false);
    assert.doesNotMatch(h.last().detail.detail || '', /live-session limit/);
  });

  test('a failed non-wake action is untouched (the toast still fires)', () => {
    const h = createHarness();
    addSession(h, 's1');
    h.sandbox.onSessionLifecycleResult({ type: 'session-lifecycle-result', action: 'park', id: 's1', ok: false, code: 'park_not_allowed' });
    assert.equal(h.projections.length, 0, 'no parked re-projection for a park failure');
    assert.equal(h.toasts.length, 1);
    assert.match(h.toasts[0], /Session lifecycle action failed/);
  });
});

// ---------------------------------------------------------------------------------------------
// The two in-place edits really are in place (and add no line)
// ---------------------------------------------------------------------------------------------

describe('public/index.html', () => {
  test('the resume-latch release passes msg', () => {
    assert.ok(INDEX_HTML.includes('_releaseLifecycleWakeRequest(state.sessions.get(msg.id), msg)'),
      'the result handler must hand the reply to the release path');
  });

  test('the session-wake-blocked branch forwards the numbers and blockers', () => {
    assert.ok(INDEX_HTML.includes('blocked: true, blockers: msg.blockers, liveCount: msg.liveCount, maxLiveSessions: msg.maxLiveSessions,'),
      'the notice branch must pass the summary into the parked projection');
  });
  // The page's line budget is enforced by ../../tools/file-size-lint.js (lint/file-size-freeze.json), not here.
});
