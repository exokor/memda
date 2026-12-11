'use strict';

// Read the COMMITTED diff a finished lane
// produced, so lib/lane-policy/diff-detectors.js can measure what its declared nature did in practice.
//
// WHAT IT READS, and what it refuses to read. The diff is `git diff --no-color --no-ext-diff
// <merge-base>..HEAD` — the lane's COMMITTED work only, never the working tree (an uncommitted edit is
// not the lane's delivered change). The merge-base is taken against the lane's base: the caller's
// `baseRef` when it has one, else `main`. A HEAD with no merge-base (an unrelated history) is `no_base`.
//
// NEVER THROWS. Every failure is REPORTED once (console.warn) and answered as a `read` reason, never
// thrown: a lane end must complete and still write its outcome row even when git is unavailable, slow or
// the diff is enormous. The 5 s timeout and 4 MiB buffer bound the cost so a lane end is never delayed
// beyond them; an over-limit diff is `too_large`.
//
// HOW IT LAUNCHES GIT. Through CTM's ONE process seam, `lib/process-launch` (`promisify(execFile)`), the
// same way lib/program/lane-review-level.js runs its recipe_ref probe — a raw `node:child_process` spawn
// on the server main thread is a bin/main-thread-lint.js failure. Async only: this runs on CTM's single
// event loop, so neither a hung `git` nor a slow disk may freeze the server (the timeout is what makes
// that true), and a test can inject `options.runGit` to answer with canned bytes instead of spawning.

const { promisify } = require('node:util');
const { execFile } = require('../process-launch');

const execFileAsync = promisify(execFile);

/** The diff-reading statuses, in the closed set the recorded `read` field carries. */
const DIFF_READ_STATUSES = Object.freeze(['ok', 'no_worktree', 'no_base', 'git_failed', 'too_large']);

/** The default base when the caller (and the marker) name none. */
const DEFAULT_BASE = 'main';
/** The wall-clock cap on one `git` invocation: a lane end must not wait on git. */
const GIT_TIMEOUT_MS = 5000;
/** The most diff bytes we will read (4 MiB); beyond it the answer is `too_large`, never an allocation. */
const GIT_MAX_BUFFER = 4 * 1024 * 1024;

/**
 * The async git runner: `deps.runGit` in tests, else a real async spawn through CTM's process seam.
 * Resolves the command's stdout; REJECTS with the child_process error on any failure, whose `code` is the
 * exit status (1 = no common ancestor) or a launch/limit code (`ENOENT`, `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`).
 * @param {{runGit?:Function}} [deps]
 * @returns {(args:string[], opts:{cwd:string}) => Promise<string>}
 */
function gitRunner(deps) {
  if (deps && typeof deps.runGit === 'function') return deps.runGit;
  return async (args, { cwd } = {}) => {
    const out = await execFileAsync('git', args, {
      cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER,
    });
    return String(out.stdout == null ? '' : out.stdout);
  };
}

/** Was this git failure the maxBuffer cap being hit (the diff was larger than we will read)? */
function isTooLarge(error) {
  if (!error) return false;
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return true;
  return /maxBuffer/i.test(String(error.message || ''));
}

/**
 * The committed diff of the lane checkout at `worktreePath`.
 *
 * @param {string} worktreePath the lane's worktree (a folder or adopted lane has none → `no_worktree`)
 * @param {{baseRef?:string, runGit?:Function}} [options] `baseRef` is the lane's base (the marker's
 *   `base` when it carries one, else `main`); `runGit` is the injectable async git runner (a test's fake)
 * @returns {Promise<{read:'ok'|'no_worktree'|'no_base'|'git_failed'|'too_large', text:string|null}>}
 */
async function readLaneDiff(worktreePath, options = {}) {
  const dir = typeof worktreePath === 'string' ? worktreePath.trim() : '';
  if (!dir) return { read: 'no_worktree', text: null };
  const run = gitRunner(options);
  const requested = options && typeof options.baseRef === 'string' ? options.baseRef.trim() : '';
  const base = requested || DEFAULT_BASE;
  let mergeBase;
  try {
    mergeBase = String(await run(['merge-base', base, 'HEAD'], { cwd: dir }) || '').trim();
  } catch (error) {
    // REPORT: a base that shares no history with HEAD, or a git that refused, costs the lane its diff
    // measurement at worst — never the lane end. Exit 1 is `no_base` (no common ancestor); anything else
    // (a launch failure, a timeout) is a real git failure.
    console.warn(`[lane-policy/lane-diff] git merge-base ${base} HEAD failed:`, (error && error.message) || error);
    return { read: Number(error && error.code) === 1 ? 'no_base' : 'git_failed', text: null };
  }
  if (!mergeBase) {
    console.warn(`[lane-policy/lane-diff] no merge-base for ${base}..HEAD`);
    return { read: 'no_base', text: null };
  }
  try {
    const text = String(await run(['diff', '--no-color', '--no-ext-diff', `${mergeBase}..HEAD`], { cwd: dir }) || '');
    return { read: 'ok', text };
  } catch (error) {
    if (isTooLarge(error)) return { read: 'too_large', text: null };
    // REPORT: any other git failure is reported once; the caller records the reason.
    console.warn('[lane-policy/lane-diff] git diff failed:', (error && error.message) || error);
    return { read: 'git_failed', text: null };
  }
}

module.exports = { readLaneDiff, gitRunner, DIFF_READ_STATUSES, DEFAULT_BASE, GIT_TIMEOUT_MS, GIT_MAX_BUFFER };
