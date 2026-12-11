'use strict';

const fs = require('fs');
const path = require('path');

// The ONE canonical managed-runtime reader (same bounded reader the repair-lane resolver uses).
const { readInstalledRuntimeMetadata } = require('@memda/shared/managed-runtime.js');

// ── Every node_modules npm could write ──────────────────────────────────────────────────────────
//
// `npm install`/`npm rebuild` run with a WORKSPACE MEMBER as cwd do not write `<cwd>/node_modules`.
// npm walks up to the nearest ancestor whose `package.json` declares a `workspaces` glob that matches
// cwd and reifies THAT root's `node_modules` instead ("Removing non-directory <root>/node_modules").
// When that root's `node_modules` is a symlink into a shared install (a common layout when several
// checkouts share one dependency forest), npm deletes the symlink and writes a real tree — and writes
// through the link's target — so every later `require` in this and every other checkout that shared it
// fails. The shared/foreign guard must therefore inspect EVERY node_modules npm could write, not only
// `<cwd>/node_modules`.
//
// Extracted from lib/memda-native-health.js (which re-exports `inspectMemdaNodeModules`) so the file
// stays under its frozen size ceiling and the inspection is reusable and independently testable.

/** Minimal local copy of the module's canonical realpath helper (no cross-module state). */
function safeRealpath(value) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value);
  } catch {
    /* expected: a path that no longer resolves has no realpath -- callers treat the empty string as
       "not a symlink"; this mirrors the helper the module was extracted from */
  }
  return '';
}

/** One `workspaces` glob segment: `*` matches any run of non-`/` characters. */
function workspacesGlobSegmentMatches(pattern, value) {
  if (!pattern.includes('*')) return pattern === value;
  const escaped = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^/]*');
  return new RegExp(`^${escaped}$`).test(value);
}

/** Does one `workspaces` glob match the `/`-joined relative path `rel`? `**` spans segments. */
function workspacesGlobMatches(glob, rel) {
  const pattern = String(glob).replace(/\/+$/, '').split('/');
  const parts = rel.split('/');
  const walk = (gi, pi) => {
    if (gi === pattern.length) return pi === parts.length;
    if (pattern[gi] === '**') {
      for (let skip = pi; skip <= parts.length; skip += 1) {
        if (walk(gi + 1, skip)) return true;
      }
      return false;
    }
    if (pi === parts.length) return false;
    return workspacesGlobSegmentMatches(pattern[gi], parts[pi]) && walk(gi + 1, pi + 1);
  };
  return walk(0, 0);
}

/** The `workspaces` globs a manifest declares, as a flat list of non-empty strings. */
function declaredWorkspaceGlobs(manifest) {
  const raw = manifest && typeof manifest === 'object' ? manifest.workspaces : null;
  const globs = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.packages) ? raw.packages : []);
  return globs.filter((glob) => typeof glob === 'string' && glob.length > 0);
}

/**
 * Read one directory's own manifest through the SAME bounded reader the repair-lane resolver already
 * uses (no new sync fs call site in this module), returning the parsed JSON or `null` when the leaf is
 * absent, unreadable, oversized or not JSON — i.e. "this directory declares no workspaces".
 */
function readManifestJson(dir) {
  let admitted;
  try {
    admitted = readInstalledRuntimeMetadata(dir);
  } catch {
    /* expected: an absent/unreadable/oversized manifest or a non-directory simply declares no
       workspaces -- the workspace walk treats it as "keep looking for the checkout boundary" */
    return null;
  }
  try {
    return JSON.parse(admitted.bytes.toString('utf8'));
  } catch {
    /* expected: a manifest that is present but not JSON declares no workspaces */
    return null;
  }
}

/**
 * The nearest ancestor of `cwd` (exclusive) whose `package.json` declares a `workspaces` glob that
 * matches `cwd` — i.e. the npm reification root a Dependency command run in `cwd` would write.
 * Stops at the filesystem root or the enclosing `.git` boundary (a linked worktree's `.git` is a
 * FILE, and `safeRealpath` resolves either shape). Returns `null` when `cwd` is not a workspace
 * member, so a bare scratch directory keeps the legacy "<cwd>/node_modules only" contract.
 */
function discoverWorkspaceRoot(cwd) {
  const target = path.resolve(cwd);
  let dir = path.dirname(target);
  while (true) {
    const rel = path.relative(dir, target);
    if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const manifest = readManifestJson(dir);
      const relPosix = rel.split(path.sep).join('/');
      if (declaredWorkspaceGlobs(manifest).some((glob) => workspacesGlobMatches(glob, relPosix))) return dir;
    }
    if (safeRealpath(path.join(dir, '.git')) !== '') return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Inspect ONE directory's own `node_modules` for symlink / foreign-target damage. */
function inspectNodeModulesAt(root) {
  const nodeModulesPath = path.join(root, 'node_modules');
  const rootRealpath = safeRealpath(root) || root;
  const expectedRealpath = path.join(rootRealpath, 'node_modules');
  let stat = null;
  try { stat = fs.lstatSync(nodeModulesPath); } catch {
    /* expected: an absent node_modules simply has no lstat -- `exists` stays false, not an error */
  }
  const exists = !!stat;
  const symlink = !!(stat && stat.isSymbolicLink());
  const realpath = exists ? (safeRealpath(nodeModulesPath) || nodeModulesPath) : '';
  const ownedByMemdaDir = !exists || realpath === expectedRealpath;
  return {
    path: nodeModulesPath,
    realpath,
    exists,
    symlink,
    ownedByMemdaDir,
    shared: exists && !ownedByMemdaDir,
  };
}

function inspectMemdaNodeModules(cwd) {
  const root = path.resolve(cwd);
  const workspaceRoot = discoverWorkspaceRoot(root);
  // `<cwd>` first (its fields keep the historical top-level shape), then the enclosing npm workspace
  // root npm would reify instead. `shared` is true if ANY writable root is shared/foreign.
  const roots = workspaceRoot === null ? [root] : [root, workspaceRoot];
  const inspections = roots.map(inspectNodeModulesAt);
  const primary = inspections[0];
  return {
    path: primary.path,
    realpath: primary.realpath,
    exists: primary.exists,
    symlink: primary.symlink,
    ownedByMemdaDir: primary.ownedByMemdaDir,
    shared: inspections.some((inspection) => inspection.shared),
    workspace_root: workspaceRoot,
    roots: inspections,
  };
}

module.exports = {
  inspectMemdaNodeModules,
  inspectNodeModulesAt,
  discoverWorkspaceRoot,
  workspacesGlobMatches,
  workspacesGlobSegmentMatches,
  declaredWorkspaceGlobs,
  readManifestJson,
  safeRealpath,
};
