'use strict';
// @test-inputs: ../public/index.html

// Regression coverage for "Ctrl+Shift+C never copies" (Firefox/Windows).
//
// A trial on WSL/Firefox reported that Ctrl+Shift+C did nothing while the
// terminal had a selection. The cause is in the terminal's `attachCustomKeyEventHandler`
// callback (public/index.html): the copy arm compared `e.key === 'c'` while Shift was held.
// A browser applies Shift to `key`, so the SHIFTED character is reported — `'C'` (US layout),
// never `'c'` — and the comparison could not match. The handler returned true and the
// keystroke fell through toward the PTY instead of copying.
//
// The contract this file pins, for BOTH copy arms in that handler block:
//   * Ctrl+Shift+C / Cmd+Shift+C with a selection → copyText(selection), preventDefault,
//     return false (the key never reaches the PTY);
//   * Ctrl+C (no Shift) keeps its exact behaviour: copy when there is a selection,
//     otherwise fall through (return true) so the guarded SIGINT path still runs.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

// Extracts just the `(e) => { ... }` callback passed to
// `term.attachCustomKeyEventHandler(...)`, brace-counting to the matching close (the body keeps
// growing, so no fixed end offset). Same extraction the Escape-overlay guard test uses.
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

function fakeKeydownEvent(key, opts = {}) {
  let defaultPrevented = false;
  return {
    type: 'keydown',
    key,
    metaKey: !!opts.metaKey,
    ctrlKey: !!opts.ctrlKey,
    altKey: !!opts.altKey,
    shiftKey: !!opts.shiftKey,
    preventDefault() { defaultPrevented = true; },
    stopPropagation() {},
    get defaultPrevented() { return defaultPrevented; },
  };
}

// The handler runs with raw terminal input ENABLED, so the copy arms are reached instead of the
// resume/ownership refusal block above them (which would preventDefault any Ctrl+C-shaped key).
function buildKeyHandler({ hasSelection }) {
  const handlerSource = loadTerminalKeyHandlerSource();
  const calls = { copyText: [], openTermSearch: 0, shortcutPaste: 0, refused: [] };
  const term = {
    selectAll() {},
    hasSelection: () => hasSelection,
    getSelection: () => 'the selected text',
  };
  const context = {
    console,
    id: 'sess-copy-1',
    term,
    state: { sessions: new Map([['sess-copy-1', { term }]]) },
    _resumeStateForSession: () => null,
    _terminalInputOwnershipForSession: () => ({ rawTerminalInputEnabled: true, promptActionEnabled: true }),
    getSessionStatus: () => ({}),
    _interruptStalledSession: () => {},
    _refuseResumeControlInput: (session, data) => { calls.refused.push(data); },
    _noteTerminalInputRefused: () => {},
    _requestTerminalGeometryOwnershipForInput: () => {},
    _terminalKeyProducesProviderInput: () => false,
    _terminalEscapeClaimedByOverlay: () => false,
    _terminalSkillHandleKeyEvent: () => false,
    _terminalSkillHandleInputBeforeForward: () => false,
    _terminalHandleProviderControlKeyEvent: () => false,
    _terminalShouldHandlePasteAsPathShortcut: () => false,
    _terminalImagePasteEnabledForSession: () => false,
    _terminalHandleShortcutPaste: () => { calls.shortcutPaste++; },
    _terminalShouldHandleCtrlVPasteShortcut: () => false,
    openTermSearch: () => { calls.openTermSearch++; },
    CtmClientPlatform: {
      clientOs: () => 'linux',
      copyText: (text) => { calls.copyText.push(text); },
    },
  };
  vm.createContext(context);
  const handler = vm.runInContext(handlerSource, context, { filename: 'index.html#attachCustomKeyEventHandler' });
  return { handler, calls };
}

test('Ctrl+Shift+C with a selection copies and never reaches the PTY (Firefox reports key "C")', () => {
  const { handler, calls } = buildKeyHandler({ hasSelection: true });
  const e = fakeKeydownEvent('C', { ctrlKey: true, shiftKey: true });
  const result = handler(e);
  assert.deepEqual(calls.copyText, ['the selected text'], 'the selection is copied via CtmClientPlatform.copyText');
  assert.equal(result, false, 'the key is consumed — nothing is forwarded to the pty');
  assert.equal(e.defaultPrevented, true, 'the browser default (and xterm forwarding) is prevented');
});

test('Cmd+Shift+C (macOS) is the same shift-modified "C" and copies', () => {
  const { handler, calls } = buildKeyHandler({ hasSelection: true });
  const e = fakeKeydownEvent('C', { metaKey: true, shiftKey: true });
  const result = handler(e);
  assert.deepEqual(calls.copyText, ['the selected text']);
  assert.equal(result, false);
  assert.equal(e.defaultPrevented, true);
});

test('Shift+C with no selection copies nothing and is still consumed (unchanged)', () => {
  const { handler, calls } = buildKeyHandler({ hasSelection: false });
  const e = fakeKeydownEvent('C', { ctrlKey: true, shiftKey: true });
  assert.equal(handler(e), false);
  assert.deepEqual(calls.copyText, [], 'nothing to copy — no clipboard write');
});

test('REGRESSION PIN: Ctrl+C (no Shift) copies a selection, and passes through when there is none', () => {
  const withSelection = buildKeyHandler({ hasSelection: true });
  const copyEvent = fakeKeydownEvent('c', { ctrlKey: true });
  assert.equal(withSelection.handler(copyEvent), false);
  assert.deepEqual(withSelection.calls.copyText, ['the selected text']);
  assert.equal(copyEvent.defaultPrevented, true);

  const withoutSelection = buildKeyHandler({ hasSelection: false });
  const sigintEvent = fakeKeydownEvent('c', { ctrlKey: true });
  assert.equal(withoutSelection.handler(sigintEvent), true, 'no selection -> the guarded SIGINT path still gets Ctrl+C');
  assert.deepEqual(withoutSelection.calls.copyText, []);
  assert.equal(sigintEvent.defaultPrevented, false);
});

test('REGRESSION PIN: an unmodified / Cmd+F keystroke is untouched by the copy arms', () => {
  const { handler, calls } = buildKeyHandler({ hasSelection: true });
  assert.equal(handler(fakeKeydownEvent('c')), true, 'a plain "c" is typed into the terminal');
  assert.deepEqual(calls.copyText, []);
  assert.equal(handler(fakeKeydownEvent('f', { metaKey: true })), false);
  assert.equal(calls.openTermSearch, 1);
});
