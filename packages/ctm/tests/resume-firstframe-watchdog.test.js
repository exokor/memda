'use strict';
// Output-liveness-gated first-frame resume watchdog. resumeFirstFrameWatchdogDecision is the pure
// decision behind the server timer that kills a resume only when no rendered frame has arrived AND
// the PTY has gone quiet — so a large transcript replay that streams continuously (the long
// streamed replay that used to trip the old fixed 120s deadline) is never killed mid-replay.
// server.js owns the timer, the lastOutputAt stamp, and the kill; this pins the decision logic.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {
  resumeFirstFrameWatchdogDecision,
  RESUME_FIRSTFRAME_QUIET_MS,
} = require('../lib/resume-firstframe-watchdog');

const WINDOW = RESUME_FIRSTFRAME_QUIET_MS;
const base = {
  resumeLoading: true,
  requiresFrame: true,
  now: 1_000_000_000_000,
};

test('fails when no frame and the PTY has been silent past the window', () => {
  const d = resumeFirstFrameWatchdogDecision({ ...base, lastOutputAt: base.now - WINDOW - 1 });
  assert.strictEqual(d.action, 'fail');
});

test('fails exactly at the silence-window boundary', () => {
  const d = resumeFirstFrameWatchdogDecision({ ...base, lastOutputAt: base.now - WINDOW });
  assert.strictEqual(d.action, 'fail');
});

test('rearms (does not fail) while output is still streaming', () => {
  // Last byte 60s ago, window 120s → still 60s of budget: keep waiting, do not kill.
  const d = resumeFirstFrameWatchdogDecision({ ...base, lastOutputAt: base.now - (WINDOW - 60_000) });
  assert.strictEqual(d.action, 'rearm');
  assert.strictEqual(d.remainingMs, 60_000);
});

test('a long replay that keeps streaming is never failed (the core regression)', () => {
  // 10 minutes into the resume, but the last chunk landed 200ms ago → healthy, rearm.
  const d = resumeFirstFrameWatchdogDecision({
    ...base,
    now: base.now + 10 * 60_000,
    lastOutputAt: base.now + 10 * 60_000 - 200,
  });
  assert.strictEqual(d.action, 'rearm');
  assert.ok(d.remainingMs > 0);
});

test('rearm remaining is floored so the timer never busy-loops', () => {
  const d = resumeFirstFrameWatchdogDecision({ ...base, lastOutputAt: base.now - (WINDOW - 10) });
  assert.strictEqual(d.action, 'rearm');
  assert.ok(d.remainingMs >= 250);
});

test('no output stamp at all is treated as fully quiet → fail', () => {
  const d = resumeFirstFrameWatchdogDecision({ ...base, lastOutputAt: 0 });
  assert.strictEqual(d.action, 'fail');
});

test('a future-dated output stamp (clock skew) rearms, never a spurious fail', () => {
  const d = resumeFirstFrameWatchdogDecision({ ...base, lastOutputAt: base.now + 5_000 });
  assert.strictEqual(d.action, 'rearm');
  assert.ok(d.remainingMs > WINDOW);
});

test('a resume that already cleared _resumeLoading is a skip (frame arrived / exited)', () => {
  const d = resumeFirstFrameWatchdogDecision({ ...base, resumeLoading: false, lastOutputAt: base.now - WINDOW - 1 });
  assert.strictEqual(d.action, 'skip');
});

test('a provider without a frame detector is a skip (nothing to satisfy)', () => {
  const d = resumeFirstFrameWatchdogDecision({ ...base, requiresFrame: false, lastOutputAt: base.now - WINDOW - 1 });
  assert.strictEqual(d.action, 'skip');
});

test('a custom (shorter) silence window is honored', () => {
  const win = 30_000;
  assert.strictEqual(
    resumeFirstFrameWatchdogDecision({ ...base, quietMs: win, lastOutputAt: base.now - win }).action,
    'fail',
  );
  assert.strictEqual(
    resumeFirstFrameWatchdogDecision({ ...base, quietMs: win, lastOutputAt: base.now - (win - 5_000) }).action,
    'rearm',
  );
});

test('a non-positive window falls back to the default', () => {
  const d = resumeFirstFrameWatchdogDecision({ ...base, quietMs: 0, lastOutputAt: base.now - WINDOW });
  assert.strictEqual(d.action, 'fail');
});

test('omitted args default safely to skip (no throw)', () => {
  assert.strictEqual(resumeFirstFrameWatchdogDecision().action, 'skip');
  assert.strictEqual(resumeFirstFrameWatchdogDecision({}).action, 'skip');
});
