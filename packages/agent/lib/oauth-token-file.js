'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { assertPrivate, isWindows } = require('@memda/shared/platform/secure-fs.js');

// One writer for OAuth token files (tools/slack-mcp.js,
// skills/mcp-client.js). `{ mode }` on writeFileSync applies only when the file
// is created, so a token file left at 0644 by an older install or a restore kept
// its group/other bits; the chmod is what enforces 0600 on every write.
//
// The write is atomic: the payload lands in a same-directory temp file
// (O_CREAT|O_EXCL, 0600) that is fsync'd and then renamed over the target, so a
// crash or a failed write can never leave a truncated token file behind.
function writeTokenFile0600(file, data) {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Serialize BEFORE creating anything: a circular structure (or any other
  // JSON.stringify throw) must not leave a temp file on disk.
  const payload = JSON.stringify(data, null, 2);
  const tmp = path.join(dir, path.basename(file) + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp');
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeSync(fd, payload);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* expected: closeSync of a descriptor whose write already failed — the original error is the one that matters and is rethrown below */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* expected: ENOENT when the temp file was never created (openSync failed) or the rename already consumed it */ }
    throw err;
  }
  return file;
}

// Read counterpart: repair group/other bits BEFORE reading, so a token file left
// world-readable by an older install is tightened on the next read path. A failed
// chmod is reported once and never blocks the read. Callers keep their try/catch
// wrappers: ENOENT (no token saved yet) still propagates from statSync/readFileSync.
let chmodWarningShown = false;
// The mode test (and its repair) is meaningless on NTFS, so on win32 the seam decides
// instead -- the token file must live inside a root this process verified at boot (the profile
// root). POSIX keeps today's behaviour exactly: read, and repair group/other bits before reading.
function readTokenFile(file, { platform = process.platform, fs: ops = fs } = {}) {
  if (isWindows(platform)) {
    assertPrivate(file, { platform, fs: ops });
    return JSON.parse(ops.readFileSync(file, 'utf8'));
  }
  const stat = fs.statSync(file);
  if (stat.mode & 0o077) {
    try {
      fs.chmodSync(file, 0o600);
    } catch (err) {
      if (!chmodWarningShown) {
        chmodWarningShown = true;
        console.warn('[oauth-token-file] could not tighten mode of a token file:', err.code || err.message);
      }
    }
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

module.exports = { writeTokenFile0600, readTokenFile };
