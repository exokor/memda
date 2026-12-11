'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_LOCK_DIR = path.join(os.tmpdir(), 'ctm-dev-instance-tests.lock');
const DEFAULT_STALE_MS = 10 * 60 * 1000;
const DEFAULT_INITIALIZATION_GRACE_MS = 5000;

function _sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function _readLockInfo(lockDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
  } catch {
    return null;
  }
}

function _lockIsStale(lockDir, staleMs, initializationGraceMs) {
  let stat = null;
  try { stat = fs.statSync(lockDir); } catch { return false; }
  const ageMs = Date.now() - Number(stat.mtimeMs || 0);
  if (ageMs > staleMs) return true;
  const info = _readLockInfo(lockDir);
  const pid = Number(info && info.pid);
  // mkdir is the atomic ownership boundary. A contender can observe that directory
  // before owner.json has been renamed into place, so a fresh ownerless directory is
  // initializing, not stale. Likewise, our own live PID is a valid owner rather than
  // permission to steal a nested/concurrent lock.
  if (!pid) return ageMs > initializationGraceMs;
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

async function acquireDevInstanceLock(options = {}) {
  const lockDir = options.lockDir || DEFAULT_LOCK_DIR;
  const staleMs = Math.max(1000, Number(options.staleMs || DEFAULT_STALE_MS));
  const initializationGraceMs = Math.max(
    50,
    Math.min(staleMs, Number(options.initializationGraceMs || DEFAULT_INITIALIZATION_GRACE_MS)),
  );
  const timeoutMs = Math.max(1000, Number(options.timeoutMs || 5 * 60 * 1000));
  const pollMs = Math.max(50, Number(options.pollMs || 250));
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      fs.mkdirSync(lockDir);
      const ownerToken = crypto.randomUUID();
      const ownerPath = path.join(lockDir, 'owner.json');
      const pendingOwnerPath = path.join(lockDir, `.owner-${ownerToken}.tmp`);
      fs.writeFileSync(pendingOwnerPath, JSON.stringify({
        pid: process.pid,
        token: ownerToken,
        acquiredAt: new Date().toISOString(),
        file: options.file || '',
      }));
      fs.renameSync(pendingOwnerPath, ownerPath);
      return () => {
        const currentOwner = _readLockInfo(lockDir);
        if (!currentOwner || currentOwner.token !== ownerToken) return false;
        try {
          fs.rmSync(lockDir, { recursive: true, force: true });
          return true;
        } catch {
          return false;
        }
      };
    } catch (err) {
      if (err && err.code !== 'EEXIST') throw err;
      if (_lockIsStale(lockDir, staleMs, initializationGraceMs)) {
        try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
        continue;
      }
      await _sleep(pollMs);
    }
  }
  const info = _readLockInfo(lockDir);
  throw new Error(`Timed out waiting for CTM dev-instance test lock${info ? ` held by pid ${info.pid}` : ''}`);
}

module.exports = {
  acquireDevInstanceLock,
};
