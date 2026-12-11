'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  shouldRunTruncate,
  shouldCheckpointForWalSize,
  pickCheckpointMode,
  checkpointCompleted,
  checkpointAdmission,
  buildCheckpointMetricEvent,
} = require('../lib/wal-checkpoint-policy');

// shouldRunTruncate: the frequent periodic pass runs PASSIVE (cheap incremental
// merge); TRUNCATE (the file reset) only fires on a slower cadence so no single
// op accumulates a huge merge backlog.
test('shouldRunTruncate fires when the truncate interval has elapsed', () => {
  // 120s since the last truncate, interval 120s → due
  assert.equal(shouldRunTruncate(0, 120000, 120000), true);
  assert.equal(shouldRunTruncate(0, 119999, 120000), false);
});

test('shouldRunTruncate truncates on the first pass (no prior truncate)', () => {
  assert.equal(shouldRunTruncate(null, 1000, 120000), true);
  assert.equal(shouldRunTruncate(undefined, 1000, 120000), true);
});

test('shouldRunTruncate with interval <= 0 never truncates (always PASSIVE)', () => {
  assert.equal(shouldRunTruncate(null, 999999, 0), false);
  assert.equal(shouldRunTruncate(0, 999999, -1), false);
});

// shouldCheckpointForWalSize: a cheap -wal file stat drives an out-of-band
// checkpoint when a giant-import burst bloats the WAL, instead of waiting for
// the timer.
test('shouldCheckpointForWalSize triggers strictly above the byte threshold', () => {
  assert.equal(shouldCheckpointForWalSize(64 * 1024 * 1024 + 1, 64 * 1024 * 1024), true);
  assert.equal(shouldCheckpointForWalSize(64 * 1024 * 1024, 64 * 1024 * 1024), false);
  assert.equal(shouldCheckpointForWalSize(0, 64 * 1024 * 1024), false);
});

test('shouldCheckpointForWalSize disabled when threshold <= 0', () => {
  assert.equal(shouldCheckpointForWalSize(999 * 1024 * 1024, 0), false);
  assert.equal(shouldCheckpointForWalSize(999 * 1024 * 1024, -1), false);
});

test('shouldCheckpointForWalSize tolerates non-finite walBytes (failed stat)', () => {
  assert.equal(shouldCheckpointForWalSize(NaN, 64 * 1024 * 1024), false);
  assert.equal(shouldCheckpointForWalSize(undefined, 64 * 1024 * 1024), false);
});

// pickCheckpointMode: the periodic pass's mode selection, given timing.
test('periodic checkpoint policy selects TRUNCATE only when its cadence is due', () => {
  assert.equal(pickCheckpointMode({ lastTruncateMs: null, now: 1000, truncateIntervalMs: 120000 }), 'TRUNCATE');
  assert.equal(pickCheckpointMode({ lastTruncateMs: 0, now: 120000, truncateIntervalMs: 120000 }), 'TRUNCATE');
  assert.equal(pickCheckpointMode({ lastTruncateMs: 0, now: 30000, truncateIntervalMs: 120000 }), 'PASSIVE');
  assert.equal(pickCheckpointMode({ lastTruncateMs: null, now: 30000, truncateIntervalMs: 0 }), 'PASSIVE');
});

test('busy TRUNCATE is not complete and remains eligible for retry', () => {
  assert.equal(checkpointCompleted('TRUNCATE', { rows: [{ busy: 1, log: 10, checkpointed: 4 }] }), false);
  assert.equal(checkpointCompleted('TRUNCATE', { rows: [{ busy: 0, log: 0, checkpointed: 0 }] }), true);
  assert.equal(checkpointCompleted('TRUNCATE', { skipped: 'writer_busy' }), false);
  assert.equal(checkpointCompleted('PASSIVE', { rows: [{ busy: 1 }] }), true);
});

test('R3-D1 checkpoint mode escalates with WAL size before the idle cadence', () => {
  assert.equal(pickCheckpointMode({
    lastTruncateMs: 1000,
    now: 2000,
    truncateIntervalMs: 120000,
    walBytes: 64 * 1024 * 1024,
  }), 'RESTART');
  assert.equal(pickCheckpointMode({
    lastTruncateMs: 1000,
    now: 2000,
    truncateIntervalMs: 120000,
    walBytes: 128 * 1024 * 1024,
  }), 'TRUNCATE');
});

test('TRUNCATE admission requires an idle interactive lane, no urgent writer, and a fresh reader gap', () => {
  const base = {
    mode: 'TRUNCATE',
    now: 10_000,
    readerGapAt: 9_900,
    maxReaderGapAgeMs: 2_000,
    readPool: { queueDepths: { interactive: 0 }, classInFlight: { interactive: 0 } },
    dbOwner: { pendingUrgent: 0, activePriority: 'low' },
  };
  assert.deepEqual(checkpointAdmission(base), { allowed: true, reason: 'admitted' });
  assert.deepEqual(checkpointAdmission({
    ...base,
    readPool: { queueDepths: { interactive: 1 }, classInFlight: { interactive: 1 } },
  }), { allowed: false, reason: 'interactive_read_active' });
  assert.deepEqual(checkpointAdmission({
    ...base,
    dbOwner: { pendingUrgent: 1, activePriority: 'low' },
  }), { allowed: false, reason: 'urgent_writer_pending' });
  assert.deepEqual(checkpointAdmission({ ...base, readerGapAt: 0 }), {
    allowed: false, reason: 'reader_gap_missing',
  });
  assert.deepEqual(checkpointAdmission({ ...base, readerGapAt: 1_000 }), {
    allowed: false, reason: 'reader_gap_stale',
  });
});

test('PASSIVE admission remains non-blocking and checkpoint events preserve overlap evidence', () => {
  assert.deepEqual(checkpointAdmission({ mode: 'PASSIVE' }), { allowed: true, reason: 'passive' });
  assert.deepEqual(buildCheckpointMetricEvent({
    cause: 'wal-size',
    mode: 'TRUNCATE',
    result: { rows: [{ busy: 2, log: 90, checkpointed: 60 }], durationMs: 40 },
    totalMs: 75,
    queueMs: 30,
    interactiveBefore: 0,
    interactiveAfter: 1,
    admittedAt: 123,
  }), {
    at: 123,
    cause: 'wal-size',
    mode: 'TRUNCATE',
    pagesMoved: 60,
    logFrames: 90,
    readersBusy: 2,
    durationMs: 75,
    serviceMs: 40,
    queueDelayMs: 30,
    interactiveBefore: 0,
    interactiveAfter: 1,
    interactiveOverlap: true,
  });
});
