'use strict';

// Windowed model-sync diagnostics.
//
// The old reporter deduped forever: one line per key per process boot, indistinguishable from a
// one-off blip. These tests pin the replacement contract — first occurrence emits immediately,
// repeats are counted and re-emitted at most once per MODEL_SYNC_DIAGNOSTIC_REPEAT_MS with the
// occurrence count.

const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  MODEL_SYNC_DIAGNOSTIC_REPEAT_MS,
  createModelSyncDiagnosticReporter,
} = require('../lib/model-sync-diagnostics');

// A captured console.warn is restored in a finally so a failure cannot leak the patch into
// sibling tests (hygiene: restore in after/finally).
function captureWarn(fn) {
  const original = console.warn;
  const lines = [];
  console.warn = (...args) => { lines.push(args.map((a) => String(a)).join(' ')); };
  try {
    fn();
  } finally {
    console.warn = original;
  }
  return lines;
}

describe('model-sync windowed diagnostics', () => {
  test('200 occurrences inside the window emit once, then a counted re-emit after the window', () => {
    let clock = 1_000_000;
    const emitted = [];
    const reporter = createModelSyncDiagnosticReporter({
      sink: (diagnostic) => emitted.push(diagnostic),
      now: () => clock,
    });

    for (let i = 0; i < 200; i += 1) {
      assert.equal(reporter.report('resolver-owner-mismatch', new Error('bad owner'), 7), i === 0);
    }
    assert.equal(emitted.length, 1, 'a repeated failure inside the window emits exactly once');
    assert.deepEqual(emitted[0], {
      reason: 'resolver-owner-mismatch', generation: 7, message: 'bad owner', count: 1,
    });

    clock += MODEL_SYNC_DIAGNOSTIC_REPEAT_MS;
    assert.equal(reporter.report('resolver-owner-mismatch', new Error('bad owner'), 7), true);
    assert.equal(emitted.length, 2, 'the window re-opens the emit path');
    assert.deepEqual(emitted[1], {
      reason: 'resolver-owner-mismatch', generation: 7, message: 'bad owner', count: 200,
    });
  });

  test('the window is exact: a report one millisecond early does not emit', () => {
    let clock = 0;
    const emitted = [];
    const reporter = createModelSyncDiagnosticReporter({ sink: (d) => emitted.push(d), now: () => clock });

    reporter.report('owner-unavailable', new Error('no owner'), 1);
    clock = MODEL_SYNC_DIAGNOSTIC_REPEAT_MS - 1;
    assert.equal(reporter.report('owner-unavailable', new Error('no owner'), 1), false);
    assert.equal(emitted.length, 1);
    clock = MODEL_SYNC_DIAGNOSTIC_REPEAT_MS;
    assert.equal(reporter.report('owner-unavailable', new Error('no owner'), 1), true);
    assert.equal(emitted[1].count, 2);
  });

  test('a second key keeps its own schedule and is not counted with the first', () => {
    let clock = 0;
    const emitted = [];
    const reporter = createModelSyncDiagnosticReporter({ sink: (d) => emitted.push(d), now: () => clock });

    reporter.report('resolver-owner-mismatch', new Error('bad owner'), 1);
    clock += 60_000; // 1 min into A's window, B starts its own
    reporter.report('resolver-unavailable', new Error('no resolver'), 1);
    clock += 60_000;
    reporter.report('resolver-owner-mismatch', new Error('bad owner'), 1); // counted into A's window
    clock += 60_000;
    reporter.report('resolver-unavailable', new Error('no resolver'), 1); // counted into B's window

    assert.deepEqual(emitted.map((d) => [d.reason, d.count]), [
      ['resolver-owner-mismatch', 1],
      ['resolver-unavailable', 1],
    ], 'each key emits on first sight, independently');

    clock = MODEL_SYNC_DIAGNOSTIC_REPEAT_MS + 120_000; // past both windows
    reporter.report('resolver-owner-mismatch', new Error('bad owner'), 1);
    assert.equal(emitted.at(-1).reason, 'resolver-owner-mismatch');
    assert.equal(emitted.at(-1).count, 2, 'A counted only its own occurrences (t=120s, t=1020s), never B');

    clock += MODEL_SYNC_DIAGNOSTIC_REPEAT_MS;
    reporter.report('resolver-unavailable', new Error('no resolver'), 1);
    assert.equal(emitted.at(-1).reason, 'resolver-unavailable');
    assert.equal(emitted.at(-1).count, 2, 'B counted only its own occurrences (t=180s, t=1920s)');
  });

  test('the intent suffix and the reason:base key match the legacy message format', () => {
    const emitted = [];
    const reporter = createModelSyncDiagnosticReporter({ sink: (d) => emitted.push(d), now: () => 0 });

    reporter.report('persist-deferred', new Error('locked'), 3, { id: 'abcdef1234567890', modelId: 'claude-opus-4-8', modelSource: 'hook' });
    assert.equal(emitted[0].message, 'locked [abcdef12 claude-opus-4-8 hook]');
    assert.equal(emitted[0].generation, 3);
    // Same reason, different base → its own key, so it still emits.
    reporter.report('persist-deferred', new Error('other'), 3);
    assert.equal(emitted.length, 2);
    // Empty/no error still produces a stable key and emits once.
    reporter.report('owner-unavailable');
    reporter.report('owner-unavailable');
    assert.deepEqual(emitted[2], { reason: 'owner-unavailable', generation: undefined, message: '', count: 1 });
    assert.equal(emitted.length, 3);
  });

  test('a throwing sink never escapes report(), and the sink failure is surfaced once per key', () => {
    let clock = 0;
    const reporter = createModelSyncDiagnosticReporter({
      sink: () => { throw new Error('sink exploded'); },
      now: () => clock,
    });

    const warns = captureWarn(() => {
      assert.equal(reporter.report('resolver-owner-mismatch', new Error('bad owner'), 1), true);
      clock = 5;
      reporter.report('resolver-owner-mismatch', new Error('bad owner'), 1); // counted, no sink call
      clock = MODEL_SYNC_DIAGNOSTIC_REPEAT_MS;
      reporter.report('resolver-owner-mismatch', new Error('bad owner'), 1); // emits → sink throws again
      clock = 2 * MODEL_SYNC_DIAGNOSTIC_REPEAT_MS;
      reporter.report('resolver-owner-mismatch', new Error('bad owner'), 1, { id: 'deadbeefcafe', modelId: 'm9' }); // same key, different intent suffix
      clock = 3 * MODEL_SYNC_DIAGNOSTIC_REPEAT_MS;
      reporter.report('owner-unavailable', new Error('bad owner'), 1); // different key → its own warning
    });
    assert.equal(warns.length, 2, 'a sink failure is surfaced once per diagnostic key');
    assert.match(warns[0], /Model sync diagnostic sink failed: sink exploded/);
  });

  test('with no sink the legacy console.warn line is written, with the count suffix only when > 1', () => {
    let clock = 0;
    const reporter = createModelSyncDiagnosticReporter({ now: () => clock });

    const warns = captureWarn(() => {
      reporter.report('resolver-owner-mismatch', new Error('bad owner'), 1, { id: 'abcdef1234567890', modelId: 'm1', modelSource: 'hook' });
      clock = MODEL_SYNC_DIAGNOSTIC_REPEAT_MS - 1;
      reporter.report('resolver-owner-mismatch', new Error('bad owner'), 1, { id: 'abcdef1234567890', modelId: 'm1', modelSource: 'hook' });
      clock = MODEL_SYNC_DIAGNOSTIC_REPEAT_MS;
      reporter.report('resolver-owner-mismatch', new Error('bad owner'), 1, { id: 'abcdef1234567890', modelId: 'm1', modelSource: 'hook' });
    });

    assert.deepEqual(warns, [
      '[coding-agent-models] Model sync deferred (resolver-owner-mismatch): bad owner [abcdef12 m1 hook]',
      '[coding-agent-models] Model sync deferred (resolver-owner-mismatch): bad owner [abcdef12 m1 hook] (x2 since last report)',
    ]);
  });

  test('the default repeat window is 15 minutes', () => {
    assert.equal(MODEL_SYNC_DIAGNOSTIC_REPEAT_MS, 15 * 60_000);
  });
});
