'use strict';
const S = require('../state');
const fs = require('fs');
const path = require('path');



/**
 * Resolve a path's canonical form, but refuse if the path itself is a symlink.
 * Returns the canonical absolute path, or null if the path is a symlink,
 * doesn't exist, or can't be resolved. Used to anchor the watcher inside a
 * trusted directory tree without silently following a symlink into foreign
 * territory.
 */
function canonicalizeStrict(dir) {
  let lstat;
  try { lstat = fs.lstatSync(dir); } catch { return null; }
  if (lstat.isSymbolicLink()) return null;
  try { return fs.realpathSync(dir); } catch { return null; }
}

function resolveRoot(root) {
  const configuredPath = root.configuredPath || root.dir;
  const result = {
    configuredPath,
    canonicalPath: '',
    dev: 0,
    ino: 0,
    validationStatus: 'missing',
    refusalCode: '',
  };
  let configuredStat;
  // ctm-disable ctm/no-main-sync ledger:MT-JSONL-WATCHER-ROOT-CANONICALIZATION
  try { configuredStat = fs.lstatSync(configuredPath); } catch { return result; }
  if (configuredStat.isSymbolicLink() && !(root.enrolled && root.allowRootSymlink)) {
    result.validationStatus = 'refused';
    result.refusalCode = 'root-symlink';
    // ctm-disable ctm/no-main-sync ledger:MT-JSONL-WATCHER-ROOT-CANONICALIZATION
    try { result.canonicalPath = fs.realpathSync(configuredPath); } catch {}
    return result;
  }
  let canonicalPath;
  let targetStat;
  try {
    // ctm-disable ctm/no-main-sync ledger:MT-JSONL-WATCHER-ROOT-CANONICALIZATION
    canonicalPath = fs.realpathSync(configuredPath);
    // ctm-disable ctm/no-main-sync ledger:MT-JSONL-WATCHER-ROOT-CANONICALIZATION
    targetStat = fs.statSync(canonicalPath);
  } catch {
    result.validationStatus = 'refused';
    result.refusalCode = 'uncanonicalized';
    return result;
  }
  result.canonicalPath = canonicalPath;
  result.dev = Number(targetStat.dev) || 0;
  result.ino = Number(targetStat.ino) || 0;
  if (!targetStat.isDirectory()) {
    result.validationStatus = 'refused';
    result.refusalCode = 'not-directory';
    return result;
  }
  if (root.enrolled) {
    if (typeof process.getuid === 'function' && Number(targetStat.uid) !== Number(process.getuid())) {
      result.validationStatus = 'refused';
      result.refusalCode = 'wrong-owner';
      return result;
    }
    if (!S.isWritableOnlyByOwner(targetStat)) {
      result.validationStatus = 'refused';
      result.refusalCode = 'unsafe-permissions';
      return result;
    }
  }
  result.validationStatus = 'validated';
  return result;
}

// Async twin of resolveRoot() — same validation contract, fs.promises instead of
// the *Sync variants, for the async scan tick. Kept as a full duplicate (not a
// shared helper parameterized on sync/async) so the flag-off sync path stays
// byte-identical to the pre-async behavior.
async function resolveRootAsync(root) {
  const configuredPath = root.configuredPath || root.dir;
  const result = {
    configuredPath,
    canonicalPath: '',
    dev: 0,
    ino: 0,
    validationStatus: 'missing',
    refusalCode: '',
  };
  let configuredStat;
  try { configuredStat = await fs.promises.lstat(configuredPath); } catch { return result; }
  if (configuredStat.isSymbolicLink() && !(root.enrolled && root.allowRootSymlink)) {
    result.validationStatus = 'refused';
    result.refusalCode = 'root-symlink';
    try { result.canonicalPath = await fs.promises.realpath(configuredPath); } catch { /* expected: leave canonicalPath blank when the symlink target itself can't resolve */ }
    return result;
  }
  let canonicalPath;
  let targetStat;
  try {
    canonicalPath = await fs.promises.realpath(configuredPath);
    targetStat = await fs.promises.stat(canonicalPath);
  } catch {
    result.validationStatus = 'refused';
    result.refusalCode = 'uncanonicalized';
    return result;
  }
  result.canonicalPath = canonicalPath;
  result.dev = Number(targetStat.dev) || 0;
  result.ino = Number(targetStat.ino) || 0;
  if (!targetStat.isDirectory()) {
    result.validationStatus = 'refused';
    result.refusalCode = 'not-directory';
    return result;
  }
  if (root.enrolled) {
    if (typeof process.getuid === 'function' && Number(targetStat.uid) !== Number(process.getuid())) {
      result.validationStatus = 'refused';
      result.refusalCode = 'wrong-owner';
      return result;
    }
    if (!S.isWritableOnlyByOwner(targetStat)) {
      result.validationStatus = 'refused';
      result.refusalCode = 'unsafe-permissions';
      return result;
    }
  }
  result.validationStatus = 'validated';
  return result;
}

/**
 * Return true if `canonicalChild` is equal to `canonicalRoot` or contained
 * within it. Both arguments must already be canonical absolute paths (as
 * produced by fs.realpathSync on a non-symlinked target).
 */
function isInside(canonicalRoot, canonicalChild) {
  if (canonicalChild === canonicalRoot) return true;
  const rootWithSep = canonicalRoot.endsWith(path.sep) ? canonicalRoot : canonicalRoot + path.sep;
  return canonicalChild.startsWith(rootWithSep);
}

function defaultSessionIdFromPath(filePath) {
  return path.basename(filePath).replace(/\.jsonl(\.bak)?$/, '');
}
exports.canonicalizeStrict = canonicalizeStrict;
exports.resolveRoot = resolveRoot;
exports.resolveRootAsync = resolveRootAsync;
exports.isInside = isInside;
exports.defaultSessionIdFromPath = defaultSessionIdFromPath;
