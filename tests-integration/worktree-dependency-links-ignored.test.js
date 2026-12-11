'use strict';

// Every worktree materializer (tools/nightly-gate.sh, tools/test-gate.sh
// --merged-tree, tools/pre-commit-hook.sh, tools/dev.sh) SYMLINKS each TREE_SUBS
// node_modules to the source checkout's install. gitignore(5): "foo/ ... will not
// match a regular file or a symbolic link foo" -- a directory-only rule leaked the
// packages/ctm link as untracked and the browser release
// refused the nightly worktree ("requires a clean source worktree").
//
// Hermetic: a throwaway repo carrying a copy of this repo's .gitignore, with git's
// global/system config and the user's info/exclude out of reach, so only the
// checked-in rule can make a link ignored.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { TREE_SUBS } = require('../tools/deps-doctor');

const REPO = path.resolve(__dirname, '..');

function makeRepo(t, gitignoreText) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wt-deps-ignored-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const install = path.join(root, 'install');
  fs.mkdirSync(repo);
  fs.mkdirSync(install);
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: root };
  delete env.GIT_DIR; delete env.GIT_WORK_TREE; delete env.GIT_INDEX_FILE;
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(repo, '.gitignore'), gitignoreText);
  for (const sub of TREE_SUBS) {
    const dir = path.join(repo, sub);
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(install, path.join(dir, 'node_modules'));
  }
  return { git };
}

test('every TREE_SUBS node_modules symlink is ignored by the checked-in .gitignore', (t) => {
  assert.ok(TREE_SUBS.length >= 2, 'TREE_SUBS must name the dependency trees');
  const { git } = makeRepo(t, fs.readFileSync(path.join(REPO, '.gitignore'), 'utf8'));
  const leaked = git('status', '--porcelain', '--untracked-files=all')
    .split('\n').filter((line) => /node_modules/.test(line));
  assert.deepEqual(leaked, [], 'a dependency symlink is untracked, so a materialized worktree is never clean');
});

test('meta: the same check reports a directory-only node_modules/ rule as leaking', (t) => {
  const { git } = makeRepo(t, 'node_modules/\n');
  const leaked = git('status', '--porcelain', '--untracked-files=all')
    .split('\n').filter((line) => /node_modules/.test(line));
  assert.equal(leaked.length, TREE_SUBS.length, 'every symlink leaks under a trailing-slash rule');
});
