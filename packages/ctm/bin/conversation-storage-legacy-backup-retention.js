'use strict';

/*
 * The automatic migration's retire pass used to
 * unlink EVERY recognised legacy CTM/brain backup (`task-manager|core|telemetry)-*.db[.gz]`,
 * `memda-brain-*.db[.gz]`) in the legacy backup dirs, on the very boot that ran the migration and
 * with no age floor at all. Deleting every such backup on the migration boot risks data loss.
 *
 * The floor is the SAME retention the run's own `.legacy-rollback.db` copies use
 * (ROLLBACK_RETENTION_MS): the run only RECORDS the candidates it found (path + bytes) in the
 * journal and never unlinks one; a LATER boot -- any boot on which
 * bin/conversation-storage-rollback-retention.js's sweepExpiredRollbackCopies runs -- expires the
 * journaled candidates once `now - completedAt >= ROLLBACK_RETENTION_MS`, and only while the file
 * is still the one that was journaled (same size). A journal written by an older build (no
 * `legacyBackups` record) therefore deletes nothing: a file that appeared after that run was never
 * one of its candidates and is not ours to remove.
 *
 * A sibling module of bin/conversation-storage-auto-migration-lib.js (boot path, deliberately
 * synchronous IO, same as every conversation-storage-* module here) rather than lines inside it:
 * that file is at its size ceiling, and this floor/expiry pair reads best beside the rollback
 * retention it mirrors.
 */

const fs = require('node:fs');
const path = require('node:path');
// The retention constant keeps ONE owner, so the run's rollback floor and this legacy-backup
// floor can never drift apart.
const { ROLLBACK_RETENTION_MS } = require('./conversation-storage-rollback-retention');

// The legacy backup names the migration recognises, per owning data kind.
const LEGACY_BACKUP_PATTERNS = {
  ctm: /^(?:task-manager|core|telemetry)-.+\.db(?:\.gz)?$/i,
  memda: /^memda-brain-.+\.db(?:\.gz)?$/i,
};

function _isWithin(candidate, root) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

// Moved verbatim from conversation-storage-auto-migration-lib.js: every recognised legacy
// backup inside the legacy backup dirs of a LIVE database's own directory. A directory outside the
// owning data tree (an operator's custom backup root) is never scanned.
function legacyBackupCandidates(legacyBackupDirs, livePaths) {
  const candidates = [];
  const roots = {
    ctm: [...livePaths]
      .filter((candidate) => /^(?:task-manager|core|telemetry)\.db$/i.test(path.basename(candidate)))
      .map((candidate) => path.dirname(candidate)),
    memda: [...livePaths]
      .filter((candidate) => /^memda-brain\.db$/i.test(path.basename(candidate)))
      .map((candidate) => path.dirname(candidate)),
  };
  for (const kind of ['ctm', 'memda']) {
    const rawDir = legacyBackupDirs?.[kind];
    if (!rawDir) continue;
    const dir = path.resolve(String(rawDir));
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
    if (!roots[kind].some((root) => _isWithin(dir, root))) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!LEGACY_BACKUP_PATTERNS[kind].test(name)) continue;
      const candidate = path.resolve(dir, name);
      if (path.dirname(candidate) !== dir || livePaths.has(candidate)) continue;
      if (fs.statSync(candidate).isFile()) candidates.push(candidate);
    }
  }
  return [...new Set(candidates)].sort();
}

// One line, both passes: what this boot KEPT and what it DELETED, plus the bytes it examined
// (`bytes` = every candidate it looked at, so on the run -- which deletes nothing -- it is exactly
// the kept bytes).
function legacyBackupCountLine({ keptCount = 0, deletedCount = 0, bytes = 0 } = {}) {
  return `[conversation-storage-migration] legacy_backups kept=${Number(keptCount) || 0}`
    + ` deleted=${Number(deletedCount) || 0} bytes=${Number(bytes) || 0}`;
}

// THE RUN'S PASS: records what it found, unlinks nothing. Its count line is printed here so
// the boot says out loud how much legacy backup it decided to keep.
function recordLegacyBackupCandidates({ legacyBackupDirs, livePaths, now } = {}) {
  const pending = [];
  let keptBytes = 0;
  for (const candidate of legacyBackupCandidates(legacyBackupDirs, livePaths)) {
    let bytes;
    try {
      bytes = Number(fs.statSync(candidate).size) || 0;
    } catch {
      // HANDLE: vanished between the directory scan and this stat -- there is nothing to record.
      continue;
    }
    pending.push({ path: candidate, bytes });
    keptBytes += bytes;
  }
  process.stderr.write(`${legacyBackupCountLine({ keptCount: pending.length, deletedCount: 0, bytes: keptBytes })}\n`);
  return {
    pending,
    keptCount: pending.length,
    keptBytes,
    recordedAt: new Date(Number(now) || Date.now()).toISOString(),
  };
}

// THE LATER BOOT, mirroring sweepExpiredRollbackCopies: expires the journaled candidates once
// the migration that recorded them completed at least ROLLBACK_RETENTION_MS ago -- and only while
// each file is still the one that was journaled. Mutates `journal` in place (the caller owns the
// write, so this module needs no second journal writer) and returns the counts, or null when the
// journal carries no legacy-backup record to act on.
function sweepExpiredLegacyBackups({ journal, now, removeFile } = {}) {
  const record = journal && typeof journal === 'object' ? journal.legacyBackups : null;
  const pending = Array.isArray(record?.pending) ? record.pending : [];
  // An older build's complete journal has no record: nothing was ever journaled, so nothing here
  // is a candidate -- a file that appeared since that run is not ours to delete.
  if (!pending.length) return null;
  const currentMs = Number(now) || Date.now();
  const completedAtMs = Date.parse(String(journal.completedAt || ''));
  const remove = typeof removeFile === 'function' ? removeFile : (target) => fs.unlinkSync(target);
  const kept = [];
  const retired = [];
  let keptBytes = 0;
  let deletedBytes = 0;
  for (const entry of pending) {
    const target = typeof entry?.path === 'string' && entry.path ? entry.path : null;
    let stat = null;
    if (target) {
      try {
        stat = fs.statSync(target);
      } catch {
        // HANDLE: an entry an earlier boot already retired (or an operator removed) is gone.
        stat = null;
      }
    }
    const bytes = Number(entry?.bytes) || 0;
    // A same-named file of a different size was written since the record: it belongs to whoever
    // wrote it, and a floor the run never reached keeps everything. Missing entries count as
    // neither kept nor deleted -- they are simply no longer pending.
    if (!stat || !stat.isFile() || Number(stat.size) !== bytes
      || !Number.isFinite(completedAtMs) || currentMs - completedAtMs < ROLLBACK_RETENTION_MS) {
      if (stat) {
        kept.push(entry);
        keptBytes += Number(stat.size) || 0;
      }
      continue;
    }
    try {
      remove(target);
      retired.push(target);
      deletedBytes += Number(stat.size) || 0;
    } catch (error) {
      // REPORT: a candidate that cannot be removed is named and kept pending for the next boot.
      process.stderr.write(`[conversation-storage-migration] legacy_backup_sweep_${String(error?.code || 'failed')} file=${path.basename(target)}\n`);
      kept.push(entry);
      keptBytes += Number(stat.size) || 0;
    }
  }
  record.pending = kept;
  record.keptCount = kept.length;
  record.keptBytes = keptBytes;
  record.retiredCount = Number(record.retiredCount || 0) + retired.length;
  record.retiredBytes = Number(record.retiredBytes || 0) + deletedBytes;
  record.sweptAt = new Date(currentMs).toISOString();
  journal.retiredLegacyBackups = [
    ...(Array.isArray(journal.retiredLegacyBackups) ? journal.retiredLegacyBackups : []),
    ...retired,
  ];
  process.stderr.write(`${legacyBackupCountLine({ keptCount: kept.length, deletedCount: retired.length, bytes: keptBytes + deletedBytes })}\n`);
  return {
    keptCount: kept.length,
    deletedCount: retired.length,
    bytes: keptBytes + deletedBytes,
    retired,
  };
}

module.exports = {
  LEGACY_BACKUP_PATTERNS,
  ROLLBACK_RETENTION_MS,
  legacyBackupCandidates,
  legacyBackupCountLine,
  recordLegacyBackupCandidates,
  sweepExpiredLegacyBackups,
};
