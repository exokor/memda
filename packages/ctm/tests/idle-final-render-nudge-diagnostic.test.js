// The turn-end repaint nudge in
// _forceCleanFinalRenderOnIdle resizes the PTY to cols-1 and back 80 ms later. Until now it
// recorded NO diagnostic, so a reader-side repaint past the time fence could not be attributed
// to this nudge. The nudge now fires the same `pty-resize-applied` row shape the two
// server.js reflow-nudge sites already use (site + cols/rows + intent), so the
// silent-resize gap becomes attributable per call site.
//
// Source pin (slice-eval-free): the call sites must sit inside the function, after the
// corresponding resize, in enter-then-exit order.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const SRC_PATH = path.join(__dirname, '..', 'lib', 'session-create', 'attachment.js');
const src = fs.readFileSync(SRC_PATH, 'utf8');

const START_ANCHOR = 'function _forceCleanFinalRenderOnIdle';
const END_ANCHOR = '\n  runtime.session._forceCleanFinalRenderOnIdle';
const start = src.indexOf(START_ANCHOR);
const end = src.indexOf(END_ANCHOR, start);
assert.ok(start >= 0 && end > start, `anchors must be present: ${START_ANCHOR} .. ${END_ANCHOR}`);
const fn = src.slice(start, end);

const SITE = 'idle-final-render-nudge';
const ENTER_CALL = `runtime.recordSessionDiagnostic(sessionId, 'pty-resize-applied', `
  + `buildPtyResizeAppliedDetail({ site: '${SITE}', cols: nudgeCols, rows, intent: 'nudge-enter' }))`;
const EXIT_CALL = `runtime.recordSessionDiagnostic(sessionId, 'pty-resize-applied', `
  + `buildPtyResizeAppliedDetail({ site: '${SITE}', cols, rows, intent: 'nudge-exit' }))`;
const ENTER_RESIZE = 'runtime.session.ptyProcess.resize(nudgeCols, rows);';
const EXIT_RESIZE = 'runtime.session.ptyProcess.resize(cols, rows);';

const occurrences = (haystack, needle) => haystack.split(needle).length - 1;

test('nudge-enter diagnostic is recorded right after the cols-1 resize', () => {
  const resizeAt = fn.indexOf(ENTER_RESIZE);
  const callAt = fn.indexOf(ENTER_CALL);
  assert.ok(resizeAt >= 0, `nudge-enter resize must exist: ${ENTER_RESIZE}`);
  assert.ok(callAt >= 0, `nudge-enter diagnostic must exist: ${ENTER_CALL}`);
  assert.ok(callAt > resizeAt, 'the enter diagnostic must follow its resize');
  assert.equal(occurrences(fn, ENTER_CALL), 1, 'exactly one nudge-enter diagnostic');
});

test('nudge-exit diagnostic is recorded right after the grid restore', () => {
  const resizeAt = fn.indexOf(EXIT_RESIZE);
  const callAt = fn.indexOf(EXIT_CALL);
  assert.ok(resizeAt >= 0, `nudge-exit resize must exist: ${EXIT_RESIZE}`);
  assert.ok(callAt >= 0, `nudge-exit diagnostic must exist: ${EXIT_CALL}`);
  assert.ok(callAt > resizeAt, 'the exit diagnostic must follow its resize');
  assert.equal(occurrences(fn, EXIT_CALL), 1, 'exactly one nudge-exit diagnostic');
});

test('both diagnostics carry the shared nudge site tag, enter before exit', () => {
  assert.ok(fn.indexOf(ENTER_CALL) < fn.indexOf(EXIT_CALL), 'enter fires before exit');
  assert.equal(occurrences(fn, `site: '${SITE}'`), 2, 'both calls are tagged with the nudge site');
  assert.equal(occurrences(fn, "'pty-resize-applied'"), 2, 'both rows use the shared event name');
  assert.equal(occurrences(fn, "intent: 'nudge-enter'"), 1);
  assert.equal(occurrences(fn, "intent: 'nudge-exit'"), 1);
});

test('the module require resolves the row builder the calls use', () => {
  assert.match(src,
    /const \{ buildPtyResizeAppliedDetail \} = require\('\.\.\/geometry-diagnostic-rows'\);/,
    'attachment.js must require the shared row builder');
  const { buildPtyResizeAppliedDetail } = require(path.join(__dirname, '..', 'lib', 'geometry-diagnostic-rows.js'));
  assert.equal(typeof buildPtyResizeAppliedDetail, 'function');
  assert.deepEqual(buildPtyResizeAppliedDetail({ site: SITE, cols: 188, rows: 41, intent: 'nudge-enter' }),
    { site: SITE, cols: 188, rows: 41, intent: 'nudge-enter' });
});
