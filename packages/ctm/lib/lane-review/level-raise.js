'use strict';
// "the level follows the diff". Two callers run at the two boundaries a lane can cross —
//   * tools/review-level-check.js (invoked from tools/pre-commit-hook.sh, right after the arm-B block), and
//   * lib/landing/final-review-gate.js (`land submit`) —
// and both ask this module the same two questions: WHAT PATHS DID THIS LANE AUTHOR, and DOES THE
// OBSERVED LEVEL SIT ABOVE THE MARKER'S?
//
// ── THE CHANGED-PATH RULE ────────────────────────────────────────────────────────────────────
// `laneChangedPaths` answers with the union of exactly three sources, in this order:
//   (a) every path in the lane's OWN NON-merge commits in `merge-base(target, HEAD)..HEAD`
//       (`git log --first-parent --no-merges --name-only --format=`);
//   (b) every path a MERGE COMMIT in that same range changed relative to ALL its parents — the
//       HAND-RESOLVED CONFLICT hunks (`git show --cc --name-only --format= <merge>`); a plain merge
//       that only brings main's commits in adds NONE of main's own paths, because `--cc` prints a path
//       only when it differs from every parent;
//   (c) with `staged:true`, the staged index (`git diff --cached --name-only`) — the commit the hook
//       is about to create, whose changes are not yet in HEAD.
// `--first-parent` is what makes (a) mean "the lane's OWN commits": without it, `merge-base..HEAD`
// would also reach every commit the lane merged IN from a side branch (or from main), and a merge that
// changed `lib/` files on the other branch would be attributed to the lane. With it, a merge of a
// branch that changed `lib/` files into the lane raises NOTHING; only a conflict the author RESOLVED by
// editing a code path is (b).
//
// (b) itself walks `--first-parent` TOO: the merge listing is `git log --first-parent
// --merges --format=%H <range>`, so a merge a merged-in SIDE BRANCH carried — which the lane inherited
// but never performed — is not in the list either. Only merges ON the lane's own first-parent line are
// candidates for (b), each still filtered by `--cc` to the paths that differ from EVERY parent.
//
// ── THE LEVEL RULE, `computeRaise` ───────────────────────────────────────────────────────
// PURE. `null` when the marker carries no `reviewLevel` (not a level-managed lane) or when
// `observedLevel(paths, marker)` is not above it. Otherwise the marker PATCH:
//   { reviewLevel, reviewPolicy, raisedFrom, raisedAt, raisedBy }
// `raisedFrom` keeps the FIRST original level across repeated raises (a second raise does not re-point
// it at the intermediate level). `raisedBy` is the UNION of the marker's earlier `raisedBy` with the
// paths the observed level raised on, first-seen order, capped at 20. Levels never fall: a later
// call with fewer paths (a revert) returns `null`, and a marker already at a level returns `null` too.
// The reviewPolicy for the NEW level is fixed, with the exception for L3: L1 → 'final',
// L2 → 'final2', L3 → 'final' (the draining provider's commits stay and get ONE lead final review after the
// takeover — review-level.js#levelToPolicy maps L3 to a bare Opus lead and is NOT used here).

const fs = require('node:fs');
// The platform seam's atomic replace (packages/shared/platform/fs-replace.js,
// The marker write goes through the ONE
// implementation of "write a temp file, rename it over the target", never a raw `fs.renameSync`
// (tools/platform-seam-lint.js pattern 19 counts a raw rename outside the seam).
const { writeFileAtomicSync } = require('@memda/shared/platform/fs-replace.js');
const { LEVELS, levelRank, observedLevel } = require('./review-level');

// `raisedBy:[paths…≤20]`.
const RAISED_BY_CAP = 20;

// The reviewPolicy a raise writes for the NEW level (L3 → 'final', NOT levelToPolicy's
// Opus-lead 'none' — see the header).
const LEVEL_RAISE_POLICY = Object.freeze({ L0: 'none', L1: 'final', L2: 'final2', L3: 'final' });

/** A repo-relative path, `/`-normalised, or '' for a blank line. PURE. */
function normalizePath(value) {
  return typeof value === 'string' ? value.replace(/\\/g, '/').trim() : '';
}

/** Non-empty trimmed lines of a git `--name-only`/`--format=%H` output. PURE. */
function outputLines(stdout) {
  return String(stdout || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** ISO-8601 from an injected `now` (a function, a Date, an ISO string, or the wall clock). */
function toIso(now) {
  const value = typeof now === 'function' ? now() : (now === undefined ? new Date() : now);
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

/**
 * The paths THIS lane authored (see the header for the three sources and the merge rule).
 *
 * @param {Function} git a SYNC runner `(cwd, args) => {status, stdout, stderr}` — `lib/landing/git.js`
 *   `runGitRaw` in both production callers (the hook script and the land CLI).
 * @param {string} cwd the lane worktree
 * @param {string} target the landing target branch the merge-base is taken against
 * @param {{staged?:boolean, strict?:boolean}} [options] `staged:true` adds the staged index (the commit
 *   the hook is about to write); `strict:true` makes ANY non-zero git call THROW (an Error naming the
 *   argv, the cwd and git's stderr) instead of contributing nothing — the land gate passes it so an
 *   uncomputable diff FAILS CLOSED, while the commit-time hook keeps the lenient
 *   default (it must never refuse a commit)
 * @returns {string[]} deduped, in first-seen order
 * @throws {Error} only in `strict` mode, on the first git call that exits non-zero
 */
function laneChangedPaths(git, cwd, target, options = {}) {
  const staged = options && options.staged === true;
  const strict = options && options.strict === true;
  const paths = new Set();
  const addStdout = (res) => {
    if (!res || res.status !== 0) return;
    for (const line of outputLines(res.stdout)) paths.add(normalizePath(line));
  };
  const run = (args) => {
    const res = git(cwd, args);
    if (strict && (!res || res.status !== 0)) {
      const stderr = res && res.stderr ? String(res.stderr).trim() : '';
      throw new Error(`laneChangedPaths: \`git ${args.join(' ')}\` failed in ${cwd}`
        + ` (status ${res ? res.status : 'none'})${stderr ? `: ${stderr}` : ''}`);
    }
    return res;
  };

  // (a)+(b): the lane's own commits since the merge-base. No merge-base (an unborn target ref) means
  // only (c) — a fork point we cannot name is never invented.
  const baseRes = target ? run(['merge-base', String(target), 'HEAD']) : null;
  const base = baseRes && baseRes.status === 0 ? String(baseRes.stdout || '').trim() : '';
  if (base) {
    const range = `${base}..HEAD`;
    // (a) the lane's OWN non-merge commits, along its first-parent line — never the commits a merge
    // brought in from main or a side branch (see the header rule).
    addStdout(run(['log', '--first-parent', '--no-merges', '--name-only', '--format=', range]));
    // (b) each merge's hand-resolved conflict hunks (paths differing from ALL parents). `--first-parent`
    // keeps the list to merges ON the lane's own line — never one a merged-in side branch carried.
    const merges = run(['log', '--first-parent', '--merges', '--format=%H', range]);
    if (merges && merges.status === 0) {
      for (const sha of outputLines(merges.stdout)) {
        addStdout(run(['show', '--cc', '--name-only', '--format=', sha]));
      }
    }
  }
  // (c) the staged index (the hook's commit, not yet in HEAD).
  if (staged) addStdout(run(['diff', '--cached', '--name-only']));

  return [...paths];
}

/**
 * The marker PATCH a raise writes, or `null` when no raise is due. PURE.
 *
 * @param {{marker?:object, paths?:string[], protectedGlobs?:string[], toolingGlobs?:string[],
 *   now?:Function|Date|string}} args
 * @returns {null|{reviewLevel:string, reviewPolicy:string, raisedFrom:string, raisedAt:string,
 *   raisedBy:string[]}}
 */
function computeRaise({ marker, paths, protectedGlobs, toolingGlobs, now } = {}) {
  const m = marker && typeof marker === 'object' && !Array.isArray(marker) ? marker : null;
  // Not a level-managed lane — the marker carries no reviewLevel (it is written only on a covered lane).
  if (!m || !LEVELS.includes(m.reviewLevel)) return null;

  const observed = observedLevel(Array.isArray(paths) ? paths : [], m, { protectedGlobs, toolingGlobs });
  // "never down": a level at or below the marker's is no raise.
  if (levelRank(observed.level) <= levelRank(m.reviewLevel)) return null;

  const newLevel = observed.level;
  // `raisedFrom` keeps the FIRST original level: an existing `raisedFrom` wins over this raise's own
  // starting level (a second raise must not re-point it at the intermediate level).
  const raisedFrom = LEVELS.includes(m.raisedFrom) ? m.raisedFrom : m.reviewLevel;
  const union = [];
  const push = (candidate) => {
    if (typeof candidate !== 'string' || !candidate.trim()) return;
    if (union.includes(candidate) || union.length >= RAISED_BY_CAP) return;
    union.push(candidate);
  };
  for (const p of Array.isArray(m.raisedBy) ? m.raisedBy : []) push(p);
  for (const p of Array.isArray(observed.raisedBy) ? observed.raisedBy : []) push(p);

  return {
    reviewLevel: newLevel,
    reviewPolicy: LEVEL_RAISE_POLICY[newLevel] || 'final',
    raisedFrom,
    raisedAt: toIso(now),
    raisedBy: union,
  };
}

/**
 * The synchronous read-modify-write of the lane marker JSON — used ONLY by the CLI processes (the
 * hook script and the `land` gate). The write is the platform seam's `writeFileAtomicSync` (temp file
 * in the same directory + rename, mode preserved through it); every key the patch does not name is
 * carried through unchanged (JSON round-trip keeps key order and values).
 *
 * @param {string} markerPath `<git-dir>/ctm-program-lane.json`
 * @param {object} patch the keys to merge (a `computeRaise` result)
 * @returns {object} the merged marker
 */
function applyRaiseToMarkerFile(markerPath, patch) {
  const raw = fs.readFileSync(markerPath, 'utf8');
  const current = JSON.parse(raw);
  const merged = { ...current, ...(patch || {}) };
  const mode = fs.statSync(markerPath).mode;
  writeFileAtomicSync(markerPath, `${JSON.stringify(merged, null, 2)}\n`, { mode });
  return merged;
}

module.exports = {
  laneChangedPaths,
  computeRaise,
  applyRaiseToMarkerFile,
  LEVEL_RAISE_POLICY,
  RAISED_BY_CAP,
};
