// Regression coverage for the "typed text vanishes when I start a new line" flash.
//
// Mechanism: while composing a multi-line message the user inserts newlines
// (Claude's `\`+Enter, Shift/Option+Enter). _terminalInputDraftApplyBytes clears the
// whole draft on any \r/\n, so _terminalInputDraftHasContent flips false for a beat
// even though the composer is still active and focused. The reconcile self-check used
// the draft as its ONLY "user is editing" signal, so that beat dropped the guard and a
// fingerprint-divergent reconcile fired a snapshot that painted over the live
// composer.
//
// Fix: a short recent-keystroke hold (_terminalRecentUserInputActive, keyed on
// _lastTerminalInputAt) keeps the reconcile guard up across the newline. These tests
// extract the real source slices from index.html (no browser) and assert both the
// trigger (newline clears draft) and the fix (recent input still suppresses reconcile),
// plus that the hold expires so genuine idle divergence can still heal.

'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { extractFunctionSource } = require('./helpers/source-slice');

const html = readDashboardClientSource(path.join(__dirname, '..'));

function slice(startAnchor, endAnchor) {
  const start = html.indexOf(startAnchor);
  const end = html.indexOf(endAnchor, start);
  assert.ok(start >= 0 && end > start, `anchors must be present: ${startAnchor} .. ${endAnchor}`);
  return html.slice(start, end);
}

// Recent-input hold helper + constant.
const holdConstant = html.match(/const TERMINAL_RECONCILE_INPUT_HOLD_MS[^\n]*/);
assert.ok(holdConstant, 'recent-input hold constant must remain discoverable');
const holdSrc = holdConstant[0] + '\n'
  + extractFunctionSource(html, '_terminalRecentUserInputActive', { kind: 'function' }).text;
// Draft byte applier (the function that clears the draft on \r/\n).
const draftSrc = extractFunctionSource(html, '_terminalInputDraftApplyBytes', { kind: 'function' }).text;
const clobberGuardSrc = extractFunctionSource(html, '_snapshotWouldClobberActiveTerminal', { kind: 'function' }).text;

// _terminalInputDraftApplyBytes calls _terminalInputDraftEscapeEnd on ESC bytes; the
// tests below never feed ESC, but stub it so the slice can't ReferenceError if extended.
const escStub = 'function _terminalInputDraftEscapeEnd(input, i){ return i + 1; }\n';
// eslint-disable-next-line no-new-func — evaluating our OWN trusted source slices (no interpolation)
const mod = new Function(
  escStub + holdSrc + '\n' + draftSrc +
  '\n; return { TERMINAL_RECONCILE_INPUT_HOLD_MS, _terminalRecentUserInputActive, _terminalInputDraftApplyBytes };'
)();

const HOLD = mod.TERMINAL_RECONCILE_INPUT_HOLD_MS;

function loadSnapshotClobberGuard() {
  const deps = {
    state: { activeTab: 's1' },
    isSessionVisibleInSplit: () => false,
    _snapshotRestoreSource: () => 'reflow',
    _snapshotSourceIsFinalExit: () => false,
    _terminalBufferHasMeaningfulContent: () => true,
    _latestTerminalInputAt: () => 0,
    _terminalInputDraftHasContent: (s) => !!s.draft,
    _terminalRecentUserInputActive: mod._terminalRecentUserInputActive,
    _activeTerminalHasFocus: () => true,
    _terminalWriteOrSyncActive: () => true,
    _snapshotSourceIsForcedReflow: () => true,
    _needsAuthoritativeSnapshotRecovery: (s) => !!s.needsRecovery,
    _secondarySnapshotMatchesRecovery: () => false,
    _stripAnsiForActivity: (text) => String(text || ''),
    _clientAgentTypeForSession: () => 'codex',
    _CODEX_BUSY_HINT_RE: /never-match/,
  };
  const harness = [
    'const { state, isSessionVisibleInSplit, _snapshotRestoreSource,',
    '_snapshotSourceIsFinalExit, _terminalBufferHasMeaningfulContent,',
    '_latestTerminalInputAt, _terminalInputDraftHasContent,',
    '_terminalRecentUserInputActive,',
    '_activeTerminalHasFocus, _terminalWriteOrSyncActive,',
    '_snapshotSourceIsForcedReflow, _needsAuthoritativeSnapshotRecovery,',
    '_secondarySnapshotMatchesRecovery,',
    '_stripAnsiForActivity, _clientAgentTypeForSession, _CODEX_BUSY_HINT_RE } = deps;',
    clobberGuardSrc,
    'return _snapshotWouldClobberActiveTerminal;',
  ].join('\n');
  // eslint-disable-next-line no-new-func -- this evaluates a trusted source slice.
  return new Function('deps', harness)(deps);
}

// The composite reconcile-suppression predicate as used in _maybeReconcile:
//   editing = focus && (draftHasContent || recentInput)
function editingGuard(s, { focus, draft }) {
  const hasDraft = !!(draft && draft.length > 0);
  return !!focus && (hasDraft || mod._terminalRecentUserInputActive(s));
}

test('TRIGGER: a newline byte clears the entire draft', () => {
  assert.equal(mod._terminalInputDraftApplyBytes('point one of my message', '\r'), '');
  assert.equal(mod._terminalInputDraftApplyBytes('point one', '\n'), '');
  // printable typing keeps growing the draft (sanity)
  assert.equal(mod._terminalInputDraftApplyBytes('ab', 'c'), 'abc');
});

test('recent input is active within the hold window and expires after it', () => {
  const now = Date.now();
  assert.equal(mod._terminalRecentUserInputActive({ _lastTerminalInputAt: now }), true);
  assert.equal(mod._terminalRecentUserInputActive({ _lastTerminalInputAt: now - (HOLD - 200) }), true);
  assert.equal(mod._terminalRecentUserInputActive({ _lastTerminalInputAt: now - (HOLD + 200) }), false);
  assert.equal(mod._terminalRecentUserInputActive({}), false); // never typed
});

test('FIX: just-typed newline keeps the reconcile guard UP despite an empty draft', () => {
  // Simulate the exact post-newline state: draft just cleared, but a keystroke landed now.
  const s = { _lastTerminalInputAt: Date.now() };
  const draftAfterNewline = mod._terminalInputDraftApplyBytes('point one', '\r'); // ''
  assert.equal(draftAfterNewline, '');
  // OLD behavior (draft-only) would be false here -> reconcile fires -> flash.
  assert.equal(editingGuard(s, { focus: true, draft: draftAfterNewline }), true,
    'recent input must keep the user marked as editing across the newline');
});

test('guard releases once the user stops typing, so idle divergence can heal', () => {
  const s = { _lastTerminalInputAt: Date.now() - (HOLD + 500) };
  assert.equal(editingGuard(s, { focus: true, draft: '' }), false,
    'after the hold expires with no draft, reconcile is allowed again');
});

test('guard does not suppress when the terminal is unfocused', () => {
  const s = { _lastTerminalInputAt: Date.now() }; // typed just now, but focus elsewhere
  assert.equal(editingGuard(s, { focus: false, draft: '' }), false);
});

test('terminal-dirty forced reflow bypasses synchronized-write protection but never a focused draft', () => {
  const shouldDefer = loadSnapshotClobberGuard();
  const msg = { id: 's1', data: 'authoritative recovery frame', restoreSource: 'reflow' };
  assert.equal(
    shouldDefer({ term: {}, needsRecovery: true, draft: false }, msg),
    false,
    'the authoritative recovery frame must clear a terminal-dirty state',
  );
  assert.equal(
    shouldDefer({ term: {}, needsRecovery: true, draft: true }, msg),
    true,
    'typing remains protected until the user submits the draft',
  );
  assert.equal(
    shouldDefer({ term: {}, needsRecovery: true, draft: false, _lastTerminalInputAt: Date.now() }, msg),
    true,
    'a just-inserted multiline newline remains protected after the draft tracker clears',
  );
});
