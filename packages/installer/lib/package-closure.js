'use strict';

// package-closure.js -- the thin installer's PACK-TIME runtime closure.
//
// The packed tarball ships `files: ["bin/", "lib/", "README.md"]`, but several of those files
// statically `require` modules that live OUTSIDE the package: a checkout reaches them through `..`
// (`../../shared/platform/process-tree.js`), and the export either keeps that relative
// spelling or rewrites it to the workspace package name the destination resolves through
// node_modules (`@memda/shared/platform/fs-replace.js`).
// An installed tarball has no sibling checkout and no `@memda/*` dependency, so both spellings are a
// `MODULE_NOT_FOUND` at the first load (reproduced: `create-memda --help` -> lib/source.js ->
// `../../shared/network/egress-proxy`).
//
// This module is the analyzer bin/pack-release.js runs on the SOURCE package before it packs: it finds
// every static `require(<string literal>)` reachable from the package's shipped files, classifies it,
// and -- for the edges that resolve outside the package -- names the file that must be VENDORED into
// the staged copy and the replacement specifier that reaches it there. It writes nothing itself and
// reads only through the `fs` it is handed (`data in / data out`): the caller owns the staging copy,
// the git query and the rewrite. Nothing here runs at the installed package's run time.
//
// Classification (a refusal names the requiring file:line, the specifier and why):
//   * `node:` and Node builtins                                   -> ok, left alone.
//   * a relative specifier resolving INSIDE the package directory  -> ok, left alone.
//   * a relative specifier resolving OUTSIDE the package directory -> VENDORED (see below).
//   * a workspace package specifier (`@memda/<name>/<subpath>`)    -> VENDORED, resolved through the
//     checkout root's own `workspaces` globs and each member's manifest `name` (never a layout
//     literal: the tools checkout has no such edge and no `workspaces`, so this is export-only).
//   * a bare npm specifier that resolves to nothing in the checkout -> refused (the package has no
//     dependencies, and a dependency it did not declare must never be silently dropped).
//   * a non-literal `require(<expr>)`                              -> refused unless it is the one
//     run-time engine lookup (see COMPUTED_REQUIRE below).
//   * an absolute specifier                                        -> refused.
//
// VENDORED: the resolved file is copied to the staged package at `vendor/<path relative to the
// checkout root>`, so the copy keeps its position relative to every other vendored file, and the
// specifier in the requiring file is rewritten to the relative path of that copy. A vendored file
// carries its extension (`egress-proxy.js`), so Node resolves exactly the same module it resolved in
// the checkout. Two vendored files keep their own relative edges unchanged (their structure is
// preserved); only an edge that CROSSES the package/vendor boundary is rewritten.
//
// APPROVED PUBLIC INPUTS: a vendored file must be TRACKED by git in the checkout (`tracked`, the
// caller's `git ls-files`), so a stray untracked or ignored file in the tree can never be shipped.
// If an outside-package edge is found and the caller could not supply the checkout root/tracked set,
// the pack is refused rather than silently shipping a broken closure.

const nodeFs = require('node:fs');
const nodeModule = require('node:module');
const nodePath = require('node:path');

// The staging subdirectory that holds vendored copies, and the only entry pack-release adds to the
// STAGED manifest's `files` (the source manifest's `files` is still checked exactly).
const VENDOR_DIR = 'vendor';
// The package's own shipped directories (its manifest `files` entries that are directories).
const ENTRY_DIRS = Object.freeze(['bin', 'lib']);
// The extensions that can carry a `require`, and every extension a staged file may have.
const SOURCE_EXTENSIONS = Object.freeze(['.js', '.cjs']);
const WALK_EXTENSIONS = Object.freeze(['.js', '.cjs', '.json']);
// Node's own require resolution order past the exact name (`.node` native addons excluded: the thin
// installer never loads one, and a native addon is a dependency the package does not declare).
const RESOLVE_SUFFIXES = Object.freeze(['.js', '.json']);
const INDEX_BASENAMES = Object.freeze(['index.js', 'index.json']);

// COMPUTED_REQUIRE: a non-literal require is permitted only where the source says so with a
// `// pack-closure: runtime-require` comment on the call's line or the line above it (today: the
// run-time core-engine lookup in lib/plugins.js, which loads a file of the INSTALLED core, never a
// package member). Any other `require(<expr>)` is refused: a member
// reached only through one is invisible to this walk, so the closure would silently be smaller than
// what the package loads.
const RUNTIME_REQUIRE_MARKER = 'pack-closure: runtime-require';

// A `/` can START a regex literal only after an operator or opening bracket -- enough to stop a `//`
// inside a regex literal from reading as a comment (the same rule the migrator's own walk uses).
const REGEX_AFTER = new Set(['=', '(', ',', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '^', '~', '<', '>']);

const BUILTIN_SET = new Set(nodeModule.builtinModules || []);

function isSpaceChar(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\v' || ch === '\f';
}

function isWordChar(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_' || ch === '$';
}

/** Whether a specifier names a Node builtin (with or without the `node:` prefix). */
function isBuiltin(spec) {
  if (typeof nodeModule.isBuiltin === 'function') return nodeModule.isBuiltin(spec);
  return typeof spec === 'string' && (spec.startsWith('node:') || BUILTIN_SET.has(spec));
}

// The index just past the string/template literal opening at `start` (backslash escapes honoured).
function skipQuoted(text, start) {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === '\\') { i += 2; continue; }
    if (text[i] === quote) return i + 1;
    if (quote !== '`' && text[i] === '\n') return i + 1; // unterminated single/double string
    i += 1;
  }
  return i;
}

// The index just past the regex literal opening at `start`, or `start` when this `/` is a bare slash.
function skipRegex(text, start) {
  let i = start + 1;
  let inClass = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '\n') return start; // a regex literal cannot span a line
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) return i + 1;
    i += 1;
  }
  return start;
}

// Blank the CONTENTS of a literal (between its delimiters, which stay in place) so a `require(...)`
// inside a string or template reads as spaces while every offset into the original survives. Comments
// are blanked the same way, so the returned text is the code with no literals or comments to confuse
// the `require` scan -- the caller reads the specifier back out of the ORIGINAL source at the offset.
function maskSource(source) {
  const text = String(source);
  const out = text.split('');
  const blank = (from, to) => { for (let k = from; k < to && k < out.length; k += 1) if (out[k] !== '\n') out[k] = ' '; };
  let canStartRegex = true;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '/' && next === '/') { let j = i; while (j < text.length && text[j] !== '\n') j += 1; blank(i, j); i = j; continue; }
    if (ch === '/' && next === '*') {
      let j = i + 2;
      while (j < text.length && !(text[j] === '*' && text[j + 1] === '/')) j += 1;
      const end = Math.min(j + 2, text.length);
      blank(i, end); i = end; canStartRegex = true; continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = skipQuoted(text, i);
      blank(i + 1, end - 1); // keep both delimiters; blank the body
      i = end; canStartRegex = false; continue;
    }
    if (ch === '/' && canStartRegex) {
      const end = skipRegex(text, i);
      if (end > i) { blank(i + 1, end - 1); i = end; canStartRegex = false; continue; }
    }
    if (isSpaceChar(ch)) { i += 1; continue; }
    if (isWordChar(ch) || ch === ')' || ch === ']') { canStartRegex = false; i += 1; continue; }
    canStartRegex = REGEX_AFTER.has(ch);
    i += 1;
  }
  return out.join('');
}

function nextNonSpace(text, from) {
  for (let i = from; i < text.length; i += 1) if (!isSpaceChar(text[i])) return i;
  return null;
}

// The string literal beginning at the quote `text[start]`, or null when it is unterminated on its line.
function readStringLiteral(text, start) {
  const quote = text[start];
  let value = '';
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') { value += text[i + 1] || ''; i += 2; continue; }
    if (ch === quote) return { value, end: i + 1 };
    if (ch === '\n') return null;
    value += ch;
    i += 1;
  }
  return null;
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) if (text[i] === '\n') line += 1;
  return line;
}

// The whole source line containing `index`, without its newline.
function lineTextAt(text, index) {
  const start = text.lastIndexOf('\n', Math.max(0, index - 1)) + 1;
  const end = text.indexOf('\n', index);
  return text.slice(start, end === -1 ? text.length : end);
}

/** The nearest ancestor of `fromDir` (inclusive) holding a `.git` entry, or null. */
function findCheckoutRoot(fromDir, fs = nodeFs) {
  let dir = nodePath.resolve(fromDir);
  for (;;) {
    if (fs.existsSync(nodePath.join(dir, '.git'))) return dir;
    const parent = nodePath.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// The checkout root's workspace members by manifest `name` -> absolute dir, from the root manifest's
// own `workspaces` globs (only a trailing `/*` glob is resolved; anything else is ignored, never
// guessed). No layout name is spelled here: the tools checkout declares no `workspaces`, so this map
// is empty there and a bare specifier is refused, while the OSS export declares `packages/*`.
function readWorkspaceDirs(checkoutRoot, fs = nodeFs) {
  const map = new Map();
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(nodePath.join(checkoutRoot, 'package.json'), 'utf8'));
  } catch {
    return map; // HANDLE: no root manifest -> no workspace members to resolve against
  }
  const globs = Array.isArray(manifest && manifest.workspaces)
    ? manifest.workspaces
    : (manifest && manifest.workspaces && Array.isArray(manifest.workspaces.packages) ? manifest.workspaces.packages : []);
  for (const glob of globs) {
    if (typeof glob !== 'string' || !glob.endsWith('/*')) continue;
    const base = nodePath.join(checkoutRoot, glob.slice(0, -2));
    let entries;
    try {
      entries = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      continue; // HANDLE: a glob whose directory is absent names no member
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const child = JSON.parse(fs.readFileSync(nodePath.join(base, entry.name, 'package.json'), 'utf8'));
        if (child && typeof child.name === 'string') map.set(child.name, nodePath.join(base, entry.name));
      } catch {
        continue; // HANDLE: a member without a readable manifest is not a resolvable package name
      }
    }
  }
  return map;
}

/** True when `target` names an existing regular file. */
function isFile(target, fs) {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false; // expected: a candidate that is not the resolved file
  }
}

// Resolve a base path the way Node's require does for a relative/absolute path: the exact name, then
// `.js`/`.json`, then `index.js`/`index.json` inside it.
function resolveFilePath(base, fs) {
  const candidates = [base, ...RESOLVE_SUFFIXES.map((suffix) => base + suffix), ...INDEX_BASENAMES.map((name) => nodePath.join(base, name))];
  for (const candidate of candidates) if (isFile(candidate, fs)) return nodePath.resolve(candidate);
  return null;
}

function isInside(dir, file) {
  const rel = nodePath.relative(dir, file);
  return rel === '' || (!rel.startsWith('..') && !nodePath.isAbsolute(rel));
}

function toPosix(rel) {
  return rel.split(nodePath.sep).join('/');
}

// Every file under `dir` (recursively) whose extension is in `extensions`, absolute and sorted. A
// missing directory is no files (the caller derives the dirs from the manifest `files`).
function walkFiles(dir, extensions, fs) {
  const found = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue; // HANDLE: an absent/unreadable directory contributes no files
    }
    for (const entry of entries) {
      const abs = nodePath.join(current, entry.name);
      if (entry.isDirectory()) stack.push(abs);
      else if (entry.isFile() && extensions.some((ext) => entry.name.endsWith(ext))) found.push(abs);
    }
  }
  return found.sort();
}

// The staged path of a closure member, relative to the STAGING root (the package root): a package
// file keeps its package-relative path, a vendored file is prefixed with VENDOR_DIR/.
function stagedPathOf(abs, pkgDir, checkoutRoot) {
  if (isInside(pkgDir, abs)) return toPosix(nodePath.relative(pkgDir, abs));
  return `${VENDOR_DIR}/${toPosix(nodePath.relative(checkoutRoot, abs))}`;
}

// The relative specifier that reaches `targetStaged` from `fromStaged`, always `./`-prefixed.
function relativeSpecifier(fromStaged, targetStaged) {
  const rel = nodePath.posix.relative(nodePath.posix.dirname(fromStaged), targetStaged);
  return rel.startsWith('.') ? rel : `./${rel}`;
}

function refusalMessage(packageDir, refusals) {
  const lines = refusals.map((r) => `  ${r.file}:${r.line} require(${JSON.stringify(r.spec)}) -- ${r.reason}`);
  return `refusing: ${packageDir} does not carry its own runtime closure:\n${lines.join('\n')}`;
}

/**
 * Analyze the runtime closure of the package at `packageDir`.
 *
 * @param {object} options
 * @param {string} options.packageDir the package directory (the staged copy mirrors it at its root)
 * @param {object} [options.fs] fs to read through (never written)
 * @param {string[]} [options.dirs] the package's own shipped source directories
 * @param {string[]} [options.extensions] extensions treated as closure entries
 * @param {string|null} [options.checkoutRoot] the dir holding `.git` (for the tracked query + the
 *   vendor path base); required only when an edge resolves outside the package
 * @param {Set<string>|null} [options.tracked] checkout-root-relative POSIX paths `git ls-files`
 *   reports; required (with `checkoutRoot`) the moment an outside-package edge appears
 * @param {Map<string,string>|null} [options.workspaceDirs] manifest name -> dir; derived from the
 *   checkout root's `workspaces` when omitted
 * @returns {{ ok: true, vendored: object[], rewrites: object[], files: string[] } | { ok: false, refusals: object[] }}
 */
function analyze({ packageDir, fs = nodeFs, dirs = ENTRY_DIRS, extensions = WALK_EXTENSIONS, checkoutRoot = null, tracked = null, workspaceDirs = null } = {}) {
  const pkgDir = nodePath.resolve(packageDir);
  const refusals = [];
  const files = new Set();
  const vendored = new Map(); // absolute source path -> staged path
  const rewrites = [];
  const queue = [];

  for (const dir of dirs) for (const file of walkFiles(nodePath.join(pkgDir, dir), extensions, fs)) queue.push(file);

  let workspaces = workspaceDirs;
  const workspaceMap = () => {
    if (workspaces === null) workspaces = checkoutRoot ? readWorkspaceDirs(checkoutRoot, fs) : new Map();
    return workspaces;
  };
  let trackedSet = tracked;

  // Resolve one specifier against the requiring file; returns { target, reason } -- target null means
  // the edge is refused with `reason`.
  const resolveEdge = (fromFile, spec) => {
    if (spec.startsWith('.')) {
      const target = resolveFilePath(nodePath.resolve(nodePath.dirname(fromFile), spec), fs);
      if (!target) return { target: null, reason: 'no file resolves to this relative specifier' };
      if (isInside(pkgDir, target)) return { target, reason: null };
      if (!checkoutRoot) return { target: null, reason: 'an outside-package file must be vendored, but no checkout root was found (no .git above the package)' };
      if (!isInside(checkoutRoot, target)) return { target: null, reason: `resolves outside the checkout root ${checkoutRoot}` };
      if (toPosix(nodePath.relative(checkoutRoot, target)).split('/').includes('node_modules')) return { target: null, reason: 'resolves into node_modules, which the package does not declare as a dependency' };
      if (!trackedSet) return { target: null, reason: 'an outside-package file must be git-tracked, but the caller supplied no tracked-file set' };
      const rel = toPosix(nodePath.relative(checkoutRoot, target));
      if (!trackedSet.has(rel)) return { target: null, reason: `is not tracked by git in ${checkoutRoot} (untracked or ignored)` };
      return { target, reason: null };
    }
    if (spec.startsWith('/')) return { target: null, reason: 'an absolute specifier cannot be vendored' };
    if (isBuiltin(spec)) return { target: null, builtin: true };
    const slash = spec.indexOf('/');
    const name = spec.startsWith('@') ? spec.slice(0, spec.indexOf('/', slash + 1)) : spec.slice(0, slash === -1 ? spec.length : slash);
    const subpath = spec.slice(name.length + 1);
    const wsDir = workspaceMap().get(name);
    if (wsDir && subpath.length > 0) {
      const target = resolveFilePath(nodePath.join(wsDir, subpath), fs);
      if (!target || !isInside(wsDir, target)) return { target: null, reason: `names workspace package ${name} but resolves to no file inside it` };
      if (!checkoutRoot) return { target: null, reason: `names workspace package ${name}, which must be vendored, but no checkout root was found` };
      if (!trackedSet) return { target: null, reason: `names workspace package ${name}, which must be git-tracked, but the caller supplied no tracked-file set` };
      const rel = toPosix(nodePath.relative(checkoutRoot, target));
      if (!trackedSet.has(rel)) return { target: null, reason: `names ${name}/${subpath}, which is not tracked by git in ${checkoutRoot}` };
      return { target, reason: null };
    }
    return { target: null, reason: 'a bare npm specifier the package does not declare as a dependency' };
  };

  const isMarkedComputed = (source, file, lineIndex, argText, lineStart) => {
    const line = lineTextAt(source, lineIndex);
    const above = lineStart === null ? '' : lineTextAt(source, Math.max(0, lineStart - 1));
    return line.includes(RUNTIME_REQUIRE_MARKER) || above.includes(RUNTIME_REQUIRE_MARKER);
  };

  while (queue.length > 0) {
    const file = queue.shift();
    if (files.has(file)) continue;
    files.add(file);
    if (!SOURCE_EXTENSIONS.some((ext) => file.endsWith(ext))) continue;
    let source;
    try {
      source = fs.readFileSync(file, 'utf8');
    } catch (error) {
      refusals.push({ file: toPosix(nodePath.relative(pkgDir, file)), line: 0, spec: '', reason: `cannot read: ${error && error.message}` });
      continue;
    }
    const masked = maskSource(source);
    const call = /\brequire(?:\.resolve)?\s*\(/g;
    let match;
    while ((match = call.exec(masked)) !== null) {
      const openParen = match.index + match[0].length - 1;
      const first = nextNonSpace(masked, openParen + 1);
      const pkgRelFile = isInside(pkgDir, file) ? toPosix(nodePath.relative(pkgDir, file)) : stagedPathOf(file, pkgDir, checkoutRoot);
      const line = lineOf(masked, match.index);
      if (first === null) continue;
      const quote = source[first];
      if (quote === "'" || quote === '"') {
        const literal = readStringLiteral(source, first);
        if (literal == null) continue;
        const { target, reason, builtin } = resolveEdge(file, literal.value);
        if (builtin) continue;
        if (!target) {
          refusals.push({ file: pkgRelFile, line, spec: literal.value, reason });
          continue;
        }
        if (!files.has(target)) queue.push(target);
        if (!isInside(pkgDir, target)) vendored.set(target, stagedPathOf(target, pkgDir, checkoutRoot));
        // A specifier must be rewritten when it does not survive the move: a relative edge that CROSSES
        // the package/vendor boundary, or any non-relative specifier (a workspace package name, which
        // resolves through node_modules the staged copy does not have). Two relative edges between two
        // files on the same side keep their relationship, so they are left byte-for-byte alone.
        const crossesBoundary = isInside(pkgDir, file) !== isInside(pkgDir, target);
        if (crossesBoundary || !literal.value.startsWith('.')) {
          const fromStaged = isInside(pkgDir, file) ? pkgRelFile : stagedPathOf(file, pkgDir, checkoutRoot);
          const to = relativeSpecifier(fromStaged, stagedPathOf(target, pkgDir, checkoutRoot));
          if (to !== literal.value) rewrites.push({ file: fromStaged, start: first, end: literal.end, from: literal.value, to });
        }
      } else {
        const argText = masked.slice(first, masked.indexOf(')', first) === -1 ? masked.length : masked.indexOf(')', first)).trim();
        if (!isMarkedComputed(source, file, match.index, argText, masked.lastIndexOf('\n', match.index - 1) + 1)) {
          refusals.push({ file: pkgRelFile, line, spec: argText, reason: 'a non-literal require: the walk cannot follow it (mark a run-time lookup with the guard shape or the marker comment)' });
        }
      }
    }
  }

  if (refusals.length > 0) return { ok: false, refusals };
  return {
    ok: true,
    vendored: [...vendored.entries()]
      .map(([source, path]) => ({ source, path }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    rewrites: rewrites.sort((a, b) => (a.file === b.file ? a.start - b.start : a.file < b.file ? -1 : 1)),
    files: [...files].sort(),
  };
}

module.exports = {
  analyze,
  findCheckoutRoot,
  readWorkspaceDirs,
  refusalMessage,
  maskSource,
  readStringLiteral,
  resolveFilePath,
  stagedPathOf,
  relativeSpecifier,
  VENDOR_DIR,
  ENTRY_DIRS,
  SOURCE_EXTENSIONS,
  WALK_EXTENSIONS,
  RUNTIME_REQUIRE_MARKER,
  isBuiltin,
};
