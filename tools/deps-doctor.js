#!/usr/bin/env node
'use strict';

// Zero-runtime-dependency dependency-satisfaction checker.
// Verifies a package directory's node_modules satisfies its package.json
// `dependencies` (and reports on `optionalDependencies`), offline, fast.
// Node core modules only — no npm, no network, no third-party packages.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

// ---------------------------------------------------------------------------
// Vendored semver-range subset (hand-rolled; NOT the `semver` package).
// Supports: exact versions, ^x.y.z, ~x.y.z, >=, >, <=, <, wildcards
// (x / x.y / * / x / X), hyphen ranges "a - b", and "||" unions of those.
// Anything else is reported back as unsupported so callers can skip it
// rather than guess.
// ---------------------------------------------------------------------------

const FULL_VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

function parseVersion(v) {
  const m = FULL_VERSION_RE.exec(String(v).trim());
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] || null };
}

// Compare two parsed versions. Numeric on [major,minor,patch]; when the
// triple is equal, a prerelease tag on `a` sorts before the same triple
// without one (and vice versa). Two prerelease tags at an equal triple are
// treated as equal — full prerelease ordering is not needed here.
function compareParsed(a, b) {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  if (a.pre && !b.pre) return -1;
  if (!a.pre && b.pre) return 1;
  return 0;
}

const WILDCARD_RE = /^(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/;

function isWild(tok) {
  return tok === undefined || tok === 'x' || tok === 'X' || tok === '*';
}

// Parse a single (non-"||", non-hyphen) atomic range token into a
// {test(installedParsed) -> bool} matcher, or null if unsupported.
function parseAtomic(tok) {
  if (tok === '*' || tok === '') {
    return () => true;
  }
  if (tok.startsWith('>=')) {
    const v = parseVersion(tok.slice(2));
    if (!v) return null;
    return (p) => compareParsed(p, v) >= 0;
  }
  if (tok.startsWith('<=')) {
    const v = parseVersion(tok.slice(2));
    if (!v) return null;
    return (p) => compareParsed(p, v) <= 0;
  }
  if (tok.startsWith('>')) {
    const v = parseVersion(tok.slice(1));
    if (!v) return null;
    return (p) => compareParsed(p, v) > 0;
  }
  if (tok.startsWith('<')) {
    const v = parseVersion(tok.slice(1));
    if (!v) return null;
    return (p) => compareParsed(p, v) < 0;
  }
  if (tok.startsWith('^')) {
    const v = parseVersion(tok.slice(1));
    if (!v) return null;
    let lower, upper;
    if (v.major > 0) {
      lower = { major: v.major, minor: v.minor, patch: v.patch, pre: v.pre };
      upper = { major: v.major + 1, minor: 0, patch: 0, pre: null };
    } else if (v.minor > 0) {
      lower = { major: 0, minor: v.minor, patch: v.patch, pre: v.pre };
      upper = { major: 0, minor: v.minor + 1, patch: 0, pre: null };
    } else {
      lower = { major: 0, minor: 0, patch: v.patch, pre: v.pre };
      upper = { major: 0, minor: 0, patch: v.patch + 1, pre: null };
    }
    return (p) => compareParsed(p, lower) >= 0 && compareParsed(p, upper) < 0;
  }
  if (tok.startsWith('~')) {
    const v = parseVersion(tok.slice(1));
    if (!v) return null;
    const lower = { major: v.major, minor: v.minor, patch: v.patch, pre: v.pre };
    const upper = { major: v.major, minor: v.minor + 1, patch: 0, pre: null };
    return (p) => compareParsed(p, lower) >= 0 && compareParsed(p, upper) < 0;
  }
  const wm = WILDCARD_RE.exec(tok);
  if (wm) {
    const [, majorTok, minorTok, patchTok] = wm;
    if (isWild(majorTok)) return () => true;
    const major = +majorTok;
    if (isWild(minorTok)) {
      const lower = { major, minor: 0, patch: 0, pre: null };
      const upper = { major: major + 1, minor: 0, patch: 0, pre: null };
      return (p) => compareParsed(p, lower) >= 0 && compareParsed(p, upper) < 0;
    }
    const minor = +minorTok;
    if (isWild(patchTok)) {
      const lower = { major, minor, patch: 0, pre: null };
      const upper = { major, minor: minor + 1, patch: 0, pre: null };
      return (p) => compareParsed(p, lower) >= 0 && compareParsed(p, upper) < 0;
    }
    // Fully specified x.y.z with no wildcard token — exact match.
    const v = { major, minor, patch: +patchTok, pre: null };
    return (p) => compareParsed(p, v) === 0 && !p.pre;
  }
  const exact = parseVersion(tok);
  if (exact) {
    return (p) => compareParsed(p, exact) === 0 && (p.pre || null) === (exact.pre || null);
  }
  return null;
}

// Parse one "||" alternative (may be a hyphen range) into a matcher, or
// null if unsupported.
function parseAlternative(alt) {
  const trimmed = alt.trim();
  if (trimmed === '') return () => true;
  const hyphenMatch = /^(\S+)\s+-\s+(\S+)$/.exec(trimmed);
  if (hyphenMatch) {
    const from = parseVersion(hyphenMatch[1]);
    const to = parseVersion(hyphenMatch[2]);
    if (!from || !to) return null;
    return (p) => compareParsed(p, from) >= 0 && compareParsed(p, to) <= 0;
  }
  if (/\s/.test(trimmed)) return null; // compound "a b" (AND) ranges: unsupported.
  return parseAtomic(trimmed);
}

// Returns { supported: boolean, satisfies: boolean }.
function checkRange(installedVersion, spec) {
  const p = parseVersion(installedVersion);
  if (!p) return { supported: true, satisfies: false };
  const alts = String(spec).split('||');
  const matchers = [];
  for (const alt of alts) {
    const matcher = parseAlternative(alt);
    if (!matcher) return { supported: false, satisfies: false };
    matchers.push(matcher);
  }
  return { supported: true, satisfies: matchers.some((m) => m(p)) };
}

// ---------------------------------------------------------------------------
// Resolution + checking
// ---------------------------------------------------------------------------

function resolveInstalledVersion(pkgDir, name) {
  let dir = path.resolve(pkgDir);
  for (;;) {
    const candidate = path.join(dir, 'node_modules', name, 'package.json');
    try {
      const raw = fs.readFileSync(candidate, 'utf8');
      const j = JSON.parse(raw);
      if (j && typeof j.version === 'string') return j.version;
      return null;
    } catch (e) {
      // not found / unreadable / unparseable here — walk up to the parent's
      // node_modules (mirrors Node's hoisted-install resolution).
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function computeManifestHash(dependencies, optionalDependencies) {
  const entries = [
    ...Object.entries(dependencies),
    ...Object.entries(optionalDependencies),
  ].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

function checkDeps(pkgDir, opts = {}) {
  const started = process.hrtime.bigint();
  const manifestPath = path.join(pkgDir, 'package.json');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (e) {
    throw new Error(`unable to read ${manifestPath}: ${e.message}`);
  }

  const dependencies = manifest.dependencies || {};
  const optionalDependencies = manifest.optionalDependencies || {};
  // devDependencies are checked exactly like dependencies, but only on request
  // (the manifest hash below stays dependencies + optionalDependencies).
  const devDependencies = opts.includeDev ? manifest.devDependencies || {} : {};

  const missing = [];
  const invalid = [];
  const skipped = [];

  for (const [name, wanted] of [...Object.entries(dependencies), ...Object.entries(devDependencies)]) {
    const found = resolveInstalledVersion(pkgDir, name);
    if (found === null) {
      missing.push({ name, wanted });
      continue;
    }
    const result = checkRange(found, wanted);
    if (!result.supported) {
      skipped.push({ name, reason: 'unsupported-spec' });
      continue;
    }
    if (!result.satisfies) {
      invalid.push({ name, wanted, found });
    }
  }

  for (const [name, wanted] of Object.entries(optionalDependencies)) {
    const found = resolveInstalledVersion(pkgDir, name);
    if (found === null) {
      skipped.push({ name, reason: 'optional-absent' });
      continue;
    }
    const result = checkRange(found, wanted);
    if (!result.supported) {
      skipped.push({ name, reason: 'unsupported-spec' });
      continue;
    }
    if (!result.satisfies) {
      skipped.push({ name, reason: 'optional-invalid' });
    }
  }

  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;

  return {
    ok: missing.length === 0 && invalid.length === 0,
    pkg: manifest.name || path.basename(path.resolve(pkgDir)),
    manifestHash: computeManifestHash(dependencies, optionalDependencies),
    missing,
    invalid,
    skipped,
    elapsedMs,
  };
}

// The package dirs a gate depends on, relative to a checkout root.
//
// Every entry is derived from a STATIC `__dirname` walk rather than spelled as a
// bare directory name, so each resolves against whatever layout THIS tree uses
// instead of a name that may not exist here. In tools each walk below resolves
// to the same literal as before; `''` is the checkout root itself and never moves.
//
// What the layout TABLE (./lib-repo-layout.js#projectDirs) adds on top of that is membership: a
// project a tree does not carry has no entry. That is the same question as "is the directory there",
// which this file asks directly -- it keeps its zero-dependency contract (node core modules
// only, packages/agent/tests-integration/deps-doctor.test.js scans every import here for it), so it never
// imports the table. A project that is not in the tree therefore contributes no entry at all
// rather than naming a directory the destination does not have.
const REPO_ROOT = path.resolve(__dirname, '..');
const TREE_SUBS = [
  '',
  path.relative(REPO_ROOT, path.resolve(__dirname, '..', 'packages', 'ctm')),
  path.relative(REPO_ROOT, path.resolve(__dirname, '..', 'packages', 'agent')),
  path.relative(REPO_ROOT, path.resolve(__dirname, '..', 'packages', 'shared')),
  path.relative(REPO_ROOT, path.resolve(__dirname, '..', 'packages', 'installer')),
  path.relative(REPO_ROOT, path.resolve(__dirname, '..', 'ctm-relay')),
  // The relay edge package and its shared runtime: the `existsSync` filter below drops each of
  // them where the tree does not carry it (a staged snapshot can carry the source but no link to
  // its install, so loading `ws` then fails with MODULE_NOT_FOUND).
  path.relative(REPO_ROOT, path.resolve(__dirname, '..', 'plugins', 'relay')),
  path.relative(REPO_ROOT, path.resolve(__dirname, '..', 'packages', 'shared', 'relay-runtime')),
].filter((sub) => sub === '' || fs.existsSync(path.join(REPO_ROOT, sub)));

// ---------------------------------------------------------------------------
// Disposable-worktree dependency materialization
// ---------------------------------------------------------------------------

// A disposable worktree (staged snapshot, --merged-tree, nightly, landing train) carries TRACKED
// files only: node_modules is untracked, so module resolution is BORROWED from the live checkout. A
// wholesale `ln -s <live>/<sub>/node_modules <wt>/<sub>/node_modules` is right for external
// packages but wrong for an in-repo `file:` dependency -- that link resolves into LIVE source, so
// the gate would exercise bytes it never claimed to test (e.g. another package's runtime).
//
// So: borrow wholesale only when the manifest declares no in-repo directory `file:` dependency;
// otherwise mirror node_modules entry by entry and REBIND every in-repo `file:` dependency to the
// target tree's own directory. Nothing is ever written into the source checkout, and a tree the
// target does not carry is skipped, never fatal.

const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'];

function readManifest(pkgDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  } catch (e) {
    return null;
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch (e) {
    return false;
  }
}

function realpathOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch (e) {
    return null;
  }
}

// The DECLARED in-repo dependencies of a manifest: a rebind requirement (a directory the target
// tree must resolve to its own copy) or a tracked tarball (nothing to rebind). A declared directory
// is a requirement whether or not it is present, so an absence is REPORTED rather than filtered away
// and silently satisfied by live source. A name that could escape node_modules, or a target outside
// the tree being materialized, is rejected instead of becoming a link.
//
// There are TWO spellings that pin in-repo code, and both are rebind requirements. `file:` is the
// single-dependency spelling. `workspaces` is the set spelling: npm materializes each member as a
// symlink in node_modules (`node_modules/@memda/shared -> ../packages/shared`), so a BORROWED
// node_modules leaves it pointing at the SOURCE checkout -- the disposable worktree then resolves
// `@memda/*` into live source, exactly the "the gate exercises bytes it never claimed to test"
// failure the `file:` branch exists to prevent (a parity check expected the live checkout's shim dir
// while the child it spawned ran with the worktree's). Reading only
// `file:` is why a workspace repo took the wholesale-borrow path.
const TARBALL_RE = /\.(?:tgz|tar|tar\.gz)$/i;
const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;

// The shared name/containment gate for both spellings: push the accepted pair into `dirs`, or record
// why it was rejected. `present: false` is still pushed, so the caller reports a missing target.
function acceptLocalDep(dirs, rejected, name, dir, targetRoot, stat) {
  if (name.includes('..') || !PACKAGE_NAME_RE.test(name)) {
    rejected.push({ name, dir, reason: 'unsafe-package-name' });
    return;
  }
  const rel = path.relative(targetRoot, dir);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    rejected.push({ name, dir, reason: 'not-inside-target-tree' });
    return;
  }
  // Lexical containment is not enough: a tracked symlink can still resolve to outside code.
  const realDir = realpathOrNull(dir);
  const realRoot = realpathOrNull(targetRoot);
  if (realDir && realRoot) {
    const relReal = path.relative(realRoot, realDir);
    if (relReal === '' || relReal.startsWith('..') || path.isAbsolute(relReal)) {
      rejected.push({ name, dir, reason: 'realpath-escapes-target-tree' });
      return;
    }
  }
  dirs.push({ name, dir, present: !!(stat && stat.isDirectory()) });
}

// The npm workspace patterns a manifest declares: the array form, or the `{ packages: [...] }` one.
function workspacePatterns(manifest) {
  const w = manifest && manifest.workspaces;
  const list = Array.isArray(w) ? w : (w && Array.isArray(w.packages) ? w.packages : []);
  return list.filter((p) => typeof p === 'string' && p.length > 0);
}

// Expand one workspace pattern (`packages/*`) under `baseDir`, one path segment at a time so a `*`
// never crosses `/`. Directory entries only; no dot-directories. Node core only.
function expandWorkspacePattern(baseDir, pattern) {
  const segments = String(pattern).split('/').filter((s) => s !== '' && s !== '.');
  let dirs = [baseDir];
  for (const segment of segments) {
    const next = [];
    for (const dir of dirs) {
      if (segment === '*') {
        let entries = [];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch (e) {
          entries = []; /* expected: an unreadable workspace directory has no members to rebind */
        }
        for (const entry of entries) {
          if (entry.isDirectory() && !entry.name.startsWith('.')) next.push(path.join(dir, entry.name));
        }
      } else {
        const candidate = path.join(dir, segment);
        if (isDir(candidate)) next.push(candidate);
      }
    }
    dirs = next;
  }
  return dirs;
}

// The npm workspace members of a manifest as { name, dir }: the SET spelling of an in-repo
// dependency. A member directory with no readable package.json, or no `name`, pins nothing, so it is
// skipped rather than becoming a missing target.
function workspaceLocalDeps(pkgDir, manifest) {
  const members = [];
  const seen = new Set();
  for (const pattern of workspacePatterns(manifest)) {
    for (const dir of expandWorkspacePattern(pkgDir, pattern)) {
      if (seen.has(dir)) continue;
      seen.add(dir);
      const member = readManifest(dir);
      if (!member || typeof member.name !== 'string' || member.name.length === 0) continue;
      members.push({ name: member.name, dir });
    }
  }
  return members;
}

function declaredLocalDeps(pkgDir, manifest, targetRoot) {
  const dirs = [];
  const rejected = [];
  const declaredNames = new Set();
  for (const field of DEP_FIELDS) {
    for (const [name, spec] of Object.entries((manifest && manifest[field]) || {})) {
      if (typeof spec !== 'string' || !spec.startsWith('file:')) continue;
      const dir = path.resolve(pkgDir, spec.slice('file:'.length));
      if (TARBALL_RE.test(dir)) continue;
      let stat = null;
      try {
        stat = fs.statSync(dir);
      } catch (e) {
        stat = null;
      }
      if (stat && stat.isFile()) continue;
      declaredNames.add(name);
      acceptLocalDep(dirs, rejected, name, dir, targetRoot, stat);
    }
  }
  // Workspace members are the same rebind requirement as `file:` directories. A name an explicit
  // `file:` dependency already declared keeps that spelling (and its own verdict).
  for (const member of workspaceLocalDeps(pkgDir, manifest)) {
    if (declaredNames.has(member.name)) continue;
    declaredNames.add(member.name);
    let stat = null;
    try {
      stat = fs.statSync(member.dir);
    } catch (e) {
      stat = null; /* expected: an absent member is reported as a missing target below */
    }
    acceptLocalDep(dirs, rejected, member.name, member.dir, targetRoot, stat);
  }
  return { dirs, rejected };
}

// The ONE per-package-dir dependency verdict, or null when the dir carries no package.json (which is
// not a package dir at all -- `--tree` skips it rather than calling it satisfied or failing).
function subVerdict(root, sub, opts = {}) {
  const pkgDir = path.join(root, sub);
  if (!fs.existsSync(path.join(pkgDir, 'package.json'))) return null;
  return checkDeps(pkgDir, opts);
}

// Does <root>/<sub>'s install satisfy the manifest that dir carries? The SAME check `--tree` reports
// (`subVerdict` -> checkDeps), reduced to a yes/no plus the names it could not resolve, so the
// materializer's choice of source can never disagree with the gate's own verdict about that tree.
function subDepsOk(root, sub, { includeDev = true } = {}) {
  let verdict;
  try {
    verdict = subVerdict(root, sub, { includeDev });
  } catch (e) {
    // An unreadable/unparseable manifest is not a satisfied install, and a PLAN must not die on it:
    // report it as unsatisfied (the caller then borrows the fallback source, or falls back to today's
    // source-absent/unchanged behaviour). checkDeps' own throw is still what `--tree` reports.
    console.error(`deps-doctor: ${e.message}`);
    return { ok: false, missing: [] };
  }
  if (!verdict) return { ok: true, missing: [] };
  return {
    ok: verdict.ok,
    missing: [...verdict.missing.map((m) => m.name), ...verdict.invalid.map((i) => i.name)],
  };
}

// Pure planning: { links, mirror, rebinds, conversions, skipped, missingTargets, rejected, stale } --
// no filesystem writes, so a test can assert the exact links a worktree would get.
//
// The source is chosen PER TREE. A committing worktree can carry a PARTIAL set of
// installs -- only the trees somebody linked by hand -- and one source for all of them then skips the
// rest with `source-absent`, failing the deps phase although the canonical checkout holds a complete
// install for each tree. So: use `source` for a tree whose
// own install satisfies its manifest; else `fallbackSource` (the canonical checkout) for that tree
// when IT does; else `source`, exactly as before. `fallbackSource: null` -- the default, and every
// pre-existing caller -- reproduces the previous plan byte for byte, because the check is only consulted
// when a fallback is offered.
function planWorktreeDeps({ source, fallbackSource = null, target, subs = TREE_SUBS }) {
  const links = [];
  const mirror = [];
  const rebinds = [];
  const conversions = [];
  const skipped = [];
  const missingTargets = [];
  const rejected = [];
  const stale = [];

  for (const sub of subs) {
    let src = source;
    let borrow = {};
    if (fallbackSource) {
      const here = isDir(path.join(source, sub, 'node_modules'))
        ? subDepsOk(source, sub)
        : { ok: false, missing: [] };
      if (!here.ok && isDir(path.join(fallbackSource, sub, 'node_modules')) && subDepsOk(fallbackSource, sub).ok) {
        src = fallbackSource;
        borrow = { fallback: true, reason: here.missing[0] || 'source-absent' };
      }
    }
    const srcNm = path.join(src, sub, 'node_modules');
    if (!isDir(srcNm)) {
      skipped.push({ sub, reason: 'source-absent' });
      continue;
    }
    const dstPkg = path.join(target, sub);
    if (!isDir(dstPkg)) {
      skipped.push({ sub, reason: 'target-absent' });
      continue;
    }
    const dstNm = path.join(dstPkg, 'node_modules');
    const declared = declaredLocalDeps(dstPkg, readManifest(dstPkg), target);
    const localDeps = declared.dirs;
    for (const bad of declared.rejected) rejected.push({ sub, ...bad });
    for (const dep of localDeps) {
      if (!dep.present) missingTargets.push({ sub, name: dep.name, dir: dep.dir });
    }

    // An OLDER materializer left node_modules as ONE link to the source install. When the tree
    // declares an in-repo directory dependency, convert it -- unlinking the LINK itself, never a
    // real directory and never through it into the source install -- into the mirror below.
    let existing = null;
    try {
      existing = fs.lstatSync(dstNm);
    } catch (e) {
      existing = null;
    }
    if (existing) {
      let real = null;
      let srcReal = null;
      try {
        real = fs.realpathSync(dstNm);
        srcReal = fs.realpathSync(srcNm);
      } catch (e) {
        real = null;
        srcReal = null;
      }
      if (existing.isSymbolicLink() && real && srcReal && real === srcReal && localDeps.length > 0) {
        conversions.push({ sub, dst: dstNm });
      } else if (!existing.isSymbolicLink() && localDeps.length > 0) {
        // A real directory here may be an earlier call's mirror: verify its declared local
        // dependencies still resolve to THIS tree before calling it materialized.
        for (const dep of localDeps) {
          const link = path.join(dstNm, ...dep.name.split('/'));
          const real = realpathOrNull(link);
          const want = realpathOrNull(dep.dir);
          if (!real || !want || real !== want) stale.push({ sub, name: dep.name, link });
        }
        if (!stale.some((s) => s.sub === sub)) {
          skipped.push({ sub, reason: 'already-materialized' });
          continue;
        }
      } else {
        skipped.push({ sub, reason: 'already-materialized' });
        continue;
      }
    }

    const byName = new Map(localDeps.map((d) => [d.name, d.dir]));
    if (localDeps.length === 0) {
      links.push({ sub, dst: dstNm, src: srcNm, wholesale: true, ...borrow });
      continue;
    }

    mirror.push(sub);
    for (const entry of fs.readdirSync(srcNm)) {
      const srcEntry = path.join(srcNm, entry);
      if (entry.startsWith('@') && isDir(srcEntry)) {
        for (const member of fs.readdirSync(srcEntry)) {
          const name = `${entry}/${member}`;
          links.push({ sub, name, dst: path.join(dstNm, entry, member), src: byName.get(name) || path.join(srcEntry, member), ...borrow });
        }
        continue;
      }
      links.push({ sub, name: entry, dst: path.join(dstNm, entry), src: byName.get(entry) || srcEntry, ...borrow });
    }
    // A `file:` dependency the source install never carried still belongs in the worktree.
    for (const [name, dir] of byName) {
      if (links.some((l) => l.sub === sub && l.name === name)) continue;
      links.push({ sub, name, dst: path.join(dstNm, ...name.split('/')), src: dir, ...borrow });
    }
    for (const [name, dir] of byName) {
      rebinds.push({ sub, name, dst: path.join(dstNm, ...name.split('/')), src: dir });
    }
  }
  return { links, mirror, rebinds, conversions, skipped, missingTargets, rejected, stale };
}

function materializeWorktreeDeps({ source, fallbackSource = null, target, subs = TREE_SUBS }) {
  const realSource = realpathOrNull(source);
  const realTarget = realpathOrNull(target);
  if (realSource && realTarget && realSource === realTarget) {
    throw new Error(`refusing to materialize a tree onto itself: ${realTarget}`);
  }
  const plan = planWorktreeDeps({ source, fallbackSource, target, subs });
  if (plan.rejected.length) {
    const why = plan.rejected.map((r) => `${r.sub}:${r.name} (${r.reason})`).join(', ');
    throw new Error(`refusing an unsafe in-repo file: dependency: ${why}`);
  }
  if (plan.stale.length) {
    const why = plan.stale.map((s) => `${s.sub}:${s.name} (${s.link})`).join(', ');
    throw new Error(`already-materialized dependency link is not this tree's own source: ${why}`);
  }
  if (plan.missingTargets.length) {
    const names = plan.missingTargets.map((m) => `${m.sub}:${m.name} (${m.dir})`).join(', ');
    throw new Error(`in-repo file: dependency missing from the worktree: ${names}`);
  }
  for (const conversion of plan.conversions) {
    // Planning saw a symlink here; unlink removes ONLY that link.
    if (fs.lstatSync(conversion.dst).isSymbolicLink()) fs.unlinkSync(conversion.dst);
  }
  for (const link of plan.links) {
    fs.mkdirSync(path.dirname(link.dst), { recursive: true });
    fs.symlinkSync(link.src, link.dst, isDir(link.src) ? 'dir' : 'file');
  }
  return plan;
}

// `npm ci --prefix <owner>` when <owner> carries a lockfile — the frozen install reinstates exactly
// the locked tree; `npm --prefix <owner> install --no-save` otherwise. <owner> is the checkout that
// really holds node_modules (a gate tree borrows it through a symlink). Never --ignore-scripts
// (native modules need their build), never without --no-save (a plain install rewrites
// package-lock.json in the main checkout), and never `install` where a lockfile exists (`install`
// PRUNES packages an install is missing — a borrowed-install incident).
//
// `{ treeRoot, remedyRoot }` relocates the prefix out of a THROWAWAY tree. The gate checks a
// staged snapshot under a temp dir, so the raw `npm ci --prefix <temp staged dir>` it printed named a
// directory that is gone by the time the agent reads the line. When `pkgDir` is inside
// `treeRoot` and `remedyRoot` is given, the same relative package dir is named under `remedyRoot`
// instead. Without `remedyRoot` (every other caller) the output is unchanged.
function remedyFor(pkgDir, { treeRoot = null, remedyRoot = null } = {}) {
  let dir = pkgDir;
  if (treeRoot && remedyRoot) {
    const rel = path.relative(treeRoot, pkgDir);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) dir = path.join(remedyRoot, rel);
  }
  const nodeModules = path.join(dir, 'node_modules');
  let owner = dir;
  if (fs.existsSync(nodeModules)) owner = path.dirname(fs.realpathSync(nodeModules));
  if (fs.existsSync(path.join(owner, 'package-lock.json'))) return `npm ci --prefix ${owner}`;
  return `npm --prefix ${owner} install --no-save`;
}

// ---------------------------------------------------------------------------
// --provision-missing: install a package dir that has a lockfile and NO install
// ---------------------------------------------------------------------------

// The frozen install argv tools/fleet-apply.js uses (`NPM_CI_ARGS`, ). COPIED, never imported:
// this file's contract is node core modules only (packages/agent/tests-integration/deps-doctor.test.js).
const NPM_CI_ARGS = Object.freeze(['ci', '--no-audit', '--no-fund']);
// The slowest package dir with network in front of it; the same 20-minute budget tools/fleet-apply.js
// gives each of its installs.
const PROVISION_TIMEOUT_MS = 20 * 60 * 1000;

// "Has a node_modules entry at all" — a real directory, a symlink (even a broken one) or a plain
// file all count. `fs.existsSync` alone would call a broken symlink ABSENT, and the difference is
// the whole safety property here: anything already at that path means `npm ci` would DELETE it first.
function hasNodeModulesEntry(pkgDir) {
  try {
    fs.lstatSync(path.join(pkgDir, 'node_modules'));
    return true;
  } catch (e) {
    return false;
  }
}

// Pure planning: the subs under `root` that carry a package-lock.json and no node_modules entry.
// A sub with no lockfile is not this mode's business (its install would not be frozen), and a sub
// that already has an install is never touched.
function planProvisionMissing(root, subs = TREE_SUBS) {
  const plan = [];
  for (const sub of subs) {
    const pkgDir = path.join(root, sub);
    if (!fs.existsSync(path.join(pkgDir, 'package-lock.json'))) continue;
    if (hasNodeModulesEntry(pkgDir)) continue;
    plan.push({ sub, pkgDir });
  }
  return plan;
}

// One `npm ci --no-audit --no-fund` in `pkgDir`. The npm binary is `npm` on PATH (this file
// resolves no npm anywhere else); a caller may name another one — the value a test injects.
function runNpmCi(pkgDir, { npmBin = 'npm', env = process.env } = {}) {
  const started = Date.now();
  const res = spawnSync(npmBin, [...NPM_CI_ARGS], {
    cwd: pkgDir,
    env,
    stdio: 'inherit',
    timeout: PROVISION_TIMEOUT_MS,
  });
  const code = Number.isInteger(res.status) ? res.status : 1;
  return { code, signal: res.signal || null, elapsedMs: Date.now() - started, error: res.error || null };
}

// Never throws: a failed install is DATA the caller reports (exit 1), and this runs from a landing
// path where a throw would take the whole runner down with it.
function provisionMissing(root, { subs = TREE_SUBS, npmBin = 'npm', env = process.env, run = runNpmCi, log = () => {} } = {}) {
  const results = [];
  for (const entry of planProvisionMissing(root, subs)) {
    log(`provisioning ${entry.sub || '.'} (lockfile present, no node_modules)`);
    const ran = run(entry.pkgDir, { npmBin, env });
    results.push({ sub: entry.sub, code: ran.code, ok: ran.code === 0 });
  }
  const failed = results.filter((r) => !r.ok).length;
  return { ok: failed === 0, results, provisioned: results.length - failed, failed };
}

// Checks every package dir under `root` that has a package.json (through the SAME subVerdict ->
// checkDeps pair planWorktreeDeps uses, so the two verdicts cannot diverge). Throws (like checkDeps)
// when one of those package.json files is unreadable.
function checkTree(root, { includeDev = true, remedyRoot = null } = {}) {
  const results = [];
  for (const sub of TREE_SUBS) {
    const pkgDir = path.join(root, sub);
    const verdict = subVerdict(root, sub, { includeDev });
    if (!verdict) continue;
    results.push({
      sub,
      pkgDir,
      ok: verdict.ok,
      missing: verdict.missing,
      invalid: verdict.invalid,
      remedy: remedyFor(pkgDir, { treeRoot: root, remedyRoot }),
    });
  }
  return { ok: results.every((r) => r.ok), results };
}

module.exports = {
  checkDeps,
  checkTree,
  checkRange,
  parseVersion,
  compareParsed,
  declaredLocalDeps,
  subDepsOk,
  planWorktreeDeps,
  materializeWorktreeDeps,
  NPM_CI_ARGS,
  hasNodeModulesEntry,
  planProvisionMissing,
  provisionMissing,
  remedyFor,
  TREE_SUBS,
};

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = { pkgDir: null, json: false, writeReport: null, dev: false, tree: null, materialize: false, source: null, fallbackSource: null, target: null, remedyRoot: null, provisionMissing: false, provisionRoot: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') {
      out.json = true;
    } else if (a === '--write-report') {
      out.writeReport = argv[++i];
    } else if (a === '--dev') {
      out.dev = true;
    } else if (a === '--tree') {
      out.tree = argv[++i] || null;
      out.treeFlag = true;
    } else if (a === '--remedy-root') {
      out.remedyRoot = argv[++i] || null;
    } else if (a === '--materialize') {
      out.materialize = true;
    } else if (a === '--source') {
      out.source = argv[++i] || null;
    } else if (a === '--fallback-source') {
      out.fallbackSource = argv[++i] || null;
    } else if (a === '--target') {
      out.target = argv[++i] || null;
    } else if (a === '--provision-missing') {
      out.provisionMissing = true;
      out.provisionRoot = argv[++i] || null;
    } else if (out.pkgDir === null) {
      out.pkgDir = a;
    }
  }
  return out;
}

// --provision-missing <root>: the frozen install for every package dir the tree carries a lockfile
// for but no install of. A merge delivers TRACKED files only, so a package dir main just gained
// arrives with a lockfile and no node_modules — and the gate BORROWS a dir's install from the live
// checkout (--materialize), so nothing would ever create it and the gate's deps phase fails until
// somebody runs npm ci by hand. One line per dir, then a summary; exit 0 when every
// attempted install succeeded (or none was needed), 1 otherwise.
function mainProvision(root) {
  const outcome = provisionMissing(root, { log: (line) => console.log(line) });
  for (const result of outcome.results) {
    const label = result.sub || '.';
    console.log(result.ok ? `provisioned ${label}` : `FAILED ${label} (${result.code})`);
  }
  console.log(`provision: ${outcome.provisioned} provisioned, ${outcome.failed} failed (${path.resolve(root)})`);
  return outcome.ok ? 0 : 1;
}

// --materialize --source <live checkout> [--fallback-source <canonical checkout>] --target
// <disposable worktree>: borrow each tree's install and rebind in-repo `file:` dependencies to the
// target tree (see planWorktreeDeps). A tree borrowed from the fallback source says so, and why, so a
// reader never has to guess which checkout the bytes came from.
function mainMaterialize(source, target, json, fallbackSource = null) {
  let plan;
  try {
    plan = materializeWorktreeDeps({ source, fallbackSource, target });
  } catch (e) {
    console.error(`deps-doctor: ${e.message}`);
    process.exit(2);
  }
  const incomplete = (reason) => ` (worktree copy incomplete: ${reason})`;
  if (json) {
    console.log(JSON.stringify(plan));
  } else {
    for (const link of plan.links) {
      if (link.wholesale) console.log(`deps: materialize ${link.sub || '.'} borrow ${link.src}${link.fallback ? incomplete(link.reason) : ''}`);
    }
    for (const sub of plan.mirror) {
      const rebinds = plan.rebinds.filter((r) => r.sub === sub);
      const count = plan.links.filter((l) => l.sub === sub).length;
      console.log(`deps: materialize ${sub} mirror ${count} link(s), ${rebinds.length} rebind(s)`);
      const borrowed = plan.links.find((l) => l.sub === sub && l.fallback);
      if (borrowed) console.log(`deps: materialize ${sub} borrow ${path.join(fallbackSource, sub, 'node_modules')}${incomplete(borrowed.reason)}`);
    }
    for (const conversion of plan.conversions) {
      console.log(`deps: materialize ${conversion.sub} converted a wholesale link into a rebinding mirror`);
    }
    for (const skip of plan.skipped) {
      console.log(`deps: materialize ${skip.sub || '.'} skipped (${skip.reason})`);
    }
  }
  process.exit(0);
}

function countDeps(pkgDir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  return [Object.keys(manifest.dependencies || {}).length, Object.keys(manifest.devDependencies || {}).length];
}

// --tree <root> [--remedy-root <dir>]: one line per checked dir; exit 0 all OK, 76 any FAIL, 2
// unreadable. `--remedy-root` only moves the printed remedy's prefix out of a throwaway tree
// (see remedyFor); without it every line is exactly what it was before.
function mainTree(root, remedyRoot = null) {
  let tree;
  try {
    tree = checkTree(root, { remedyRoot });
  } catch (e) {
    console.error(`deps-doctor: ${e.message}`);
    process.exit(2);
  }
  for (const r of tree.results) {
    const label = r.sub || '.';
    if (r.ok) {
      const [deps, dev] = countDeps(r.pkgDir);
      console.log(`deps: ${label} OK (${deps} deps, ${dev} dev)`);
      continue;
    }
    const parts = [];
    if (r.missing.length) parts.push(`missing ${r.missing.map((m) => `${m.name} (wanted ${m.wanted})`).join(', ')}`);
    if (r.invalid.length) parts.push(`invalid ${r.invalid.map((v) => `${v.name} (wanted ${v.wanted}, found ${v.found})`).join(', ')}`);
    console.log(`deps: ${label} FAIL ${parts.join('; ')}; remedy: ${r.remedy}`);
  }
  process.exit(tree.ok ? 0 : 76);
}

function main() {
  const { pkgDir, json, writeReport, dev, tree, treeFlag, materialize, source, fallbackSource, target, remedyRoot, provisionMissing: provisionFlag, provisionRoot } = parseArgs(process.argv.slice(2));
  if (materialize) {
    if (!source || !target) {
      console.error('usage: deps-doctor.js --materialize --source <live checkout> [--fallback-source <canonical checkout>] --target <worktree> [--json]');
      process.exit(2);
    }
    mainMaterialize(source, target, json, fallbackSource);
  }
  if (treeFlag) {
    if (!tree) {
      console.error('usage: deps-doctor.js --tree <root> [--remedy-root <dir>]');
      process.exit(2);
    }
    mainTree(tree, remedyRoot);
  }
  if (provisionFlag) {
    if (!provisionRoot) {
      console.error('usage: deps-doctor.js --provision-missing <root>');
      process.exit(2);
    }
    process.exit(mainProvision(provisionRoot));
  }
  if (!pkgDir) {
    console.error('usage: deps-doctor.js <pkgDir> [--dev] [--json] [--write-report <path>] | --tree <root> | --provision-missing <root>');
    process.exit(2);
  }

  let verdict;
  try {
    verdict = checkDeps(pkgDir, { includeDev: dev });
  } catch (e) {
    console.error(`deps-doctor: ${e.message}`);
    process.exit(2);
  }

  if (writeReport) {
    try {
      const report = {
        ...verdict,
        at: new Date().toISOString(),
        nodeVersion: process.version,
        abi: process.versions.modules,
      };
      fs.mkdirSync(path.dirname(writeReport), { recursive: true });
      fs.writeFileSync(writeReport, JSON.stringify(report, null, 2));
    } catch (e) {
      console.error(`deps-doctor: failed to write report: ${e.message}`);
    }
  }

  if (json) {
    console.log(JSON.stringify(verdict));
  } else {
    for (const m of verdict.missing) {
      console.log(`missing: ${m.name} (wanted ${m.wanted})`);
    }
    for (const inv of verdict.invalid) {
      console.log(`invalid: ${inv.name} (wanted ${inv.wanted}, found ${inv.found})`);
    }
    console.log(
      `${verdict.pkg}: ${verdict.ok ? 'OK' : 'FAIL'} — missing=${verdict.missing.length} ` +
        `invalid=${verdict.invalid.length} skipped=${verdict.skipped.length} ` +
        `(${verdict.elapsedMs.toFixed(2)}ms)`
    );
  }

  process.exit(verdict.ok ? 0 : 76);
}

if (require.main === module) {
  main();
}
