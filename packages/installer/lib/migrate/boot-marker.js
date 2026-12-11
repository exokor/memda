'use strict';

// The clean-shutdown marker a migrated target's FIRST boot reads
// (packages/ctm/lib/restart-ledger.js: `cleanShutdownMarkerPath` at :80,
// `writeCleanShutdownMarker` at :472, `readAndDeleteCleanShutdownMarker` at :503). CTM DELETES the
// marker when it reads it at boot, and writes a fresh one on every graceful exit, so an ABSENT marker
// means the previous exit was not graceful: the boot logs `prev=unclean` and ledgers a
// launchd-respawn entry.
//
// A migration requires a STOPPED source, so the exit that ended the legacy install WAS clean and the
// migrator records that fact itself: after a VERIFIED migration this module writes a fresh marker in
// the target data dir, and the new install's first boot reads `prev=migrate (exitCode=0)` instead of
// the false alarm `prev=unclean`.
//
// It does NOT copy the source's marker. file-classes.json skips `*.marker` under the data dir (the
// source's marker records the SOURCE install's exit and its restart id -- a restart the target never
// performed), and the migrator writes its own fresh record naming this migration as the reason.
//
// Two rules this module keeps:
//   * the record SHAPE is the one CTM's own writer produces. The installer ships standalone and never
//     requires CTM's lib, so the shape is mirrored here and pinned by
//     packages/installer/tests/migrate-clean-shutdown-marker.test.js, which requires CTM's module (test only)
//     and compares the two records byte for byte;
//   * an existing marker at the target is NEVER overwritten: the target's own record wins, and the
//     caller reports `kept existing`.
//
// Published beside the rest of lib/migrate/, so it requires only node: builtins.

const fs = require('node:fs');
const path = require('node:path');

const MARKER_NAME = 'clean-shutdown.marker';
// The marker's `reason`, which the next boot prints as `prev=<reason> (exitCode=<exitCode>)`.
const MARKER_REASON = 'migrate';
// The receipt's own mode (index.js writes migrated-from.json 0o600): the record is owner-only.
const MARKER_MODE = 0o600;

// What the run reports, one token per outcome (the caller puts this in `reason` and prints it).
const WRITTEN = 'written';
const KEPT = 'kept existing (the target already has a clean-shutdown marker)';
const ABSENT = 'not present (the file step ran in an earlier run)';

function cleanShutdownMarkerPath(targetDataDir) {
  if (!targetDataDir) throw new TypeError('cleanShutdownMarkerPath: targetDataDir is required');
  return path.join(String(targetDataDir), MARKER_NAME);
}

// CTM's own bounding rule for `restartId` (restart-ledger.js `boundedId`, :42): a missing or
// out-of-shape id becomes the EMPTY STRING, never null. A migration has no restart in flight, so the
// record carries that empty string -- the same bytes CTM's writer produces for the value it is
// handed, which is what the sync test compares.
function boundedId(value) {
  const id = String(value || '').trim();
  return id && id.length <= 160 && /^[A-Za-z0-9._:-]+$/.test(id) ? id : '';
}

/**
 * The record CTM parses: exactly the fields `writeCleanShutdownMarker` always writes, with the values
 * a stopped-source migration means. `inFlight` is deliberately absent -- CTM writes it only when a
 * caller supplies one, and a migration has no sessions to report.
 *
 * @param {{ at?: string, exitCode?: number, reason?: string, restartId?: string }} info
 * @returns {object}
 */
function cleanShutdownRecord(info = {}) {
  return {
    at: info.at || new Date().toISOString(),
    exitCode: info.exitCode === undefined ? 0 : info.exitCode,
    reason: String(info.reason || MARKER_REASON),
    restartId: boundedId(info.restartId),
    oldPid: null,
    request: null,
    trace: null,
    db_close: 'unknown',
  };
}

/**
 * Write a fresh clean-shutdown marker into the TARGET data dir. Never overwrites: a marker the target
 * already has is left byte for byte and reported as `kept existing`.
 *
 * @param {{ targetDataDir: string, fs?: object, at?: string, reason?: string, exitCode?: number }} options
 * @returns {{ written: boolean, path: string, reason: string }}
 */
function writeCleanShutdownMarker({ targetDataDir, fs: fsImpl = fs, at, reason = MARKER_REASON, exitCode = 0 } = {}) {
  const file = cleanShutdownMarkerPath(targetDataDir);
  if (fsImpl.existsSync(file)) return { written: false, path: file, reason: KEPT };
  try {
    fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fsImpl.writeFileSync(file, JSON.stringify(cleanShutdownRecord({ at, reason, exitCode })), { mode: MARKER_MODE });
    return { written: true, path: file, reason: WRITTEN };
  } catch (error) {
    // HANDLE: the migration itself is complete, and the marker only spares the next boot a false
    // `prev=unclean` line; a target that refuses the write keeps that pre-existing behaviour instead of
    // failing an otherwise finished run. The reason names the failure, so the run still says so.
    return { written: false, path: file, reason: `write failed: ${(error && error.message) || error}` };
  }
}

/**
 * Read-only: what the target holds, for a run that resumed past the file step (it must not write).
 * The record itself is not returned -- the result is the --json payload.
 *
 * @param {{ targetDataDir: string, fs?: object }} options
 * @returns {{ written: boolean, path: string, reason: string }}
 */
function readCleanShutdownMarker({ targetDataDir, fs: fsImpl = fs } = {}) {
  const file = cleanShutdownMarkerPath(targetDataDir);
  return { written: false, path: file, reason: fsImpl.existsSync(file) ? KEPT : ABSENT };
}

module.exports = {
  MARKER_NAME,
  MARKER_REASON,
  cleanShutdownMarkerPath,
  cleanShutdownRecord,
  writeCleanShutdownMarker,
  readCleanShutdownMarker,
};
