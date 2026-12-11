'use strict';

// Small, pure filesystem helpers the classifier and the remover share. Nothing
// here deletes anything (every delete goes through lib/remove.js).

const fs = require('node:fs');
const path = require('node:path');

const { ROUND_RE, WALK_BOUND } = require('./constants');

/** realpathSync, or null when the path does not exist / cannot be resolved. */
function realpathOrNull(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    // expected: the candidate vanished between listing and resolution, or is unreadable.
    return null;
  }
}

/** True when `child` is `parent` or lies under it (both absolute, both resolved). */
function isUnderOrEqual(child, parent) {
  if (child === parent) return true;
  return child.startsWith(parent + path.sep);
}

/**
 * Compile a basename glob (`*` only) to an anchored RegExp. `--protect` globs and
 * DEFAULT_PROTECT_GLOBS use this; the denied roots use their own prefix rule.
 */
function globToRe(glob) {
  const escaped = String(glob).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

/** The round-dir sort: round number descending, then suffix descending (newest first). */
function compareRounds(a, b) {
  const ma = ROUND_RE.exec(a);
  const mb = ROUND_RE.exec(b);
  const na = ma ? Number(ma[1]) : -1;
  const nb = mb ? Number(mb[1]) : -1;
  if (na !== nb) return nb - na;
  const sa = ma ? ma[2] : '';
  const sb = mb ? mb[2] : '';
  if (sa < sb) return 1;
  if (sa > sb) return -1;
  return 0;
}

/**
 * "bytes = apparent size from an lstat walk (blocks x 512), not following
 * symlinks". Returns `{ bytes, bounded }`; `bounded` true when the walk hit the bound
 * (the total is then a lower bound).
 */
function apparentBytes(root, maxEntries = WALK_BOUND) {
  let total = 0;
  let count = 0;
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch {
      // expected: a raced deletion under a tree we are measuring -- skip the entry.
      continue;
    }
    total += (stat.blocks || 0) * 512;
    count += 1;
    if (count > maxEntries) return { bytes: total, bounded: true };
    if (stat.isDirectory()) {
      let names;
      try {
        names = fs.readdirSync(current);
      } catch {
        // expected: EACCES on a directory inside the tree -- count the inode, skip its children.
        continue;
      }
      for (const name of names) stack.push(path.join(current, name));
    }
  }
  return { bytes: total, bounded: false };
}

/**
 * The newest mtime (ms) under `root`, bounded. Returns `{ mtime, bounded }`;
 * `mtime` is null for an empty/missing tree; `bounded` true means "treat as young".
 */
function boundedNewestMtime(root, maxEntries = WALK_BOUND) {
  let newest = null;
  let count = 0;
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch {
      // expected: raced deletion -- skip.
      continue;
    }
    count += 1;
    if (count > maxEntries) return { mtime: newest, bounded: true };
    if (newest === null || stat.mtimeMs > newest) newest = stat.mtimeMs;
    if (stat.isDirectory()) {
      let names;
      try {
        names = fs.readdirSync(current);
      } catch {
        // expected: EACCES -- the directory's own mtime is already counted.
        continue;
      }
      for (const name of names) stack.push(path.join(current, name));
    }
  }
  return { mtime: newest, bounded: false };
}

/**
 * The newest mtime (ms) of any entry BELOW `root` -- files and subdirectories,
 * but never `root` itself (its mtime is set by `git worktree add` and by git's own
 * bookkeeping, the contamination). Subtree names in `exclude` are skipped whole
 * (never counted, never descended). Bounded like every other walk.
 *
 * Returns `{ mtime, bounded }`; `mtime` is null for an empty tree.
 */
function newestEntryMtime(root, maxEntries = WALK_BOUND, exclude = []) {
  const excluded = new Set(exclude);
  let newest = null;
  let count = 0;
  const stack = [];
  const pushChildren = (dir) => {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      // expected: EACCES on a directory inside the tree -- its own mtime was counted, skip children.
      return;
    }
    for (const name of names) {
      if (excluded.has(name)) continue;
      stack.push(path.join(dir, name));
    }
  };
  pushChildren(root);
  while (stack.length > 0) {
    const current = stack.pop();
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch {
      // expected: raced deletion -- skip the entry.
      continue;
    }
    count += 1;
    if (count > maxEntries) return { mtime: newest, bounded: true };
    if (newest === null || stat.mtimeMs > newest) newest = stat.mtimeMs;
    if (stat.isDirectory()) pushChildren(current);
  }
  return { mtime: newest, bounded: false };
}

/** The true mtime (ms) of an entry, or null when it does not exist. */
function mtimeMsOrNull(target) {
  try {
    return fs.lstatSync(target).mtimeMs;
  } catch {
    // expected: the entry vanished -- no signal.
    return null;
  }
}

module.exports = {
  realpathOrNull,
  isUnderOrEqual,
  globToRe,
  compareRounds,
  apparentBytes,
  boundedNewestMtime,
  newestEntryMtime,
  mtimeMsOrNull,
};
