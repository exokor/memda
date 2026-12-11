'use strict';

//
// The resume lifecycle used to move a Conv reader onto the terminal: runtime-19.js's
// `_applyResumeProjection` called `setSessionView(id, 'terminal', {source:'resume-lifecycle'})` on every
// phase in preparing|spawning|loading|streaming|awaiting_user, and stream-view.js's
// `applySessionSurfacePreference` resolved to 'terminal' while `window._ctmSessionResumeRequiresTerminal`
// was true. These cases load the REAL functions out of their source files -- the same
// source-slice style tests-integration/missing-transcript-conv-default.test.js uses -- so a reworded
// reintroduction of either forced rule still fails, then assert the surface verdict directly.
//
// `_applyResumeProjection` never calls `setSessionView(..., 'terminal')` while the reader's
//        intent is Conv, and instead syncs the resume notice for each accepted phase.
// `applySessionSurfacePreference` during resume phase 'loading' resolves to 'conversation' for
//        Conv intent and to 'terminal' for CLI intent.
// Phase 'awaiting_user' with a mounted Conv view adds exactly ONE
//        `[data-conversation-resume-notice="awaiting_user"]` node inside `.conversation-chrome`, never
//        inside the scroller.
// The next (non-awaiting_user) phase removes it.
// That notice's "Open Terminal" button switches the pane to the terminal (a user action).

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');
const RUNTIME_19 = read('public/js/terminal/runtime-19.js');
const RUNTIME_20 = read('public/js/terminal/runtime-20.js');
const STREAM_VIEW = read('public/js/stream-view.js');

// A top-level `function name(` up to its own closing `\n}\n`. Every nested block is indented, so the
// first column-0 `}` is the function's own.
function sliceFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} found in source`);
  const end = src.indexOf('\n}\n', start);
  assert.ok(end > start, `${name} closes at column 0`);
  return src.slice(start, end + 3);
}

// A top-level `const name = ...;`
function sliceArrowConst(src, name) {
  const start = src.indexOf(`const ${name} =`);
  assert.ok(start >= 0, `${name} found in source`);
  const end = src.indexOf(';\n', start);
  assert.ok(end > start, `${name} terminates`);
  return src.slice(start, end + 2);
}

// ── The resume projection never changes the surface ────────────────────────────────────────
function newResumeProjectionContext() {
  const session = { id: 'conv-resume-1', _id: 'conv-resume-1', meta: { surfacePreference: 'conv' }, resume: null };
  const calls = [];
  const notices = [];
  const context = {
    window: { ResumeState: require('../public/js/resume-state.js') },
    state: { sessions: new Map([[session.id, session]]) },
    _streamState: { navigationView: 'conversation' },
    setSessionView: (id, view, opts) => { calls.push({ id, view, opts }); return view; },
    _syncConversationResumeNotice: (id, phase) => { notices.push({ id, phase }); },
    _maybeMarkTerminalViewReady: () => {},
    _renderResumeOptionStrip: () => {},
    _ensureResumeLoadingOverlay: () => {},
  };
  vm.createContext(context);
  vm.runInContext([
    // On the unfixed tree `_applyResumeProjection` calls this predicate; slicing the real one in makes
    // the failure a clean assertion rather than a ReferenceError, and keeps the dependency faithful.
    sliceFn(RUNTIME_20, '_resumeRequiresTerminalSurface'),
    sliceFn(RUNTIME_19, '_applyResumeProjection'),
    'this.apply = _applyResumeProjection;',
  ].join('\n'), context);
  return { context, calls, notices, session };
}

test('a Conv reader is never switched to the terminal by a resume projection', () => {
  const { context, calls, notices, session } = newResumeProjectionContext();
  const phases = ['preparing', 'spawning', 'loading', 'streaming', 'awaiting_user', 'ready'];
  phases.forEach((phase, index) => {
    const accepted = context.apply(session, { schemaVersion: 2, generation: 1, revision: index + 1, phase });
    assert.equal(accepted, true, `${phase}: the projection is accepted`);
  });

  const terminalSwitches = calls.filter((call) => call.view === 'terminal');
  assert.deepEqual(terminalSwitches, [],
    `the resume lifecycle moved a Conv reader onto the terminal: ${JSON.stringify(terminalSwitches)}`);
  assert.deepEqual(calls, [], 'no resume projection calls setSessionView at all');

  // The notice is synced for each accepted phase instead.
  assert.deepEqual(notices.map((n) => n.phase), phases, 'the resume notice is synced for every accepted phase');
});

test('a rejected (stale-generation) projection changes neither surface nor notice', () => {
  const { context, calls, notices, session } = newResumeProjectionContext();
  context.apply(session, { schemaVersion: 2, generation: 2, revision: 5, phase: 'loading' });
  calls.length = 0; notices.length = 0;
  const accepted = context.apply(session, { schemaVersion: 2, generation: 1, revision: 6, phase: 'streaming' });
  assert.equal(accepted, false, 'a stale generation is rejected');
  assert.deepEqual(calls, [], 'a rejected projection does not touch the surface');
  assert.deepEqual(notices, [], 'a rejected projection does not touch the notice');
});

// ── applySessionSurfacePreference under resume phase 'loading' ─────────────────────────────
function newSurfacePreferenceContext(navigationView) {
  const sessions = new Map();
  const calls = [];
  const context = {
    state: { sessions },
    window: {},
    _streamState: { navigationView },
    _resolveSessionView: (id, requested) => requested,
    setSessionView: (id, view, opts) => { calls.push({ id, view, opts }); return view; },
  };
  vm.createContext(context);
  vm.runInContext([
    sliceFn(RUNTIME_20, '_resumeRequiresTerminalSurface'),
    ['_surfaceForViewMode', '_viewModeForSurface', '_sessionSurfacePreference', '_defaultSurfaceForBlockedSession', 'applySessionSurfacePreference']
      .map((name) => sliceFn(STREAM_VIEW, name)).join('\n'),
    // The page's real export (public/index.html): mirrors how the live client wires the predicate in.
    'window._ctmSessionResumeRequiresTerminal = function (sessionId) {',
    '  return _resumeRequiresTerminalSurface(state.sessions.get(String(sessionId || "")));',
    '};',
    'this.apply = applySessionSurfacePreference;',
  ].join('\n'), context);
  return { context, sessions, calls };
}

test('a session in resume phase loading resolves to the reader intent, not the terminal', () => {
  const conv = newSurfacePreferenceContext('conversation');
  conv.sessions.set('x', { resume: { schemaVersion: 2, phase: 'loading', generation: 1 }, meta: { surfacePreference: 'conv' } });
  conv.context.apply('x');
  assert.equal(conv.calls[0].view, 'conversation', 'Conv intent wins while resume is loading');
  assert.equal(conv.calls[0].opts.remember, false, 'the activation never writes a durable preference');

  const cli = newSurfacePreferenceContext(null);
  cli.sessions.set('x', { resume: { schemaVersion: 2, phase: 'loading', generation: 1 }, meta: { surfacePreference: 'cli' } });
  cli.context.apply('x');
  assert.equal(cli.calls[0].view, 'terminal', 'a CLI reader still opens on the terminal');
});

// ── The awaiting_user notice in the Conv chrome ─────────────────────────────────────

// The narrow DOM surface `_syncConversationResumeNotice` + `_ensureConversationChrome` reach for:
// createElement, a `.conversation-view[data-session-id]` lookup, `:scope > .class` child queries,
// appendChild/insertBefore/remove, dataset, style, hidden and click dispatch.
function makeFakeElement(tag) {
  const el = {
    nodeType: 1,
    tagName: tag,
    children: [],
    parentNode: null,
    dataset: {},
    style: {},
    className: '',
    hidden: false,
    isConnected: true,
    listeners: {},
    _text: '',
    get textContent() { return el._text || el.children.map((child) => child.textContent).join(''); },
    set textContent(value) { el._text = String(value == null ? '' : value); },
    setAttribute() {},
    getAttribute() { return null; },
    appendChild(child) { child.parentNode = el; el.children.push(child); return child; },
    insertBefore(child, before) {
      child.parentNode = el;
      const at = el.children.indexOf(before);
      if (at >= 0) el.children.splice(at, 0, child); else el.children.push(child);
      return child;
    },
    removeChild(child) { const at = el.children.indexOf(child); if (at >= 0) el.children.splice(at, 1); child.parentNode = null; return child; },
    remove() { if (el.parentNode) el.parentNode.removeChild(el); },
    addEventListener(type, listener) { (el.listeners[type] = el.listeners[type] || []).push(listener); },
    click() { for (const listener of el.listeners.click || []) listener({ type: 'click' }); },
    querySelector(sel) { return queryDirectChildren(el, sel)[0] || null; },
    querySelectorAll(sel) { return queryDirectChildren(el, sel); },
  };
  return el;
}

function queryDirectChildren(root, selector) {
  const match = String(selector).match(/^(:scope > )?\.([A-Za-z0-9_-]+)$/);
  if (!match) return [];
  const wanted = match[2];
  return root.children.filter((child) => String(child.className || '').split(/\s+/).includes(wanted));
}

function newNoticeContext() {
  const container = makeFakeElement('div');
  const convView = makeFakeElement('div');
  convView.className = 'conversation-view';
  convView.dataset.sessionId = 'conv-resume-2';
  container.appendChild(convView);
  const setSessionViewCalls = [];
  const context = {
    document: {
      createElement: (tag) => makeFakeElement(tag),
      querySelector(selector) {
        const match = String(selector).match(/\.conversation-view\[data-session-id="([^"]+)"\]/);
        return match && match[1] === convView.dataset.sessionId ? convView : null;
      },
    },
    CSS: { escape: (value) => String(value) },
    window: {},
    setSessionView: (id, view, opts) => { setSessionViewCalls.push({ id, view, opts }); return view; },
  };
  vm.createContext(context);
  vm.runInContext([
    sliceArrowConst(STREAM_VIEW, '_conversationSurfaceShown'),
    sliceFn(STREAM_VIEW, '_ensureConversationChrome'),
    // The notice lives in runtime-19.js (stream-view.js is line-frozen); it reaches the chrome
    // through the window global stream-view.js defines as a classic script.
    sliceFn(RUNTIME_19, '_syncConversationResumeNotice'),
    'this.ensureChrome = _ensureConversationChrome;',
    'this.sync = _syncConversationResumeNotice;',
  ].join('\n'), context);
  context.window._ensureConversationChrome = context.ensureChrome;
  const chrome = () => container.children.find((child) => String(child.className || '').split(/\s+/).includes('conversation-chrome')) || null;
  const notices = () => (chrome() ? chrome().children.filter((child) => String(child.className || '').split(/\s+/).includes('conversation-resume-notice')) : []);
  return { context, container, convView, setSessionViewCalls, chrome, notices };
}

test('awaiting_user adds exactly one notice inside the chrome, and the next phase removes it', () => {
  const { context, container, convView, notices } = newNoticeContext();
  const sid = convView.dataset.sessionId;

  context.sync(sid, 'awaiting_user');
  const chrome = container.children.find((child) => String(child.className || '').split(/\s+/).includes('conversation-chrome'));
  assert.ok(chrome, 'the chrome was mounted as a sibling of the scroller');
  assert.equal(notices().length, 1, 'exactly one notice node');
  assert.equal(notices()[0].dataset.conversationResumeNotice, 'awaiting_user', 'the notice carries its phase marker');
  assert.match(notices()[0].textContent, /The agent is waiting for an answer in the terminal\./);
  assert.equal(convView.children.indexOf(notices()[0]), -1, 'the notice never lands inside the scroller');

  // Idempotent: a repeated awaiting_user message does not mint a second node.
  context.sync(sid, 'awaiting_user');
  assert.equal(notices().length, 1, 'a repeated phase keeps exactly one notice node');

  // The next phase clears it.
  context.sync(sid, 'ready');
  assert.equal(notices().length, 0, 'a later phase removes the notice');
});

test('the notice’s Open Terminal button switches the pane to the terminal', () => {
  const { context, convView, setSessionViewCalls, notices } = newNoticeContext();
  const sid = convView.dataset.sessionId;
  context.sync(sid, 'awaiting_user');
  const button = notices()[0].children.find((child) => child.tagName === 'button' && child.textContent === 'Open Terminal');
  assert.ok(button, 'the notice offers an Open Terminal button');
  button.click();
  assert.equal(setSessionViewCalls.length, 1, 'the button switches the surface once');
  assert.equal(setSessionViewCalls[0].id, sid);
  assert.equal(setSessionViewCalls[0].view, 'terminal');
});

test('no mounted conversation view for the session is a silent no-op', () => {
  const { context, setSessionViewCalls, notices } = newNoticeContext();
  assert.doesNotThrow(() => context.sync('some-other-session', 'awaiting_user'));
  assert.equal(notices().length, 0, 'nothing is mounted for an unknown session');
  assert.deepEqual(setSessionViewCalls, []);
});
