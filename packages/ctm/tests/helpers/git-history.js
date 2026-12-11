'use strict';

const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../../tools/git-test-env');

// Resolve the entry by its path in the requested tree, never by the current worktree layout,
// and refuse an ambiguous or missing snapshot.
function readSourceAtRevision(repoRoot, revision, file) {
  const current = String(file).replace(/\\/g, '/');
  const candidates = [current];
  const options = { cwd: repoRoot, env: sanitizedGitEnv(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 };
  const entries = execFileSync('git', ['ls-tree', '-r', '--name-only', '-z', revision, '--', ...candidates], options)
    .split('\0').filter((entry) => candidates.includes(entry));
  if (entries.length !== 1) throw new Error('historical CTM source is missing or ambiguous');
  return execFileSync('git', ['show', `${revision}:${entries[0]}`], options);
}

// Historical non-vacuity assertions pin a base commit that predates the export
// (`git show <sha>:<path>`). The export has a fresh, single-commit history, so those
// objects can never exist there. Call this at the top of such an assertion:
//   if (!requireGitObject('abc1234', t)) return;
// It returns true when the object is present; otherwise it SKIPs the test (t.skip) and returns
// false. Only history-dependent assertions should call it.
const REPO_ROOT = require('node:path').resolve(__dirname, '..', '..', '..');

function hasGitObject(sha, cwd = REPO_ROOT) {
  const { spawnSync } = require('node:child_process');
  const r = spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd, env: sanitizedGitEnv(), stdio: 'ignore' });
  return r.status === 0;
}

function requireGitObject(sha, t, cwd) {
  if (hasGitObject(sha, cwd)) return true;
  t.skip(`pinned base ${sha} not in this repository history (open-source export has fresh history)`);
  return false;
}

module.exports = { readSourceAtRevision, hasGitObject, requireGitObject };
