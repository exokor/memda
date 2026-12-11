'use strict';

/*
 * A `<database>-<migrationId>.legacy-rollback.db` copy is made BEFORE the
 * purge becomes irreversible and must survive the run that made it -- which is exactly why the
 * run's own retire pass can never expire it: there, the copy it just wrote is seconds old, so
 * the retention floor always keeps it. The expiry therefore belongs to a LATER boot, and it has
 * to run on EVERY boot outcome (already_complete, generation_rebound and full runs alike) or a
 * completed migration leaves the copies on disk permanently.
 *
 * Bounded and narrow by construction: one readdir of the recognised backup directory, a strict
 * name match, a file-type check, and an mtime older than ROLLBACK_RETENTION_MS. It never walks
 * a live data dir, never touches a `.clean.db` backup, and never deletes a younger copy.
 *
 * A sibling module of bin/conversation-storage-auto-migration-lib.js (boot-path, deliberately
 * synchronous IO, same as every conversation-storage-* module here) rather than lines inside it:
 * it owns the retention constant, so the run's retention floor and this boot-time expiry can
 * never drift apart, and that file's size ratchet is not forced to trade this off.
 */

const fs = require('node:fs');
const path = require('node:path');

// Minimum age a `.legacy-rollback.db` copy must reach before it is retired.
const ROLLBACK_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

// `<database id>-<migration id>.legacy-rollback.db`, as written by the run's rollback_backup
// phase. Anchored on both ends: nothing else in the directory can match it.
const ROLLBACK_COPY_PATTERN = /^[A-Za-z0-9_]+-[A-Za-z0-9-]+\.legacy-rollback\.db$/;

function resolveBackupDir({ controlDir, backupDir } = {}) {
  return path.resolve(String(backupDir || path.join(String(controlDir || '.'), 'conversation-storage-v2-backups')));
}

// Retires every rollback copy in the backup dir older than ROLLBACK_RETENTION_MS and returns
// their paths. Never throws: this runs on the boot path, where a disk-hygiene sweep failing must
// never be able to stop a migration (or a boot) from proceeding -- it reports instead.
function sweepExpiredRollbackCopies(options = {}) {
  const dir = resolveBackupDir(options);
  const removeFile = typeof options.removeFile === 'function' ? options.removeFile : (target) => fs.unlinkSync(target);
  const now = Number(options.now) || Date.now();
  const retired = [];
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    // REPORT: an absent backup dir is the normal case on an install that never migrated; any
    // other code (EACCES, ENOTDIR) is surfaced on stderr and the sweep is skipped this boot.
    if (error?.code !== 'ENOENT') process.stderr.write(`[conversation-storage-migration] rollback_sweep_${String(error?.code || 'failed')}\n`);
    return retired;
  }
  for (const name of names) {
    if (!ROLLBACK_COPY_PATTERN.test(name)) continue;
    const candidate = path.join(dir, name);
    let stat;
    try {
      stat = fs.statSync(candidate);
    } catch (error) {
      // HANDLE: a copy that vanished between readdir and stat is already retired.
      continue;
    }
    if (!stat.isFile() || now - stat.mtimeMs < ROLLBACK_RETENTION_MS) continue;
    try {
      removeFile(candidate);
      retired.push(candidate);
    } catch (error) {
      // REPORT: a copy that cannot be removed is named and left in place for the next boot.
      process.stderr.write(`[conversation-storage-migration] rollback_sweep_${String(error?.code || 'failed')} file=${name}\n`);
    }
  }
  if (retired.length) process.stdout.write(`[conversation-storage-migration] rollback_sweep retired=${retired.length}\n`);
  return retired;
}

module.exports = { ROLLBACK_RETENTION_MS, ROLLBACK_COPY_PATTERN, resolveBackupDir, sweepExpiredRollbackCopies };
