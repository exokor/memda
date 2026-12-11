'use strict';

// The agent's canonical config (`agent.js` CONFIG_PATH: `<memda>/memda-config.json`) is not a
// SQLite file, so the brain backup never covered it — a lost or corrupted config had no backup at
// all. This module pairs one config snapshot with each `memda-brain-<ts>-<label>.db` backup: the
// copy lands beside it as `<backupName>.config.json` and is removed with the same file set by
// both the retention prune and an explicit backup delete. `listBackups` keeps its `.db` filter, so
// the snapshot is never inventory the UI shows or a restore entry point could pick.
//
// The config path is a SYMLINK in a packaged install (`<installRoot>/.state/config/
// memda-config.json`, create-memda's shared release-slot state) and a regular gitignored file in
// a source checkout. The copy follows the link, so what is stored is the target's bytes, never a
// second alias to state a later reinstall can replace.
//
// Nothing here ever throws into the caller: a backup that fails because the config is unreadable
// is worse than a backup with no config snapshot, so every failure is a `console.warn` carrying
// the error code alone (no path, no content) plus a `{ snapshotted: false }` result.

const fs = require('node:fs');
const path = require('node:path');

// The config temp shares the dot-temp spelling the stale sweep reclaims
// (`STALE_BACKUP_TEMP_RE`: `.memda-config-<backupName>.config.json.<pid>.tmp`), so a concurrent
// same-process sweep could unlink it between writeFileSync and renameSync. Claiming it in the
// shared in-flight registry — the same one brain.js's snapshots use — makes the sweep skip it.
const { markInFlight, clearInFlight } = require('./brain-backup-temps');

const DEFAULT_CONFIG_PATH = path.join(__dirname, '..', 'memda-config.json');
let configPath = DEFAULT_CONFIG_PATH;

/** Test seam: point the snapshot at another config file (null/undefined restores the default). */
function _setConfigPathForTests(p) {
  configPath = p || DEFAULT_CONFIG_PATH;
}

/** The snapshot's name beside a DB backup: `memda-brain-<ts>-<label>.db` -> `...db.config.json`. */
function configSnapshotName(backupName) {
  return `${backupName}.config.json`;
}

/** One warn line, code only — never the path or the bytes (the snapshot may hold owner settings). */
function _warn(action, err) {
  console.warn(`[backup] agent config snapshot ${action}: ${(err && err.code) || 'UNKNOWN'}`);
}

/**
 * Copy the agent config beside the DB backup `backupName` in `backupDir`, following a symlinked
 * config to its target's content. Written through a dot-temp plus rename (invisible to
 * listBackups/cleanOldBackups, which filter on the non-dot `memda-brain-` prefix) with mode
 * 0o600. Returns `{ snapshotted: true, name }`, `{ snapshotted: false, reason: 'absent' }` when
 * there is no config file to copy, or `{ snapshotted: false, reason: 'error' }` after one warn.
 */
function snapshotAgentConfig(backupDir, backupName) {
  const name = configSnapshotName(backupName);
  const tmpPath = path.join(backupDir, `.memda-config-${name}.${process.pid}.tmp`);
  let wroteTemp = false;
  // Claim the temp for the whole write→rename window: the widened sweep regex reclaims
  // `.memda-config-*.tmp` by pid, and without this a concurrent same-process sweep could unlink it
  // between writeFileSync and renameSync, losing the snapshot. Released in the finally below.
  markInFlight(tmpPath);
  try {
    if (!fs.existsSync(configPath)) return { snapshotted: false, reason: 'absent' };
    // readFileSync follows the symlink on its own; the write goes to the temp file, so a failed
    // rename can never leave a half-written snapshot under the name a reader looks for.
    fs.writeFileSync(tmpPath, fs.readFileSync(configPath), { mode: 0o600 });
    wroteTemp = true;
    fs.renameSync(tmpPath, path.join(backupDir, name));
    return { snapshotted: true, name };
  } catch (err) {
    if (wroteTemp) {
      try { fs.unlinkSync(tmpPath); } catch { /* expected: the temp may be gone already (a rename that failed after moving it, or another sweep) — the warn below is the record */ }
    }
    _warn('failed', err);
    return { snapshotted: false, reason: 'error' };
  } finally {
    clearInFlight(tmpPath);
  }
}

/**
 * Unlink the snapshot paired with `backupName`. A missing snapshot (a pre-feature backup, or an
 * absent config when the backup was written) is fine; any other error is warned, never thrown.
 * Returns true when a snapshot was removed.
 */
function removeConfigSnapshot(backupDir, backupName) {
  try {
    fs.unlinkSync(path.join(backupDir, configSnapshotName(backupName)));
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false; // HANDLE: nothing paired to remove — the desired end state
    _warn('removal failed', err);
    return false;
  }
}

module.exports = {
  configSnapshotName,
  snapshotAgentConfig,
  removeConfigSnapshot,
  _setConfigPathForTests,
};
