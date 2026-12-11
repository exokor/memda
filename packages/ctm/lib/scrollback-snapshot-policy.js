'use strict';

// Policy for the background scrollback-snapshot sweep.
//
// Why this exists: the sweep re-serializes EVERY active session every 30s through the
// single headless worker. For an idle session that's pure waste — it serializes an
// identical frame — and with many giant sessions the sweep can run long enough to contend
// with the user-facing (interactive) snapshot path → headless-worker timeouts → frozen UI.
// Only snapshot a session when its terminal actually produced new output since the last
// successful snapshot, optionally rate-limited.

// Whether a background snapshot is worth doing for a session this tick.
//   lastPtyActivityMs — classified terminal-output time (session.lastPtyActivity)
//   lastRawOutputMs   — UNFILTERED raw-output time (session._lastRawPtyOutputAt); see below
//   lastSnapshotAtMs  — time of the last SUCCESSFUL background snapshot (0 = never)
//   now               — current time
//   minIntervalMs     — minimum spacing between snapshots of the same session (0 = off)
//
// "Did the mirror change since the last snapshot?" MUST key on the unfiltered raw-output recency, not
// the suppression-classified lastPtyActivity. For ~10s after a restore the agent's resume redraw
// repaints the headless mirror via raw PTY bytes WITHOUT bumping lastPtyActivity
// (restoreActivitySuppressed). A dirty-skip keyed on lastPtyActivity alone then snapshots the
// pre-redraw (often thin/viewport-only) mirror, stamps lastSnapshotAt, and skips the session forever —
// freezing that thin snapshot and breaking scroll-up after restart (frames are viewport-only under
// Option B, so the on-disk snapshot is the sole scroll-up source). _lastRawPtyOutputAt is stamped on
// every raw byte (incl. post-redraw repaints), so taking the max restores correct change detection
// while still skipping a genuinely idle session (no raw OR classified output since the last snapshot).
function shouldSnapshotSession({ lastPtyActivityMs, lastRawOutputMs, lastSnapshotAtMs, now, minIntervalMs }) {
  const lastSnap = Number(lastSnapshotAtMs) || 0;
  const lastAct = Math.max(Number(lastPtyActivityMs) || 0, Number(lastRawOutputMs) || 0);
  if (lastSnap <= 0) return true;                 // never snapshotted → capture it once
  if (lastAct <= lastSnap) return false;          // no output since last snapshot → frame unchanged
  if (minIntervalMs > 0 && (now - lastSnap) < minIntervalMs) return false; // snapshotted too recently
  return true;
}

module.exports = { shouldSnapshotSession };
