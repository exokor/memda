'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { materializeBoundarySnapshot } = require('../lib/memda-snapshot-materializer');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

test('materializes an exact side-git commit without changing the source workspace', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-snapshot-materialize-'));
  try {
    const repo = path.join(dir, 'side-repo');
    const target = path.join(dir, 'target');
    fs.mkdirSync(repo);
    execFileSync('git', ['init', repo], { env: sanitizedGitEnv() });
    fs.writeFileSync(path.join(repo, 'state.txt'), 'boundary state\n');
    execFileSync('git', ['-C', repo, 'add', '.'], { env: sanitizedGitEnv() });
    execFileSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'boundary'], { env: sanitizedGitEnv() });
    const commit = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { env: sanitizedGitEnv(), encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(repo, 'state.txt'), 'later source state\n');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'stale.txt'), 'remove me');
    await materializeBoundarySnapshot({ boundary: { worktree: { repoDir: repo, commit } }, targetPath: target });
    assert.equal(fs.readFileSync(path.join(target, 'state.txt'), 'utf8'), 'boundary state\n');
    assert.equal(fs.existsSync(path.join(target, 'stale.txt')), false);
    assert.equal(fs.readFileSync(path.join(repo, 'state.txt'), 'utf8'), 'later source state\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('worktree overlay preserves its .git link and rejects missing boundaries', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-worktree-overlay-'));
  try {
    fs.writeFileSync(path.join(dir, '.git'), 'gitdir: /tmp/example\n');
    await assert.rejects(
      materializeBoundarySnapshot({ boundary: {}, targetPath: dir, preserveGit: true }),
      (error) => error.code === 'workspace_snapshot_unavailable',
    );
    assert.equal(fs.existsSync(path.join(dir, '.git')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
