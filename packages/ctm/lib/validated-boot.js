'use strict';

// Read-only verdict for the code an instance is about to boot.
//
// History: this module used to be the "validated boot" GUARD — a restart was refused (409
// `unvalidated_boot`) when the on-disk HEAD was ahead of `refs/landing/validated/main` (V), the newest
// main tip the post-merge verifier passed. That refusal was removed; what remains is the
// OBSERVABILITY half only: the read-only verdict, still recorded on the restart ledger's
// `requested`/boot rows so "what code did this restart run, and was it ahead of V?" stays
// answerable. Nothing here blocks, delays or refuses a restart any more.
//
// The verdict is never a policy: `validatedBootVerdict` says whether the on-disk HEAD equals V, is an
// ancestor of V, is ahead of V (the one NOT-ok verdict, now advisory only), or whether there is no fence
// at all. It never writes a ref.
//
// Async git only, on purpose: this runs on CTM's main thread, so bin/main-thread-lint.js must never
// see a sync child_process call here. The launcher is lib/process-launch.js's execFile (NOT
// node:child_process's), the same brokered binding lib/fleet-resolver-tick.js uses: on Linux libuv
// forks on the calling thread, so a native launch from the 3-4 GB CTM main process copies its whole
// heap (lib/fleet-resolver-tick.js:16-24). `promisify` picks up `execFile[util.promisify.custom]`
// (lib/process-launch.js:413), so `execFileAsync` resolves `{ stdout, stderr }` as usual.

const path = require('node:path');
const { execFile } = require('./process-launch');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

// A rev-parse/merge-base is local and instant; anything slower is a broken repo, not a slow one.
const GIT_TIMEOUT_MS = 5000;

// The landing fence. `refs/landing/validated/main` is the newest main tip the post-merge verifier
// passed. Read only -- this module never creates, moves or deletes a ref.
const VALIDATED_REF = 'refs/landing/validated/main';

// The five verdicts for the LOCAL read of one repo. `main_ahead_of_validated` is the only NOT-ok one;
// since the guard was removed it no longer refuses anything — it is recorded for observability.
const VERDICTS = Object.freeze({
  VALIDATED: 'validated',                       // head == V
  ANCESTOR: 'ancestor_of_validated',            // head is an ancestor of V (verified history behind V)
  MAIN_AHEAD: 'main_ahead_of_validated',        // V exists and head is NOT an ancestor of V (advisory)
  NO_REF: 'no_validated_ref',                   // no fence (fresh/OSS install)
  UNREADABLE: 'unreadable',                     // git failed -> fail open, record the error
});

/** The one async git read this module needs: stdout, trimmed. Throws on a non-zero exit. */
async function runGitAsync(args, { cwd, timeout = GIT_TIMEOUT_MS } = {}) {
  const { stdout } = await execFileAsync('git', args, { cwd, timeout, encoding: 'utf8' });
  return String(stdout == null ? '' : stdout).trim();
}

/** The repo root the instance runs from: `fromDir` is the package dir (server.js's `__dirname`). */
function resolveInstanceRepoRoot(fromDir) {
  const base = String(fromDir == null ? '' : fromDir).trim() || __dirname;
  // The CTM project directory (`packages/ctm`, from the layout table) sits under the repo root; in
  // every layout, walking up one level still lands inside the git
  // work tree (`git rev-parse HEAD` resolves the enclosing repo from any subdirectory), and the
  // shared `refs/landing/*` fence is visible from every work tree of that repo.
  try { return path.resolve(base, '..'); } catch { return base; }
}

/**
 * A non-zero `git rev-parse --verify --quiet <ref>` exits 1 (with `--quiet`, no output) when the ref
 * is absent; any other failure is a real error. `execFile`'s callback error carries the exit code in
 * `.code` (a number for a normal non-zero exit; `'ENOENT'` when git itself is missing).
 */
function isMissingRefError(error) {
  return Number(error?.code) === 1;
}

/** A short, bounded description of a git failure for the verdict row. */
function gitErrorMessage(error) {
  const code = error?.code == null ? '' : `code=${error.code}`;
  const stderr = String(error?.stderr || '').split('\n').map((line) => line.trim()).filter(Boolean)[0] || '';
  const message = String(error?.message || '').slice(0, 160);
  return [code, stderr || message].filter(Boolean).join(' ').slice(0, 200) || 'git failed';
}

/**
 * The read-only verdict for one repo root.
 *
 * @param {object}   o
 * @param {string}   o.repoRoot  the git work tree to read (required)
 * @param {string}  [o.headSha]  the on-disk HEAD; when absent it is read with `git rev-parse HEAD`
 * @param {Function}[o.runGit]   the git seam: `(args, {cwd}) => Promise<string>` (trimmed stdout),
 *                               throwing on a non-zero exit. Defaults to the brokered async launcher.
 * @returns {Promise<{ok:boolean, verdict:string, head:(string|null), validated:(string|null), error?:string}>}
 *   `ok:false` ONLY for `main_ahead_of_validated`. Every unreadable or fenceless result is `ok:true` so
 *   a git hiccup or an install with no landing queue can never look like a fault to a caller; and since
 *   the guard was removed, even `ok:false` is advisory — the caller records it and the restart proceeds.
 */
async function validatedBootVerdict({ repoRoot, headSha = '', runGit } = {}) {
  const cwd = String(repoRoot == null ? '' : repoRoot).trim();
  const git = typeof runGit === 'function' ? runGit : (args, opts) => runGitAsync(args, opts);
  let head = String(headSha == null ? '' : headSha).trim();
  if (!head) {
    try {
      head = String(await git(['rev-parse', 'HEAD'], { cwd })).trim();
    } catch (error) {
      return { ok: true, verdict: VERDICTS.UNREADABLE, head: null, validated: null, error: gitErrorMessage(error) };
    }
    if (!head) {
      return { ok: true, verdict: VERDICTS.UNREADABLE, head: null, validated: null, error: 'git rev-parse HEAD returned nothing' };
    }
  }

  let validated = null;
  try {
    validated = String(await git(['rev-parse', '--verify', '--quiet', VALIDATED_REF], { cwd })).trim();
  } catch (error) {
    // A missing ref is the fresh/OSS install case, not a failure.
    if (isMissingRefError(error)) return { ok: true, verdict: VERDICTS.NO_REF, head, validated: null };
    return { ok: true, verdict: VERDICTS.UNREADABLE, head, validated: null, error: gitErrorMessage(error) };
  }
  if (!validated) return { ok: true, verdict: VERDICTS.NO_REF, head, validated: null };

  if (head === validated) return { ok: true, verdict: VERDICTS.VALIDATED, head, validated };

  // `git merge-base --is-ancestor A B`: exit 0 -> A is an ancestor of B; exit 1 -> it is not.
  let ancestryCode = null;
  try {
    await git(['merge-base', '--is-ancestor', head, validated], { cwd });
    ancestryCode = 0;
  } catch (error) {
    ancestryCode = Number(error?.code);
    if (ancestryCode !== 1) {
      return { ok: true, verdict: VERDICTS.UNREADABLE, head, validated, error: gitErrorMessage(error) };
    }
  }
  if (ancestryCode === 0) return { ok: true, verdict: VERDICTS.ANCESTOR, head, validated };
  return { ok: false, verdict: VERDICTS.MAIN_AHEAD, head, validated };
}

module.exports = {
  GIT_TIMEOUT_MS,
  VALIDATED_REF,
  VERDICTS,
  gitErrorMessage,
  resolveInstanceRepoRoot,
  runGitAsync,
  validatedBootVerdict,
};
