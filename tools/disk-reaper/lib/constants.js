'use strict';

// Every literal the reaper shares between its modules.

// `DEFAULTS`. The CLI's flag defaults, in one place so the job and the
// tests read the same numbers.
const DEFAULTS = Object.freeze({
  idleHours: 72,
  keepRounds: 2,
  scratchDays: 7,
  deadlineMs: 2_700_000,
  maxRemovals: 300,
});

// `DEFAULT_PROTECT_GLOBS`: basenames a worktree may never match. `--protect`
// adds to this list, never replaces it.
const DEFAULT_PROTECT_GLOBS = Object.freeze(['memda-*', '*-pack*', '*pack-*']);

// A round dir is `.lane/r<N><suffix>`; N is the round number, suffix is
// lower-case letters (e.g. `r145h`). Nothing else under `.lane/` is a round.
const ROUND_RE = /^r(\d+)([a-z]*)$/;

// The three target kinds, used as `kind` in assertRemovable and the ledger.
const KINDS = Object.freeze(['worktree', 'round', 'scratch']);

// "the CTM namespace rule": a removable linked worktree is a DIRECT child of one
// of these, relative to its repo root. Everything else (landing-queue scratch under
// <repo>/.worktrees/, /tmp, any other repo area) is out-of-scope -- each has its own
// teardown. These are both the scope test and the `worktree` allowed root.
const WORKTREE_NAMESPACES = Object.freeze(['.claude/worktrees', '.memda/worktrees']);

/**
 * The repo-relative dirs a removable worktree must be a direct child of.
 * @param {string} repoRoot
 * @returns {string[]}
 */
function worktreeNamespaceRoots(repoRoot) {
  return WORKTREE_NAMESPACES.map((rel) => `${repoRoot}/${rel}`);
}

// "idle": the newest-file walk skips these subtrees at every depth. `.git` is
// both a dir (main worktree) and a gitfile (linked worktree), and its mtime is the
// contamination this walk rejects as a signal.
const IDLE_EXCLUDE = Object.freeze(['node_modules', '.git', '.worktrees', '.cache']);

// Permanent denied roots, relative to $HOME. A trailing `*` is a prefix glob
// (`.memda*` covers `.memda`, `.memda-forks`, ...); a bare name covers itself and
// everything under it. This list is a constant -- no flag lifts it (anti-goal).
const DENIED_ROOT_SUFFIXES = Object.freeze([
  '.memda*',
  '.memda*',
  'memda-*',
  '.claude',
  'backups',
  '.cache/ctm-memda-test-results',
]);

/**
 * The denied roots for one `home`.
 * @param {string} home
 * @returns {string[]}
 */
function DENIED_ROOTS(home) {
  return DENIED_ROOT_SUFFIXES.map((suffix) => `${home}/${suffix}`);
}

// "Reason codes": stable strings, used by tests and the report. Frozen so a typo
// inside the reaper throws instead of writing a reason nothing recognises.
const REASONS = Object.freeze({
  ownerLive: 'owner-live',
  ownerEm: 'owner-em',
  dirty: 'dirty',
  opInProgress: 'op-in-progress',
  submodules: 'submodules',
  unmerged: 'unmerged',
  held: 'held',
  young: 'young',
  locked: 'locked',
  protectedGlob: 'protected-glob',
  main: 'main',
  self: 'self',
  nested: 'nested',
  outOfScope: 'out-of-scope',
  indexLock: 'index-lock',
  conflicts: 'conflicts',
  statusFailed: 'status-failed',
  deniedRoot: 'denied-root',
  gitRefused: 'git-refused',
  roundKeptNewest: 'round-kept-newest',
  roundKeptNamed: 'round-kept-named',
  roundUnpushed: 'round-unpushed',
  scratchKnown: 'scratch-known',
  scratchYoung: 'scratch-young',
 // An unknown top-level DIRECTORY under the cache dir
 // is REPORTED, never removed -- deleting a directory this repo did not produce would be
 // guessing (the same rule tools/test-cache-retention.js#warnOrphanCacheDirs enforces).
 // Unknown top-level FILES keep the remove path; they are agent-made logs.
  scratchUnknownDir: 'scratch-unknown-dir',
 // The reason prefix a dirty/unmerged worktree becomes when `--salvage`
 // refuses it (e.g. `salvage-refused:secret-db-or-large: .env(8)`). It is a prefix,
 // not a fixed code, so it is a constant here and the `<why>` is appended in salvage.js.
  salvageRefused: 'salvage-refused',
});

// The only report reasons `--salvage` will act on. A dirty or unmerged
// worktree is otherwise report-only; every other keep reason
// (held/young/protected/out-of-scope/op-in-progress/index-lock/conflicts/...) is never
// salvaged. Kept here so the CLI, the run phase and the tests read one set.
const SALVAGE_TARGET_REASONS = Object.freeze(new Set([REASONS.dirty, REASONS.unmerged]));

// A reason in this set means "a human should look", so the item is REPORTED (kept but
// printed in the report and last-report.json) rather than silently skipped. Everything
// else that keeps an item is a plain keep (dirty/unmerged/nested/refused and
// an unpushed round branch).
const REPORT_REASONS = Object.freeze(new Set([
  REASONS.dirty,
  REASONS.opInProgress,
  REASONS.submodules,
  REASONS.unmerged,
  REASONS.nested,
  REASONS.indexLock,
  REASONS.conflicts,
  REASONS.statusFailed,
  REASONS.gitRefused,
  REASONS.roundUnpushed,
 // An unknown cache dir is surfaced (kept, printed), never removed.
  REASONS.scratchUnknownDir,
]));

// The bounded-walk ceilings for scratch (the same shape for a bytes walk and a
// transcript walk so a hostile tree cannot make one candidate unbounded).
const WALK_BOUND = 200_000;

module.exports = {
  DEFAULTS,
  DEFAULT_PROTECT_GLOBS,
  ROUND_RE,
  KINDS,
  WORKTREE_NAMESPACES,
  worktreeNamespaceRoots,
  IDLE_EXCLUDE,
  DENIED_ROOTS,
  DENIED_ROOT_SUFFIXES,
  REASONS,
  REPORT_REASONS,
  SALVAGE_TARGET_REASONS,
  WALK_BOUND,
};
