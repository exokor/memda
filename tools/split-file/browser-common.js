'use strict';

// Small shared identities and checked reads, without importing an emitter or lint CLI.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { splitRefusal } = require('./rewrite-ops');
const MANIFEST_DIR = 'lint/split-manifests';
const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
const slugFor = entry => String(entry).replace(/^\.\//, '').replace(/\//g, '-');

function safePath(file) {
  if (typeof file !== 'string' || !file || file.includes('\\') || file.includes('\0')
    || path.posix.isAbsolute(file) || /^[A-Za-z]:/.test(file) || path.posix.normalize(file) !== file
    || file === '..' || file.startsWith('../')) throw splitRefusal('BR-PATH', `unsafe path ${file}`);
  return file;
}

function readBrowserFile(root, file) {
  try {
    safePath(file);
    let current = fs.realpathSync(root);
    for (const part of file.split('/')) {
      current = path.join(current, part);
      if (fs.lstatSync(current).isSymbolicLink()) throw new Error(`symlink member ${file}`);
    }
    if (!fs.statSync(current).isFile()) throw new Error(`not a regular file ${file}`);
    return fs.readFileSync(current, 'utf8');
  } catch (error) {
    throw splitRefusal('BR-LOGICAL', `cannot read ${file}: ${error.message}`);
  }
}

module.exports = { MANIFEST_DIR, sha256, slugFor, safePath, readBrowserFile };
