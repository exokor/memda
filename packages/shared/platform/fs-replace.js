'use strict';

// Replacing a
// file. Node core only; `fs` is a node:fs-shaped object (the async path uses
// fs.rename(src, dst, callback), the sync one fs.renameSync).

const nodeFs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { chmodPortable } = require('./secure-fs.js');

// Git for Windows' own compat/mingw.c delay schedule, in milliseconds: at most 71 ms of added delay.
const WIN32_REPLACE_DELAYS_MS = [0, 1, 10, 20, 40];
// libuv's mapping of access-denied and sharing violations.
const WIN32_REPLACE_RETRY_CODES = ['EPERM', 'EACCES', 'EBUSY'];

function isRetryable(error) {
  return Boolean(error) && WIN32_REPLACE_RETRY_CODES.includes(error.code);
}

function sleepSync(ms) {
  if (!(ms > 0)) return;
  const shared = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(shared), 0, 0, ms);
}

function delay(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

// rename(src, dst). win32: on a retryable code wait the next delay and retry; after the last delay
// rethrow the ORIGINAL error. Each retry calls onRetry({ attempt, code, dst }). POSIX: one rename.
async function renameReplace(src, dst, { platform = process.platform, fs = nodeFs, onRetry } = {}) {
  const attempts = platform === 'win32' ? WIN32_REPLACE_DELAYS_MS.length : 1;
  let first = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await new Promise((resolve, reject) => {
        fs.rename(src, dst, (error) => (error ? reject(error) : resolve()));
      });
      return;
    } catch (error) {
      if (first === null) first = error;
      const last = attempt === attempts - 1;
      if (platform !== 'win32' || last || !isRetryable(error)) throw first;
      if (typeof onRetry === 'function') onRetry({ attempt: attempt + 1, code: error.code, dst });
      await delay(WIN32_REPLACE_DELAYS_MS[attempt + 1]);
    }
  }
}

// The synchronous twin: waits with Atomics.wait so it never spins the event loop.
function renameReplaceSync(src, dst, { platform = process.platform, fs = nodeFs, onRetry } = {}) {
  const attempts = platform === 'win32' ? WIN32_REPLACE_DELAYS_MS.length : 1;
  let first = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (error) {
      if (first === null) first = error;
      const last = attempt === attempts - 1;
      if (platform !== 'win32' || last || !isRetryable(error)) throw first;
      if (typeof onRetry === 'function') onRetry({ attempt: attempt + 1, code: error.code, dst });
      sleepSync(WIN32_REPLACE_DELAYS_MS[attempt + 1]);
    }
  }
}

// fsync a directory so a rename lands durably. POSIX: open(dir, 'r'), fsync, close. win32: no-op,
// returns false (a directory cannot be opened for reading on Windows).
async function syncDir(dir, { platform = process.platform, fs = nodeFs } = {}) {
  if (platform === 'win32') return false;
  const handle = await new Promise((resolve, reject) => {
    fs.open(dir, 'r', (error, fd) => (error ? reject(error) : resolve(fd)));
  });
  try {
    await new Promise((resolve, reject) => {
      fs.fsync(handle, (error) => (error ? reject(error) : resolve()));
    });
  } finally {
    await new Promise((resolve) => { fs.close(handle, () => resolve()); });
  }
  return true;
}

// The synchronous twin of syncDir, for the sync writeFileAtomicSync path (Atomics.wait never spins
// the event loop). win32: no-op, returns false.
function syncDirSync(dir, { platform = process.platform, fs = nodeFs } = {}) {
  if (platform === 'win32') return false;
  const handle = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  return true;
}

// --- the one atomic write ----------------------------------------------------------
// `<dir>/.<base>.tmp-<pid>-<6 hex>` in the SAME directory, fsync the file, rename it over the target
// through the retrying renameReplace/renameReplaceSync, then fsync the directory so the rename
// itself survives power loss. The temp file is unlinked on any error. This is the single
// implementation the rest of the tree delegates to; the mode is applied the way the original
// (the runtime package's own atomic write) did — by open(2) on the temp file — plus chmodPortable on
// win32, where NTFS tracks only the read-only attribute.
const TMP_RANDOM_BYTES = 3;
// Directory-fsync refusals are tolerated: some platforms/filesystems cannot fsync a directory handle,
// and the rename has already landed by then (the union of the codes the two originals swallowed).
const DIR_FSYNC_TOLERATED_CODES = ['EACCES', 'EBADF', 'EINVAL', 'EISDIR', 'ENOSYS', 'ENOTSUP', 'EPERM'];

function tempPathFor(resolved) {
  return path.join(
    path.dirname(resolved),
    `.${path.basename(resolved)}.tmp-${process.pid}-${crypto.randomBytes(TMP_RANDOM_BYTES).toString('hex')}`,
  );
}

function tolerateDirFsync(error) {
  return Boolean(error) && DIR_FSYNC_TOLERATED_CODES.includes(error.code);
}

async function writeFileAtomic(filePath, data, { fsync = true, mode, platform = process.platform, fs = nodeFs, onRetry } = {}) {
  const resolved = path.resolve(filePath);
  const tmp = tempPathFor(resolved);
  const fsp = fs.promises || nodeFs.promises;
  try {
    const handle = await fsp.open(tmp, 'w', mode);
    try {
      await handle.writeFile(data);
      if (fsync) await handle.sync();
    } finally {
      await handle.close();
    }
    if (mode !== undefined && platform === 'win32') chmodPortable(tmp, mode, { platform, fs });
    await renameReplace(tmp, resolved, { platform, fs, onRetry });
    if (fsync) {
      try {
        await syncDir(path.dirname(resolved), { platform, fs });
      } catch (error) {
        if (!tolerateDirFsync(error)) throw error;
      }
    }
  } catch (error) {
    try { await fsp.unlink(tmp); } catch { /* expected: the temp file may never have been created, or the rename already consumed it */ }
    throw error;
  }
}

function writeFileAtomicSync(filePath, data, { fsync = true, mode, platform = process.platform, fs = nodeFs } = {}) {
  const resolved = path.resolve(filePath);
  const tmp = tempPathFor(resolved);
  try {
    const handle = mode === undefined ? fs.openSync(tmp, 'w') : fs.openSync(tmp, 'w', mode);
    try {
      fs.writeFileSync(handle, data);
      if (fsync) fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    if (mode !== undefined && platform === 'win32') chmodPortable(tmp, mode, { platform, fs });
    renameReplaceSync(tmp, resolved, { platform, fs });
    if (fsync) {
      try {
        syncDirSync(path.dirname(resolved), { platform, fs });
      } catch (error) {
        if (!tolerateDirFsync(error)) throw error;
      }
    }
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* expected: the temp file may never have been created, or the rename already consumed it */ }
    throw error;
  }
}

module.exports = {
  WIN32_REPLACE_DELAYS_MS,
  WIN32_REPLACE_RETRY_CODES,
  DIR_FSYNC_TOLERATED_CODES,
  renameReplace,
  renameReplaceSync,
  syncDir,
  syncDirSync,
  writeFileAtomic,
  writeFileAtomicSync,
};
