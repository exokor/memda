'use strict';

// The corner chip's reveal timing is owned entirely by the resume-state reducer's
// CHIP_REVEAL_MS gate (public/js/resume-state.js), not by the UI writer sites. Those sites only
// stamp `_restoreUiStartedAt` (via `_setSessionRestoreUiState`); public/js/core/session-commands.js
// then feeds `elapsedMs = Date.now() - _restoreUiStartedAt` into the reducer as one of the
// `startedAt` fallbacks. This test pins that a `restore-starting` session (no server
// resumeLoading, no other start timestamp) reveals its chip only once CHIP_REVEAL_MS has
// elapsed since `_restoreUiStartedAt` -- exactly the gap between the synchronous
// sidebar-badge flip and the chip's deliberately-delayed appearance.

const assert = require('node:assert/strict');
const test = require('node:test');

const Resume = require('../public/js/resume-state');
const { deriveResumeState, CHIP_REVEAL_MS } = Resume;

function signalsForElapsed(elapsedMs) {
  // Mirrors the shape _resumeSignalsForSession builds for a restore-starting session with
  // no history snapshot and no live bytes yet: resuming is true, nothing else has painted.
  return {
    resuming: true,
    hasHistorySnapshot: false,
    firstLiveByteAt: 0,
    meaningfulContent: false,
    serverResumeLoading: false,
    elapsedMs,
    honestProgress: true,
    // Matches production's default (public/js/terminal/runtime-01.js
    // _resumeWaitAffordanceEnabled()): waitAffordance is true, so chipVisible is gated on
    // elapsedMs >= CHIP_REVEAL_MS rather than showing immediately.
    waitAffordance: true,
  };
}

test('chip stays hidden just before CHIP_REVEAL_MS', () => {
  const derived = deriveResumeState(signalsForElapsed(900));
  assert.equal(derived.chipVisible, false);
});

test('chip reveals once elapsed time since _restoreUiStartedAt passes CHIP_REVEAL_MS', () => {
  assert.equal(CHIP_REVEAL_MS, 1000, 'guards against a silent change to the reveal threshold this test targets');
  const derived = deriveResumeState(signalsForElapsed(1100));
  assert.equal(derived.chipVisible, true);
});
