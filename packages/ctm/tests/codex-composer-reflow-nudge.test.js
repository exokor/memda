// Regression coverage for the Codex composer "last line not visible while typing" fix.
//
// While the user actively types into Codex's native composer, _terminalPaintNudgeNeedsRefresh
// suppresses the per-frame forced repaint (Codex owns its own per-keystroke rendering). But on
// the frame where the composer SOFT-WRAPS to a new row, the WebGL renderer can leave the newly
// (re)structured row unpainted after Codex's synchronized redraw — the xterm buffer is correct
// but that row's pixels are stale, so the last edited line is not visible though the display
// model is right. _maybeForceCodexComposerReflowNudge runs in the post-parse term.write callback and
// forces ONE repaint from the correct buffer whenever the composer's anchor row shifts.
//
// We extract the real helpers from index.html and assert: (1) the pure row-shift decision, and
// (2) that the nudge fires exactly on a row shift (wrap/unwrap) while the composer is active,
// and never on same-row keystrokes or when the composer is not the focused/active target.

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

// The two new helpers are contiguous; _isActiveCodexComposer + _flushTerminalPaintNudge are
// injected as stubs so the firing logic is exercised in isolation.
const settleDeclaration = html.match(/const CODEX_COMPOSER_ECHO_SETTLE_MS\s*=\s*\d+\s*;/)?.[0] || '';
assert.ok(settleDeclaration, 'composer echo settle declaration must remain discoverable');
const src = [
  settleDeclaration,
  extractFunctionSource(html, '_codexComposerReflowShifted', { kind: 'function' }).text,
  extractFunctionSource(html, '_clearCodexComposerEchoSettleTimer', { kind: 'function' }).text,
  extractFunctionSource(html, '_maybeForceCodexComposerReflowNudge', { kind: 'function' }).text,
].join('\n');

function loadHelpers(stubs) {
  // eslint-disable-next-line no-new-func — evaluating our OWN trusted source slice (no interpolation)
  const factory = new Function(
    '_isActiveCodexComposer', '_flushTerminalPaintNudge', '_codexNativeComposerProviderNavigationActive',
    '_terminalInputDraftHasContent',
    src + '\n; return { _codexComposerReflowShifted, _maybeForceCodexComposerReflowNudge };'
  );
  return factory(
    stubs.isActive,
    stubs.flush,
    stubs.providerNavigationActive || (() => false),
    stubs.hasDraftContent || ((s) => !!(s && s._terminalInputDraft && s._terminalInputDraft.text))
  );
}

function makeSession(rowRef, colRef) {
  return {
    _id: 'sess',
    _terminalInputDraft: { text: 'run the tests' },
    term: {
      buffer: {
        active: {
          get baseY() { return 0; },
          get cursorY() { return rowRef.row; },
          get cursorX() { return colRef ? colRef.col : 0; },
        },
      },
    },
  };
}

// CODEX_COMPOSER_ECHO_SETTLE_MS is 250 in the extracted slice; wait past it.
const SETTLE_WAIT_MS = 350;

test('pure: a missing baseline never counts as a shift; equal rows do not; any change does', () => {
  const { _codexComposerReflowShifted } = loadHelpers({ isActive: () => true, flush: () => true });
  assert.equal(_codexComposerReflowShifted(undefined, 5), false);
  assert.equal(_codexComposerReflowShifted(null, 5), false);
  assert.equal(_codexComposerReflowShifted(5, 5), false);
  assert.equal(_codexComposerReflowShifted(5, 6), true);   // wrap
  assert.equal(_codexComposerReflowShifted(6, 5), true);   // unwrap
});

test('forces exactly one repaint per composer row shift while active; nothing on same-row keystrokes', () => {
  const flushes = [];
  const rowRef = { row: 10 };
  const { _maybeForceCodexComposerReflowNudge } = loadHelpers({
    isActive: () => true,
    flush: (s, reason) => { flushes.push({ reason, pending: s._terminalPaintNudgePending, why: s._terminalPaintNudgeReason }); return true; },
  });
  const s = makeSession(rowRef);

  assert.equal(_maybeForceCodexComposerReflowNudge(s), false, 'first frame establishes baseline, no fire');
  rowRef.row = 10; assert.equal(_maybeForceCodexComposerReflowNudge(s), false, 'same row keystroke does not fire');
  rowRef.row = 11; assert.equal(_maybeForceCodexComposerReflowNudge(s), true, 'wrap to a new row fires');
  rowRef.row = 11; assert.equal(_maybeForceCodexComposerReflowNudge(s), false, 'still same row, no fire');
  rowRef.row = 10; assert.equal(_maybeForceCodexComposerReflowNudge(s), true, 'unwrap fires');

  assert.equal(flushes.length, 2, 'one forced repaint per shift, none per same-row keystroke');
  assert.ok(flushes.every(f => f.reason === 'codex-composer-reflow' && f.pending === true && f.why === 'codex-composer-reflow'));
});

// --- Same-row echoes (typed chars on ONE line, no wrap) ---
// The reported bug: in an idle codex session typed words fail to show until Enter
// is pressed. Same-row keystrokes shift only the
// cursor COLUMN; the row-shift nudge never fires, so a stale WebGL row stayed
// stale until Codex's next full redraw. The settle nudge heals it shortly
// after the echoes pause.

test('a typing burst on one line schedules ONE trailing settle repaint after the pause', (t) => {
  // The extracted source's settle timer is a real global setTimeout; drive it
  // with a mocked clock instead of real sleeps so pass/fail can never depend
  // on how much real wall-clock time a slow host burns between ticks.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const flushes = [];
  const rowRef = { row: 10 };
  const colRef = { col: 2 };
  const { _maybeForceCodexComposerReflowNudge } = loadHelpers({
    isActive: () => true,
    flush: (s, reason) => { flushes.push({ reason, why: s._terminalPaintNudgeReason }); return true; },
  });
  const s = makeSession(rowRef, colRef);

  _maybeForceCodexComposerReflowNudge(s); // baseline frame
  for (let i = 0; i < 5; i++) {
    colRef.col += 1; // echo of one typed char, same row
    assert.equal(_maybeForceCodexComposerReflowNudge(s), false, 'mid-burst frames never force a repaint');
    t.mock.timers.tick(30); // faster than the settle delay — timer keeps getting pushed out
  }
  assert.equal(flushes.length, 0, 'no repaint while the burst is in flight');

  t.mock.timers.tick(SETTLE_WAIT_MS);
  assert.equal(flushes.length, 1, 'exactly one settle repaint after the echoes pause');
  assert.equal(flushes[0].reason, 'codex-composer-echo-settle');
  assert.equal(flushes[0].why, 'codex-composer-echo-settle');
});

test('a row shift supersedes a pending settle repaint (one immediate nudge, no late echo)', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const flushes = [];
  const rowRef = { row: 10 };
  const colRef = { col: 2 };
  const { _maybeForceCodexComposerReflowNudge } = loadHelpers({
    isActive: () => true,
    flush: (s, reason) => { flushes.push(reason); return true; },
  });
  const s = makeSession(rowRef, colRef);

  _maybeForceCodexComposerReflowNudge(s); // baseline
  colRef.col += 1;
  _maybeForceCodexComposerReflowNudge(s); // schedules the settle timer
  rowRef.row = 11; // wrap before the timer fires
  assert.equal(_maybeForceCodexComposerReflowNudge(s), true, 'wrap fires immediately');

  t.mock.timers.tick(SETTLE_WAIT_MS);
  assert.deepEqual(flushes, ['codex-composer-reflow'], 'the immediate nudge replaced the pending settle');
});

test('the activation frame (bare "$" opening the skill picker) schedules a settle repaint', (t) => {
  // Pressing "$" on an EMPTY composer is the frame that ACTIVATES it (draft
  // empty → "$"), so there is no baseline to diff against — yet Codex draws
  // the skill picker on exactly that frame and the suppression skipped its
  // repaint, so the picker only appears after another character is typed.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const flushes = [];
  const rowRef = { row: 10 };
  const colRef = { col: 4 };
  let active = false;
  const { _maybeForceCodexComposerReflowNudge } = loadHelpers({
    isActive: () => active,
    flush: (s, reason) => { flushes.push(reason); return true; },
  });
  const s = makeSession(rowRef, colRef);

  _maybeForceCodexComposerReflowNudge(s); // idle, empty composer — inactive, no baseline
  active = true; colRef.col = 5; // "$" echoed; composer just became active
  assert.equal(_maybeForceCodexComposerReflowNudge(s), false, 'activation frame never fires immediately');
  assert.equal(flushes.length, 0, 'no synchronous repaint on activation');

  t.mock.timers.tick(SETTLE_WAIT_MS);
  assert.deepEqual(flushes, ['codex-composer-echo-settle'], 'one trailing settle repaint heals the picker frame');
});

test('leaving the composer (Enter/blur) cancels a pending settle repaint', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const flushes = [];
  const rowRef = { row: 10 };
  const colRef = { col: 2 };
  let active = true;
  const { _maybeForceCodexComposerReflowNudge } = loadHelpers({
    isActive: () => active,
    flush: (s, reason) => { flushes.push(reason); return true; },
  });
  const s = makeSession(rowRef, colRef);

  _maybeForceCodexComposerReflowNudge(s); // baseline
  colRef.col += 1;
  _maybeForceCodexComposerReflowNudge(s); // schedules the settle timer
  active = false; // Enter submitted — Codex repaints on its own
  _maybeForceCodexComposerReflowNudge(s);

  t.mock.timers.tick(SETTLE_WAIT_MS);
  assert.equal(flushes.length, 0, 'no redundant repaint after Codex took over');
});

test('does nothing (and resets the baseline) when the composer is not the focused active target', () => {
  let flushed = 0;
  const rowRef = { row: 10 };
  let active = false;
  const { _maybeForceCodexComposerReflowNudge } = loadHelpers({
    isActive: () => active,
    flush: () => { flushed += 1; return true; },
  });
  const s = makeSession(rowRef);

  assert.equal(_maybeForceCodexComposerReflowNudge(s), false, 'inactive composer never fires');
  assert.equal(s._codexComposerReflowRow, undefined, 'baseline cleared while inactive');

  // Becoming active must re-baseline (the first active frame is never a shift), so a focus
  // change mid-message can never strobe a spurious repaint.
  active = true;
  rowRef.row = 20;
  assert.equal(_maybeForceCodexComposerReflowNudge(s), false, 'first active frame re-baselines, no fire');
  rowRef.row = 21;
  assert.equal(_maybeForceCodexComposerReflowNudge(s), true, 'subsequent shift fires');
  assert.equal(flushed, 1);
});
