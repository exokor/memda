'use strict';

// Backup retention setting (design).
// GET  /api/storage/backup-retention  -> the effective value, where it came from, and the
//                                        backup names the next prune will remove.
// PUT  /api/storage/backup-retention  -> validate + persist `backup_retention_days`.
//
// Neither handler deletes anything: pruning still runs only at the end of a successful backup
// (db.js cleanOldBackups). A PUT just changes the number the next prune reads.

const { registerApiRoutes } = require('../api-router');
const backupRetention = require('@memda/shared/backup-retention');

let _deps = null;

function configure(deps = {}) {
  _deps = deps;
}

async function _statusPayload() {
  const db = _deps.db;
  const retentionDays = db.getBackupRetentionDays();
  let source = 'default';
  try {
    // Production main thread: the published control snapshot (direct sync DB reads are refused
    // in the request zone). Tests and worker-local callers fall back to db.getSetting.
    const read = typeof _deps.getSetting === 'function' ? _deps.getSetting : db.getSetting.bind(db);
    const stored = await read(backupRetention.BACKUP_RETENTION_SETTING_KEY, null);
    if (stored !== null && stored !== undefined) source = 'settings';
  } catch (e) {
    // A read failure must never break the page: report and answer with the default source.
    console.error('[api] Backup retention setting read failed:', e.message);
    source = 'default';
  }
  const expiring = backupRetention
    .selectExpiredBackups(await db.listBackupsAsync(), retentionDays)
    .map((b) => b.name);
  return {
    retention_days: retentionDays,
    default_retention_days: backupRetention.DEFAULT_BACKUP_RETENTION_DAYS,
    min: backupRetention.MIN_BACKUP_RETENTION_DAYS,
    max: backupRetention.MAX_BACKUP_RETENTION_DAYS,
    source,
    expiring,
  };
}

async function handleGet(req, res) {
  void req;
  _deps.sendJsonResponse(res, 200, await _statusPayload());
}

async function handlePut(req, res) {
  let body;
  try {
    body = await _deps.readBody(req);
  } catch {
    // Malformed JSON, empty body, or an over-limit body: nothing is written.
    _deps.sendJsonResponse(res, 400, { error: 'invalid_body' });
    return;
  }
  const parsed = backupRetention.parseRetentionDaysInput(body && body.retention_days);
  if (!parsed.ok) {
    _deps.sendJsonResponse(res, 400, {
      error: parsed.error,
      min: parsed.min,
      max: parsed.max,
    });
    return;
  }
  _deps.db.setBackupRetentionDays(parsed.days);
  await _deps.db.setSetting(backupRetention.BACKUP_RETENTION_SETTING_KEY, parsed.days);
  _deps.sendJsonResponse(res, 200, await _statusPayload());
}

function register() {
  registerApiRoutes('backup-retention', [
    { method: 'GET', path: '/api/storage/backup-retention', handler: handleGet },
    { method: 'PUT', path: '/api/storage/backup-retention', handler: handlePut },
  ]);
}

module.exports = { configure, handleGet, handlePut, register };
