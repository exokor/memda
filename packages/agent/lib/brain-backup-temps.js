'use strict';

// Stale dot-temp reclaim for brain backups, extracted from brain.js.
// Node builtins only: this module must NOT require brain.js or anything that requires brain.js —
// both brain.js (its own snapshots) and lib/config-backup.js (the paired config snapshot) depend on
// it, and a cycle back into brain.js would deadlock the require graph.

const fs = require('node:fs');
const path = require('node:path');

// A backup runs for minutes, but shutdown forces the DB closed after 1 s and terminates the
// process after 1.5 s (agent.js:2069-2070 via workers/brain-owner-worker.js:637-638), so a
// backup killed mid-flight runs NO cleanup at all. The dot-name is invisible to listBackups()
// and cleanOldBackups() (both filter on the non-dot `memda-brain-` prefix), so those strands
// accumulated unseen. The owner pid in the name is the whole
// ownership record: a dead pid's set is garbage no reader can use, and this process's own
// leftovers are stale unless they are the caller's live tmpPath. Non-dot names are never touched.
//
// These dot-temp spellings exist and all leak the same way:
//   `.memda-brain-<ts>-<label>.db.<pid>.tmp`        — createConsistentSnapshot (current)
//   `.{memda-brain,brain-pre-provider-v1,provider-keys-pre-seal}-….db.<pid>.tmp` — older writers and
//                                                     the plaintext pre-seal provider backups
//   `.memda-config-<backupName>.config.json.<pid>.tmp` — lib/config-backup.js:49 snapshotAgentConfig
// and each may carry `-journal`, `-wal` or `-shm` sidecars. `base` below is the name minus the
// sidecar, which is exactly the temp base for every spelling (the config temp's base is the whole
// `.memda-config-…tmp` name — config-backup.js passes no `keepPath`, so only the pid matters).
const STALE_BACKUP_TEMP_RE = /^\.(?:(?:memda-brain|brain-pre-provider-v1|provider-keys-pre-seal)-.+\.db|memda-config-.+)\.(\d+)\.tmp(-journal|-wal|-shm)?$/;

// Temps this process is writing RIGHT NOW. createBackup registers its tmpPath here for the whole
// write (added before the sweep, removed in a finally), so an overlapping createBackup in the same
// process — ensureDailyBackup plus a prompt-purge or a manual backup — cannot sweep the other
// call's live file: unlinking it would let better-sqlite3 keep copying into a dead inode and the
// in-flight backup would then fail at its rename.
const _inFlightBackupTemps = new Set();

/** Claim `p` as in flight: a same-process sweep must skip it until the matching clearInFlight. */
function markInFlight(p) {
  _inFlightBackupTemps.add(path.resolve(p));
}

/** Release a claim taken by markInFlight (idempotent; an unclaimed path is a no-op). */
function clearInFlight(p) {
  _inFlightBackupTemps.delete(path.resolve(p));
}

function _isProcessAliveByPid(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the pid exists but is owned by another user — alive, not reclaimable.
    return err && err.code === 'EPERM';
  }
}

/** Reclaim dot-temps stranded in `backupDir` by an earlier backup run.
 * `keepPath` (this call's own tmpPath) is exempted; everything else whose name carries a dead
 * pid, or this process's pid, is unlinked. Returns the number of files removed. */
function sweepStaleBackupTemps(backupDir, { keepPath = null, isProcessAlive } = {}) {
  if (!backupDir || !fs.existsSync(backupDir)) return 0;
  const alive = typeof isProcessAlive === 'function' ? isProcessAlive : _isProcessAliveByPid;
  const keepBase = keepPath ? path.basename(keepPath) : null;
  let removed = 0;
  for (const name of fs.readdirSync(backupDir)) {
    const match = STALE_BACKUP_TEMP_RE.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    const base = name.slice(0, name.length - (match[2] || '').length);
    if (pid === process.pid) {
      // This process's own temps: never unlink `keepPath`, and never unlink a temp another
      // createBackup call in this process is still writing (see _inFlightBackupTemps).
      if (keepBase !== null && base === keepBase) continue;
      if (_inFlightBackupTemps.has(path.resolve(backupDir, base))) continue;
    } else if (alive(pid)) {
      continue; // a live peer may still be writing it
    }
    try {
      fs.unlinkSync(path.join(backupDir, name));
      removed += 1;
    } catch (err) {
      if (err && err.code === 'ENOENT') continue; // HANDLE: a peer swept the same temp first
      throw err; // RETHROW: a real unlink failure must not be swallowed
    }
  }
  return removed;
}

module.exports = {
  STALE_BACKUP_TEMP_RE,
  markInFlight,
  clearInFlight,
  sweepStaleBackupTemps,
};
