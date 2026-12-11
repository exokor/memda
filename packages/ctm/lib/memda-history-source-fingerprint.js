'use strict';

// Split out of memda-history-migrator-v2.js (file-size ceiling) — pure fs fingerprinting
// with no cutover/DB coupling. Re-exported from memda-history-migrator-v2.js by delegation so
// every existing require('./memda-history-migrator-v2').fingerprintMemdaHistorySourceV2
// call site keeps working unchanged.
//
// Source identity is ino + birth time + basename + the 64 KiB prefix; the device id is deliberately excluded because macOS
// device ids change across reboots (the same unchanged file would fingerprint
// differently after a reboot and be re-imported from byte 0).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { MemdaHistoryCutoverError } = require('./memda-history-cutover-v2');

const MAX_FINGERPRINT_PREFIX_BYTES = 64 * 1024;
const FINGERPRINT_SCHEME = 'memda-history-source-v3';

function _required(value, name) {
  const clean = String(value || '').trim();
  if (!clean) throw new TypeError(`${name} is required`);
  return clean;
}

function _digestSourcePrefixV2(prefix, resolved, stat) {
  return crypto.createHash('sha256').update(`${FINGERPRINT_SCHEME}\0`)
    .update(String(stat.ino ?? '')).update('\0')
    .update(String(Math.floor(Number(stat.birthtimeMs || 0)))).update('\0')
    .update(path.basename(resolved)).update('\0')
    .update(prefix)
    .digest('hex');
}

async function _hashSourcePrefixV2(handle, resolved, stat, prefixSize) {
  const prefix = Buffer.allocUnsafe(prefixSize);
  let read = 0;
  while (read < prefixSize) {
    const result = await handle.read(prefix, read, prefixSize - read, read);
    if (!result.bytesRead) break;
    read += result.bytesRead;
  }
  return _digestSourcePrefixV2(prefix.subarray(0, read), resolved, stat);
}

async function fingerprintMemdaHistorySourceV2(filePath) {
  const resolved = await fs.promises.realpath(_required(filePath, 'filePath'));
  const handle = await fs.promises.open(resolved, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new MemdaHistoryCutoverError('source_not_file', 'history source is not a file');
    const size = Math.max(0, Number(stat.size || 0));
    const prefixSize = Math.min(MAX_FINGERPRINT_PREFIX_BYTES, size);
    const digest = await _hashSourcePrefixV2(handle, resolved, stat, prefixSize);
    return {
      path: resolved,
      fingerprint: digest,
      size,
      mtimeMs: Math.max(0, Number(stat.mtimeMs || 0)),
    };
  } finally {
    await handle.close();
  }
}

// Sync twin for the restore path, which runs inside the db-owner worker while it restamps the
// import rows of a restored log (lib/memda-history-restamp.js). Same digest, same 64 KiB prefix window; also reports
// the ino:birthtime pair the incremental reader stores as a checkpoint's fileIdentity.
function fingerprintMemdaHistorySourceV2Sync(filePath) {
  const resolved = fs.realpathSync(_required(filePath, 'filePath'));
  const fd = fs.openSync(resolved, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new MemdaHistoryCutoverError('source_not_file', 'history source is not a file');
    const size = Math.max(0, Number(stat.size || 0));
    const prefix = Buffer.allocUnsafe(Math.min(MAX_FINGERPRINT_PREFIX_BYTES, size));
    let read = 0;
    while (read < prefix.length) {
      const got = fs.readSync(fd, prefix, read, prefix.length - read, read);
      if (!got) break;
      read += got;
    }
    return {
      path: resolved,
      fingerprint: _digestSourcePrefixV2(prefix.subarray(0, read), resolved, stat),
      size,
      mtimeMs: Math.max(0, Number(stat.mtimeMs || 0)),
      fileIdentity: `${String(stat.ino ?? '')}:${Math.floor(Number(stat.birthtimeMs || 0))}`,
    };
  } finally {
    fs.closeSync(fd);
  }
}

// Fingerprint-race fix: re-check PREFIX
// STABILITY against the size CAPTURED when the read window opened (`captured.size`), never
// against the live size at re-check time. The bug this replaces: fingerprintMemdaHistorySourceV2
// derives its prefix window as min(MAX_FINGERPRINT_PREFIX_BYTES, live stat.size) — so re-fingerprinting
// the SAME unrewritten file after it merely grew past the 64 KiB threshold widens the hashed prefix
// window and flips the digest, even though byte 0..capturedSize-1 never changed. Growth beyond
// capturedSize is NORMAL and must not be treated as "source changed". Only two things
// legitimately mean the source changed under us: (a) truncation, or (b) a rewrite of the SAME
// [0, capturedSize) prefix window.
async function checkMemdaHistorySourcePrefixStabilityV2(filePath, captured) {
  const capturedSize = Math.max(0, Number(captured?.size || 0));
  const resolved = await fs.promises.realpath(_required(filePath, 'filePath'));
  const handle = await fs.promises.open(resolved, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new MemdaHistoryCutoverError('source_not_file', 'history source is not a file');
    const size = Math.max(0, Number(stat.size || 0));
    if (size < capturedSize) {
      return { stable: false, truncated: true, rewritten: false, size, fingerprint: null };
    }
    const prefixSize = Math.min(MAX_FINGERPRINT_PREFIX_BYTES, capturedSize);
    const digest = await _hashSourcePrefixV2(handle, resolved, stat, prefixSize);
    const rewritten = digest !== String(captured?.fingerprint || '');
    return { stable: !rewritten, truncated: false, rewritten, size, fingerprint: digest };
  } finally {
    await handle.close();
  }
}

module.exports = {
  MAX_FINGERPRINT_PREFIX_BYTES,
  FINGERPRINT_SCHEME,
  _digestSourcePrefixV2,
  fingerprintMemdaHistorySourceV2,
  fingerprintMemdaHistorySourceV2Sync,
  checkMemdaHistorySourcePrefixStabilityV2,
};
