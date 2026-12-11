'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

class MemdaHistoryMigrationLockError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MemdaHistoryMigrationLockError';
    this.code = code;
  }
}

function lockPathForMemdaHistoryMigration(dbPath) {
  const raw = String(dbPath || '').trim();
  if (!raw) throw new TypeError('dbPath is required');
  return `${path.resolve(raw)}.memda-history-v2.lock`;
}

function _processAlive(pid) {
  const value = Number(pid);
  if (!Number.isSafeInteger(value) || value <= 0) return false;
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function _readLock(lockPath) {
  let raw;
  try {
    raw = await fs.promises.readFile(lockPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new MemdaHistoryMigrationLockError(
      'migration_process_active',
      'Memda history migration lock exists but cannot be inspected safely',
    );
  }
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === 'object') return value;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new MemdaHistoryMigrationLockError(
    'migration_process_active',
    'Memda history migration lock is still being initialized',
  );
}

async function acquireMemdaHistoryMigrationLock(dbPath, options = {}) {
  const lockPath = lockPathForMemdaHistoryMigration(dbPath);
  const token = crypto.randomBytes(24).toString('hex');
  const payload = {
    version: 1,
    pid: process.pid,
    owner: String(options.owner || 'memda-history-migration').slice(0, 128),
    startedAtMs: Date.now(),
    token,
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let handle;
    try {
      handle = await fs.promises.open(lockPath, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify(payload)}\n`, { encoding: 'utf8' });
      await handle.sync();
      await handle.close();
      handle = undefined;
      let released = false;
      return {
        path: lockPath,
        token,
        async release() {
          if (released) return false;
          released = true;
          const current = await _readLock(lockPath);
          if (!current || current.token !== token || Number(current.pid) !== process.pid) return false;
          try { await fs.promises.unlink(lockPath); } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
          }
          return true;
        },
      };
    } catch (error) {
      if (handle !== undefined) await handle.close();
      if (error?.code !== 'EEXIST') throw error;
      const current = await _readLock(lockPath);
      if (attempt === 0 && !_processAlive(current?.pid)) {
        try { await fs.promises.unlink(lockPath); } catch (unlinkError) {
          if (unlinkError?.code !== 'ENOENT') throw unlinkError;
        }
        continue;
      }
      throw new MemdaHistoryMigrationLockError(
        'migration_process_active',
        'Memda history migration is owned by a live CTM process; use read-only status or let CTM finish in the background',
      );
    }
  }
  throw new MemdaHistoryMigrationLockError('migration_process_active', 'migration lock is unavailable');
}

module.exports = {
  MemdaHistoryMigrationLockError,
  acquireMemdaHistoryMigrationLock,
  lockPathForMemdaHistoryMigration,
};
