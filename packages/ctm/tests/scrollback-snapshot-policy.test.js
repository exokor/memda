'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { shouldSnapshotSession } = require('../lib/scrollback-snapshot-policy');

// The background scrollback-snapshot sweep re-serializes EVERY active session every 30s
// through the single headless worker. For idle sessions that's wasted work (an identical
// frame) that starves the user-facing snapshot path. Only snapshot when there's been new
// terminal output since the last successful snapshot.

test('snapshots a session that has never been snapshotted', () => {
  assert.equal(shouldSnapshotSession({ lastPtyActivityMs: 1000, lastSnapshotAtMs: 0, now: 5000, minIntervalMs: 0 }), true);
});

test('SKIPS an idle session: no output since the last snapshot', () => {
  // last output at 1000, snapshotted at 2000 → nothing new → unchanged frame → skip
  assert.equal(shouldSnapshotSession({ lastPtyActivityMs: 1000, lastSnapshotAtMs: 2000, now: 9000, minIntervalMs: 0 }), false);
});

test('snapshots when there is new output since the last snapshot', () => {
  assert.equal(shouldSnapshotSession({ lastPtyActivityMs: 3000, lastSnapshotAtMs: 2000, now: 9000, minIntervalMs: 0 }), true);
});

test('rate-limits: new output but snapshotted too recently', () => {
  // new output (3000 > 2000) but only 500ms since last snapshot, minInterval 2000 → skip
  assert.equal(shouldSnapshotSession({ lastPtyActivityMs: 3000, lastSnapshotAtMs: 2000, now: 2500, minIntervalMs: 2000 }), false);
  // once the interval elapses, allow it
  assert.equal(shouldSnapshotSession({ lastPtyActivityMs: 3000, lastSnapshotAtMs: 2000, now: 4500, minIntervalMs: 2000 }), true);
});

test('minIntervalMs<=0 disables the rate limit', () => {
  assert.equal(shouldSnapshotSession({ lastPtyActivityMs: 3000, lastSnapshotAtMs: 2000, now: 2001, minIntervalMs: 0 }), true);
});

test('tolerates missing/NaN fields', () => {
  assert.equal(shouldSnapshotSession({ now: 5000, minIntervalMs: 0 }), true); // both 0 → never snapshotted
  assert.equal(shouldSnapshotSession({ lastPtyActivityMs: NaN, lastSnapshotAtMs: 2000, now: 9000, minIntervalMs: 0 }), false);
});

// REGRESSION (dirty-skip freezes a thin/stale snapshot after restore): the "did the mirror change
// since the last snapshot?" decision must key on the UNFILTERED raw-output recency, not the
// suppression-classified lastPtyActivity. For ~10s after a restore the agent's resume redraw repaints
// the mirror via raw PTY bytes WITHOUT bumping lastPtyActivity (restoreActivitySuppressed), so a sweep
// keyed on lastPtyActivity alone snapshots the pre-redraw (often viewport-only) mirror, stamps
// lastSnapshotAt, then skips forever — freezing the thin snapshot and breaking scroll-up on restore.
test('re-snapshots when RAW output (resume redraw) landed after the last snapshot, even if lastPtyActivity is suppressed/stale', () => {
  // lastPtyActivity suppressed (0 or pre-snapshot) but raw output (3000) is AFTER the snapshot (2000).
  assert.equal(shouldSnapshotSession({
    lastPtyActivityMs: 0, lastRawOutputMs: 3000, lastSnapshotAtMs: 2000, now: 9000, minIntervalMs: 0,
  }), true);
  assert.equal(shouldSnapshotSession({
    lastPtyActivityMs: 1500, lastRawOutputMs: 3000, lastSnapshotAtMs: 2000, now: 9000, minIntervalMs: 0,
  }), true);
});

test('still SKIPS a genuinely idle session: neither classified NOR raw output since the last snapshot', () => {
  assert.equal(shouldSnapshotSession({
    lastPtyActivityMs: 1000, lastRawOutputMs: 1500, lastSnapshotAtMs: 2000, now: 9000, minIntervalMs: 0,
  }), false);
});

test('raw-output signal still honours the rate limit', () => {
  // raw output after snapshot but within minInterval → skip; after the interval → allow
  assert.equal(shouldSnapshotSession({
    lastPtyActivityMs: 0, lastRawOutputMs: 3000, lastSnapshotAtMs: 2000, now: 2500, minIntervalMs: 2000,
  }), false);
  assert.equal(shouldSnapshotSession({
    lastPtyActivityMs: 0, lastRawOutputMs: 3000, lastSnapshotAtMs: 2000, now: 4500, minIntervalMs: 2000,
  }), true);
});
