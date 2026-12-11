'use strict';

// Links and
// the swappable pointer set. Node core only; `fs` is a node:fs-shaped object. The link
// primitives live in link-primitives.js and are re-exported here.

const nodeFs = require('node:fs');
const path = require('node:path');
const { renameReplaceSync } = require('./fs-replace.js');
const { linkDir, isLink, unlinkDir, linkFile } = require('./link-primitives.js');

const POINTERS_FILE = 'pointers.json';
const POINTER_NAMES = ['current', 'previous'];

function readPointersJson(dir, fs) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, POINTERS_FILE), 'utf8'));
    return { current: parsed.current ?? null, previous: parsed.previous ?? null };
  } catch {
    return { current: null, previous: null }; // expected: no pointer file yet
  }
}

// { current, previous } — POSIX reads today's symlinks; win32 reads pointers.json and ignores the
// junctions, which are only a convenience view of the same fact.
function readPointers(dir, { platform = process.platform, fs = nodeFs } = {}) {
  if (platform === 'win32') return readPointersJson(dir, fs);
  const read = (name) => {
    try {
      return fs.readlinkSync(path.join(dir, name));
    } catch {
      return null; // expected: that pointer was never written
    }
  };
  return { current: read('current'), previous: read('previous') };
}

function writePointersJson(dir, name, relativeTarget, fs) {
  const file = path.join(dir, POINTERS_FILE);
  const existing = readPointersJson(dir, fs);
  const next = { schema: 1, current: existing.current, previous: existing.previous };
  if (name === 'current') {
    next.previous = existing.current;
    next.current = relativeTarget;
  } else {
    next[name] = relativeTarget;
  }
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`);
  renameReplaceSync(temp, file, { platform: 'win32', fs });
}

// A named pointer set that can be swapped atomically on every platform.
//   POSIX: today's symlink + rename.
//   win32: rewrite pointers.json, then recreate the junction of the same name as a convenience.
function writePointer(dir, name, relativeTarget, { platform = process.platform, fs = nodeFs } = {}) {
  if (!POINTER_NAMES.includes(name)) throw new Error(`unknown pointer name: ${name}`);
  const linkPath = path.join(dir, name);
  if (platform === 'win32') {
    writePointersJson(dir, name, relativeTarget, fs);
    try {
      unlinkDir(linkPath, { platform, fs });
    } catch {
      // expected: no junction to replace (a fresh directory, or one removed by hand)
    }
    linkDir(path.resolve(dir, relativeTarget), linkPath, { platform, fs });
    return;
  }
  const temp = path.join(dir, `.${name}.tmp`);
  try {
    fs.unlinkSync(temp);
  } catch {
    // expected: no leftover temporary symlink from an interrupted swap
  }
  fs.symlinkSync(relativeTarget, temp);
  fs.renameSync(temp, linkPath);
}

module.exports = {
  POINTERS_FILE,
  POINTER_NAMES,
  linkDir,
  isLink,
  unlinkDir,
  linkFile,
  readPointers,
  writePointer,
};
