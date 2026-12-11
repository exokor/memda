'use strict';

// Pure decision logic for WAL checkpoint scheduling.
//
// Why this exists: the periodic checkpoint runs on the single serial db-owner
// worker. A full TRUNCATE on a WAL that accumulated a large unmerged backlog
// (giant transcript imports + readers pinning frames between sparse passes)
// blocks the worker thread for a long stretch, starving every other write op (a
// db-worker-degraded cascade → perceived hang).
//
// The strategy: run PASSIVE often (cheap incremental merge that never waits on
// readers), reserve TRUNCATE (the file reset) for a slower cadence, and force an
// out-of-band checkpoint when the -wal file bloats past a size threshold so a
// burst is drained continuously instead of in one giant op.

// Whether the slower TRUNCATE (file-reset) cadence is due. The frequent pass runs
// PASSIVE; TRUNCATE only fires once truncateIntervalMs has elapsed since the last
// one. A null/undefined lastTruncateMs means "never truncated yet" → due now.
// truncateIntervalMs <= 0 disables TRUNCATE entirely (always PASSIVE).
function shouldRunTruncate(lastTruncateMs, now, truncateIntervalMs) {
  if (!(truncateIntervalMs > 0)) return false;
  if (lastTruncateMs == null) return true;
  return now - lastTruncateMs >= truncateIntervalMs;
}

// Whether the WAL file is large enough to warrant an immediate (out-of-band)
// checkpoint. Driven by a cheap fs.stat of the -wal file. maxWalBytes <= 0
// disables the size trigger; a non-finite walBytes (failed stat) never triggers.
function shouldCheckpointForWalSize(walBytes, maxWalBytes) {
  if (!(maxWalBytes > 0)) return false;
  if (!Number.isFinite(walBytes)) return false;
  return walBytes > maxWalBytes;
}

// Mode for the periodic pass: TRUNCATE when the reset cadence is due, else PASSIVE.
function pickCheckpointMode({
  lastTruncateMs,
  now,
  truncateIntervalMs,
  walBytes = 0,
  restartBytes = Number(process.env.CTM_WAL_RESTART_BYTES) || 64 * 1024 * 1024,
  truncateBytes = Number(process.env.CTM_WAL_TRUNCATE_BYTES) || 128 * 1024 * 1024,
}) {
  if (Number(walBytes) >= Math.max(restartBytes, truncateBytes)) return 'TRUNCATE';
  if (Number(walBytes) >= restartBytes) return 'RESTART';
  return shouldRunTruncate(lastTruncateMs, now, truncateIntervalMs) ? 'TRUNCATE' : 'PASSIVE';
}

function checkpointCompleted(mode, result) {
  if (!result || result.skipped) return false;
  if (String(mode || '').toUpperCase() !== 'TRUNCATE') return true;
  const row = Array.isArray(result.rows) ? result.rows[0] : result.rows;
  return (Number(row?.busy ?? row?.[0] ?? 0) || 0) === 0;
}

function checkpointAdmission({
  mode,
  readPool,
  dbOwner,
  readerGapAt = 0,
  now = Date.now(),
  maxReaderGapAgeMs = 5000,
} = {}) {
  if (String(mode || 'PASSIVE').toUpperCase() !== 'TRUNCATE') {
    return { allowed: true, reason: 'passive' };
  }
  const interactive = Math.max(
    Number(readPool?.queueDepths?.interactive) || 0,
    Number(readPool?.classInFlight?.interactive) || 0,
  );
  if (interactive > 0) return { allowed: false, reason: 'interactive_read_active' };
  if ((Number(dbOwner?.pendingUrgent) || Number(dbOwner?.queueDepths?.urgent) || 0) > 0
      || dbOwner?.activePriority === 'urgent') {
    return { allowed: false, reason: 'urgent_writer_pending' };
  }
  if (!(readerGapAt > 0)) return { allowed: false, reason: 'reader_gap_missing' };
  if (now - readerGapAt > Math.max(1, Number(maxReaderGapAgeMs) || 5000)) {
    return { allowed: false, reason: 'reader_gap_stale' };
  }
  return { allowed: true, reason: 'admitted' };
}

function buildCheckpointMetricEvent({
  cause = 'unknown',
  mode = 'PASSIVE',
  result,
  totalMs = 0,
  queueMs = 0,
  interactiveBefore = 0,
  interactiveAfter = 0,
  admittedAt = Date.now(),
} = {}) {
  const row = Array.isArray(result?.rows) ? result.rows[0] : result?.rows;
  return {
    at: admittedAt,
    cause: String(cause || 'unknown'),
    mode: String(mode || 'PASSIVE').toUpperCase(),
    pagesMoved: Number(row?.checkpointed ?? row?.[2] ?? 0) || 0,
    logFrames: Number(row?.log ?? row?.[1] ?? 0) || 0,
    readersBusy: Number(row?.busy ?? row?.[0] ?? 0) || 0,
    durationMs: Math.max(0, Number(totalMs) || 0),
    serviceMs: Math.max(0, Number(result?.durationMs) || 0),
    queueDelayMs: Math.max(0, Number(queueMs) || 0),
    interactiveBefore: Math.max(0, Number(interactiveBefore) || 0),
    interactiveAfter: Math.max(0, Number(interactiveAfter) || 0),
    interactiveOverlap: (Number(interactiveBefore) || 0) > 0 || (Number(interactiveAfter) || 0) > 0,
  };
}

module.exports = {
  shouldRunTruncate,
  shouldCheckpointForWalSize,
  pickCheckpointMode,
  checkpointCompleted,
  checkpointAdmission,
  buildCheckpointMetricEvent,
};
