'use strict';

// The on-disk markers the approval
// hook client and CTM share, so a planned restart can be announced to in-flight hook calls.
//
//   * the DOWN marker ("CTM was down since <t>") is written by bin/approval-hook-client.js when a call
//     cannot reach CTM and read by it to cap a long outage at a short probe;
//   * the PLANNED marker ("CTM is restarting, back by <expectReadyBy>") is written by the CTM restart
//     door (server/parts/52-restart-guard.js) just before teardown, and cleared by the next boot's
//     `ready` stage (lib/restart-ledger.js#logCtmBootLine), and read by the client so a hook call
//     landing in the 3-10 s restart window keeps the FULL window instead of giving up after 2 s.
//
// ONE home for the directory and the file names: the client and the server must never spell a marker
// path differently, or a marker the server wrote would sit unfound beside the path the client reads.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { strFlag } = require('./env-flags');

/** Where the per-port markers live. `CTM_APPROVAL_HOOK_MARKER_DIR` overrides the directory (tests point
 *  it at a private temp dir; the hook itself never needs to). */
function markerDir() {
  return strFlag('CTM_APPROVAL_HOOK_MARKER_DIR', '') || path.join(os.tmpdir(), 'ctm-approval-hook');
}

/** The "CTM was down since" marker for one CTM port — one file per port, so two CTMs (primary + dev)
 *  never share it. */
function markerPathFor(port) {
  return path.join(markerDir(), `down-${Number(port) || 0}.json`);
}

/** The "CTM is restarting, back by <expectReadyBy>" marker for one CTM port. */
function plannedMarkerPathFor(port) {
  return path.join(markerDir(), `ctm-restart-planned-${port}.json`);
}

/** How long a planned marker is valid for, measured from its own `at`: the restart door promises the
 *  successor answers within this, and a marker older than it is ignored (a crashed restart must not pin
 *  every hook call to the full window). One home so the writer and every reader agree. */
const PLANNED_MARKER_TTL_MS = 60000;

/**
 * Write the planned-restart marker for `port` ATOMICALLY (a sibling temp file, then a rename), so a
 * concurrent `restartPlanned()` read never sees a half-written file. Best-effort: returns `true` on
 * success and `false` on any failure, logging one `[restart] planned marker write failed: <code>` line —
 * a marker we cannot write must never fail the restart, only cost the next hook call its short probe.
 * PURE apart from the three fs calls. `expectReadyByMs` is injectable so a caller (and its test) can
 * pin the successor deadline.
 */
function writePlannedMarker({ port, restartId = '', at = Date.now(), expectReadyByMs = PLANNED_MARKER_TTL_MS } = {}) {
  const file = plannedMarkerPathFor(port);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // The platform seam's atomic write (temp file, then a replace that also works on Windows). Required
    // here, not at the top: bin/approval-hook-client.js loads this module on every tool call and only
    // reads markers, so it never pays for the writer.
    const { writeFileAtomicSync } = require('@memda/shared/platform/fs-replace');
    writeFileAtomicSync(file, JSON.stringify({
      port,
      restartId,
      at: new Date(at).toISOString(),
      expectReadyBy: new Date(at + expectReadyByMs).toISOString(),
    }), { fsync: false });
    return true;
  } catch (error) {
    console.error(`[restart] planned marker write failed: ${(error && error.code) || error}`);
    return false;
  }
}

/** Clear the planned-restart marker for `port`. Best-effort: an absent marker is the common case (a
 *  boot that did not follow a planned restart) and is not an error. */
function clearPlannedMarker(port) {
  try {
    fs.unlinkSync(plannedMarkerPathFor(port));
  } catch {
    /* expected: ENOENT -- nothing to clear is the normal case, never an error */
  }
}

module.exports = {
  markerDir,
  markerPathFor,
  plannedMarkerPathFor,
  writePlannedMarker,
  clearPlannedMarker,
  PLANNED_MARKER_TTL_MS,
};
