'use strict';

// The git reader. Every git call the reaper makes goes through the
// `invoke` function threaded on the ctx, so a test can wrap it with a recorder and
// prove no network command is ever spawned. The only git WRITES anywhere in the
// reaper are `git worktree remove` / `git worktree prune`, and those live in
// lib/remove.js.
//
// parsePorcelain is reused verbatim from tools/worktree-gc.js (leave that tool
// unchanged). It does not surface a worktree's `locked` line, so listWorktrees reads
// that line from the same output separately (the self check needs it).

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { parsePorcelain } = require('../../worktree-gc');
const { REASONS } = require('./constants');

/** The default invoker: execFileSync with utf8 encoding. Throws on a non-zero exit. */
function defaultInvoke(file, args, options = {}) {
  return execFileSync(file, args, { encoding: 'utf8', ...options });
}

/** Run one git command, returning stdout. Throws on a non-zero exit (like execFileSync). */
function git(invoke, args, options = {}) {
  return invoke('git', args, options);
}

/** Run one git command, capturing the failure instead of throwing. */
function tryGit(invoke, args, options = {}) {
  try {
    return { ok: true, stdout: git(invoke, args, options), status: 0 };
  } catch (error) {
    return {
      ok: false,
      stdout: '',
      status: typeof error.status === 'number' ? error.status : null,
      error,
    };
  }
}

/** `git rev-parse --show-toplevel` from `cwd`, or null when not inside a repo. */
function findRepoRoot(invoke, cwd, env) {
  const result = tryGit(invoke, ['rev-parse', '--show-toplevel'], { cwd, env });
  return result.ok ? result.stdout.trim() : null;
}

/**
 * The set of paths named by a `locked` line in `git worktree list --porcelain`
 * output. A locked worktree is the owner's keep switch.
 */
function parseLockedPaths(raw) {
  const locked = new Set();
  let current = null;
  for (const line of raw.split('\n')) {
    if (line.startsWith('worktree ')) current = line.slice('worktree '.length).trim();
    else if (current && line === 'locked') locked.add(current);
    else if (current && line.startsWith('locked ')) locked.add(current);
  }
  return locked;
}

/**
 * The linked worktrees of `repo` (main first), each `{ path, branch, headSha, detached,
 * bare, isMain, locked }`. Bare entries are dropped -- they have no working tree.
 */
function listWorktrees(invoke, repo, env) {
  const raw = git(invoke, ['worktree', 'list', '--porcelain'], { cwd: repo, env });
  const locked = parseLockedPaths(raw);
  return parsePorcelain(raw)
    .filter((entry) => entry.bare !== true)
    .map((entry, index) => ({ ...entry, isMain: index === 0, locked: locked.has(entry.path) }));
}

/** The remote default branch name (`main`/`master`/...), from origin/HEAD, else a probe. */
function defaultBranch(invoke, repo, env) {
  const head = tryGit(invoke, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { cwd: repo, env });
  if (head.ok && head.stdout.trim()) return head.stdout.trim().replace(/^origin\//, '');
  for (const candidate of ['main', 'master']) {
    const probe = tryGit(invoke, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${candidate}`], { cwd: repo, env });
    if (probe.ok) return candidate;
  }
  return 'main';
}

/** The worktree's own gitdir (`git rev-parse --absolute-git-dir`), or null. */
function gitDir(invoke, worktree, env) {
  const result = tryGit(invoke, ['rev-parse', '--absolute-git-dir'], { cwd: worktree, env });
  return result.ok ? result.stdout.trim() : null;
}

/** The worktree's HEAD commit time in epoch seconds, or null. */
function headCommitTime(invoke, worktree, env) {
  const result = tryGit(invoke, ['log', '-1', '--format=%ct', 'HEAD'], { cwd: worktree, env });
  if (!result.ok) return null;
  const seconds = Number.parseInt(result.stdout.trim(), 10);
  return Number.isFinite(seconds) ? seconds : null;
}

/** `git merge-base --is-ancestor <rev> <ref>`: true (exit 0), false (exit 1), null (error). */
function isAncestor(invoke, cwd, rev, ref, env) {
  const result = tryGit(invoke, ['merge-base', '--is-ancestor', rev, ref], { cwd, env });
  if (result.ok) return true;
  if (result.status === 1) return false;
  return null;
}

// The porcelain v1 two-letter codes that mean an unmerged (conflicted) path.
const CONFLICT_CODES = /^(DD|AU|UD|UA|DU|AA|UU) /;

/**
 * The full "clean" verdict for a worktree, with the reason codes it reports.
 * It is clean only when there is no in-progress operation, no `index.lock`, no
 * `.gitmodules`, no unmerged index entry, and `git --no-optional-locks status
 * --porcelain=v1 -uall --ignore-submodules=none` prints nothing -- and only when
 * `git status` itself exited 0 (a failure is `status-failed`, never "clean").
 *
 * @returns {{ clean: boolean, reasons: string[], gitdir: (string|null) }}
 */
function worktreeStatus(invoke, worktree, env) {
  const reasons = [];
  const dir = gitDir(invoke, worktree, env);
  if (inProgressOperation(dir)) reasons.push(REASONS.opInProgress);
  if (dir && fs.existsSync(path.join(dir, 'index.lock'))) reasons.push(REASONS.indexLock);
  if (hasGitmodules(worktree)) reasons.push(REASONS.submodules);
  const result = tryGit(
    invoke,
    ['--no-optional-locks', 'status', '--porcelain=v1', '-uall', '--ignore-submodules=none'],
    { cwd: worktree, env },
  );
  if (!result.ok) {
    reasons.push(REASONS.statusFailed);
  } else {
    const lines = result.stdout.split('\n').filter((line) => line.trim().length > 0);
    if (lines.some((line) => CONFLICT_CODES.test(line))) reasons.push(REASONS.conflicts);
    else if (lines.length > 0) reasons.push(REASONS.dirty);
  }
  return { clean: reasons.length === 0, reasons, gitdir: dir };
}

/** clean is `worktreeStatus().clean` (a git failure is NOT clean, fail closed). */
function isClean(invoke, worktree, env) {
  return worktreeStatus(invoke, worktree, env).clean;
}

/** Never fetch. The default-branch ref name for the merged test. */
function originDefaultRef(invoke, repo, env) {
  return `refs/remotes/origin/${defaultBranch(invoke, repo, env)}`;
}

/** `git tag --list 'salvage/*' --contains HEAD` non-empty means merged-by-salvage. */
function salvageTagContainsHead(invoke, worktree, env) {
  const result = tryGit(invoke, ['tag', '--list', 'salvage/*', '--contains', 'HEAD'], { cwd: worktree, env });
  return result.ok && result.stdout.trim().length > 0;
}

/** The worktree's tracked files as absolute paths (`git ls-files -z`, run in the worktree). */
function trackedFiles(invoke, worktree, env) {
  const result = tryGit(invoke, ['ls-files', '-z'], { cwd: worktree, env });
  if (!result.ok) return [];
  return result.stdout.split('\0').filter((name) => name.length > 0).map((name) => path.join(worktree, name));
}

/**
 * An in-progress git operation is one of these markers inside the gitdir. Never
 * the mtimes of logs/HEAD or index -- only the marker files' presence.
 */
const OP_MARKERS = Object.freeze([
  'MERGE_HEAD',
  'rebase-merge',
  'rebase-apply',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_LOG',
]);

function inProgressOperation(gitdir) {
  if (!gitdir) return false;
  return OP_MARKERS.some((marker) => fs.existsSync(path.join(gitdir, marker)));
}

/** A `.gitmodules` file makes the worktree non-clean. */
function hasGitmodules(worktree) {
  return fs.existsSync(path.join(worktree, '.gitmodules'));
}

module.exports = {
  defaultInvoke,
  git,
  tryGit,
  findRepoRoot,
  parseLockedPaths,
  listWorktrees,
  defaultBranch,
  gitDir,
  headCommitTime,
  isAncestor,
  worktreeStatus,
  isClean,
  originDefaultRef,
  salvageTagContainsHead,
  trackedFiles,
  inProgressOperation,
  hasGitmodules,
  OP_MARKERS,
};
