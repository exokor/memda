'use strict';

// Characterization test for lib/output-gap-watchdog.js, written BEFORE migrating its internal
// setTimeout/clearTimeout onto lib/kernel/deadline-registry. Pins the observable
// behavior of createOutputGapWatchdog: arm-on-first-output, single report at threshold, rearm on
// a short partial gap, reset on noteFrameDelivered/dispose. This same file must pass unchanged
// after the migration — only the internal timer mechanism changes, not the public contract.

const assert = require('node:assert/strict');
const test = require('node:test');
const { createOutputGapWatchdog } = require('../lib/output-gap-watchdog');

// A single repeating fake timer double that stands in for whichever native primitive the module
// under test asks for (setTimeout pre-migration, setInterval post-migration): every armed
// entry re-fires every `delay` ms until cleared, which is a superset of one-shot behavior for
// every scenario exercised below (none of these scenarios ever has two schedule() calls alive
// concurrently, so a repeating double never over-fires relative to what the pre-migration
// one-shot timer produced). This lets the SAME test file characterize both the pre-migration
// setTimeout-based implementation and the post-migration deadline-registry/setInterval-based one.
function fakeTimers() {
  let seq = 0;
  const pending = new Map(); // id -> { period, next, cb }
  // Start the fake clock away from 0: the module uses `pendingSince === 0` as its internal
  // "unset" sentinel (`if (!pendingSince) pendingSince = ...`), so a real Date.now()-backed clock
  // (which is never 0) never hits that edge, and a from-zero fake clock would spuriously.
  const clock = { t: 1_000_000 };
  return {
    clock,
    now: () => clock.t,
    schedule: (cb, delay) => {
      const id = ++seq;
      const period = Math.max(0, delay);
      pending.set(id, { period, next: clock.t + period, cb });
      return { id, unref() {} };
    },
    clear: (handle) => { if (handle) pending.delete(handle.id); },
    // advance the fake clock and fire any timers due, in due-order; a repeating entry is
    // rescheduled for `next + period` instead of removed.
    advance(ms) {
      clock.t += ms;
      let progressed = true;
      while (progressed) {
        progressed = false;
        const due = [...pending.entries()].filter(([, row]) => row.next <= clock.t).sort((a, b) => a[1].next - b[1].next);
        if (due.length === 0) break;
        const [id, row] = due[0];
        if (pending.has(id)) {
          row.next += Math.max(1, row.period);
          progressed = true;
          row.cb();
        }
      }
    },
    pendingCount: () => pending.size,
  };
}

test('output-gap-watchdog: arms on first output, reports exactly once at threshold', () => {
  const timers = fakeTimers();
  const reports = [];
  const watchdog = createOutputGapWatchdog({
    now: timers.now, schedule: timers.schedule, clear: timers.clear,
    thresholdMs: 1000, report: (r) => reports.push(r),
  });
  watchdog.notePtyOutput(timers.now(), 50);
  assert.equal(reports.length, 0);
  timers.advance(999);
  assert.equal(reports.length, 0, 'not yet at threshold');
  timers.advance(1);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].bytes, 50);
  assert.equal(reports[0].gapMs >= 1000, true);
  timers.advance(5000);
  assert.equal(reports.length, 1, 'reports only once until reset');
});

test('output-gap-watchdog: noteFrameDelivered resets pending state and cancels the timer', () => {
  const timers = fakeTimers();
  const reports = [];
  const watchdog = createOutputGapWatchdog({
    now: timers.now, schedule: timers.schedule, clear: timers.clear,
    thresholdMs: 1000, report: (r) => reports.push(r),
  });
  watchdog.notePtyOutput(timers.now(), 10);
  timers.advance(500);
  watchdog.noteFrameDelivered();
  assert.equal(timers.pendingCount(), 0, 'timer cleared');
  timers.advance(1000);
  assert.equal(reports.length, 0, 'no report after reset');
});

test('output-gap-watchdog: a fresh notePtyOutput before the threshold rearms rather than reporting early', () => {
  const timers = fakeTimers();
  const reports = [];
  const watchdog = createOutputGapWatchdog({
    now: timers.now, schedule: timers.schedule, clear: timers.clear,
    thresholdMs: 1000, report: (r) => reports.push(r),
  });
  watchdog.notePtyOutput(timers.now(), 10);
  timers.advance(500);
  watchdog.notePtyOutput(timers.now(), 20); // pendingSince already set -- arm() is a no-op re-arm guard
  timers.advance(500); // total 1000ms since first byte -- fires once the internal timer catches up
  assert.equal(reports.length, 1);
  assert.equal(reports[0].bytes, 30, 'accumulates bytes across the gap');
});

test('output-gap-watchdog: dispose() resets state like noteFrameDelivered', () => {
  const timers = fakeTimers();
  const reports = [];
  const watchdog = createOutputGapWatchdog({
    now: timers.now, schedule: timers.schedule, clear: timers.clear,
    thresholdMs: 1000, report: (r) => reports.push(r),
  });
  watchdog.notePtyOutput(timers.now(), 10);
  watchdog.dispose();
  assert.equal(timers.pendingCount(), 0);
  timers.advance(2000);
  assert.equal(reports.length, 0);
});

test('output-gap-watchdog: after a report, a new notePtyOutput can arm and report again', () => {
  const timers = fakeTimers();
  const reports = [];
  const watchdog = createOutputGapWatchdog({
    now: timers.now, schedule: timers.schedule, clear: timers.clear,
    thresholdMs: 1000, report: (r) => reports.push(r),
  });
  watchdog.notePtyOutput(timers.now(), 10);
  timers.advance(1000);
  assert.equal(reports.length, 1);
  watchdog.noteFrameDelivered();
  watchdog.notePtyOutput(timers.now(), 20);
  timers.advance(1000);
  assert.equal(reports.length, 2);
  assert.equal(reports[1].bytes, 20);
});
