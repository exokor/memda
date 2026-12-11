'use strict';

// The FINALIZER — what an attempt's branch and worktree still hold.
//
// WHY THIS EXISTS. The reaper may delete a worktree and a branch, and the rule is "never
// lose work": a branch with commits that are not on `base` must reach
// `refs/ctm-archive/oneoff/<id>` BEFORE it is deleted, a dirty tree is never forced, and the main
// checkout is never a removal target. Every one of those decisions needs the same four facts, and
// this module is their ONE reader — pure over an injected git runner, so the reaper never invents a
// second opinion about what a branch holds.
//
//   uniqueCommits   the `+` lines of `git cherry <base> <branch>` (commits not patch-equivalent on
//                   base) UNION the merge commits in `git rev-list --merges <base>..<branch>`
//                   (`git cherry` marks a merge `-` even when base does not contain it, so the two
//                   readers are needed to answer "is there work here nobody has").
//   dirtyFiles      `git -C <worktreePath> status --porcelain` lines; 0 when the directory is gone.
//   mergedIntoBase  `git merge-base --is-ancestor <branch> <base>` — the step-4 gate.
//   worktreeExists  the directory is there at all.
//   isMainCheckout  the worktree IS the repository's main checkout → never removable.
//
// FAILURE POLICY. Every probe is a question whose "no" answer is also what a failing git command
// means here (a branch deleted under us, a worktree already gone, a repository this process cannot
// read). The dispositions below are all the CONSERVATIVE answer on empty input: no unique commits →
// nothing to archive; a dirty/absent/main-checkout tree → no removal. So a probe failure never throws
// out of this module and never turns into a destructive action.

const fsp = require('node:fs/promises');
const path = require('node:path');
// `git cherry`'s output has exactly ONE parser in this repository and it lives in
// `lib/landing/git.js`. The prober's patch-id arm wants the `-` (patch-equivalent) half; this module
// wants the `+` (unique-to-the-branch) half — opposite sides of the same parse — so `parseCherryMarks`
// returns both and neither caller forks the format. `git.js` is the landing directory's leaf (no local
// requires), so this edge adds no cycle; the require is reviewed in
// `lib/main-thread-lint-exemptions.json` (`cliOnlyModules.requirers`, cadence `pure`: only the pure
// parser is used, `git.js` spawns nothing at load, and this module never calls its synchronous helpers).
const { parseCherryMarks } = require('../landing/git');

/** Run one git command; a failure is data ("nothing readable"), never a throw out of this module. */
async function probe(git, args, cwd) {
  try {
    const out = await git(args, { cwd });
    return { ok: true, out: String(out == null ? '' : out) };
  } catch (error) {
    // expected: a probe's git command fails for exactly the states this module must answer
    // conservatively about (the branch no longer exists, the worktree was removed under us, the
    // repository is unreadable) — the caller reads `ok` and treats the empty answer as the
    // guarded one, so nothing here throws and nothing here escalates to a deletion.
    void error;
    return { ok: false, out: '' };
  }
}

/** The commit(s) `git cherry` reports as NOT patch-equivalent on base, plus unmerged merges. */
async function uniqueCommitsOf(git, repoRoot, baseRef, branch) {
  const unique = [];
  const seen = new Set();
  const cherry = await probe(git, ['cherry', baseRef, branch], repoRoot);
  if (cherry.ok) {
    // `+ <sha>` is a commit base does not have patch-equivalent; `- <sha>` is one it does. The parse
    // itself is `lib/landing/git.js#parseCherryMarks` — the ONE implementation of this format.
    for (const sha of parseCherryMarks(cherry.out).unique) {
      if (sha && !seen.has(sha)) {
        seen.add(sha);
        unique.push(sha);
      }
    }
  }
  const merges = await probe(git, ['rev-list', '--merges', `${baseRef}..${branch}`], repoRoot);
  if (merges.ok) {
    for (const raw of merges.out.split('\n')) {
      const sha = raw.trim();
      if (sha && !seen.has(sha)) {
        seen.add(sha);
        unique.push(sha);
      }
    }
  }
  return unique;
}

/** Tracked + untracked changes in the worktree, as a count; 0 when the directory is not there. */
async function dirtyFilesIn(git, worktreePath) {
  const status = await probe(git, ['status', '--porcelain'], worktreePath);
  if (!status.ok) return 0;
  return status.out.split('\n').filter((line) => line.trim() !== '').length;
}

/** The repository's MAIN checkout: the first entry of `git worktree list` (never a linked worktree). */
async function mainCheckoutOf(git, repoRoot) {
  const listed = await probe(git, ['worktree', 'list', '--porcelain'], repoRoot);
  if (listed.ok) {
    for (const line of listed.out.split('\n')) {
      const match = /^worktree\s+(.+)$/.exec(line.trim());
      if (match) return match[1].trim();
    }
  }
  const common = await probe(git, ['rev-parse', '--path-format=absolute', '--git-common-dir'], repoRoot);
  if (!common.ok || !common.out.trim()) return '';
  const dir = common.out.trim();
  return path.basename(dir) === '.git' ? path.dirname(dir) : dir;
}

/** The same real path, or the resolved string when the path cannot be resolved (it may be gone). */
async function canonical(target) {
  const raw = String(target == null ? '' : target);
  if (!raw) return '';
  try {
    return await fsp.realpath(raw);
  } catch (error) {
    // expected: a worktree path that no longer exists cannot be resolved — comparing the resolved
    // strings is the right answer for a path that is simply not there any more.
    void error;
    return path.resolve(raw);
  }
}

async function isDirectory(target) {
  const raw = String(target == null ? '' : target);
  if (!raw) return false;
  try {
    return (await fsp.stat(raw)).isDirectory();
  } catch (error) {
    // expected: an absent worktree directory is the normal state of an already-released attempt.
    void error;
    return false;
  }
}

/**
 * The four facts a release decision needs, read for ONE attempt.
 *
 * @param {{repoRoot: string, worktreePath?: string, branch?: string, baseRef?: string}} attempt
 * @param {{git: (args: string[], opts: {cwd: string}) => Promise<string>}} deps
 *   `git` is the process's registered git runner (`(args, {cwd}) -> stdout`, throwing on a non-zero
 *   exit) — production is lib/fleet-resolver-tick.js `runGitAsync`, a test injects a recorder.
 * @returns {Promise<{uniqueCommits: string[], dirtyFiles: number, mergedIntoBase: boolean,
 *                    worktreeExists: boolean, isMainCheckout: boolean}>}
 */
async function dispositionOf({ repoRoot, worktreePath = '', branch = '', baseRef = 'main' } = {}, { git } = {}) {
  if (typeof git !== 'function') throw new TypeError('dispositionOf: a git runner is required');
  const root = String(repoRoot == null ? '' : repoRoot);
  const tree = String(worktreePath == null ? '' : worktreePath);
  const ref = String(branch == null ? '' : branch);
  const base = String(baseRef == null ? '' : baseRef) || 'main';

  const worktreeExists = tree ? await isDirectory(tree) : false;
  const uniqueCommits = ref ? await uniqueCommitsOf(git, root, base, ref) : [];
  const dirtyFiles = worktreeExists ? await dirtyFilesIn(git, tree) : 0;
  const ancestry = ref
    ? await probe(git, ['merge-base', '--is-ancestor', ref, base], root)
    : { ok: false };
  const mainCheckout = await mainCheckoutOf(git, root);
  const [here, main] = await Promise.all([canonical(tree), canonical(mainCheckout)]);

  return {
    uniqueCommits,
    dirtyFiles,
    // Step 4's gate. `--is-ancestor` exits 1 for "no" and non-zero for "cannot tell"; both are
    // the non-destructive answer (the branch is kept unless an archive ref holds its tip).
    mergedIntoBase: Boolean(ancestry.ok),
    worktreeExists,
    isMainCheckout: Boolean(here && main && here === main),
  };
}

module.exports = { dispositionOf };
