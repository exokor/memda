'use strict';

// Backup retention policy shared by CTM (db.js cleanOldBackups) and Memda (brain.js
// cleanOldBackups).
//
// Policy: group backups by the UTC date of `createdAt` and keep EVERY backup whose day is
// among the N most recent days that have a backup. Days without a backup do not count (Borg /
// Proxmox keep-daily semantics), so downtime never empties the window and no count floor is
// needed. The UTC date matches the day key both daily schedulers already use
// (`new Date().toISOString().slice(0, 10)`).
//
// Pure: no fs, no clock. Callers list their own backups and delete the expired rows as a set.

const DEFAULT_BACKUP_RETENTION_DAYS = 3;
const MIN_BACKUP_RETENTION_DAYS = 1;
const MAX_BACKUP_RETENTION_DAYS = 365;
const BACKUP_RETENTION_SETTING_KEY = 'backup_retention_days';

function _inRange(n) {
  return Number.isInteger(n) && n >= MIN_BACKUP_RETENTION_DAYS && n <= MAX_BACKUP_RETENTION_DAYS;
}

/** Read path: any stored value -> integer in [1,365]; anything invalid -> the default. Never throws. */
function normalizeRetentionDays(value) {
  let n = NaN;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && /^\d+$/.test(value.trim())) n = Number(value.trim());
  return _inRange(n) ? n : DEFAULT_BACKUP_RETENTION_DAYS;
}

/** Write path: strict. A missing, fractional, padded or out-of-range value is rejected, never defaulted. */
function parseRetentionDaysInput(value) {
  let n = NaN;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && /^\d+$/.test(value)) n = Number(value);
  if (_inRange(n)) return { ok: true, days: n };
  return {
    ok: false,
    error: 'retention_days_invalid',
    min: MIN_BACKUP_RETENTION_DAYS,
    max: MAX_BACKUP_RETENTION_DAYS,
  };
}

function _utcDayKey(createdAt) {
  if (createdAt === null || createdAt === undefined || createdAt === '') return null;
  const ms = createdAt instanceof Date ? createdAt.getTime() : new Date(createdAt).getTime();
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Returns the EXPIRED rows (same object references), newest first. Rows whose
 * createdAt does not parse are never expired and do not consume a day slot. The input array
 * is not mutated.
 * @param {Array<{name: string, createdAt: string|number|Date}>} backups
 * @param {*} days retention days (normalized; invalid -> default)
 */
function selectExpiredBackups(backups, days) {
  const keepDays = normalizeRetentionDays(days);
  const dated = [];
  for (const row of Array.isArray(backups) ? backups : []) {
    const day = _utcDayKey(row && row.createdAt);
    if (day) dated.push({ row, day, ms: new Date(row.createdAt instanceof Date ? row.createdAt.getTime() : row.createdAt).getTime() });
  }
  const keptDays = new Set([...new Set(dated.map((d) => d.day))].sort().reverse().slice(0, keepDays));
  return dated
    .filter((d) => !keptDays.has(d.day))
    .sort((a, b) => b.ms - a.ms)
    .map((d) => d.row);
}

module.exports = {
  DEFAULT_BACKUP_RETENTION_DAYS,
  MIN_BACKUP_RETENTION_DAYS,
  MAX_BACKUP_RETENTION_DAYS,
  BACKUP_RETENTION_SETTING_KEY,
  normalizeRetentionDays,
  parseRetentionDaysInput,
  selectExpiredBackups,
};
