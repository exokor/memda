'use strict';

// @test-inputs: ../lib/lane-review/no-progress.js

// The PURE
// no-progress verdict — the takeover rule that replaced the retired spend cap.
//
//   active_min = |{ floor(ts / 60000) : progressAtMs <= ts < nowMs, ts not inside any exclusion }|
//   fire       = windowMin > 0 && active_min >= windowMin && open_exclusions.length === 0
//
// Tier: unit — no db, no clock, no I/O, no child process, no `process.env` write.

const test = require('node:test');
const assert = require('node:assert/strict');

const { noProgressVerdict } = require('../lib/lane-review/no-progress');

// An invented instant; nothing here reads a real clock. Zero seconds/millis, so a whole-minute offset is
// a whole-minute bucket offset.
const T0 = Date.parse('2026-11-27T00:00:00.000Z');
const MINUTE = 60000;

/** `n` calls, one per distinct minute starting at (and including) the progress instant. */
function callsAtEachMinute(n, fromMs = T0) {
  return Array.from({ length: n }, (_, i) => fromMs + i * MINUTE);
}

test('120 distinct call minutes after progress_at, nothing excluded → fire', () => {
  const nowMs = T0 + 120 * MINUTE;
  const verdict = noProgressVerdict({ progressAtMs: T0, nowMs, callTsMs: callsAtEachMinute(120), windowMin: 120 });
  assert.equal(verdict.active_min, 120);
  assert.equal(verdict.fire, true);
  assert.deepEqual(verdict.open_exclusions, []);
  assert.equal(verdict.window_min, 120);
  assert.equal(verdict.progress_at, new Date(T0).toISOString());
});

test('119 distinct call minutes is one short → no fire', () => {
  const nowMs = T0 + 120 * MINUTE;
  const verdict = noProgressVerdict({ progressAtMs: T0, nowMs, callTsMs: callsAtEachMinute(119), windowMin: 120 });
  assert.equal(verdict.active_min, 119);
  assert.equal(verdict.fire, false);
});

test('200 calls inside ONE minute is ONE active minute', () => {
  const nowMs = T0 + 120 * MINUTE;
  const callTsMs = Array.from({ length: 200 }, (_, i) => T0 + 1000 + i);
  const verdict = noProgressVerdict({ progressAtMs: T0, nowMs, callTsMs, windowMin: 1 });
  assert.equal(verdict.active_min, 1);
  assert.equal(verdict.fire, true, 'one active minute is enough for a 1-minute window');
});

test('a call at or before progress_at, or at/after now, is not counted', () => {
  const nowMs = T0 + 120 * MINUTE;
  const callTsMs = [T0 - MINUTE, T0, T0 + 30 * MINUTE, nowMs, nowMs + MINUTE];
  const verdict = noProgressVerdict({ progressAtMs: T0, nowMs, callTsMs, windowMin: 120 });
  // only T0 and T0+30m are in [progressAtMs, nowMs)
  assert.equal(verdict.active_min, 2);
  assert.equal(verdict.fire, false);
});

test('calls inside a CLOSED exclusion window are not counted', () => {
  const nowMs = T0 + 120 * MINUTE;
  // The first 60 minutes are excluded (an EM question asked at T0, settled at T0+60m).
  const exclusions = [{ kind: 'em_question', fromMs: T0, toMs: T0 + 60 * MINUTE }];
  const verdict = noProgressVerdict({ progressAtMs: T0, nowMs, callTsMs: callsAtEachMinute(120), exclusions, windowMin: 120 });
  assert.equal(verdict.active_min, 60, 'the 60 excluded minutes drop out');
  assert.equal(verdict.fire, false);
  assert.deepEqual(verdict.open_exclusions, []);
});

test('an OPEN exclusion of each kind blocks the fire whatever active_min is', () => {
  const nowMs = T0 + 300 * MINUTE;
  for (const kind of ['em_question', 'waiting_em', 'waiting_owner', 'landing_job', 'usage_limit', 'final_review']) {
    const exclusions = [{ kind, fromMs: T0, toMs: null }];
    const verdict = noProgressVerdict({ progressAtMs: T0, nowMs, callTsMs: callsAtEachMinute(300), exclusions, windowMin: 120 });
    assert.equal(verdict.fire, false, `${kind} open must block the fire`);
    assert.deepEqual(verdict.open_exclusions, [kind]);
  }
});

test('an exclusion whose toMs is in the FUTURE is still open', () => {
  const nowMs = T0 + 120 * MINUTE;
  const exclusions = [{ kind: 'em_question', fromMs: T0, toMs: T0 + 200 * MINUTE }];
  const verdict = noProgressVerdict({ progressAtMs: T0, nowMs, callTsMs: callsAtEachMinute(120), exclusions, windowMin: 120 });
  assert.equal(verdict.fire, false);
  assert.deepEqual(verdict.open_exclusions, ['em_question']);
});

test('windowMin 0 disables the rule (no fire however many active minutes)', () => {
  const nowMs = T0 + 300 * MINUTE;
  const verdict = noProgressVerdict({ progressAtMs: T0, nowMs, callTsMs: callsAtEachMinute(300), windowMin: 0 });
  assert.equal(verdict.active_min, 300);
  assert.equal(verdict.window_min, 0);
  assert.equal(verdict.fire, false, 'a 0-minute window is off');
});

test('empty input is an honest non-fire, never a throw', () => {
  const verdict = noProgressVerdict({});
  assert.equal(verdict.active_min, 0);
  assert.equal(verdict.fire, false);
  assert.deepEqual(verdict.open_exclusions, []);
  assert.equal(verdict.progress_at, null);
});
