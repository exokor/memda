'use strict';
// Regression coverage for the "Codex sessions get interrupted mid-turn from
// Escape" bug: with a CTM overlay/popup open (image lightbox, a modal, a
// dropdown menu, ...), xterm's helper-textarea keeps DOM focus. Pressing
// Escape to dismiss the popup used to forward \x1b straight to the PTY
// (Codex reads that as "abort the running turn") AND fail to close the
// popup, because xterm's keydown handling stops the event from ever
// reaching the popup's bubble-phase `document` Escape listener.
//
// The fix is two-part, both in public/index.html:
//   1. `_ctmOverlayOwnsEscape()` — detects a REAL, rendered overlay/popup.
//   2. `term.attachCustomKeyEventHandler(...)` returns `false` for Escape
//      (no preventDefault/stopPropagation) whenever an overlay owns it, so
//      xterm ignores the key and it bubbles to the popup's own listener
//      instead of reaching the PTY.
//
// This file pins both halves: the detector's true/false calls (including the
// "present but hidden" trap that would otherwise swallow Escape forever), and
// the terminal key handler's return-value contract for Escape with and
// without an overlay open.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');

const INDEX_HTML_PATH = path.join(__dirname, '..', 'public', 'index.html');

test('provider control keys preserve Shift on arrows used by Codex question navigation', () => {
  const source = readDashboardClientSource(path.join(__dirname, '..'));
  const encode = vm.runInNewContext('(' + extractFunctionSource(source, 'terminalProviderControlDataForKeyEvent').text + ')');
  for (const [key, suffix] of [['ArrowLeft', 'D'], ['ArrowRight', 'C'], ['ArrowUp', 'A'], ['ArrowDown', 'B']]) {
    assert.equal(encode({ type: 'keydown', key, shiftKey: true }), '\x1b[1;2' + suffix, key);
    assert.equal(encode({ type: 'keydown', key }), '\x1b[' + suffix, key + ' unmodified');
    for (const modifier of ['ctrlKey', 'altKey', 'metaKey']) {
      assert.equal(encode({ type: 'keydown', key, shiftKey: true, [modifier]: true }), '', key + ' ' + modifier);
    }
  }
  assert.equal(encode({ type: 'keydown', key: 'Tab', shiftKey: true }), '\x1b[Z');
  assert.equal(encode({ type: 'keydown', key: 'Tab' }), '\t');
  assert.equal(encode({ type: 'keyup', key: 'ArrowLeft', shiftKey: true }), '');
});

function loadOverlayDetectorHelpers() {
  const html = readDashboardClientSource(path.join(__dirname, '..'));
  const helpers = [
    'isUserEditableFocusElement',
    'isTerminalFocusElement',
    '_ctmOverlayElementIsVisible',
    '_ctmOverlayOwnsEscape',
    '_terminalEscapeClaimedByOverlay',
    'shouldPreserveUserFocus',
    '_reportActivationFocusRefusal',
    '_historyReaderClaimsFocus',
    'focusTerminalIfSafe',
  ].map(name => extractFunctionSource(html, name, { kind: 'function' }).text).join('\n');
  const context = {
    console,
    // Closure stubs focusTerminalIfSafe reaches for.
    state: { sessions: new Map() },
    // The retired lease's
    // `terminalInputEnabled` key is gone from the fixture -- focusTerminalIfSafe (runtime-03.js)
    // only ever reads `rawTerminalInputEnabled`/`promptActionEnabled` from the ownership decision.
    _resumeStateForSession: () => ({}),
    _terminalInputOwnershipForSession: () => ({ rawTerminalInputEnabled: true, promptActionEnabled: false }),
    _clientAgentTypeForSession: () => 'claude',
    _terminalSkillHide: () => {},
    // reader-focus-owner: focusTerminalIfSafe asks the reader guard first; no reader is mounted here.
    window: {},
    // The beacon
    // `_terminalEscapeClaimedByOverlay` sends -- captured here, not a real socket.
    sentDiagnostics: [],
    send(msg) { context.sentDiagnostics.push(msg); },
    // vm.createContext() runs `helpers` in its OWN realm with its own Date -- passing the
    // OUTER Date object through (same reference, not a copy) is what lets a test's
    // `Date.now = () => now` override reach the throttle check inside the sandbox.
    Date,
  };
  vm.createContext(context);
  vm.runInContext(helpers, context, { filename: 'dashboard-client#ctm-overlay-owns-escape' });
  return context;
}

// Extracts just the `(e) => { ... }` callback passed to
// `term.attachCustomKeyEventHandler(...)` so it can be exercised in
// isolation, with its outer closure variables supplied as stubs. Uses brace
// counting (not a fixed end-string offset) to find the matching close, since
// the callback body will keep growing over time.
function loadTerminalKeyHandlerSource() {
  const html = readDashboardClientSource(path.join(__dirname, '..'));
  const callPrefix = 'term.attachCustomKeyEventHandler(';
  const anchorIdx = html.indexOf(callPrefix + '(e) => {');
  assert.ok(anchorIdx > 0, 'expected attachCustomKeyEventHandler anchor');
  const bodyStart = anchorIdx + callPrefix.length; // points at "(e) => {"
  const openBraceIdx = html.indexOf('{', bodyStart);
  assert.ok(openBraceIdx > 0, 'expected open brace for callback body');
  let depth = 0;
  let i = openBraceIdx;
  for (; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}') {
      depth--;
      if (depth === 0) break;
    }
  }
  assert.ok(depth === 0, 'expected matching closing brace for attachCustomKeyEventHandler callback');
  return html.slice(bodyStart, i + 1);
}

function makeFakeElement({ classes = [], hidden = false, visible = true } = {}) {
  return {
    classList: { contains: (c) => classes.includes(c) },
    hidden,
    getClientRects: () => (visible ? [{}] : []),
    offsetParent: visible ? {} : null,
  };
}

function makeFakeDocument(overrides = {}) {
  const byClass = Object.assign({
    modal: [],
    'training-review-overlay': [],
    'ctm-esc-overlay': [],
    'review-more-menu': [],
  }, overrides.byClass || {});
  const byId = Object.assign({}, overrides.byId || {});
  return {
    getElementsByClassName: (cls) => byClass[cls] || [],
    getElementById: (id) => (Object.prototype.hasOwnProperty.call(byId, id) ? byId[id] : null),
  };
}

// ---------------------------------------------------------------------------
// _ctmOverlayOwnsEscape() overlay detection
// ---------------------------------------------------------------------------

test('_ctmOverlayOwnsEscape: nothing open returns false', () => {
  const h = loadOverlayDetectorHelpers();
  const doc = makeFakeDocument();
  assert.equal(h._ctmOverlayOwnsEscape(doc), false);
});

test('_ctmOverlayOwnsEscape: a visible .modal returns true', () => {
  const h = loadOverlayDetectorHelpers();
  const doc = makeFakeDocument({ byClass: { modal: [makeFakeElement({ visible: true })] } });
  assert.equal(h._ctmOverlayOwnsEscape(doc), true);
});

test('_ctmOverlayOwnsEscape: a .modal carrying .hidden returns false', () => {
  const h = loadOverlayDetectorHelpers();
  const doc = makeFakeDocument({
    byClass: { modal: [makeFakeElement({ classes: ['hidden'], visible: true })] },
  });
  assert.equal(h._ctmOverlayOwnsEscape(doc), false);
});

test('_ctmOverlayOwnsEscape: a .modal present but not rendered (no client rects/offsetParent) returns false', () => {
  // This is the dangerous trap called out in the task: CTM keeps ~28 `.modal`
  // elements permanently in the DOM. A presence-only check would treat one of
  // these as "open" forever and permanently swallow Escape — worse than the
  // bug being fixed. Visibility must be checked, not mere existence.
  const h = loadOverlayDetectorHelpers();
  const doc = makeFakeDocument({
    byClass: { modal: [makeFakeElement({ visible: false })] },
  });
  assert.equal(h._ctmOverlayOwnsEscape(doc), false);
});

test('_ctmOverlayOwnsEscape: multiple .modal elements, only the hidden one present, returns false', () => {
  const h = loadOverlayDetectorHelpers();
  const doc = makeFakeDocument({
    byClass: {
      modal: [
        makeFakeElement({ classes: ['hidden'], visible: true }),
        makeFakeElement({ visible: false }),
      ],
    },
  });
  assert.equal(h._ctmOverlayOwnsEscape(doc), false);
});

test('_ctmOverlayOwnsEscape: image lightbox (.ctm-esc-overlay) open returns true', () => {
  const h = loadOverlayDetectorHelpers();
  const doc = makeFakeDocument({
    byClass: { 'ctm-esc-overlay': [makeFakeElement({ visible: true })] },
  });
  assert.equal(h._ctmOverlayOwnsEscape(doc), true);
});

test('_ctmOverlayOwnsEscape: training-review overlay open returns true', () => {
  const h = loadOverlayDetectorHelpers();
  const doc = makeFakeDocument({
    byClass: { 'training-review-overlay': [makeFakeElement({ visible: true })] },
  });
  assert.equal(h._ctmOverlayOwnsEscape(doc), true);
});

test('_ctmOverlayOwnsEscape: instance profile menu visible and not [hidden] returns true', () => {
  const h = loadOverlayDetectorHelpers();
  const doc = makeFakeDocument({
    byId: { 'instance-profile-menu': makeFakeElement({ visible: true, hidden: false }) },
  });
  assert.equal(h._ctmOverlayOwnsEscape(doc), true);
});

test('_ctmOverlayOwnsEscape: instance profile menu with hidden=true returns false even if rects are stale', () => {
  const h = loadOverlayDetectorHelpers();
  const doc = makeFakeDocument({
    byId: { 'instance-profile-menu': makeFakeElement({ visible: true, hidden: true }) },
  });
  assert.equal(h._ctmOverlayOwnsEscape(doc), false);
});

test('_ctmOverlayOwnsEscape: an open review action "More" menu returns true', () => {
  const h = loadOverlayDetectorHelpers();
  const doc = makeFakeDocument({
    byClass: { 'review-more-menu': [makeFakeElement({ visible: true })] },
  });
  assert.equal(h._ctmOverlayOwnsEscape(doc), true);
});

test('_ctmOverlayOwnsEscape: a closed review action menu (not rendered) returns false', () => {
  const h = loadOverlayDetectorHelpers();
  const doc = makeFakeDocument({
    byClass: { 'review-more-menu': [makeFakeElement({ visible: false })] },
  });
  assert.equal(h._ctmOverlayOwnsEscape(doc), false);
});

test('_ctmOverlayOwnsEscape: tab overflow dropdown present in DOM returns true', () => {
  const h = loadOverlayDetectorHelpers();
  const doc = makeFakeDocument({
    byId: { 'tab-overflow-menu': makeFakeElement({ visible: true }) },
  });
  assert.equal(h._ctmOverlayOwnsEscape(doc), true);
});

test('_ctmOverlayOwnsEscape: missing document (no DOM) returns false rather than throwing', () => {
  const h = loadOverlayDetectorHelpers();
  assert.equal(h._ctmOverlayOwnsEscape({}), false);
});

// ---------------------------------------------------------------------------
// _terminalEscapeClaimedByOverlay() -- the beacon wrapper around _ctmOverlayOwnsEscape(). It must
// never change the true/false contract (pinned above via the key-handler tests), only report.
// ---------------------------------------------------------------------------

// The `.modal` panel itself (showCodingAgentHookSetupDialog's markup) carries no id -- only its
// `.modal-overlay` ancestor (#coding-agent-hooks-modal) does. `closest` stands in for that.
function makeFakeModalPanel({ id = '', overlayId = '', containsActive = false } = {}) {
  return {
    id,
    classList: { contains: () => false },
    getClientRects: () => [{}],
    offsetParent: {},
    closest: (sel) => (sel === '.modal-overlay' && overlayId ? { id: overlayId } : null),
    contains: (el) => containsActive && !!el,
  };
}

test('_terminalEscapeClaimedByOverlay: no overlay open returns false and sends no beacon', () => {
  const h = loadOverlayDetectorHelpers();
  assert.equal(h._terminalEscapeClaimedByOverlay({}, makeFakeDocument()), false);
  assert.equal(h.sentDiagnostics.length, 0);
});

test('_terminalEscapeClaimedByOverlay: the panel-less coding-agent-hooks modal beacons {modalId, hadFocus:false}', () => {
  const h = loadOverlayDetectorHelpers();
  const modalEl = makeFakeModalPanel({ overlayId: 'coding-agent-hooks-modal' });
  const doc = makeFakeDocument({ byClass: { modal: [modalEl] } });
  doc.activeElement = null;
  const s = { _id: 's1' };
  assert.equal(h._terminalEscapeClaimedByOverlay(s, doc), true);
  assert.equal(h.sentDiagnostics.length, 1);
  const sent = h.sentDiagnostics[0];
  assert.equal(sent.type, 'client-diag');
  assert.equal(sent.id, 's1');
  assert.equal(sent.event, 'terminal-escape-claimed-by-overlay');
  assert.equal(sent.details.modalId, 'coding-agent-hooks-modal');
  assert.equal(sent.details.hadFocus, false);
});

test('_terminalEscapeClaimedByOverlay: hadFocus is true when the active element is inside the modal', () => {
  const h = loadOverlayDetectorHelpers();
  const modalEl = makeFakeModalPanel({ overlayId: 'coding-agent-hooks-modal', containsActive: true });
  const doc = makeFakeDocument({ byClass: { modal: [modalEl] } });
  doc.activeElement = {};
  assert.equal(h._terminalEscapeClaimedByOverlay({ _id: 's1' }, doc), true);
  assert.equal(h.sentDiagnostics[0].details.hadFocus, true);
});

test('_terminalEscapeClaimedByOverlay: a second refusal within 10s of the same session sends no second beacon', () => {
  const h = loadOverlayDetectorHelpers();
  const modalEl = makeFakeModalPanel({ overlayId: 'coding-agent-hooks-modal' });
  const doc = makeFakeDocument({ byClass: { modal: [modalEl] } });
  const s = { _id: 's1' };
  // Fake clock starts well past 0 -- s._terminalEscapeClaimedDiagAt also defaults to 0, so
  // starting AT 0 would make the very first beacon's own throttle check spuriously true.
  let now = 10_000_000;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    assert.equal(h._terminalEscapeClaimedByOverlay(s, doc), true);
    assert.equal(h.sentDiagnostics.length, 1);
    now += 5000;
    assert.equal(h._terminalEscapeClaimedByOverlay(s, doc), true, 'still swallows Escape');
    assert.equal(h.sentDiagnostics.length, 1, 'still within the 10s throttle window');
    now += 6000;
    assert.equal(h._terminalEscapeClaimedByOverlay(s, doc), true);
    assert.equal(h.sentDiagnostics.length, 2, 'past the 10s window, a new beacon fires');
  } finally {
    Date.now = realNow;
  }
});

// ---------------------------------------------------------------------------
// focusTerminalIfSafe() — and ONLY it — defers to _ctmOverlayOwnsEscape().
// The check deliberately does NOT live inside shouldPreserveUserFocus(), which
// is shared with the queue-panel predicates (isQueuePanelInputFocused et al);
// widening that would make them report "the queue input is focused" merely
// because a popup is open. The image lightbox is opened FROM the queue panel,
// so that combination is reachable, not hypothetical.
// ---------------------------------------------------------------------------

function focusHarness({ overlayOpen }) {
  const h = loadOverlayDetectorHelpers();
  let focused = false;
  h.state.sessions.set('s1', { term: { focus: () => { focused = true; } } });
  h.document = {
    // The xterm helper textarea holds focus: NOT "user editable", so
    // shouldPreserveUserFocus() alone returns false and would refocus.
    activeElement: { closest: (sel) => (sel === '.xterm' ? {} : null) },
    getElementsByClassName: (cls) =>
      (overlayOpen && cls === 'ctm-esc-overlay' ? [makeFakeElement({ visible: true })] : []),
    getElementById: () => null,
  };
  return { h, didFocus: () => focused };
}

test('focusTerminalIfSafe: does NOT steal focus back into the terminal while an overlay owns Escape', () => {
  const { h, didFocus } = focusHarness({ overlayOpen: true });
  assert.equal(h.focusTerminalIfSafe('s1'), false);
  assert.equal(didFocus(), false);
});

test('focusTerminalIfSafe: still focuses the terminal when no overlay is open', () => {
  const { h, didFocus } = focusHarness({ overlayOpen: false });
  assert.equal(h.focusTerminalIfSafe('s1'), true);
  assert.equal(didFocus(), true);
});

test('focusTerminalIfSafe: force:true still focuses even under an open overlay (existing call sites unchanged)', () => {
  const { h, didFocus } = focusHarness({ overlayOpen: true });
  assert.equal(h.focusTerminalIfSafe('s1', { force: true }), true);
  assert.equal(didFocus(), true);
});

test('shouldPreserveUserFocus: NOT widened by the overlay guard — stays a question about editable focus only', () => {
  const { h } = focusHarness({ overlayOpen: true });
  assert.equal(h.shouldPreserveUserFocus(), false);
});

// ---------------------------------------------------------------------------
// term.attachCustomKeyEventHandler(...) Escape gate — the dangerous
// regression this whole feature must never reintroduce is Escape silently
// failing to reach the PTY when the user has no popup open.
// ---------------------------------------------------------------------------

function buildKeyHandler({ overlayOpen }) {
  const overlayHelpers = loadOverlayDetectorHelpers();
  const handlerSource = loadTerminalKeyHandlerSource();
  const doc = overlayOpen
    ? makeFakeDocument({ byClass: { 'ctm-esc-overlay': [makeFakeElement({ visible: true })] } })
    : makeFakeDocument();

  const calls = { openTermSearch: 0, selectAll: 0 };
  const term = {
    selectAll: () => { calls.selectAll++; },
    hasSelection: () => false,
    getSelection: () => '',
  };
  const context = {
    console,
    id: 'sess-1',
    state: { sessions: new Map([['sess-1', { term }]]) },
    term,
    // Not resume-blocked: control keys must reach the normal handling path.
    _resumeStateForSession: () => null,
    _refuseResumeControlInput: () => false,
    navigator: { clipboard: { writeText: () => {} } },
    openTermSearch: () => { calls.openTermSearch++; },
    _terminalSkillHandleKeyEvent: () => false,
    _terminalHandleProviderControlKeyEvent: () => false,
    _terminalSkillHandleInputBeforeForward: () => false,
    _terminalShouldHandlePasteAsPathShortcut: () => false,
    _terminalImagePasteEnabledForSession: () => false,
    _terminalHandleShortcutPaste: () => {},
    _terminalShouldHandleCtrlVPasteShortcut: () => false,
    state: { sessions: new Map([['sess-1', {}]]) },
    // No `terminalInputEnabled` key -- see the comment on the other stub above.
    _resumeStateForSession: () => ({ promptInputEnabled: false }),
    _terminalInputOwnershipForSession: () => ({ rawTerminalInputEnabled: true, promptActionEnabled: false }),
    // Real detector, wired to a fake `document` via a closure below. These tests exercise the
    // key-handler's true/false CONTRACT, not the beacon (see the dedicated
    // _terminalEscapeClaimedByOverlay tests below for that), so the stub preserves the
    // semantics exactly.
    _terminalEscapeClaimedByOverlay: () => overlayHelpers._ctmOverlayOwnsEscape(doc),
  };
  vm.createContext(context);
  const handler = vm.runInContext(handlerSource, context, { filename: 'index.html#attachCustomKeyEventHandler' });
  return { handler, calls };
}

function fakeKeydownEvent(key, opts = {}) {
  let defaultPrevented = false;
  let propagationStopped = false;
  return {
    type: 'keydown',
    key,
    metaKey: !!opts.metaKey,
    ctrlKey: !!opts.ctrlKey,
    altKey: !!opts.altKey,
    shiftKey: !!opts.shiftKey,
    preventDefault() { defaultPrevented = true; },
    stopPropagation() { propagationStopped = true; },
    get defaultPrevented() { return defaultPrevented; },
    get propagationStopped() { return propagationStopped; },
  };
}

test('REGRESSION PIN: Escape with no overlay open still returns true (xterm forwards \\x1b to the PTY unchanged)', () => {
  const { handler } = buildKeyHandler({ overlayOpen: false });
  const e = fakeKeydownEvent('Escape');
  const result = handler(e);
  assert.equal(result, true, 'Escape must reach the PTY as the real interrupt key when no overlay is open');
  assert.equal(e.defaultPrevented, false);
  assert.equal(e.propagationStopped, false);
});

test('Escape with an overlay open returns false and does not call preventDefault/stopPropagation (lets the popup close)', () => {
  const { handler } = buildKeyHandler({ overlayOpen: true });
  const e = fakeKeydownEvent('Escape');
  const result = handler(e);
  assert.equal(result, false, 'Escape must be swallowed by xterm so it is not forwarded to the PTY');
  assert.equal(e.defaultPrevented, false, 'must not preventDefault — the overlay listener needs the event to bubble');
  assert.equal(e.propagationStopped, false, 'must not stopPropagation — the overlay listener needs the event to bubble');
});

test('non-Escape keys are unaffected by the overlay guard (Cmd+F still opens terminal search) when overlay is open', () => {
  const { handler, calls } = buildKeyHandler({ overlayOpen: true });
  const e = fakeKeydownEvent('f', { metaKey: true });
  const result = handler(e);
  assert.equal(result, false);
  assert.equal(calls.openTermSearch, 1);
});

test('Escape still returns true with no overlay even across repeated presses (no stuck state)', () => {
  const { handler } = buildKeyHandler({ overlayOpen: false });
  for (let i = 0; i < 3; i++) {
    const e = fakeKeydownEvent('Escape');
    assert.equal(handler(e), true);
  }
});
