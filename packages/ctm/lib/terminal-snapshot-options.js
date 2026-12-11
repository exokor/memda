'use strict';

const DEFAULT_SNAPSHOT_SCROLLBACK_ROWS = 10000;
const MAX_SNAPSHOT_SCROLLBACK_ROWS = 10000;
const SNAPSHOT_SCROLLBACK_ROW_OPTIONS = Object.freeze([0, 100, 300, 1000, 2000, 10000]);

function normalizeSnapshotScrollbackRows(value, fallback = DEFAULT_SNAPSHOT_SCROLLBACK_ROWS) {
  if (value == null || value === '') return normalizeSnapshotScrollbackRows(fallback, DEFAULT_SNAPSHOT_SCROLLBACK_ROWS);
  const n = Number(value);
  if (!Number.isFinite(n)) return normalizeSnapshotScrollbackRows(fallback, DEFAULT_SNAPSHOT_SCROLLBACK_ROWS);
  return Math.max(0, Math.min(MAX_SNAPSHOT_SCROLLBACK_ROWS, Math.floor(n)));
}

// The live xterm.js mirror's in-memory scrollback size. Plumbed
// here as its own constant (distinct from MAX_SNAPSHOT_SCROLLBACK_ROWS above, which
// caps *requested* snapshot/history-window sizes).
//
// Right-sized to 2000: the scrollback-archive read path and the
// history viewport have both shipped, so rows trimmed past the mirror are
// relocated losslessly to the on-disk archive (lib/scrollback-archive-capture.js)
// rather than destroyed -- they remain reachable via GET /api/session/:id/scrollback,
// the history viewport, and the activation-time archive top-up that re-seeds restore
// depth beyond the mirror.
//
// `Number(env) || 2000` makes an explicit `CTM_MIRROR_FOREGROUND_ROWS=0` a silent
// no-op -- `Number('0') || 2000` evaluates to 2000, not 0. This is deliberate, not a
// bug: shrinking the foreground mirror to 0 rows is the refuted "mirror rows -> 0"
// anti-goal. Leave this as-is;
// changing it to honor 0 would re-open that anti-goal.
const MIRROR_FOREGROUND_ROWS = Math.max(0, Math.min(2000,
  Number(process.env.CTM_MIRROR_FOREGROUND_ROWS) || 2000));
const MIRROR_RIGHTSIZE_ENABLED = process.env.CTM_MIRROR_RIGHTSIZE !== '0';

// The scrollback depth a BACKGROUND/HIDDEN session's mirror is shrunk to under
// memory pressure (and on the visibility transition itself). A visible session is never
// shrunk to this -- see lib/headless-term-service.js's _shrinkMirror callers.
//
// Why this is safe now and was not before: every row leaving a mirror is captured to the
// on-disk archive (lib/scrollback-archive-capture.js) and is readable back through
// GET /api/session/:id/scrollback + the history viewport. Shrinking a background mirror
// therefore RELOCATES history to disk rather than destroying it. It is still only
// safe because _shrinkMirror explicitly archives the doomed rows BEFORE dropping them:
// xterm's CircularList.trimStart() advances _startIndex and only THEN fires onTrim, so
// inside that callback the dropped rows are already unreachable (verified empirically --
// getLine(0) inside the shrink's onTrim returns the first RETAINED row). The passive
// capture hook alone cannot see them.
const MIRROR_BACKGROUND_ROWS = Math.max(0, Math.min(MIRROR_FOREGROUND_ROWS,
  Number(process.env.CTM_MIRROR_BACKGROUND_ROWS) || 300));

// How many rows one UNINTERRUPTED shrink step relocates before the host yields its
// event loop. Relocating a row costs ~44us (serializeRow + archive.append), measured, so
// the default bounds a single block to ~11ms -- about one frame. Draining a full
// 10,000-row mirror in one go took ~425ms, and a six-session sweep 2,549ms, on the process
// that multiplexes every session's PTY. See lib/headless-term-service.js's
// _shrinkMirrorStep.
// That 10,000-row figure predates the
// MIRROR_FOREGROUND_ROWS=2000 flip above -- a full drain today is ~2000 rows (~88ms
// worst case). Stepping still applies; it just never again drains a mirror that large.
const MIRROR_TRIM_STEP_ROWS = Math.max(1,
  Number(process.env.CTM_MIRROR_TRIM_STEP_ROWS) || 250);
// Bound how many rows ONE sweep may relocate to disk.
//
// Relocating a row costs ~44us of CPU and, more importantly, transient archive write-path
// memory: measured, a full 6-session sweep relocated 58,026 rows, freed 79.7 MB of mirror
// bytes, and grew process RSS by ~145 MB that the allocator did not hand back. Attributed by
// re-running with CTM_SCROLLBACK_ARCHIVE=0, where RSS stayed flat (-0.9 MB) while `external`
// still dropped 79.7 MB — so the spike is the serialize+shard buffers, not the trim itself.
//
// That is the wrong direction at the worst moment: the sweep fires BECAUSE memory is tight.
// Capping rows-per-sweep keeps each pass's transient cost bounded; the remainder is picked up
// by the next sweep, since a session over target stays over target and is simply re-visited.
const MIRROR_TRIM_MAX_ROWS_PER_SWEEP = Math.max(MIRROR_TRIM_STEP_ROWS,
  Number(process.env.CTM_MIRROR_TRIM_MAX_ROWS_PER_SWEEP) || 8000);

module.exports = {
  DEFAULT_SNAPSHOT_SCROLLBACK_ROWS,
  MAX_SNAPSHOT_SCROLLBACK_ROWS,
  SNAPSHOT_SCROLLBACK_ROW_OPTIONS,
  normalizeSnapshotScrollbackRows,
  MIRROR_FOREGROUND_ROWS,
  MIRROR_BACKGROUND_ROWS,
  MIRROR_TRIM_STEP_ROWS,
  MIRROR_TRIM_MAX_ROWS_PER_SWEEP,
  MIRROR_RIGHTSIZE_ENABLED,
};
