'use strict';

// isSuspectedSleepBlock decides whether a >=20s event-loop gap is the machine having been
// asleep (suppress it -- see the sleep-artifact work that added the classifier, which
// matched 14 multi-second gaps to macOS DarkWake windows via `pmset -g log`) or a real
// main-loop freeze (report it loudly).
//
// Its whole test was: gap >= 20s, no covering sync SPAN, and main-thread CPU < 50%. But a
// thread blocked in a syscall burns ~0% CPU too, so "idle" cannot separate a suspended
// process from one stuck in a blocking call -- and the span ring only admits calls >=50ms,
// so a gap built out of thousands of sub-millisecond calls leaves no span at all.
//
// The exact cumulative counters added for the off-CPU residue work close that hole: a
// suspended process cannot execute syscalls, so ANY non-trivial amount of timed blocking
// work inside the gap is positive proof the process was running. That is the same
// principle the existing `recentSyncEvidence` override already encodes, applied to the
// instrument that can actually see the small-call case.

const test = require('node:test');
const assert = require('node:assert/strict');

const { isSuspectedSleepBlock, SLEEP_BLOCK_MS } = require('../lib/perf-tracker');

test('an unexplained long idle gap is still classified as sleep', () => {
  // Pins the behaviour the sleep-artifact classifier exists for: nothing we timed ran, so
  // suspension remains the best available explanation and the gap stays suppressed.
  assert.equal(SLEEP_BLOCK_MS, 20000);
  assert.equal(isSuspectedSleepBlock(228059, { idleDuringGap: true }), true);
  assert.equal(isSuspectedSleepBlock(93236, { idleDuringGap: true, evidence: {} }), true);
});

test('measured synchronous fs work inside the gap disproves suspension', () => {
  assert.equal(
    isSuspectedSleepBlock(93236, { idleDuringGap: true, evidence: { syncIoMsDelta: 4200 } }),
    false,
    'a suspended process cannot execute 4.2s of synchronous fs calls',
  );
});

test('measured main-thread DB work inside the gap disproves suspension', () => {
  assert.equal(
    isSuspectedSleepBlock(93236, { idleDuringGap: true, evidence: { mainDbMsDelta: 900 } }),
    false,
    'better-sqlite3 on the main thread is a blocking call, not a suspension',
  );
});

test('the two timed sources are additive', () => {
  assert.equal(
    isSuspectedSleepBlock(60000, {
      idleDuringGap: true,
      evidence: { syncIoMsDelta: 30, mainDbMsDelta: 30 },
    }),
    false,
    '30ms fs + 30ms db clears the 50ms floor together',
  );
});

test('a trivial amount of timed work does not flip the classification', () => {
  // Counters are cumulative deltas across a tick, so a single call straddling the window
  // edge must not be enough to call a genuine sleep gap a freeze.
  assert.equal(
    isSuspectedSleepBlock(228059, { idleDuringGap: true, evidence: { syncIoMsDelta: 3 } }),
    true,
  );
});

test('the existing overrides are unchanged', () => {
  assert.equal(isSuspectedSleepBlock(8550, { idleDuringGap: true }), false, 'under threshold');
  assert.equal(isSuspectedSleepBlock(0), false, 'zero is never sleep');
  assert.equal(
    isSuspectedSleepBlock(216896, { idleDuringGap: true, recentSyncEvidence: { name: 'main-db:all' } }),
    false,
    'a covering sync span still overrides',
  );
  assert.equal(
    isSuspectedSleepBlock(228059, { idleDuringGap: false }),
    false,
    'a CPU-busy gap is a freeze, not sleep',
  );
});

// ---------------------------------------------------------------------------------------
// The MEASURED branch. A second thread in the same process (the watchdog
// worker) is frozen by a suspension but not by a main-thread block, so whenever it has
// ticked, its own lateness decides — and the counters below stop being able to veto a
// genuine freeze just because post-wake catch-up work ran inside the gap.
// ---------------------------------------------------------------------------------------
const NOW = 1_800_000_000_000;
// The watchdog worker's own tick is 50 ms; "has not ticked since gapStart" gets 2 ticks of slack.
const WATCHDOG_INTERVAL_MS = 50;

test('a worker frozen through the gap reads as sleep, even with 79ms of timed work', () => {
  const blockedMs = 117143;
  const gapStart = NOW - blockedMs;
  assert.equal(
    isSuspectedSleepBlock(blockedMs, {
      idleDuringGap: true,
      evidence: { syncIoMsDelta: 79 },
      gapStartMs: gapStart,
      // The worker's last tick is gapStart + 10 ms — it never ran through the gap, so the
      // whole process (not just the main thread) was frozen.
      watchdog: { lastTickAt: gapStart + 10, suspendedFrom: 0, suspendedTo: 0, intervalMs: WATCHDOG_INTERVAL_MS },
    }),
    true,
    'a worker that has not ticked since the gap opened proves a suspension, timed work or not',
  );
});

test('a worker-measured suspension covering the gap reads as sleep, even with 4.2s of timed work', () => {
  const blockedMs = 117100;
  const gapStart = NOW - blockedMs;
  assert.equal(
    isSuspectedSleepBlock(blockedMs, {
      idleDuringGap: true,
      evidence: { syncIoMsDelta: 4200 },
      gapStartMs: gapStart,
      watchdog: {
        lastTickAt: NOW - 20, // the worker is ticking again (it woke with the machine)
        suspendedFrom: gapStart,
        suspendedTo: gapStart + 117000,
        intervalMs: WATCHDOG_INTERVAL_MS,
      },
    }),
    true,
    'the measured suspension covers 117 of the 117.1 s gap: catch-up work cannot veto it',
  );
});

test('a worker that ran on time through the gap reads as a freeze, not sleep', () => {
  const blockedMs = 117143;
  const gapStart = NOW - blockedMs;
  assert.equal(
    isSuspectedSleepBlock(blockedMs, {
      idleDuringGap: true, // no CPU at all — the old rule would have said "sleep"
      gapStartMs: gapStart,
      watchdog: { lastTickAt: NOW - 20, suspendedFrom: 0, suspendedTo: 0, intervalMs: WATCHDOG_INTERVAL_MS },
    }),
    false,
    'the worker ticked all the way through the gap: the main thread was blocked, the process was not frozen',
  );
});

test('the same frozen-worker gap with timed work still reads as a freeze', () => {
  const blockedMs = 93236;
  const gapStart = NOW - blockedMs;
  assert.equal(
    isSuspectedSleepBlock(blockedMs, {
      idleDuringGap: true,
      evidence: { syncIoMsDelta: 4200, mainDbMsDelta: 900 }, // The 56-93 s restart freeze shape
      gapStartMs: gapStart,
      watchdog: { lastTickAt: NOW - 20, suspendedFrom: 0, suspendedTo: 0, intervalMs: WATCHDOG_INTERVAL_MS },
    }),
    false,
    'a real freeze is still a freeze: the measurement decides, not the timed-work counters',
  );
});

test('a watchdog that has not ticked yet falls back to the timed-work rule', () => {
  const gapStart = NOW - 117143;
  assert.equal(
    isSuspectedSleepBlock(117143, {
      idleDuringGap: true,
      evidence: { syncIoMsDelta: 4200 },
      gapStartMs: gapStart,
      watchdog: { lastTickAt: 0, suspendedFrom: 0, suspendedTo: 0, intervalMs: WATCHDOG_INTERVAL_MS },
    }),
    false,
    'slot 0 is still 0: nothing has been measured, so the counters above still decide',
  );
  assert.equal(
    isSuspectedSleepBlock(117143, {
      idleDuringGap: true,
      evidence: { syncIoMsDelta: 4200 },
      gapStartMs: gapStart,
      watchdog: null,
    }),
    false,
    'and an explicit null watchdog is the same as passing none',
  );
});
