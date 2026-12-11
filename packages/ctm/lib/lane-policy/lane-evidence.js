'use strict';

// The ONE read a lane end makes of the
// evidence its work left behind — its own MARKER (already snapshotted before the clear) and the
// nature signals its COMMITTED diff carries.
//
// WHY A SEPARATE MODULE. `lib/program/program-ops.js` is at its 1500-line cap, so the read-and-measure
// sequence lives here and the caller inlines one call. This also keeps the three pieces in one place:
// read the marker, read the committed diff against the lane's base, count the diff's nature signals.
//
// NEVER THROWS, and never delays a lane end beyond the diff reader's own 5 s cap (lib/lane-policy/
// lane-diff.js). A folder or adopted lane has no worktree at all, so it records `read: 'no_worktree'`
// with all-zero counts — never a missing row and never a thrown lane end.

const { snapshotLaneMarker } = require('../program/lane-marker');
const { readLaneDiff } = require('./lane-diff');
const { detectNatureSignals, NATURE_SIGNALS_VERSION } = require('./diff-detectors');

/** The recorded shape for a diff that could NOT be read: the reason plus all-zero counts. */
function zeroSignals(read) {
  return {
    v: NATURE_SIGNALS_VERSION, matcher: 0, comparator: 0, timer_retry: 0, error_code: 0, files: 0, read,
  };
}

/**
 * Snapshot everything a lane end needs from its workspace: its marker and its diff's nature signals.
 *
 * @param {string} worktreePath the lane's worktree, or '' for a folder / adopted lane
 * @param {{runGit?:Function}} [deps] the caller's dep bundle; `deps.runGit` is the injectable async git
 *   runner the diff reader honours (a test's fake), absent on the real path
 * @returns {Promise<{marker:object|null, natureSignals:{v:number, matcher:number, comparator:number,
 *   timer_retry:number, error_code:number, files:number, read:string}}>}
 */
async function snapshotLaneEvidence(worktreePath, deps = {}) {
  const dir = typeof worktreePath === 'string' ? worktreePath.trim() : '';
  if (!dir) return { marker: null, natureSignals: zeroSignals('no_worktree') };
  const marker = await snapshotLaneMarker(dir);
  // The lane's base: the marker's own `base` field when it carries one, else the diff reader's default.
  const baseRef = marker && typeof marker.base === 'string' ? marker.base : '';
  const diff = await readLaneDiff(dir, { baseRef, runGit: deps && deps.runGit });
  const natureSignals = diff.read === 'ok'
    ? { ...detectNatureSignals(diff.text), read: 'ok' }
    : zeroSignals(diff.read);
  return { marker, natureSignals };
}

module.exports = { snapshotLaneEvidence, zeroSignals };
