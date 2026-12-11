'use strict';

// Runtime lockfile lists come from the TREE's layout, never from a hard-coded per-package path.
//
// tools keeps one lockfile per project — the repo-root one plus one inside every first-level package
// directory the layout table names (`tools/lib-repo-layout.js projectDirs()`) — while the OSS/Memda
// export is an npm WORKSPACE: its root manifest declares `workspaces: ["packages/*"]`, there is exactly
// ONE root lockfile, and the per-package files the tools code used to spell do not exist there. Reading
// the tree instead of a literal keeps both layouts honest.
//
// Pure apart from `fs` reads of the root it is given, and it holds NO package directory name: every
// notion of "which directory is which project" stays with the caller (tools/lib-repo-layout.js).
//
// Vocabulary:
//   * a WORKSPACE tree declares a non-empty `workspaces` in its root manifest and therefore has exactly
//     one lockfile, at the root, which governs every workspace directory;
//   * otherwise a lockfile sits next to the package it governs (`<dir>/package-lock.json`) and the root
//     lockfile governs the repo root alone.

const fs = require('node:fs');
const path = require('node:path');

const ROOT_LOCKFILE = 'package-lock.json';
const MANIFEST = 'package.json';

function toPosix(p) { return String(p).split(path.sep).join('/'); }

/** `fs.existsSync` behind a name that says why the caller accepts a miss. */
function exists(p) {
  try { return fs.existsSync(p); } catch { return false; } // expected: an unreadable path is simply not there
}

/** The parsed root/package manifest of `dir`, or null when there is none / it is not an object. */
function readManifest(dir) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8'));
  } catch {
    return null; // expected: no manifest here, unreadable, or invalid JSON — not a package directory
  }
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

/** The `workspaces` globs a manifest declares, as a plain string list ([] when it declares none). */
function workspacePatterns(manifest) {
  const declared = manifest ? manifest.workspaces : null;
  const list = Array.isArray(declared)
    ? declared
    : (declared && Array.isArray(declared.packages) ? declared.packages : []);
  return list.filter((pattern) => typeof pattern === 'string' && pattern.length > 0);
}

/** True when the tree rooted at `root` declares workspaces in its own package.json. */
function isWorkspaceTree(root) {
  return workspacePatterns(readManifest(path.resolve(root))).length > 0;
}

/**
 * The workspace directories of a workspace tree, repo-relative and sorted: every directory a declared
 * glob names that carries its own package.json. A `<prefix>/*` glob is resolved by LISTING `<prefix>`
 * (the export's shape), a literal pattern is taken as written, and a prefix that is not there names no
 * directory (never an error).
 */
function workspaceDirectories(rootDir) {
  const dirs = [];
  for (const pattern of workspacePatterns(readManifest(rootDir))) {
    if (!pattern.endsWith('/*')) {
      const literal = pattern.replace(/\/+$/, '');
      if (literal && exists(path.join(rootDir, literal, MANIFEST))) dirs.push(literal);
      continue;
    }
    const base = pattern.slice(0, -2).replace(/\/+$/, '');
    let entries = [];
    try {
      entries = fs.readdirSync(path.join(rootDir, base), { withFileTypes: true });
    } catch {
      continue; // expected: a workspace prefix that is not there names no directory
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const rel = base ? `${base}/${entry.name}` : entry.name;
      if (exists(path.join(rootDir, rel, MANIFEST))) dirs.push(rel);
    }
  }
  return [...new Set(dirs)].sort();
}

/**
 * The repo-relative lockfiles that govern the package at absolute `packageDir`, in install order.
 *
 *   * workspace tree — the one root lockfile, when it exists (npm hoists every workspace dependency
 *     into it);
 *   * otherwise — `<packageDir>/package-lock.json` when it exists, then the root lockfile when it
 *     exists. A package directory IS the repo root for the root caller, so its only lockfile is the
 *     root one.
 */
function lockfilesFor(root, packageDir) {
  const rootDir = path.resolve(root);
  const dir = path.resolve(packageDir);
  const rootLock = path.join(rootDir, ROOT_LOCKFILE);
  if (isWorkspaceTree(rootDir)) return exists(rootLock) ? [ROOT_LOCKFILE] : [];
  const out = [];
  const rel = toPosix(path.relative(rootDir, dir));
  if (rel && rel !== '.' && !rel.startsWith('..')) {
    const own = `${rel}/${ROOT_LOCKFILE}`;
    if (exists(path.join(rootDir, own))) out.push(own);
  }
  if (exists(rootLock)) out.push(ROOT_LOCKFILE);
  return out;
}

/**
 * Every lockfile of the tree rooted at `root`, root first.
 *
 *   * workspace tree — the single root lockfile;
 *   * otherwise — the root lockfile plus `<dir>/package-lock.json` for every FIRST-LEVEL directory of
 *     the root that carries both a package.json and a package-lock.json, sorted by directory name.
 */
function repoLockfiles(root) {
  const rootDir = path.resolve(root);
  const out = [];
  if (exists(path.join(rootDir, ROOT_LOCKFILE))) out.push(ROOT_LOCKFILE);
  if (isWorkspaceTree(rootDir)) return out;
  let entries = [];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    entries = []; // expected: an unreadable root has no package directories to enumerate
  }
  const dirs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!exists(path.join(rootDir, entry.name, MANIFEST))) continue;
    if (!exists(path.join(rootDir, entry.name, ROOT_LOCKFILE))) continue;
    dirs.push(entry.name);
  }
  for (const dir of dirs.sort()) out.push(`${dir}/${ROOT_LOCKFILE}`);
  return out;
}

/**
 * The repo-relative package directories a lockfile governs.
 *
 *   * workspace tree — the root lockfile governs every workspace directory (the globs in the root
 *     manifest, resolved by listing). A nested lockfile in a workspace tree still governs only its own
 *     directory, exactly as in a non-workspace tree;
 *   * otherwise — a per-package lockfile governs its own directory, and the root lockfile governs `''`
 *     (the repo root) alone.
 */
function governedDirs(root, lockfile) {
  const rootDir = path.resolve(root);
  const rel = toPosix(String(lockfile == null ? '' : lockfile)).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!rel) return [];
  if (rel === ROOT_LOCKFILE) {
    return isWorkspaceTree(rootDir) ? workspaceDirectories(rootDir) : [''];
  }
  const dir = path.posix.dirname(rel);
  return dir === '.' || dir === '/' ? [''] : [dir];
}

module.exports = {
  ROOT_LOCKFILE,
  isWorkspaceTree,
  lockfilesFor,
  repoLockfiles,
  governedDirs,
};
