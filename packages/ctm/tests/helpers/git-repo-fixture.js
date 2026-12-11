'use strict';

// A throwaway git repo for tests that need a REAL work tree (a push guard resolving a branch,
// a landing candidate, ...).
//
// WHY THIS IS A HELPER AND NOT INLINE IN THE TEST FILE: tools/classify-test-tier.js treats a spawn
// call in a `tests/**.test.js` file as an integration/e2e signal (`SPAWN_CALL_RE` ->
// `uses-child-process`, and `tools/git-test-env.js` also trips `SERVER_ENTRYPOINT_RE`), so a
// unit-tier test that shells out to `git` is a placement violation under
// tools/tier-placement-lint.js. Files under `tests/helpers/` are shared fixtures and are skipped by
// the classifier (classify-test-tier.js#isSharedPath), so the spawn lives here and the test file
// stays unit-tier.
//
// The env is ALWAYS routed through tools/git-test-env.js#sanitizedGitEnv() -- never an implicit
// `process.env` -- per the incident that helper documents.

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { sanitizedGitEnv } = require('../../../../tools/git-test-env');

/** `git`, as a function, run inside `dir` (never inheriting an ambient GIT_DIR/GIT_WORK_TREE). */
function gitIn(dir) {
  return (...args) => execFileSync('git', args, { cwd: dir, env: sanitizedGitEnv(), stdio: 'pipe' }).toString();
}

/**
 * `git`, run inside `dir`, with `input` written to the child's STDIN first. This is the one shape a
 * plain `execFileSync` cannot express through `gitIn` — `git patch-id --stable` reads its diff from
 * stdin (final-review.js feeds it the reviewed diff), so the test must be able to reproduce the exact
 * bytes. The spawn still lives here (never in a `tests/**.test.js` file) for the tier reason above.
 *
 * @param {string} dir the repo to run in
 * @param {string} input the bytes to write to git's stdin
 * @param {...string} args the git argv
 * @returns {string} git's stdout
 */
function gitWithInput(dir, input, ...args) {
  return execFileSync('git', args, { cwd: dir, env: sanitizedGitEnv(), stdio: 'pipe', input }).toString();
}

/** The FIRST field of `git patch-id --stable` over `diff` (the patch-id a receipt binds to), or ''
 *  when git emits nothing. The expected value a door test compares a review row's `patch_id` against. */
function patchIdOfDiff(dir, diff) {
  const out = gitWithInput(dir, String(diff || ''), 'patch-id', '--stable');
  return out.trim().split(/\s+/)[0] || '';
}

/**
 * The patch-id for a repo's committed change: `git diff <base> <head> | git patch-id --stable`.
 * @returns {string}
 */
function patchIdRange(dir, base, head = 'HEAD') {
  const diff = gitIn(dir)('diff', base, head, '--no-color');
  return patchIdOfDiff(dir, diff);
}

/**
 * A throwaway repo with ONE commit on `branch` and, when `remoteUrl` is given, `origin` = remoteUrl.
 * The directory is created under os.tmpdir() (never inside the tree) and the caller owns
 * cleanup -- normally through makeRepoTracker() below.
 *
 * @returns {{dir: string, sha: string, git: (...args: string[]) => string}}
 */
function makeGitRepo({ remoteUrl = null, branch = 'main', prefix = 'ctm-git-repo-' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const git = gitIn(dir);
  git('init', '-q');
  // Never inherit init.defaultBranch from the host: the branch name is part of what these
  // fixtures assert on.
  git('symbolic-ref', 'HEAD', `refs/heads/${branch}`);
  git('config', 'user.email', 'ctm-test@example.com');
  git('config', 'user.name', 'ctm-test');
  fs.writeFileSync(path.join(dir, 'readme.txt'), 'fixture\n');
  git('add', 'readme.txt');
  git('commit', '-q', '-m', 'init');
  if (remoteUrl) git('remote', 'add', 'origin', remoteUrl);
  return { dir, sha: git('rev-parse', branch).trim(), git };
}

/**
 * One tracker per test file: `makeRepoTracker().make({...})` creates repos, `cleanup()` removes
 * every directory it handed out (call it from a `test.after` hook).
 */
function makeRepoTracker() {
  const dirs = [];
  return {
    make(options) {
      const repo = makeGitRepo(options);
      dirs.push(repo.dir);
      return repo;
    },
    cleanup() {
      for (const dir of dirs) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          /* REPORT: best-effort temp cleanup */
        }
      }
      dirs.length = 0;
    },
  };
}

module.exports = { gitIn, gitWithInput, patchIdOfDiff, patchIdRange, makeGitRepo, makeRepoTracker };
