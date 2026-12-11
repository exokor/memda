'use strict';

// Meta-test for tools/worktree-gc.js.
//
// Builds a SCRATCH git repo + worktrees under a tmp dir (never touches the
// developer's real repo or its worktrees). Exercises --report classification
// and --prune's refusal/safety gates. --prune is invoked ONLY against this
// scratch fixture, never against the real repo.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const script = path.join(__dirname, '..', '..', '..', 'tools', 'worktree-gc.js');

function git(args, cwd, env = {}) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: sanitizedGitEnv({ ...process.env, ...env }) });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  }
  return result.stdout;
}

function commit(cwd, message, date) {
  const env = {
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  git(['commit', '-m', message, '--allow-empty'], cwd, env);
}

function buildFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-gc-fixture-'));
  const repo = path.join(root, 'main-repo');
  fs.mkdirSync(repo, { recursive: true });
  git(['init', '-q', '-b', 'main'], repo);
  git(['config', 'user.email', 'test@example.com'], repo);
  git(['config', 'user.name', 'Test'], repo);
  commit(repo, 'initial', '2020-01-01T00:00:00Z');

  // Worktree 1: clean + merged + old (>7d idle) — should be suggest-prune.
  const oldPath = path.join(root, 'wt-old-clean-merged');
  git(['branch', 'old-clean-merged'], repo);
  git(['worktree', 'add', oldPath, 'old-clean-merged'], repo);
  // HEAD already equals main's tip (merged), and its commit date is old
  // because it wasn't advanced — reuse the initial commit date by not
  // committing further; age comes from that commit.

  // Worktree 2: dirty — should be needs-decision, never suggested.
  const dirtyPath = path.join(root, 'wt-dirty');
  git(['branch', 'dirty-branch'], repo);
  git(['worktree', 'add', dirtyPath, 'dirty-branch'], repo);
  fs.writeFileSync(path.join(dirtyPath, 'scratch.txt'), 'uncommitted\n');

  // Worktree 3: unmerged (diverged from main, not an ancestor) — needs-decision.
  const unmergedPath = path.join(root, 'wt-unmerged');
  git(['checkout', '-q', '-b', 'unmerged-branch'], repo);
  commit(repo, 'unmerged work on repo HEAD', '2026-08-01T00:00:00Z');
  git(['checkout', '-q', 'main'], repo);
  git(['worktree', 'add', unmergedPath, 'unmerged-branch'], repo);

  return { root, repo, oldPath, dirtyPath, unmergedPath };
}

function run(args, cwd) {
  return spawnSync(process.execPath, [script, ...args, '--cwd', cwd], { encoding: 'utf8' });
}

test('worktree-gc --report classifies clean+merged+old, dirty, and unmerged correctly', () => {
  const ctx = buildFixture();
  const result = run(['--report'], ctx.repo);
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout;

  assert.match(out, /wt-old-clean-merged/);
  assert.match(out, /wt-dirty/);
  assert.match(out, /wt-unmerged/);

  assert.match(out, /Suggested prune \(clean AND idle>7d AND merged\): 1/);
  assert.match(out, new RegExp(`Suggested prune[\\s\\S]*${ctx.oldPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

  assert.match(out, /Needs decision \(dirty or unmerged or unknown\): 2/);
  assert.match(out, /dirty=true/);
  assert.match(out, /merged=false/);

  fs.rmSync(ctx.root, { recursive: true, force: true });
});

test('worktree-gc --prune --yes --limit removes exactly the clean+merged+old worktree and leaves others', () => {
  const ctx = buildFixture();
  const result = run(['--prune', '--yes', '--limit', '10'], ctx.repo);
  assert.equal(result.status, 0, result.stdout + result.stderr);

  assert.equal(fs.existsSync(ctx.oldPath), false, 'clean+merged+old worktree should be removed');
  assert.equal(fs.existsSync(ctx.dirtyPath), true, 'dirty worktree must be refused/left in place');
  assert.equal(fs.existsSync(ctx.unmergedPath), true, 'unmerged worktree must be refused/left in place');

  // Branches are never deleted, even for the pruned worktree.
  const branches = git(['branch', '--list'], ctx.repo);
  assert.match(branches, /old-clean-merged/);
  assert.match(branches, /dirty-branch/);
  assert.match(branches, /unmerged-branch/);

  fs.rmSync(ctx.root, { recursive: true, force: true });
});

test('worktree-gc --prune without --yes refuses and changes nothing', () => {
  const ctx = buildFixture();
  const result = run(['--prune', '--limit', '10'], ctx.repo);
  assert.notEqual(result.status, 0);
  assert.equal(fs.existsSync(ctx.oldPath), true);
  fs.rmSync(ctx.root, { recursive: true, force: true });
});

test('worktree-gc --prune with --yes but missing --limit refuses and changes nothing', () => {
  const ctx = buildFixture();
  const result = run(['--prune', '--yes'], ctx.repo);
  assert.notEqual(result.status, 0);
  assert.equal(fs.existsSync(ctx.oldPath), true);
  fs.rmSync(ctx.root, { recursive: true, force: true });
});
