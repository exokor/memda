'use strict';

// The live-data-test-isolation guard: a test run from an agent
// shell could `fs.rmSync` the live Memda brain, because every process an agent starts
// inherits the live data-dir variables and nothing that deletes files could
// recognise live data.
//
// This module is that recognition, and nothing else:
//   * live data marks ITSELF -- the primary writes `<homeDirName>-live-data` into its CTM
//     data dir and its Memda data dir at boot, and this module looks for
//     that regular file, never for a path and never for an environment
//     variable (loosening the guard takes a code change, not an export);
//   * packages/shared/live-data-shield.cjs wraps the destructive `fs` entry points on top of
//     it, so a raw `node --test`, a plain `node file.js` and
//     `node --test --test-isolation=none` are all covered without editing a single
//     call site.
//
// Dependencies: node:fs, node:path, node:os, the brand table below (packages/installer/lib/brand.js: the
// current home name and the legacy one, which the export never renames), and -- from
// isPrimaryProcess only -- ./linked-worktree, the shared linked-worktree detector (only the
// primary marks, and a linked worktree is unmerged branch code, never the primary).

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// ── the brand table: the current home AND the legacy one ────────────────────
//
// The home names come from packages/installer/lib/brand.js, the ONE place the legacy brand spellings survive
// the oss export's rename (its `export: keep-begin` block): a literal here would be renamed on the
// way out, so the exported guard would name the new home twice and the legacy one (~/.memda, still on
// disk as the migration's rollback point) not at all.
//
// Two layouts are probed, in this order:
//   1. the repository layout: this file is packages/shared/live-data-guard.js and the table is
//      packages/installer/lib/brand.js (the export carries the same walk, packages/shared -> packages/installer);
//   2. beside this file: the shield install copies the table next to the guard
//      (packages/ctm/lib/live-data-boot.js SHIELD_FILES), so the copy installed under
//      <home>/<homeDirName>/bin/live-data-shield/ loads standalone.
// A tree that carries neither (a hand-copied guard, a minimal fixture world) still loads: with no
// name known the module claims nothing is live data rather than inventing a spelling.
function loadBrandTable() {
  try {
    return require('create-memda/lib/brand.js');
  } catch (error) {
    // HANDLE: the table lives elsewhere in this layout -- probe the copy beside the guard next.
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
  }
  try {
    return require('./brand.js'); // export: optional (the shield install copies the brand table beside the guard)
  } catch (error) {
    // HANDLE: no table anywhere (a hand-copied guard): an empty brand reads as "nothing to protect".
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return null;
  }
}

const BRAND = loadBrandTable();

/**
 * This build's brand home directory name, SPELT HERE on purpose. It is a literal the oss export
 * renames, so it arrives in the export as the NEW brand's own name -- never as a stale legacy
 * spelling -- and it is the base the guard can never lose: with no brand table reachable (a
 * hand-copied guard, a minimal fixture world, a payload fragment) this build's home is still
 * protected exactly as it was before the table existed. The LEGACY home's name is NEVER spelt: it
 * comes from the table's keep-blocked LEGACY entry and from nowhere else.
 */
const CURRENT_HOME_DIR_NAME = '.memda';

/**
 * Every marker name recognition accepts, this build's brand first -- that one is `LIVE_MARKER`, the
 * marker the primary WRITES -- then whatever the brand table adds, including the pre-rename home's
 * (`LEGACY.homeDirName`), whose directory the migration leaves on disk as its rollback point.
 */
const LIVE_MARKERS = Object.freeze([...new Set([
  `${CURRENT_HOME_DIR_NAME}-live-data`,
  ...(BRAND ? [BRAND.CURRENT.homeDirName, BRAND.LEGACY.homeDirName] : []).filter(Boolean).map((name) => `${name}-live-data`),
])]);

/** The marker file the primary writes into a directory that holds live data (this build's brand). */
const LIVE_MARKER = `${CURRENT_HOME_DIR_NAME}-live-data`;

/** Database-family names: the incident's target, and the only file class refused. */
const DB_FAMILY_RE = /\.(db|sqlite|sqlite3)(-wal|-shm|-journal)?$/i;

/** Bound on the upward walk in liveRootOf/resolveTarget (a pathological mount loop). */
const MAX_WALK_LEVELS = 64;

// Original fs entry points, captured at module load so writeLiveMarker keeps working
// if a shield has already wrapped fs in this process (the shield never loads in the
// primary -- but capturing the originals keeps writeLiveMarker independent of
// load order, which is what makes it safe to call from the boot path).
// The raw fs entry points, captured when this module loads (the preload loads it before any test
// instrumentation). The guard's own bookkeeping (realpath/stat/readdir walks) therefore never counts
// against a caller's sync-I/O budget (tests/main-sync-io-budget.test.js) and never re-enters a wrapper.
const ORIG = Object.freeze({
  readFileSync: fs.readFileSync,
  writeFileSync: fs.writeFileSync,
  renameSync: fs.renameSync,
  mkdirSync: fs.mkdirSync,
  realpathSync: fs.realpathSync,
  statSync: fs.statSync,
  readdirSync: fs.readdirSync,
});

function realpathOrNull(target) {
  try {
    return ORIG.realpathSync(target);
  } catch { /* expected: the path does not exist yet -- the caller walks up to an existing ancestor */ }
  return null;
}

function isDirectory(target) {
  try {
    return ORIG.statSync(target).isDirectory();
  } catch { /* expected: an unreadable/absent path is not a directory -- no rule can fire on it */ }
  return false;
}

/**
 * True iff `dir` holds a REGULAR file named by any accepted marker (a marker directory does not
 * count). Accepting either brand is what keeps a legacy-marked directory protected after the
 * migration (the marker names are read from the brand table; see LIVE_MARKERS).
 */
function hasMarker(dir) {
  for (const name of LIVE_MARKERS) {
    try {
      if (ORIG.statSync(path.join(dir, name)).isFile()) return true;
    } catch { /* expected: no marker of this brand here -- try the other name, then walk to the parent */ }
  }
  return false;
}

/** True iff `descendant` is strictly inside `ancestor` (path-segment exact, not a string prefix). */
function isStrictAncestor(ancestor, descendant) {
  const rel = path.relative(ancestor, descendant);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * realpath of `p` when it exists, else the realpath of its nearest existing ancestor
 * joined with the segments below it, else `path.resolve(p)`. Never throws for a string
 * (a symlinked temp dir must compare equal to its target, and a not-yet-created path
 * must still be classifiable).
 */
function resolveTarget(p) {
  const absolute = path.resolve(String(p));
  const real = realpathOrNull(absolute);
  if (real !== null) return real;
  const tail = [];
  let dir = absolute;
  for (let level = 0; level < MAX_WALK_LEVELS; level += 1) {
    const parent = path.dirname(dir);
    if (parent === dir) break; // filesystem root: nothing above it exists either
    tail.unshift(path.basename(dir));
    dir = parent;
    const parentReal = realpathOrNull(dir);
    if (parentReal !== null) return path.join(parentReal, ...tail);
  }
  return absolute;
}

/**
 * The nearest marked directory at or above `p` (max 64 levels, stopping at the
 * filesystem root), or null when nothing on the chain carries a marker.
 */
function liveRootOf(p) {
  return liveRootOfResolved(resolveTarget(p));
}

/** liveRootOf's walk, on a path that has already been resolved. Never memoised. */
function liveRootOfResolved(resolved) {
  let dir = resolved;
  for (let level = 0; level < MAX_WALK_LEVELS; level += 1) {
    if (hasMarker(dir)) return dir;
    const up = path.dirname(dir);
    if (up === dir) return null; // filesystem root reached
    dir = up;
  }
  return null;
}

/**
 * Roots protected even when their marker is missing (a live install that has not
 * restarted into it yet). `os.userInfo().homedir`, not `os.homedir()`: the
 * hermetic test runners fake HOME, and the live roots are the real user's.
 *
 * BOTH brands' homes are listed: this build's (CURRENT.homeDirName) and the pre-rename one
 * (LEGACY.homeDirName), whose directory the migration leaves on disk as the rollback point. In this
 * tree the two names are equal, so the list is exactly the two roots it has always been.
 */
function defaultLiveRoots() {
  let home = '';
  try {
    home = os.userInfo().homedir;
  } catch { /* expected: no userInfo on a stripped-down platform -- no default roots then */ }
  if (!home) return [];
  const names = [...new Set([
    CURRENT_HOME_DIR_NAME,
    ...(BRAND ? [BRAND.CURRENT.homeDirName, BRAND.LEGACY.homeDirName] : []).filter(Boolean),
  ])];
  return names
    .flatMap((name) => [path.join(home, name, 'data'), path.join(home, name, 'live-data')])
    .map(resolveTarget);
}

/**
 * The home the live-data SHIELD is installed under (packages/ctm/lib/live-data-boot.js) and
 * `--require`d from (packages/ctm/lib/agent-presets.js liveDataShieldPath). This is NOT the
 * protected-roots home above: those stay on the password-database home so a test that fakes HOME is
 * still kept off the real data. The shield INSTALL is a write, and a primary-classified process whose
 * HOME differs from the passwd home is a sandbox (a cut-over rehearsal's fake machine, a scratch
 * install): it must install into its own HOME, never the real one. Tests never reach the install
 * (isPrimaryProcess is false under node --test). A real primary has HOME == passwd home: unchanged.
 */
function shieldHome({ env = process.env, userInfo = os.userInfo, homedir = os.homedir } = {}) {
  let real = '';
  try {
    real = userInfo().homedir || '';
  } catch { /* expected: no userInfo on a stripped-down platform -- HOME (or os.homedir) decides */ }
  const home = (env && env.HOME) || homedir() || '';
  if (!real) return home;
  if (!home) return real;
  const canonical = (target) => {
    try { return fs.realpathSync(target); } catch { return path.resolve(target); /* expected: a home that does not exist yet compares lexically */ }
  };
  return canonical(home) === canonical(real) ? real : path.resolve(home);
}

// The default-root facts, memoised per process on first use. isProtected runs on every
// wrapped fs call, and recomputing these per call is too costly (os.userInfo + realpath
// per root, plus an upward walk per root). Live data
// dirs do not appear or disappear within a tool's lifetime, and a process started before
// the primary wrote its marker still has the existing-directory default roots (rule b).
// Nothing else is cached: liveRootOf(target) / markedChildOf(target) depend on the target,
// and a test may create a marker and check it in the very next statement.
let defaultRootFacts = null;

function defaultRootFactsOf() {
  if (defaultRootFacts === null) {
    const candidates = defaultLiveRoots();
    defaultRootFacts = Object.freeze({
      existingDirs: candidates.filter(isDirectory),
      markedRoots: candidates.map(liveRootOf).filter((root) => root !== null),
    });
  }
  return defaultRootFacts;
}

/** Test-only: forget the memoised default-root facts (fresh-state tests and benchmarks). */
function _resetLiveDataGuardCache() {
  defaultRootFacts = null;
}

/** The marked directory an immediate child of `dir` is, or null. */
function markedChildOf(dir) {
  let entries;
  try {
    entries = ORIG.readdirSync(dir, { withFileTypes: true });
  } catch { /* expected: an unreadable directory cannot be shown to contain marked data */ }
  if (!entries) return null;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const child = path.join(dir, entry.name);
    if (hasMarker(child)) return child;
  }
  return null;
}

/**
 * Rule (b): the marked root `target` is a strict ancestor of, or null.
 *
 * The marked directories a process can know about without walking the filesystem are
 * (1) the default live roots -- and, when a root itself is missing, the marked
 * directory it sits under -- and (2) the target's OWN immediate children. That is what
 * makes `rm -rf ~` / `rm -rf ~/.memda` refuse, and what refuses a recursive delete of
 * a tree whose live data sits directly inside it.
 *
 * The child scan is deliberately ONE level deep. A transitive "any ancestor of any
 * marked directory" rule would also refuse os.tmpdir() for every fixture tree under
 * it, which the rule forbids: an unrelated temp root must stay deletable.
 */
function markedDescendantRoot(target, isTargetDirectory = isDirectory(target)) {
  const facts = defaultRootFactsOf();
  for (const root of facts.existingDirs) {
    if (isStrictAncestor(target, root)) return root;
  }
  for (const root of facts.markedRoots) {
    if (isStrictAncestor(target, root)) return root;
  }
  if (!isTargetDirectory) return null;
  return markedChildOf(target);
}

/**
 * Is `target` live data?
 *   a -- it is a marked directory itself;
 *   b -- it is a strict ancestor of a marked directory;
 *   c -- it is an existing directory inside a marked directory;
 *   d -- it is a database-family file inside a marked directory.
 * A plain file inside a marked directory (state.json, logs) is NOT protected, so
 * atomic JSON writers keep working. Never consults the environment.
 */
function isProtected(target) {
  return protectionOfResolved(resolveTarget(target));
}

/** isProtected's rule table, on a path that has already been resolved. */
function protectionOfResolved(resolved) {
  if (hasMarker(resolved)) return { protected: true, root: resolved, rule: 'a' };
  const isTargetDirectory = isDirectory(resolved);
  const ancestorRoot = markedDescendantRoot(resolved, isTargetDirectory);
  if (ancestorRoot !== null) return { protected: true, root: ancestorRoot, rule: 'b' };
  const root = liveRootOfResolved(resolved);
  if (root !== null && root !== resolved) {
    if (isTargetDirectory) return { protected: true, root, rule: 'c' };
    if (DB_FAMILY_RE.test(path.basename(resolved))) return { protected: true, root, rule: 'd' };
  }
  return { protected: false, root: null, rule: null };
}

/**
 * Throw MEMDA_LIVE_DATA_PROTECTED when `target` is protected; otherwise return the
 * resolved target. The single entry point every explicit guard and the preload call.
 */
function assertNotLiveData(target, { op = 'delete' } = {}) {
  const resolved = resolveTarget(target);
  const verdict = protectionOfResolved(resolved);
  if (!verdict.protected) return resolved;
  const error = new Error(
    `live-data guard: refusing ${op} of ${resolved} (protected live data under ${verdict.root}, rule ${verdict.rule}). `
    + 'Live CTM/Memda data can only be changed by the primary or by an explicit shell command.',
  );
  error.code = 'MEMDA_LIVE_DATA_PROTECTED';
  error.target = resolved;
  error.root = verdict.root;
  error.op = op;
  error.rule = verdict.rule;
  throw error;
}

/**
 * Write LIVE_MARKER atomically (a pid-suffixed temp file renamed onto it) unless
 * the existing marker already names the same instance and role. Returns true when a
 * marker was written, false when an identical one was already there. The caller decides
 * whether this process is the primary (isPrimaryProcess).
 */
function writeLiveMarker(dir, { instanceId = '', role } = {}) {
  const markerPath = path.join(dir, LIVE_MARKER);
  try {
    const parsed = JSON.parse(ORIG.readFileSync(markerPath, 'utf8'));
    if (parsed && parsed.instanceId === instanceId && parsed.role === role) return false;
  } catch { /* expected: no marker yet, or an unparsable one -- write a fresh marker */ }
  const body = `${JSON.stringify({ version: 1, instanceId, role, writtenAt: new Date().toISOString() })}\n`;
  ORIG.mkdirSync(dir, { recursive: true });
  const temporaryPath = path.join(dir, `${LIVE_MARKER}.${process.pid}.tmp`);
  ORIG.writeFileSync(temporaryPath, body);
  ORIG.renameSync(temporaryPath, markerPath);
  return true;
}

/**
 * True only for the primary CTM/Memda process. A dev instance
 * (CTM_DEV_INSTANCE / DEV_CTM_PORT), a test server (CTM_TEST_CHILD_DATA_DIR /
 * NODE_TEST_CONTEXT) and a linked worktree checkout (unmerged branch code) are all
 * "not the primary", so their data stays freely deletable.
 */
function isPrimaryProcess({ env = process.env, checkoutDir = path.resolve(__dirname, '../..') } = {}) {
  if (env.CTM_DEV_INSTANCE) return false;
  if (env.DEV_CTM_PORT) return false;
  if (env.CTM_TEST_CHILD_DATA_DIR) return false;
  if (env.NODE_TEST_CONTEXT !== undefined) return false;
  // Loaded lazily and only here, so a standalone copy of this module (the guard
  // beside the shield) stays loadable without the linked-worktree helper.
  return !require('./linked-worktree').isLinkedWorktreeCheckout(checkoutDir);
}

module.exports = {
  LIVE_MARKER,
  LIVE_MARKERS,
  DB_FAMILY_RE,
  resolveTarget,
  liveRootOf,
  defaultLiveRoots,
  shieldHome,
  isProtected,
  assertNotLiveData,
  writeLiveMarker,
  isPrimaryProcess,
  _resetLiveDataGuardCache,
};
