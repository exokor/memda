#!/usr/bin/env node
'use strict';

// The COMMIT-TIME
// half of "the level follows the diff".
//
// Invoked from tools/pre-commit-hook.sh, right after the arm-B checkpoint block, and ONLY when the
// worktree carries a lane marker with a `reviewLevel` (the hook greps the marker first, so a non-lane
// commit never pays this process). It computes the paths THIS lane authored (including the staged
// index — the commit about to be created), asks lib/lane-review/level-raise.js whether the observed
// level sits above the marker's, and, when it does, rewrites the marker and prints one line.
//
// IT NEVER REFUSES THE COMMIT ("the commit is not refused"). A raise exits 0; an internal error
// prints a warning and exits 0 — the `land submit` gate re-checks and is the real door.
// It returns BEFORE any git call when there is no marker or no `reviewLevel` (the "no measurable time
// on non-lane commits" rule), so a direct invocation costs one small file read.

const fs = require('node:fs');
const path = require('node:path');

// The CTM modules this check drives, loaded with `..`-relative specifiers — never a repo-root string
// literal and never a computed path. The tools -> memda-oss export rewrites module specifiers
// (the export's path-literals module), so `packages/ctm/` -> `packages/ctm/` follows this file
// into the destination, and a static specifier is what keeps the require graph analyzable.
const { runGitRaw } = require('../packages/ctm/lib/landing/git.js');
// Review fix 1: the glob lists come from the IMPORT-FREE LEAF (never lib/program/staffing.js,
// whose model-selection chain would join this script's test-reach closure for no reason).
// The PROTECTED list is the MARKER's own — `effectiveProtectedGlobs` unions the
// built-in DENY_PATHS with the create-time list the marker carries, so a lane that drifts onto a
// charter/policy-protected path is raised here exactly as it was at create (DENY_PATHS alone missed it).
const { TOOLING_GLOBS, effectiveProtectedGlobs } = require('../packages/ctm/lib/lane-review/protected-globs.js');
const { laneChangedPaths, computeRaise, applyRaiseToMarkerFile } = require('../packages/ctm/lib/lane-review/level-raise.js');

const MARKER_FILENAME = 'ctm-program-lane.json';
const GITDIR_POINTER_RE = /^gitdir:\s*(.+)$/m;

/** `<worktreePath>/.git` -> the worktree's own git dir, synchronously, without spawning git. */
function resolveWorktreeGitDir(worktreePath) {
  const dotGit = path.join(worktreePath, '.git');
  const stats = fs.statSync(dotGit);
  if (stats.isDirectory()) return dotGit;
  const raw = fs.readFileSync(dotGit, 'utf8');
  const match = GITDIR_POINTER_RE.exec(raw);
  const target = match ? match[1].trim() : '';
  if (!target) throw new Error(`${dotGit} is not a "gitdir: <path>" pointer file`);
  return path.resolve(worktreePath, target);
}

/** Read the lane marker, or null when there is none / it is unparsable (the hook's own tolerance). */
function readMarker(markerPath) {
  let raw;
  try {
    raw = fs.readFileSync(markerPath, 'utf8');
  } catch {
    return null; // expected: no marker here at all -- not a program lane
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null; // expected: a torn/hand-mangled marker reads as "no marker" -- the gate re-checks
  }
}

/** The first candidate landing target that `git merge-base` resolves in `cwd`, else 'main'. */
function resolveTarget(cwd) {
  const candidates = ['main', 'origin/main', 'master', 'origin/master'];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const res = runGitRaw(cwd, ['merge-base', candidate, 'HEAD']);
    if (res.status === 0 && String(res.stdout || '').trim()) return candidate;
  }
  return 'main';
}

/** One line naming the raise: `[review-level] raised L0 -> L1 by <n> path(s): <first paths>`. */
function raiseLine(patch) {
  const first = (patch.raisedBy || []).slice(0, 3).join(', ');
  return `[review-level] raised ${patch.raisedFrom} -> ${patch.reviewLevel} by ${(patch.raisedBy || []).length} path(s): ${first}`;
}

/**
 * The check itself. `argv` is the process's arguments AFTER the script name (tools/pre-commit-hook.sh
 * passes the worktree as the one argument); `io` supplies the two streams, so a test can drive the REAL
 * raise IN-PROCESS — packages/ctm/tests/final-review-escalation.test.js does exactly that (a
 * meta-test), because a root `tests/**` file may not require a CTM module at all: a
 * literal `../packages/ctm...` fails tools/layout-literal-lint.js, `tooling/core-path/index.js`
 * fails the oss-isolation ratchet (tooling/ is personal and never exported), and a computed
 * `projectDirs()`-based specifier needs a tests/dynamic-requires.json row.
 *
 * @param {string[]} [argv] `argv[0]` = the worktree to check (default: this process's own arguments)
 * @param {{stdout?:{write:Function}, stderr?:{write:Function}}} [io] where a raise/warning is printed
 * @returns {number} always 0 -- the commit is never refused
 */
function main(argv = process.argv.slice(2), io = process) {
  const stdout = (io && io.stdout) || process.stdout;
  const stderr = (io && io.stderr) || process.stderr;
  const cwd = argv[0] ? path.resolve(argv[0]) : process.cwd();
  let gitDir;
  try {
    gitDir = resolveWorktreeGitDir(cwd);
  } catch {
    return 0; // no `.git` at all -> not a repository / not a lane: nothing to do
  }
  const markerPath = path.join(gitDir, MARKER_FILENAME);
  const marker = readMarker(markerPath);
  // The "no marker / no reviewLevel" fast path: NOT a single git call was made to reach here.
  if (!marker || typeof marker.reviewLevel !== 'string') return 0;
  try {
    const target = resolveTarget(cwd);
    const paths = laneChangedPaths((dir, args) => runGitRaw(dir, args), cwd, target, { staged: true });
    const patch = computeRaise({
      marker, paths, protectedGlobs: effectiveProtectedGlobs(marker), toolingGlobs: TOOLING_GLOBS, now: () => new Date(),
    });
    if (!patch) return 0;
    applyRaiseToMarkerFile(markerPath, patch);
    stdout.write(`${raiseLine(patch)}\n`);
    return 0;
  } catch (error) {
    // The commit is never refused. A raise we could not write is re-derived by the gate.
    stderr.write(`[review-level] warning: could not evaluate the review level: ${(error && error.message) || error}\n`);
    return 0;
  }
}

// Run as a SCRIPT (the hook's `node tools/review-level-check.js <worktree>`) this IS the process's verdict;
// `require`d as a module (meta-test drives the real raise in-process) it only defines `main`.
// The exit code is always 0 either way.
if (require.main === module) process.exitCode = main();
module.exports = { main };
