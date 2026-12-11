'use strict';

// Pure admission filter for the Review Hub registry.
// Truly pure: no fs/child_process anywhere in this file — every fact
// (realpath, git toplevel/gitDir/commonDir, home, tmp roots, scratch root, hidden set)
// arrives via `env`, so this function is trivially unit-testable against a synthetic corpus
// (tests-integration/review-registry.test.js) without ever touching the real filesystem, and
// carries no main-thread sync-I/O footprint at all. `os.tmpdir()`/`os.homedir()` are plain
// env-derived string reads (no I/O), not sync filesystem calls, so they're fine here.
// Callers (lib/review-repo-registry.js for production, tests for fixtures) resolve realpath
// and git facts themselves and inject them as `env.realpath`/`env.gitFacts` functions.

const os = require('os');
const path = require('path');

const REJECT_SEGMENTS = new Set(['node_modules', '.cache']);
// Every scratch checkout the repo's own tooling mktemps under `<repo>/.worktrees/` and deletes
// when it is done. Admitting one leaves a registry row (or a /api/projects picker row)
// whose cwd
// vanishes (`spawn git ENOENT`) or that the user never asked for. Widened from the single
// pre-commit template to all of them; each one is pinned by name in
// tests-integration/api-projects-rows.test.js, which reads the templates back out of the
// gate scripts themselves.
const GATE_SCRATCH_BASENAME_PATTERNS = Object.freeze([
  /^test-gate-merged\./,   // tools/test-gate.sh (merged-tree gate worktree)
  /^precommit-staged\./,   // tools/pre-commit-hook.sh
  /^nightly-gate\./,       // tools/nightly-gate.sh (nightly worktree)
  /^nightly-phase\./,      // tools/nightly-gate.sh (per-phase evidence dir, CTM_NIGHTLY_PHASE)
  /^deflake-snapshot-/,    // tools/deflake-source-snapshot.js
]);
const WORKTREE_PARENT_SEGMENTS = ['.claude/worktrees', '.memda/worktrees', '.worktrees'];

function _segments(p) {
  return String(p || '').split(path.sep).filter(Boolean);
}

function _isUnderRoot(candidate, root) {
  if (!root) return false;
  return candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

// Runs the tmp/scratch/dependency-dir/hidden checks alone (no home-containment, no git) —
// used to re-validate a subdir candidate's toplevel ancestor (the ruling below): the ancestor
// is already known to be under home (it's an ancestor of a path that passed that check), but
// it could still be under a rejected tmp/scratch root or itself a REJECT_SEGMENTS/hidden path,
// so those checks must run again against the toplevel, not just inherited from the subdir.
function _rejectReason(candidatePath, env) {
  const rootReason = tmpOrScratchReason(candidatePath, env);
  if (rootReason) return rootReason;
  for (const seg of _segments(candidatePath)) {
    if (REJECT_SEGMENTS.has(seg)) return 'dependency-dir';
  }
  for (const seg of _segments(candidatePath)) {
    if (GATE_SCRATCH_BASENAME_PATTERNS.some((re) => re.test(seg))) return 'temp';
  }
  if (env.hidden && env.hidden.has(candidatePath)) return 'hidden';
  return null;
}

/**
 * The ONE
 * tmp/scratch classification, shared by review-root ADMISSION (this module's admitReviewRepo) and
 * review-root VALIDATION (lib/review-sources-api.js `validateReviewRoot`) so the two can no longer
 * disagree about the same path.
 *
 * Order: `scratchRoot` before the generic `tmpRoots`, because a scratch dir
 * is typically NESTED inside a generic tmp root and the more specific reason must win.
 *
 * Rule: a tmp root that CONTAINS `env.home` does not apply, because the user's home is not
 * scratch space. This is the case the two predicates used to disagree on: on macOS `/private/var/folders`
 * is one of defaultAdmissionEnv()'s tmpRoots AND is an ancestor of every hermetic fixture's fake
 * `$HOME`, so the tmp check called a user's own repo `temp` while validation accepted it.
 *
 * @param {string} candidatePath   already resolved by the caller
 * @param {{home?: string, tmpRoots?: string[], scratchRoot?: string|null}} env
 * @returns {'scratch'|'temp'|null}
 */
function tmpOrScratchReason(candidatePath, env = {}) {
  if (env.scratchRoot && _isUnderRoot(candidatePath, env.scratchRoot)) return 'scratch';
  for (const root of env.tmpRoots || []) {
    if (!root) continue;
    // A tmp root that contains HOME is inert for candidates UNDER HOME only: home is not scratch
    // space, but a sibling of HOME inside that tmp root (or the tmp root itself) still is. On
    // Linux the hermetic fake $HOME lives under /tmp, so skipping the root for every candidate
    // would answer 'outside-home' for '/tmp' itself.
    if (env.home && _isUnderRoot(env.home, root) && _isUnderRoot(candidatePath, env.home)) continue;
    if (_isUnderRoot(candidatePath, root)) return 'temp';
  }
  return null;
}

/**
 * True iff `p` is a gate scratch checkout: its PARENT directory is named `.worktrees` and its
 * basename matches one of the gate's own mktemp templates (GATE_SCRATCH_BASENAME_PATTERNS).
 * A real worktree the user created (e.g. `<repo>/.worktrees/feature-x`) is NOT gate scratch and
 * stays visible; the tooling's own templates never do. Used by the worktree worker's `projectRows`
 * op — the Review Hub admission filter below keeps its own segment scan over the same list.
 * @param {string} p
 * @returns {boolean}
 */
function isGateScratchPath(p) {
  const value = String(p || '');
  const name = path.basename(value);
  if (path.basename(path.dirname(value)) !== '.worktrees') return false;
  return GATE_SCRATCH_BASENAME_PATTERNS.some((re) => re.test(name));
}

/**
 * @returns {{ok:true, realpath, kind:'primary'|'worktree', repoRoot, gitDir, viaSubdir?:true}
 *         | {ok:false, reason:'missing'|'outside-home'|'temp'|'scratch'|'dependency-dir'|'not-git'|'hidden'}}
 */
function admitReviewRepo(candidatePath, env) {
  const realpath = env.realpath(candidatePath);
  if (!realpath) return { ok: false, reason: 'missing' };

  const home = env.home;
  const underHome = realpath === home || _isUnderRoot(realpath, home);

  // The home-containment check used to run
  // BEFORE the tmp/scratch checks, so every real leaked mkdtemp cwd -- which on macOS
  // lives under os.tmpdir()/private/var/folders, NOT under $HOME -- was reported as
  // 'outside-home' instead of 'temp', even though it is squarely a temp-dir cwd. That made
  // the Review Hub's `sources.rejected` counts (and the Manage sources panel) lie about
  // WHY a project was excluded, and made a reason-'temp'/'scratch' predicate (e.g.
  // bin/quarantine-review-junk-transcripts.js) unreachable for real data. Fix: check
  // scratchRoot then tmpRoots FIRST, regardless of home-containment (scratchRoot is
  // checked before the generic tmpRoots list because a real scratch dir is typically
  // NESTED inside a generic tmp root -- e.g. `<temporary-root>/claude-<uid>/<worktree>/<uuid>/
  // scratchpad` sits under the generic `/private/tmp` tmpRoot entry too, and the more
  // specific reason must win). Only once neither matches do we ask "is this even under
  // home at all" -- 'outside-home' is now the LAST-resort reason, not the first check.
  // Paths under HOME keep exactly today's flow beyond this point (dependency-dir/hidden/
  // git checks), so hermetic tests that plant a fake HOME under os.tmpdir() but pass an
  // empty tmpRoots/non-matching scratchRoot (the existing pattern in
  // tests-integration/review-registry.test.js) are unaffected.
  //
  // The tmp/scratch decision is the SHARED `tmpOrScratchReason` — the same call
  // lib/review-sources-api.js's validateReviewRoot makes — so admission and validation cannot
  // answer differently for one path. A tmp root that contains HOME is inert there (home is not
  // scratch space), which is what stops the user's own repo reading 'temp'.
  const rootReason = tmpOrScratchReason(realpath, env);
  if (rootReason) return { ok: false, reason: rootReason };

  if (!underHome) {
    return { ok: false, reason: 'outside-home' };
  }

  for (const seg of _segments(realpath)) {
    if (REJECT_SEGMENTS.has(seg)) return { ok: false, reason: 'dependency-dir' };
  }

  for (const seg of _segments(realpath)) {
    if (GATE_SCRATCH_BASENAME_PATTERNS.some((re) => re.test(seg))) return { ok: false, reason: 'temp' };
  }

  if (env.hidden && env.hidden.has(realpath)) return { ok: false, reason: 'hidden' };

  const facts = env.gitFacts(realpath) || {};
  if (!facts.toplevel) return { ok: false, reason: 'not-git' };

  let viaSubdir = false;
  let admittedPath = realpath;
  if (facts.toplevel !== realpath) {
    // A cwd that is a SUBDIRECTORY of a repo (e.g. ~/ws/project/app inside the
    // ~/ws/project repo) is a real, common session cwd — reject only when git found no repo at
    // all (toplevel null), not merely because the candidate isn't the repo root itself. The
    // toplevel is an ancestor of a path that already passed the home-containment check above,
    // so it too is under home — but it still needs its OWN tmp/scratch/dependency-dir/hidden
    // check (it could itself be a rejected root the subdir merely happens to live under).
    const rejectReason = _rejectReason(facts.toplevel, env);
    if (rejectReason) return { ok: false, reason: rejectReason };
    viaSubdir = true;
    admittedPath = facts.toplevel;
  }

  const isWorktree = !!(facts.commonDir && facts.gitDir && facts.commonDir !== facts.gitDir);
  const kind = isWorktree ? 'worktree' : 'primary';
  const repoRoot = isWorktree ? path.dirname(facts.commonDir) : admittedPath;

  const result = { ok: true, realpath: admittedPath, kind, repoRoot, gitDir: facts.gitDir };
  if (viaSubdir) result.viaSubdir = true;
  return result;
}

// No new env flags — `scratchRoot` is an optional injected field, default
// null (a scratch path is under /private/tmp, already a tmp root, so 'scratch' is
// only reachable when a caller explicitly injects a scratchRoot, e.g. the admission corpus
// test's `gitFactsEnv()`). No realpath call here — tmpRoots is a static list; the
// registry appends the REAL resolved os.tmpdir() (a symlink on macOS) itself, asynchronously,
// once at construction, since resolving that requires fs I/O this pure module must not do.
function defaultAdmissionEnv({ home = os.homedir(), scratchRoot = null } = {}) {
  const tmpRoots = [os.tmpdir(), '/private/var/folders', '/var/folders', '/private/tmp', '/tmp'];
  return {
    home,
    tmpRoots: [...new Set(tmpRoots)],
    scratchRoot,
    hidden: new Set(),
  };
}

module.exports = {
  admitReviewRepo,
  defaultAdmissionEnv,
  isGateScratchPath,
  tmpOrScratchReason,
  GATE_SCRATCH_BASENAME_PATTERNS,
  REJECT_SEGMENTS,
  WORKTREE_PARENT_SEGMENTS,
};
