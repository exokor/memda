'use strict';

// The link
// primitives (directory link, file link, link probe). Node core only; `fs` is a node:fs-shaped object.
// Split out of links.js so a caller that only makes links (ctm-plugin.js's marketplace writer) does not
// load the pointer set and its fs-replace closure; links.js re-exports all four.

const nodeFs = require('node:fs');
const path = require('node:path');

// Directory link. POSIX: a directory symlink. win32: a junction (no Developer Mode, no elevation).
function linkDir(target, linkPath, { platform = process.platform, fs = nodeFs } = {}) {
  if (platform === 'win32') {
    fs.symlinkSync(path.resolve(target), linkPath, 'junction');
    return;
  }
  fs.symlinkSync(target, linkPath, 'dir');
}

// Is this entry a link of either kind? lstat().isSymbolicLink() on both platforms (probe
// confirms it reports a junction as a link).
function isLink(p, { fs = nodeFs } = {}) {
  return fs.lstatSync(p).isSymbolicLink();
}

// Remove a directory link without touching its target. POSIX: unlinkSync. win32: rmdirSync.
function unlinkDir(linkPath, { platform = process.platform, fs = nodeFs } = {}) {
  if (platform === 'win32') {
    fs.rmdirSync(linkPath);
    return;
  }
  fs.unlinkSync(linkPath);
}

// File "link". POSIX: a symlink. win32: a hard link when both are on one volume, else a copy.
function linkFile(target, linkPath, { platform = process.platform, fs = nodeFs } = {}) {
  if (platform !== 'win32') {
    fs.symlinkSync(target, linkPath);
    return 'symlink';
  }
  try {
    fs.linkSync(target, linkPath);
    return 'hardlink';
  } catch {
    // expected: EXDEV (another volume), EPERM or ENOSYS on a filesystem without hard links
    fs.copyFileSync(target, linkPath);
    return 'copy';
  }
}

module.exports = { linkDir, isLink, unlinkDir, linkFile };
