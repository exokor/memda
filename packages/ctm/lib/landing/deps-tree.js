'use strict';
// A train tree whose manifest disagrees with the install it
// borrowed -----------------------------------------------------------------------------------------
//
// The gate builds a train worktree of TRACKED files and links `landing.cachePaths` (each package's
// node_modules) from the integrator checkout. When main's lockfile moves a package (e.g.
// `@playwright/test` "1.64.1" -> "1.59.1") and nobody re-installs that shared checkout, the train
// tree's manifest and the install it BORROWED disagree, and `tools/test-gate.sh`'s `deps` preflight
// FAILs in ~1 s (exit 76) on a mismatch that says nothing about the code under test. Every verify
// since held (`holdReason: unclassified_fail`) and the fence's validated tip V never advanced.
//
// The repair is a REUSABLE deps tree, keyed by the tree's own lockfile + workspace manifests:
//
//   * key      = sha256( root package-lock.json bytes ++ the dependency fields of the root manifest
//                and every workspace manifest ), truncated to 16 hex. The lockfile is the exact
//                install plan; the manifests are what that plan is asked to satisfy. That pair is the
//                minimal stable set — a change to either means the install must be redone, and
//                nothing else (scripts, engines, docs) does.
//   * location = `<git common dir>/landing/deps-trees/<key>/`, a DETACHED git worktree of the train
//                commit, `npm ci`-ed once and marked `.ready`.
//   * reuse    = a `.ready` marker means the tree is complete; its mtime is the LRU clock, touched on
//                every reuse. Only the newest `LAND_DEPS_TREES_MAX` (default 2) survive a successful
//                build; the rest are reaped (skipping any whose build lock is held).
//   * build    = under an exclusive `<key>.lock` (O_EXCL create, body = the builder's pid; a lock
//                whose pid is gone is taken over), bounded by the caller's timeout and abort signal. A
//                failed build is removed and reported — the gate then FAILs its `deps` phase exactly
//                as today (no new silent path).
//
// The train tree LINKS `cachePaths` from the deps tree, so the tree is tested against the install
// its own lockfile plans. The link is a LINK FARM, not one symlink per path: a deps tree's
// `node_modules` is a normal install whose `@memda/*` entries are npm WORKSPACE LINKS
// (`@memda/shared -> ../../packages/shared`). Symlinking the directory as a whole would make those
// workspace links resolve inside the DEPS TREE — the cross-package source as of the commit the tree
// was BUILT at, reused verbatim by every later tip until the lockfile changes. A verify would then
// exercise stale `@memda/*` code and pass or fail on something other than the tree under test.
//
// So a borrowed `node_modules` is materialised as a REAL directory holding one symlink per top-level
// entry:
//
//   * an ordinary dependency entry links to the deps tree's copy (`.bin`, `.package-lock.json`
//     included — their own relative targets, e.g. `../acorn/bin/acorn`, resolve through the farm);
//   * a WORKSPACE LINK — an entry that resolves inside `<deps>/packages/`, or whose name is one of
//     the root manifest's workspace packages — is re-spelled to point at the TRAIN's own workspace
//     dir through the same relative target npm wrote (`../../packages/shared`), so
//     `require('@memda/shared/…')` realpaths inside the train and the code under test is the train's;
//   * a SCOPE dir (`@types`, `@memda`) becomes a real dir with one link per package, so its entries
//     can differ between workspace and ordinary packages.
//
// Two deliberate divergences from the literal brief:
//
//   1. The deps tree is created with raw `git worktree add --detach --lock` rather than
//      `train.addTrainWorktree`, whose `prepareTrainDir` refuses any basename that is not `land-*`.
//   2. The link is done here, from the deps tree ALONE, rather than through
//      `train.linkCachePaths(dir, depsDir, …)`: that helper resolves `cacheSourceCandidates(sourceDir)`
//      as [mainWorktreeOf(sourceDir), sourceDir] — and the main worktree of a worktree of this repo
//      IS the integrator checkout, i.e. exactly the 1.64.1 install we are replacing.
//
// The lock is LOCAL (the header's `* build` line): the landing watcher's `rewake-watch.js` is an
// artificial HUB for the test-reach ratchet (its own closure is the whole lib/landing world), and
// requiring it here would make every test that reaches `gate.js` reach all of it — `tools/
// test-reach-lint.js` counts that as new hubs over its 25 % ceiling. O_EXCL + stale-pid takeover is
// four lines, so it lives here, and this module stays a leaf (builtins plus `../env-flags`).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { commonDir, revParse, runGitRaw } = require('./git');
const { linkDir, linkFile } = require('@memda/shared/platform/link-primitives.js'); // POSIX symlink / win32 junction-or-hardlink choice
const { intFlag } = require('../env-flags');

// Max READY deps trees kept after a successful build. Read through the sanctioned accessor (`intFlag`),
// default in source, never a plist/.env/.ctm.json entry.
const LAND_DEPS_TREES_MAX_DEFAULT = 2;
// The install's own bound when the caller names none; the gate passes its `DEP_MATERIALIZE_TIMEOUT_MS`.
const DEPS_TREE_TIMEOUT_MS = 20 * 60 * 1000;
const READY_MARKER = '.ready';
const LOCK_SUFFIX = '.lock';

function depsTreesMax() {
  return Math.max(0, intFlag('LAND_DEPS_TREES_MAX', LAND_DEPS_TREES_MAX_DEFAULT));
}

// `<git common dir>/landing/deps-trees` — beside the queue's own state, never inside a session tree.
// (The gate only reaches here while a gate runs; a unit test drives a TEMP repository, so the real
// landing directory is never touched by this module's tests.)
function depsTreesRoot(cwd) {
  return path.join(commonDir(cwd), 'landing', 'deps-trees');
}

function depsTreeDir(cwd, key) {
  return path.join(depsTreesRoot(cwd), key);
}

function lockPathFor(root, key) {
  return path.join(root, `${key}${LOCK_SUFFIX}`);
}

function readyPath(dir) {
  return path.join(dir, READY_MARKER);
}

// `stat` is "the path is there", never a throw: the whole module is a series of best-effort probes and
// a missing path is an ordinary answer, not an error.
async function pathExists(target) {
  try {
    await fs.promises.stat(target);
    return true;
  } catch (error) {
    return false; /* expected: an absent path is "not there", never a throw */
  }
}

// --- the key -------------------------------------------------------------------------------------

async function readJson(file) {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch (error) {
    return null; /* expected: an absent or unparseable JSON file is "no value", never a throw */
  }
}

// The four fields an install satisfies, keys sorted so two spellings of the same map hash equal.
async function dependencyFields(manifestPath) {
  const manifest = await readJson(manifestPath);
  if (!manifest) return '(unreadable)';
  const out = {};
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const value = manifest[field];
    out[field] = value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : {};
  }
  return JSON.stringify(out);
}

// One trailing `*` only (`packages/*`); a deeper pattern contributes nothing rather than a guess.
async function expandSingleGlob(treeDir, glob) {
  const pattern = String(glob).replace(/\/+$/, '');
  const star = pattern.indexOf('*');
  if (star === -1) return (await pathExists(path.join(treeDir, pattern, 'package.json'))) ? [pattern] : [];
  if (pattern.indexOf('*', star + 1) !== -1) return [];
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  let entries = [];
  try {
    entries = await fs.promises.readdir(path.join(treeDir, prefix), { withFileTypes: true });
  } catch (error) {
    return []; /* expected: the glob's prefix does not exist in this tree — no workspace manifests */
  }
  const dirs = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const rel = `${prefix}${entry.name}${suffix}`;
    if (await pathExists(path.join(treeDir, rel, 'package.json'))) dirs.push(rel);
  }
  return dirs;
}

// The workspace package dirs, from the root manifest's `workspaces` (array or `{packages: []}`),
// falling back to `packages/*` when the manifest declares none.
async function workspaceDirs(treeDir) {
  const root = (await readJson(path.join(treeDir, 'package.json'))) || {};
  const workspaces = root.workspaces;
  const globs = Array.isArray(workspaces)
    ? workspaces
    : (workspaces && Array.isArray(workspaces.packages) ? workspaces.packages : []);
  const patterns = globs.length ? globs : ['packages/*'];
  const dirs = new Set();
  for (const glob of patterns) for (const rel of await expandSingleGlob(treeDir, glob)) dirs.add(rel);
  return [...dirs].sort();
}

// The minimal stable key: the lockfile bytes plus the dependency fields of the root manifest and
// every workspace manifest, truncated to 16 hex.
async function depsTreeKey(treeDir) {
  const hash = crypto.createHash('sha256');
  hash.update('package-lock.json\0');
  try {
    hash.update(await fs.promises.readFile(path.join(treeDir, 'package-lock.json')));
  } catch (error) {
    hash.update('(no lockfile)'); /* expected: a tree with no lockfile is keyed by its manifests alone */
  }
  hash.update('\0');
  hash.update('package.json\0');
  hash.update(await dependencyFields(path.join(treeDir, 'package.json')));
  hash.update('\0');
  for (const rel of await workspaceDirs(treeDir)) {
    hash.update(`${rel}/package.json\0`);
    hash.update(await dependencyFields(path.join(treeDir, rel, 'package.json')));
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

// --- the lock (O_EXCL create, body = pid, stale takeover) -----------------------------------------

async function readLockText(lockPath) {
  try {
    return await fs.promises.readFile(lockPath, 'utf8');
  } catch (error) {
    return ''; /* expected: no lock file — an empty body parses to "no holder" */
  }
}

// The builder pid a lock body names (`<pid>\n`, or `<pid> <startTime>` if a future writer adds one).
function lockPid(text) {
  const match = /^\s*(\d+)/.exec(text == null ? '' : String(text));
  if (!match) return null;
  const pid = Number.parseInt(match[1], 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

// Is the pid live? ESRCH means gone (a stale lock); EPERM means alive but not ours — still a holder.
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === 'EPERM';
  }
}

// Take the lock by O_EXCL create. A held lock (its pid is live) returns false; a lock whose pid is
// gone is removed and the create retried once. Never blocks, never waits.
async function acquireLock(lockPath) {
  await fs.promises.mkdir(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let handle = null;
    try {
      handle = await fs.promises.open(lockPath, 'wx');
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = lockPid(await readLockText(lockPath));
      if (pid !== null && pidAlive(pid)) return false;
      try {
        await fs.promises.unlink(lockPath);
      } catch (unlinkError) {
        /* expected: another builder took over the stale lock between the read and this unlink; the
           retry below re-tests the file rather than trusting this removal */
      }
      continue;
    }
    try {
      await handle.writeFile(`${process.pid}\n`);
    } finally {
      await handle.close();
    }
    return true;
  }
  return false;
}

async function releaseLock(lockPath) {
  try {
    await fs.promises.unlink(lockPath);
  } catch (error) {
    /* expected: the lock is already gone (a crash-recovery path replaced it, or a double release) —
       there is nothing left to remove and no outcome depends on it */
  }
}

// --- the ready marker ----------------------------------------------------------------------------

async function readReady(dir) {
  return readJson(readyPath(dir));
}

async function writeReady(dir, record) {
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(readyPath(dir), `${JSON.stringify(record)}\n`);
}

// The LRU clock: `.ready`'s mtime, touched on every reuse.
async function touchReady(dir) {
  const stamp = new Date();
  try {
    await fs.promises.utimes(readyPath(dir), stamp, stamp);
  } catch (error) {
    /* expected: the marker vanished between the read and the touch — the next ensure rebuilds it */
  }
}

async function mtimeOf(file) {
  try {
    return (await fs.promises.stat(file)).mtimeMs;
  } catch (error) {
    return 0; /* expected: an unreadable marker sorts last */
  }
}

// --- linking the train tree from the deps tree ---------------------------------------------------

// The absolute path a deps-tree entry points at (following one symlink), so a workspace link can be
// told apart from an ordinary package dir by WHERE it resolves.
async function resolvedTarget(entry) {
  let link = null;
  try {
    link = await fs.promises.readlink(entry);
  } catch (error) {
    link = null; /* expected: an ordinary entry is not a symlink — it points at itself */
  }
  return link === null ? entry : path.resolve(path.dirname(entry), link);
}

// `<deps>/packages/<x>` (npm workspaces' layout) — the subpath a workspace entry resolves to, or null.
// A path that passes THROUGH a `node_modules` dir is a dependency, not a workspace package (a nested
// `packages/ctm/node_modules/left-pad` starts with `packages/` but is no workspace).
function workspaceSubpath(depsDir, target) {
  const rel = path.relative(depsDir, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const parts = rel.split(path.sep);
  if (parts[0] !== 'packages' || parts.length < 2) return null;
  return parts.includes('node_modules') ? null : rel;
}

// name -> workspace subpath, from the root manifest's workspaces and each manifest's `name`. The
// second way to recognise a workspace link when npm wrote it (an entry name npm hoisted from a
// workspace manifest, not necessarily a `packages/` path).
async function workspaceLinks(depsDir) {
  const map = new Map();
  for (const rel of await workspaceDirs(depsDir)) {
    const manifest = await readJson(path.join(depsDir, rel, 'package.json'));
    if (manifest && typeof manifest.name === 'string') map.set(manifest.name, rel);
  }
  return map;
}

// The workspace subpath an entry belongs to, by where it resolves FIRST and its name second.
async function workspaceSubpathFor(depsDir, srcNM, srcEntry, byName) {
  const byPath = workspaceSubpath(depsDir, await resolvedTarget(srcEntry));
  if (byPath) return byPath;
  return byName.get(path.relative(srcNM, srcEntry).split(path.sep).join('/')) || null;
}

// One link in the farm. A workspace entry points at the TRAIN's own workspace dir (the relative
// target npm wrote, re-anchored under the train); every other entry points at the deps tree's copy.
async function linkEntry(depsDir, trainDir, srcNM, srcEntry, dstEntry, byName) {
  const sub = await workspaceSubpathFor(depsDir, srcNM, srcEntry, byName);
  const target = sub ? path.relative(path.dirname(dstEntry), path.join(trainDir, sub)) : srcEntry;
  let stat = null;
  try {
    stat = await fs.promises.stat(srcEntry);
  } catch (error) {
    stat = null; /* expected: the install moved under us mid-farm — the entry is skipped */
  }
  try {
    if (stat && stat.isDirectory()) linkDir(target, dstEntry);
    else linkFile(target, dstEntry);
  } catch (error) {
    /* expected: a concurrent writer already created this entry — the existing one stands */
  }
}

// Does `p` resolve outside every one of `roots`? A link that does not resolve at all (a name only the
// other install carries) proves nothing and answers false.
async function resolvesOutside(p, roots) {
  let real = null;
  try {
    real = await fs.promises.realpath(p);
  } catch (error) {
    return false; /* expected: a broken link — not evidence of a borrow */
  }
  return !roots.some((root) => real === root || real.startsWith(root + path.sep));
}

// A REAL `node_modules` is not always tree-local. `train.js`'s
// `addTrainWorktree` -> `linkWorkspacePackages` shadows the checkout the train borrows from with ONE
// RELATIVE SYMLINK PER TOP-LEVEL ENTRY, inside a real directory the whole-dir `isSymbolicLink` rule
// cannot see. The farm was then a silent no-op and the train kept that checkout's install, so the
// `deps` phase failed on a mismatch the relink had claimed to repair. That shadow — and only it — is a
// borrow: every top-level entry is a symlink pointing outside the TRAIN (a `@scope` dir may be real,
// as `linkWorkspacePackages` makes one per workspace scope, so its members are asked too). A directory
// with a real top-level entry is a tree-local install, exactly as before, and an EMPTY one is too.
async function isBorrowShadow(dstNM, trainDir, depsDir) {
  // Realpath'd, both roots: a train under a symlinked path (macOS `/tmp` -> `/private/tmp`) would
  // otherwise never contain its own links, and a tree-local directory would read as a borrow.
  const roots = [];
  for (const root of [trainDir, depsDir]) {
    try {
      roots.push(await fs.promises.realpath(root));
    } catch (error) {
      roots.push(path.resolve(root)); /* expected: the deps tree was reaped under us — the resolved path still answers */
    }
  }
  let entries = [];
  try {
    entries = await fs.promises.readdir(dstNM, { withFileTypes: true });
  } catch (error) {
    return false; /* expected: unreadable — treat it as tree-local and leave the tree alone */
  }
  for (const entry of entries) {
    const pathname = path.join(dstNM, entry.name);
    if (entry.isSymbolicLink()) {
      if (await resolvesOutside(pathname, roots)) return true;
      continue;
    }
    if (!entry.isDirectory() || !entry.name.startsWith('@')) return false; // a real entry: a real install
    let members = [];
    try {
      members = await fs.promises.readdir(pathname, { withFileTypes: true });
    } catch (error) {
      members = []; /* expected: the scope dir vanished under us — nothing inside it left to judge */
    }
    for (const member of members) {
      if (member.isSymbolicLink() && (await resolvesOutside(path.join(pathname, member.name), roots))) return true;
    }
  }
  return false;
}

// Materialise ONE borrowed `node_modules` as a real dir with a link per top-level entry (the farm the
// header explains), so workspace links resolve inside the TRAIN and ordinary deps inside the deps
// tree. A borrow is replaced — the whole-directory symlink older materializers left, or the real-dir
// shadow `isBorrowShadow` recognises; a tree-local dir is never touched. Returns whether the path was
// farmed.
async function farmNodeModules(depsDir, trainDir, rel) {
  const srcNM = path.join(depsDir, rel);
  let srcStat = null;
  try {
    srcStat = await fs.promises.stat(srcNM);
  } catch (error) {
    return false; /* expected: this cache path is not populated in the deps tree — nothing to link */
  }
  if (!srcStat.isDirectory()) return false;

  const dstNM = path.join(trainDir, rel);
  let existing = null;
  try {
    existing = await fs.promises.lstat(dstNM);
  } catch (error) {
    existing = null; /* expected: no entry at this path yet */
  }
  if (existing && !existing.isSymbolicLink() && !(await isBorrowShadow(dstNM, trainDir, depsDir))) {
    return false; // a real dir is tree-local — never replaced
  }
  if (existing) {
    try {
      // `rm`, not `unlink`: a borrow may be a real dir (the shadow above), and `rm` removes the LINK
      // itself and never follows it into the shared install.
      await fs.promises.rm(dstNM, { recursive: true, force: true });
    } catch (error) {
      /* expected: a concurrent writer removed it between the lstat and the rm — the mkdir below
         still lands the farm, and the gate's own deps phase remains the verdict */
    }
  }
  await fs.promises.mkdir(dstNM, { recursive: true });

  const byName = await workspaceLinks(depsDir);
  let entries = [];
  try {
    entries = await fs.promises.readdir(srcNM, { withFileTypes: true });
  } catch (error) {
    return true; /* expected: the install vanished under us — an empty farm, and the gate decides */
  }
  for (const entry of entries) {
    const srcEntry = path.join(srcNM, entry.name);
    const dstEntry = path.join(dstNM, entry.name);
    let st = null;
    try {
      st = await fs.promises.lstat(srcEntry);
    } catch (error) {
      continue; /* expected: the entry vanished between readdir and lstat — skip it */
    }
    if (entry.name.startsWith('@') && st.isDirectory() && !st.isSymbolicLink()) {
      // A scope dir: keep ONE link per member, so a workspace member and an ordinary member differ.
      await fs.promises.mkdir(dstEntry, { recursive: true });
      let members = [];
      try {
        members = await fs.promises.readdir(srcEntry);
      } catch (error) {
        members = []; /* expected: the scope dir vanished mid-farm — an empty scope dir is harmless */
      }
      for (const member of members) {
        await linkEntry(depsDir, trainDir, srcNM, path.join(srcEntry, member), path.join(dstEntry, member), byName);
      }
      continue;
    }
    await linkEntry(depsDir, trainDir, srcNM, srcEntry, dstEntry, byName);
  }
  return true;
}

// One farm per cache path, from the deps tree ALONE (see the header for why `train.linkCachePaths` is
// not reused here — and for why the borrow is a farm, not a whole-directory symlink).
async function linkTreeFrom(depsDir, trainDir, cachePaths) {
  const linked = [];
  for (const rel of Array.isArray(cachePaths) ? cachePaths : []) {
    if (!rel) continue;
    if (await farmNodeModules(depsDir, trainDir, rel)) linked.push(rel);
  }
  return linked;
}

// --- build / reap --------------------------------------------------------------------------------

// `git worktree add --detach --lock` of the train HEAD into `dir`, then one bounded install. The
// caller's `run` is the shell runner (`train.runShell`), so a test drives this without npm/network.
async function buildDepsTree(trainDir, dir, { run, signal, timeoutMs = DEPS_TREE_TIMEOUT_MS } = {}) {
  let tip;
  try {
    tip = revParse(trainDir, 'HEAD');
  } catch (error) {
    return { ok: false, why: 'cannot resolve the train HEAD' };
  }
  await fs.promises.rm(dir, { recursive: true, force: true });
  await fs.promises.mkdir(path.dirname(dir), { recursive: true });
  const added = runGitRaw(trainDir, [
    'worktree', 'add', '--detach', '--lock', '--reason', `land deps ${path.basename(dir)}`, dir, tip,
  ]);
  if (added.status !== 0) {
    return { ok: false, why: `git worktree add exited ${added.status}`, tip };
  }
  const runner = run || require('./train').runShell;
  const hasLock = await pathExists(path.join(dir, 'package-lock.json'));
  const command = hasLock
    ? 'npm ci --no-audit --no-fund'
    : 'npm install --no-save --no-package-lock --no-audit --no-fund';
  const res = await runner(command, { cwd: dir, timeoutMs, signal });
  if (res.status !== 0 || res.error || res.timedOut || res.aborted) {
    const code = res.status === null || res.status === undefined ? '?' : res.status;
    return { ok: false, why: `install exited ${code}`, tip };
  }
  return { ok: true, tip };
}

// Unlock, remove, and make sure neither the directory nor a stale worktree admin entry survives.
async function reapDepsTree(cwd, dir) {
  try {
    runGitRaw(cwd, ['worktree', 'unlock', dir]);
  } catch (error) {
    /* expected: not locked (or the entry is already gone) — the removal below is what matters */
  }
  try {
    runGitRaw(cwd, ['worktree', 'remove', '--force', '--force', dir]);
  } catch (error) {
    /* expected: a git-spawn failure here is finished by the rm below and the prune after it */
  }
  const survived = await pathExists(dir);
  await fs.promises.rm(dir, { recursive: true, force: true });
  if (survived) {
    try {
      runGitRaw(cwd, ['worktree', 'prune']);
    } catch (error) {
      /* expected: prune is best-effort cleanup of an admin entry the remove could not clear */
    }
  }
}

// Is this key's build lock held by a LIVE process? (A stale lock never blocks a reap.)
async function lockHeld(root, key) {
  const pid = lockPid(await readLockText(lockPathFor(root, key)));
  return pid !== null && pidAlive(pid);
}

// Keep the newest `keep` READY trees (LRU by `.ready` mtime); reap the rest, plus any dir with no
// `.ready` (a crashed build). A key whose lock is held by a live process is always skipped.
async function pruneDepsTrees(cwd, { keep = depsTreesMax(), log = () => {} } = {}) {
  const root = depsTreesRoot(cwd);
  let entries = [];
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch (error) {
    return { pruned: [], skipped: [] }; /* expected: nothing has been built yet */
  }
  const ready = [];
  const halfBuilt = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    if (await readReady(dir)) ready.push({ key: entry.name, dir, mtime: await mtimeOf(readyPath(dir)) });
    else halfBuilt.push({ key: entry.name, dir });
  }
  ready.sort((a, b) => b.mtime - a.mtime);
  const pruned = [];
  const skipped = [];
  for (const item of [...ready.slice(Math.max(0, keep)), ...halfBuilt]) {
    if (await lockHeld(root, item.key)) {
      skipped.push(item.key);
      continue;
    }
    await reapDepsTree(cwd, item.dir);
    log(`[deps] pruned ${item.key}`);
    pruned.push(item.key);
  }
  return { pruned, skipped };
}

// --- the gate's seam -----------------------------------------------------------------------------

// `tools/deps-doctor.js` is the ONE deps verdict (the same `checkTree` the `deps` phase reaches).
// Required LAZILY — like gate.js's `tools/quarantine-lib` — so a tree that does not carry it (an
// older destination) or a test that stubs the seam never makes this module unloadable.
function loadDepsDoctor() {
  try {
    return require('../../../../tools/deps-doctor.js');
  } catch (error) {
    return null; /* expected: the tools script is absent in this tree — the gate decides as today */
  }
}

function mismatchReason(result) {
  const names = [
    ...(Array.isArray(result.missing) ? result.missing.map((m) => `${m.name} (missing)`) : []),
    ...(Array.isArray(result.invalid) ? result.invalid.map((i) => `${i.name} (wanted ${i.wanted}, found ${i.found})`) : []),
  ];
  return names.join(', ') || 'unsatisfied';
}

// Re-run the SAME check against the train, after the relink, so a production log says whether it took
// (an earlier failure: the farm skipped a REAL `node_modules` the train's workspace
// shadow had made, nothing said so, and the run looked repaired until the `deps` phase failed it ~1 s
// later). Never throws: this is a log line, and the gate's own `deps` phase is still the verdict.
function afterRelink(doctor, trainDir) {
  try {
    const verdict = doctor.checkTree(trainDir);
    if (verdict.ok) return 'ok';
    const failing = verdict.results.filter((result) => !result.ok);
    return `still ${failing.map((r) => `${r.sub || '.'} (${mismatchReason(r)})`).join('; ')}`;
  } catch (error) {
    return `unchecked (${(error && error.message) || error})`;
  }
}

/**
 * The gate's pre-gate dependency reconciliation, run AFTER the cache borrow is linked and BEFORE the
 * gate command. Returns `{ ok, checked, key?, dir?, reused?, built?, mismatch? }`:
 *
 *   * `checked: false` — deps-doctor is absent or its check threw; the gate decides exactly as today.
 *   * `checked: true, mismatch: false` — the borrowed install already satisfies the tree, i.e. the
 *     ordinary case: NOTHING was built and nothing was linked (zero cost).
 *   * `checked: true, mismatch: true` — the tree's cache paths were relinked from a reusable deps
 *     tree. `ok: false` means the build failed and the tree still carries the integrator borrow; the
 *     gate then FAILs its `deps` phase the way it does today.
 */
async function ensureTreeDeps(trainDir, {
  cachePaths = [], log = () => {}, signal, timeoutMs = DEPS_TREE_TIMEOUT_MS, run, maxTrees = depsTreesMax(),
} = {}) {
  const doctor = loadDepsDoctor();
  if (!doctor || typeof doctor.checkTree !== 'function') return { ok: true, checked: false };
  let verdict;
  try {
    verdict = doctor.checkTree(trainDir);
  } catch (error) {
    log(`[deps] check failed: ${(error && error.message) || error}`);
    return { ok: true, checked: false };
  }
  if (verdict.ok) return { ok: true, checked: true, mismatch: false };

  const failing = verdict.results.filter((result) => !result.ok);
  log(`[deps] train tree disagrees with its borrowed install: ${failing.map((r) => `${r.sub || '.'} (${mismatchReason(r)})`).join('; ')}`);

  const key = await depsTreeKey(trainDir);
  const dir = depsTreeDir(trainDir, key);
  const lock = lockPathFor(depsTreesRoot(trainDir), key);

  // Reuse: a complete tree, no build, no lock.
  if (await readReady(dir)) {
    await touchReady(dir);
    await linkTreeFrom(dir, trainDir, cachePaths);
    log(`[deps] reuse ${key}`);
    log(`[deps] after relink: ${afterRelink(doctor, trainDir)}`);
    return { ok: true, checked: true, mismatch: true, key, dir, reused: true, built: false };
  }

  const acquired = await acquireLock(lock);
  if (!acquired) {
    // Another process is building (or holding) this key. Never contend: the gate runs against the
    // borrow it already has and its own `deps` phase decides.
    log(`[deps] build busy ${key}`);
    return { ok: false, checked: true, mismatch: true, key, dir, reused: false, built: false, reason: 'locked' };
  }
  try {
    // Double-check under the lock: the builder we waited behind may have finished while we waited.
    if (await readReady(dir)) {
      await touchReady(dir);
      await linkTreeFrom(dir, trainDir, cachePaths);
      log(`[deps] reuse ${key}`);
      log(`[deps] after relink: ${afterRelink(doctor, trainDir)}`);
      return { ok: true, checked: true, mismatch: true, key, dir, reused: true, built: false };
    }
    const started = Date.now();
    const built = await buildDepsTree(trainDir, dir, { run, signal, timeoutMs });
    if (!built.ok) {
      await reapDepsTree(trainDir, dir);
      log(`[deps] build failed ${key}: ${built.why}`);
      return { ok: false, checked: true, mismatch: true, key, dir, reused: false, built: false, reason: built.why };
    }
    await writeReady(dir, { key, tip: built.tip, at: new Date().toISOString() });
    await linkTreeFrom(dir, trainDir, cachePaths);
    log(`[deps] built ${key} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    log(`[deps] after relink: ${afterRelink(doctor, trainDir)}`);
    await pruneDepsTrees(trainDir, { keep: maxTrees, log });
    return { ok: true, checked: true, mismatch: true, key, dir, reused: false, built: true };
  } finally {
    await releaseLock(lock);
  }
}

module.exports = {
  ensureTreeDeps,
  depsTreeKey,
  depsTreeDir,
  depsTreesRoot,
  linkTreeFrom,
  buildDepsTree,
  reapDepsTree,
  pruneDepsTrees,
  depsTreesMax,
  LAND_DEPS_TREES_MAX_DEFAULT,
  DEPS_TREE_TIMEOUT_MS,
};
