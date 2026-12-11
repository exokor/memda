'use strict';
const fs = require('fs');
const fsp = require('fs/promises');
const crypto = require('crypto');
const path = require('path');

/**
 * Atomic file write using tmp + rename (POSIX rename is atomic on same filesystem).
 * Prevents read-modify-write races when multiple sessions write to .env concurrently.
 */
function atomicWriteFileSync(filePath, data, options) {
  const resolved = path.resolve(filePath);
  const tmp = resolved + '.tmp.' + process.pid + '.' + Date.now();
  try {
    fs.writeFileSync(tmp, data, options);
    fs.renameSync(tmp, resolved);
  } catch (e) {
    // Clean up tmp file on failure
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

/**
 * Async, durable atomic write: temp file
 * `<dir>/.<base>.tmp-<pid>-<6 hex>` in the SAME directory, fsync the file, rename it over the
 * target, then fsync the directory so the rename itself survives power loss. The temp file is
 * unlinked on any error. Never blocks the event loop (fs/promises end to end).
 */
async function atomicWriteFile(filePath, data, { fsync = true, mode } = {}) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  const tmp = path.join(dir, `.${path.basename(resolved)}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
  try {
    const fh = await fsp.open(tmp, 'w', mode);
    try {
      await fh.writeFile(data);
      if (fsync) await fh.sync();
    } finally {
      await fh.close();
    }
    await fsp.rename(tmp, resolved);
    if (fsync) {
      let dh = null;
      try {
        dh = await fsp.open(dir, 'r');
        await dh.sync();
      } catch (e) {
        if (!e || !['EISDIR', 'EINVAL', 'EPERM'].includes(e.code)) throw e;
        /* expected: some platforms/filesystems refuse fsync on a directory handle; the rename already happened */
      } finally {
        if (dh) await dh.close();
      }
    }
  } catch (e) {
    try {
      await fsp.unlink(tmp);
    } catch {
      /* expected: the temp file may never have been created, or the rename already consumed it */
    }
    throw e;
  }
}

module.exports = { atomicWriteFileSync, atomicWriteFile };
