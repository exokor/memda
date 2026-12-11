'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { canonicalRepoKey, clearRepoIdentityCache } = require('../coding/repo-identity');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

function git(args, cwd) {
  return execFileSync('git', args, { env: sanitizedGitEnv(), cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

test('linked worktrees share one canonical repo key while unrelated repositories stay isolated', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-repo-identity-'));
  const main = path.join(root, 'main');
  const linked = path.join(root, 'linked');
  const unrelated = path.join(root, 'unrelated');
  fs.mkdirSync(main);
  fs.mkdirSync(unrelated);
  try {
    git(['init'], main);
    git(['config', 'user.email', 'fixture@example.invalid'], main);
    git(['config', 'user.name', 'Fixture'], main);
    fs.writeFileSync(path.join(main, 'README.md'), 'fixture\n');
    git(['add', 'README.md'], main);
    git(['commit', '-m', 'fixture'], main);
    git(['worktree', 'add', '-b', 'fixture-linked', linked], main);

    git(['init'], unrelated);
    clearRepoIdentityCache();
    const mainKey = canonicalRepoKey(main);
    const linkedKey = canonicalRepoKey(linked);
    const unrelatedKey = canonicalRepoKey(unrelated);

    assert.equal(mainKey, fs.realpathSync(main));
    assert.equal(linkedKey, mainKey);
    assert.notEqual(unrelatedKey, mainKey);
  } finally {
    try { git(['worktree', 'remove', '--force', linked], main); } catch {}
    clearRepoIdentityCache();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('non-git directories fall back to their canonical path', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-repo-identity-plain-'));
  try {
    clearRepoIdentityCache();
    assert.equal(canonicalRepoKey(root), fs.realpathSync(root));
  } finally {
    clearRepoIdentityCache();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
