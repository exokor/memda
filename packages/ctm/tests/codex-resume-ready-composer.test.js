'use strict';

// Regression cover for the codex resume that reports "this session cannot be resumed".
//
// classifyResumeViewport could NEVER return 'ready' for codex. Codex had no detectReadyComposer,
// so readiness fell to the isRenderedFrameChunk fallback — but that is a RAW PTY CHUNK predicate
// (it needs ANSI escapes), while the resume lifecycle feeds it the headless mirror's
// translateToString() output, which is plain text. Every codex resume that reached a normal idle
// composer therefore classified as 'unknown' and was killed by the quiet deadline with "Codex
// stopped before reaching an interactive composer".
//
// In this scenario the status bus reports idle, yet the resume lifecycle blocks the session
// with QUIET_DEADLINE elapsedMs=150004.

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyResumeViewport } = require('../lib/resume-viewport-classifier');
const { getStateDetector } = require('../workers/state-detectors');

// Codex screens, matching the fixtures already pinned in tests/state-detectors.test.js.
const IDLE_COMPOSER = [
  '— Worked for 13m 18s —',
  '',
  '› Use /skills to list available skills',
  '',
  'gpt-5.5 xhigh · ~/ws/example/.claude/worktrees/codex-a',
].join('\n');

const IDLE_COMPOSER_ANSI = '\x1b[?2026h\x1b[43;1H\x1b[1m›\x1b[43;3H\x1b[22m\x1b[2mUse /skills to list '
  + 'available skills\x1b[45;1H  gpt-5.5 xhigh · ~/ws/example';

const WORKING = [
  '› Implement the fix',
  '',
  'Working (5s • esc to interrupt)',
  '',
  'gpt-5.5 xhigh · ~/ws/example',
].join('\n');

function classify(viewportText) {
  return classifyResumeViewport({ providerId: 'codex', viewportText });
}

test('codex exposes a semantic ready-composer detector', () => {
  const detector = getStateDetector('codex');
  assert.equal(typeof detector.detectReadyComposer, 'function');
});

test('an idle codex composer classifies as ready (plain mirror text)', () => {
  // This is the exact shape the resume lifecycle sees: translateToString(), no ANSI.
  const result = classify(IDLE_COMPOSER);
  assert.equal(result.kind, 'ready');
  assert.equal(result.reason, 'composer');
});

test('an idle codex composer classifies as ready from a raw ANSI redraw too', () => {
  assert.equal(classify(IDLE_COMPOSER_ANSI).kind, 'ready');
});

test('a working codex screen is never ready', () => {
  const result = classify(WORKING);
  assert.notEqual(result.kind, 'ready');
});

test('the plain-text path does not depend on the raw-chunk fallback', () => {
  // Pins WHY the bug existed: isRenderedFrameChunk cannot see a plain-text composer, so readiness
  // must come from the semantic detector. If this ever flips, the fallback is being relied on again.
  const detector = getStateDetector('codex');
  assert.equal(detector.isRenderedFrameChunk(IDLE_COMPOSER), false);
  assert.equal(classify(IDLE_COMPOSER).kind, 'ready');
});

test('a mid-work ANSI repaint is not promoted to ready by the fallback', () => {
  // The old fallback said "ready" for ANY rendered frame. The semantic detector is stricter.
  const busyRepaint = '\x1b[?2026h\x1b[43;1H\x1b[1m›\x1b[43;3HWorking (5s • esc to interrupt)'
    + '\x1b[45;1H  gpt-5.5 xhigh · ~/ws/example';
  assert.notEqual(classify(busyRepaint).kind, 'ready');
});

test('blank and unclassifiable screens stay unknown', () => {
  assert.equal(classify('').kind, 'unknown');
  assert.equal(classify('Still restoring session state...').kind, 'unknown');
});

test('claude-code readiness is untouched', () => {
  const ready = classifyResumeViewport({
    providerId: 'claude-code',
    viewportText: '> \n? for shortcuts',
  });
  assert.equal(ready.kind, 'ready');
});
