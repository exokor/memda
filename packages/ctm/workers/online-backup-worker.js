'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const db = require('../db');

function serializeError(error) {
  return {
    message: String(error?.message || error),
    code: String(error?.code || ''),
    stack: String(error?.stack || ''),
  };
}

db.createBackupFromPath(workerData.dbPath, workerData.label, {
  backupDir: workerData.backupDir,
  retentionDays: workerData.retentionDays,
  // Threshold override only (numbers survive structured clone; see the client). The worker
  // still measures the real filesystem's free space.
  minFreeBytes: workerData.minFreeBytes,
  // Announce the set BEFORE VACUUM INTO, so the client can still discard this `<ts><tag>` set
  // after it has had to terminate us (a native VACUUM cannot be interrupted, so the timeout
  // fires while the copy is still writing).
  onSetStarted: (info) => parentPort.postMessage({ type: 'set', ...info }),
}).then(
  (result) => parentPort.postMessage({ ok: true, result }),
  (error) => parentPort.postMessage({ ok: false, error: serializeError(error) }),
);
