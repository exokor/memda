'use strict';

// Resolves the package-lock.json and the installed package directory for the browser-lib
// vendor generators (bin/vendor-browser-libs.js, bin/vendor-xterm.js) and their integrity
// test, in BOTH repository layouts:
//   tools:     packages/ctm/package-lock.json   (one lockfile per project)
//   memda-oss: <repo-root>/package-lock.json           (one hoisted npm-workspace lockfile)
//
// In the export the CTM project is packages/ctm/ inside an npm workspace, so its own
// directory holds no lockfile and its dependencies are hoisted to the repo-root
// node_modules. The lockfile is therefore <ctmRoot>/package-lock.json when present (tools
// today), else the nearest package-lock.json walking up toward the filesystem root and
// stopping at the first directory that carries a .git (the repository root). Lock rows are
// looked up by the workspace-relative key first (<rel from lockfile dir to ctmRoot>/
// node_modules/<pkg>, a non-hoisted install) and then the hoisted key
// (node_modules/<pkg>); the installed package dir is resolved by the same walk up, so a
// workspace whose deps npm hoisted to the repo root still binds.

const fs = require('node:fs');
const path = require('node:path');

function toPosix(p) {
  return p.split(path.sep).join('/');
}

// Locate the lockfile for ctmRoot: <ctmRoot>/package-lock.json if it exists, else the
// nearest package-lock.json walking UP, stopping at the filesystem root or the first
// directory containing .git. Returns { lockfile, dir }. Throws a message naming every path
// searched when none is found, so a missing lockfile anywhere up the chain fails closed.
function findLockfile(ctmRoot) {
  const searched = [];
  let dir = path.resolve(ctmRoot);
  for (;;) {
    const candidate = path.join(dir, 'package-lock.json');
    searched.push(candidate);
    if (fs.existsSync(candidate)) return { lockfile: candidate, dir };
    if (fs.existsSync(path.join(dir, '.git'))) break; // the repository root: stop here
    const parent = path.dirname(dir);
    if (parent === dir) break; // the filesystem root
    dir = parent;
  }
  throw new Error('no package-lock.json found for ' + ctmRoot + ' (searched: ' + searched.join(', ') + ')');
}

// A resolver bound to one CTM root. The lockfile walk is lazy, so requiring this module (or
// building a resolver) never touches the filesystem.
function createResolver(ctmRoot) {
  const root = path.resolve(ctmRoot);
  let located;
  const locate = () => located || (located = findLockfile(root));

  return {
    root,
    get lockfile() {
      return locate().lockfile;
    },
    read() {
      return JSON.parse(fs.readFileSync(locate().lockfile, 'utf8'));
    },
    // The lockfile row for pkg: the workspace-relative (non-hoisted) key first, then the
    // hoisted key. Returns undefined when neither row is present.
    row(lock, pkg) {
      const rel = toPosix(path.relative(locate().dir, root));
      const keys = [];
      if (rel && !rel.startsWith('..')) keys.push(rel + '/node_modules/' + pkg);
      keys.push('node_modules/' + pkg);
      for (const key of keys) {
        const found = lock.packages && lock.packages[key];
        if (found) return found;
      }
      return undefined;
    },
    // The installed package directory: <ctmRoot>/node_modules/<pkg>, then each ancestor's
    // node_modules up to the lockfile dir. Returns the primary (<ctmRoot>) path when the
    // package is installed nowhere, so callers keep reporting "not installed".
    installed(pkg) {
      const stop = locate().dir;
      for (let dir = root; ; ) {
        const candidate = path.join(dir, 'node_modules', pkg);
        if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
        if (dir === stop) break;
        const parent = path.dirname(dir);
        if (parent === dir || parent.length < stop.length) break;
        dir = parent;
      }
      return path.join(root, 'node_modules', pkg);
    },
  };
}

module.exports = { createResolver, findLockfile };
