'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const lifecycle = require('../lib/giant-session-lifecycle');

test('archives a transcript only when it is over threshold and idle', () => {
  const now = 1_000_000;
  assert.equal(lifecycle.shouldArchiveGiantTranscript({
    stat: { size: 3_000, mtimeMs: now - 60_000 },
    now,
    archiveBytes: 2_000,
    idleMs: 30_000,
    cursorAtEof: true,
    rowCoverageComplete: true,
  }), true);
  assert.equal(lifecycle.shouldArchiveGiantTranscript({
    stat: { size: 1_500, mtimeMs: now - 60_000 },
    now,
    archiveBytes: 2_000,
    idleMs: 30_000,
    cursorAtEof: true,
    rowCoverageComplete: true,
  }), false);
  assert.equal(lifecycle.shouldArchiveGiantTranscript({
    stat: { size: 3_000, mtimeMs: now - 5_000 },
    now,
    archiveBytes: 2_000,
    idleMs: 30_000,
    cursorAtEof: true,
    rowCoverageComplete: true,
  }), false);
  assert.equal(lifecycle.shouldArchiveGiantTranscript({
    stat: { size: 3_000, mtimeMs: now - 60_000 },
    now,
    archiveBytes: 2_000,
    idleMs: 30_000,
    cursorAtEof: false,
    rowCoverageComplete: true,
  }), false, 'an incomplete byte cursor cannot be archived');
  assert.equal(lifecycle.shouldArchiveGiantTranscript({
    stat: { size: 3_000, mtimeMs: now - 60_000 },
    now,
    archiveBytes: 2_000,
    idleMs: 30_000,
    cursorAtEof: true,
    rowCoverageComplete: false,
  }), false, 'unprojected transcript events cannot be archived');
});

test('shouldDeferBackgroundIngest defers only a cold, inactive, over-threshold backlog', () => {
  const threshold = 32 * 1024 * 1024;
  // Over threshold + inactive -> defer.
  assert.equal(lifecycle.shouldDeferBackgroundIngest({
    remainingBytes: threshold + 1,
    active: false,
    thresholdBytes: threshold,
  }), true);
  // Exactly at threshold also defers (>=).
  assert.equal(lifecycle.shouldDeferBackgroundIngest({
    remainingBytes: threshold,
    active: false,
    thresholdBytes: threshold,
  }), true);
  // Under threshold -> never defer, active or not.
  assert.equal(lifecycle.shouldDeferBackgroundIngest({
    remainingBytes: threshold - 1,
    active: false,
    thresholdBytes: threshold,
  }), false);
  // Active/open session -> never defer, no matter how large the backlog.
  assert.equal(lifecycle.shouldDeferBackgroundIngest({
    remainingBytes: threshold * 100,
    active: true,
    thresholdBytes: threshold,
  }), false);
  // active defaults to false when omitted.
  assert.equal(lifecycle.shouldDeferBackgroundIngest({
    remainingBytes: threshold + 1,
    thresholdBytes: threshold,
  }), true);
  // threshold disabled (0) -> never defer.
  assert.equal(lifecycle.shouldDeferBackgroundIngest({
    remainingBytes: threshold + 1,
    active: false,
    thresholdBytes: 0,
  }), false);
  // No backlog -> never defer.
  assert.equal(lifecycle.shouldDeferBackgroundIngest({
    remainingBytes: 0,
    active: false,
    thresholdBytes: threshold,
  }), false);
});

test('shouldHardDeferBackgroundIngest defers over-ceiling backlogs regardless of active/idle state', () => {
  const ceiling = 64 * 1024 * 1024;
  // Over ceiling -> defer, active or not (the whole point: an actively-growing giant with
  // mtime=now must still defer from the background sweep).
  assert.equal(lifecycle.shouldHardDeferBackgroundIngest({
    remainingBytes: ceiling + 1,
    thresholdBytes: ceiling,
  }), true);
  // Exactly at the ceiling also defers (>=).
  assert.equal(lifecycle.shouldHardDeferBackgroundIngest({
    remainingBytes: ceiling,
    thresholdBytes: ceiling,
  }), true);
  // Under the ceiling -> the hard rule does not fire (the softer idle-mtime rule may still).
  assert.equal(lifecycle.shouldHardDeferBackgroundIngest({
    remainingBytes: ceiling - 1,
    thresholdBytes: ceiling,
  }), false);
  // No backlog -> never defer.
  assert.equal(lifecycle.shouldHardDeferBackgroundIngest({
    remainingBytes: 0,
    thresholdBytes: ceiling,
  }), false);
  // Ceiling disabled (0) -> never defer.
  assert.equal(lifecycle.shouldHardDeferBackgroundIngest({
    remainingBytes: ceiling + 1,
    thresholdBytes: 0,
  }), false);
  // There is no `active` parameter at all — passing one must not affect the outcome.
  assert.equal(lifecycle.shouldHardDeferBackgroundIngest({
    remainingBytes: ceiling + 1,
    active: false,
    thresholdBytes: ceiling,
  }), true);
});

test('archived tombstone skips unchanged source and revives on growth', () => {
  const row = { status: 'import_skipped', size: 3_000, mtime_ms: 10_000 };
  assert.deepEqual(lifecycle.archivedTranscriptDecision({
    row,
    stat: { size: 3_000, mtimeMs: 10_000 },
    archiveBytes: 2_000,
    idleMs: 30_000,
  }), { action: 'skip', status: 'import_skipped' });
  assert.deepEqual(lifecycle.archivedTranscriptDecision({
    row,
    stat: { size: 3_200, mtimeMs: 11_000 },
    archiveBytes: 2_000,
    idleMs: 30_000,
  }), { action: 'revive', status: 'ok' });
});
