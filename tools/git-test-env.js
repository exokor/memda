'use strict';

// CRITICAL: shared helper for any test that
// spawns its OWN `git` subprocess against a throwaway fixture directory. git exports
// GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE/etc into every process it spawns, including a
// hook that eventually runs a test file. `execFileSync('git', args, { cwd: fixtureDir
// })` with NO explicit `env` inherits `process.env` verbatim -- if GIT_DIR is
// present (leaked from an ambient git invocation upstream), `git init`/`git add
// .`/`git commit` in the fixture directory silently operate on the REAL repo GIT_DIR
// points at instead of the fixture. This is exactly how a test's mkRepo() helper
// wiped the real gitdir.
//
// Both runners (packages/ctm/bin/run-test-suite.js,
// packages/agent/tests/run-hermetic.js) already strip these vars from the env they spawn
// test children with, which closes that trigger path (hook ->
// test-gate.sh -> runner -> test child). This helper is the SECOND layer: any test
// that runs `git` itself should pass `{ ...sanitizedGitEnv(), cwd: fixtureDir }`
// (or spread `env: sanitizedGitEnv()`) so it is safe even invoked standalone
// (`node --test tests-integration/foo.test.js`) from a shell that happens to have
// GIT_DIR set.

const GIT_CONTEXT_ENV_KEYS = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]);

// A fixture repo must not run this host's system-wide git config either: a managed
// /etc/gitconfig can set core.hooksPath to a hook chain, and every fixture `git commit`
// then runs it (a chain of several slow hooks can put a test file past its 300 s budget).
// Git's own test suite isolates this the same way. The user's global config is left alone so
// a fixture that relies on the global identity still commits.
//
// A fixture repo must not start background maintenance either: git 2.54's `git commit` runs
// `git maintenance run --auto --detach`, whose detached `git repack` keeps writing
// .git/objects/info/packs after the command returns. A test teardown's fs.rmSync then races
// that writer and fails ENOTEMPTY (a leftover `repo/.git/objects/info/packs` is the tell;
// GIT_TRACE2 shows the maintenance → repack children). Auto-maintenance and auto-gc are switched off through the
// GIT_CONFIG_COUNT env channel, APPENDED after any entries the caller already set.
const FIXTURE_GIT_CONFIG = Object.freeze([['maintenance.auto', 'false'], ['gc.auto', '0']]);

function sanitizedGitEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of GIT_CONTEXT_ENV_KEYS) delete env[key];
  env.GIT_CONFIG_NOSYSTEM = '1';
  const parsed = Number.parseInt(env.GIT_CONFIG_COUNT || '0', 10);
  let count = Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
  // Idempotent: a second sanitizedGitEnv() over an already-sanitized env adds nothing.
  const present = new Set();
  for (let index = 0; index < count; index += 1) present.add(`${env[`GIT_CONFIG_KEY_${index}`]}=${env[`GIT_CONFIG_VALUE_${index}`]}`);
  for (const [key, value] of FIXTURE_GIT_CONFIG) {
    if (present.has(`${key}=${value}`)) continue;
    env[`GIT_CONFIG_KEY_${count}`] = key;
    env[`GIT_CONFIG_VALUE_${count}`] = value;
    count += 1;
  }
  env.GIT_CONFIG_COUNT = String(count);
  return env;
}

// Historical non-vacuity assertions pin a base commit from the private development history
// (`git show <sha>:<path>`). The OSS export has a fresh, single-commit history, so those
// objects can never exist here. Call this at the top of such an assertion:
//   if (!requireGitObject('abc1234', t)) return;
// It returns true when the object is present; otherwise it SKIPs the test (t.skip) and
// returns false. Only history-dependent assertions should call it.
function hasGitObject(sha, cwd = require('node:path').resolve(__dirname, '..')) {
  const { spawnSync } = require('node:child_process');
  const r = spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd, env: sanitizedGitEnv(), stdio: 'ignore' });
  return r.status === 0;
}

function requireGitObject(sha, t, cwd) {
  if (hasGitObject(sha, cwd)) return true;
  t.skip(`pinned base ${sha} not in this repository history (OSS export has fresh history)`);
  return false;
}

module.exports = { GIT_CONTEXT_ENV_KEYS, sanitizedGitEnv, hasGitObject, requireGitObject };
