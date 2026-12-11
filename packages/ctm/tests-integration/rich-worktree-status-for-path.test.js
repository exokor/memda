// Unit coverage for richWorktreeStatusForPath (git-utils.js) — the lean
// single-worktree status used by the on-turn-finish fast refresh that keeps the
// sidebar dirty/commit badge from going stale for ~60s. The whole point is that
// the LIVE branch checked out at the path is the truth (a worktree directory
// named "coding-2" can be on branch "feature/other"), and that the
// dirty / ahead / unmerged counts are computed for that live branch.
//
// Hermetic: builds throwaway git repos in a temp dir; never touches the real repo.

'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { richWorktreeStatusForPath } = require('../git-utils');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

function gitIn(dir, args) { execFileSync('git', args, { env: sanitizedGitEnv(), cwd: dir, stdio: 'pipe' }); }
function gitOut(dir, args, options = {}) { return execFileSync('git', args, { env: sanitizedGitEnv(), cwd: dir, stdio: 'pipe', ...options }).toString().trim(); }
function initRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  gitIn(dir, ['init', '-q', '-b', 'main']);
  gitIn(dir, ['config', 'user.email', 't@t']);
  gitIn(dir, ['config', 'user.name', 'tester']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  gitIn(dir, ['add', '-A']);
  gitIn(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}

let dir;
before(() => {
  dir = initRepo('rwsfp-');
  // Branch name deliberately differs from any worktree directory name.
  gitIn(dir, ['checkout', '-q', '-b', 'feature-xyz']);
  fs.writeFileSync(path.join(dir, 'b.txt'), 'two\n');
  gitIn(dir, ['add', '-A']);
  gitIn(dir, ['commit', '-q', '-m', 'ahead commit']);
  // Dirty a TRACKED file (untracked files are intentionally excluded from the badge).
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\nmodified\n');
});
after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

test('reports the LIVE branch + ahead/unmerged/tracked-dirty (name≠branch case)', async () => {
  const wt = await richWorktreeStatusForPath(dir, { mainBranch: 'main' });
  assert.ok(wt, 'should return a status object');
  assert.equal(wt.branch, 'feature-xyz');   // live branch is the truth, not a dir label
  assert.equal(wt.isMain, false);
  assert.equal(wt.ahead, 1);                 // one commit ahead of main
  assert.equal(wt.unmergedCommits, 1);       // main..HEAD
  assert.equal(wt.trackedDirtyFiles, 1);     // a.txt modified
  assert.equal(wt.state, 'dirty');           // tracked-dirty dominates state
});

test('untracked-only changes do not count as tracked-dirty', async () => {
  const d = initRepo('rwsfp-untracked-');
  try {
    gitIn(d, ['checkout', '-q', '-b', 'feat-untracked']);
    fs.writeFileSync(path.join(d, 'new-untracked.txt'), 'x\n'); // never `git add`ed
    const wt = await richWorktreeStatusForPath(d, { mainBranch: 'main' });
    assert.equal(wt.branch, 'feat-untracked');
    assert.equal(wt.trackedDirtyFiles, 0);
    assert.equal(wt.untrackedFiles, 1);
    assert.equal(wt.unmergedCommits, 0);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('clean feature branch synced with main → clean, no unmerged', async () => {
  const d = initRepo('rwsfp-clean-');
  try {
    gitIn(d, ['checkout', '-q', '-b', 'feat-clean']);
    const wt = await richWorktreeStatusForPath(d, { mainBranch: 'main' });
    assert.equal(wt.branch, 'feat-clean');
    assert.equal(wt.ahead, 0);
    assert.equal(wt.unmergedCommits, 0);
    assert.equal(wt.trackedDirtyFiles, 0);
    assert.equal(wt.state, 'clean');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('a missing comparison base is unknown and cannot be presented as safe clean state', async () => {
  const d = initRepo('rwsfp-missing-base-');
  try {
    gitIn(d, ['checkout', '-q', '-b', 'feat-no-base']);
    const wt = await richWorktreeStatusForPath(d, { mainBranch: 'does-not-exist' });
    assert.equal(wt.comparisonState, 'unavailable');
    assert.equal(wt.rawAhead, null);
    assert.equal(wt.state, 'unknown');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('merge-only commit that adds a file remains ahead even when patch-unique count is zero', async () => {
  const d = initRepo('rwsfp-merge-only-');
  try {
    // Give main a parent, then create a normal commit solely to obtain a tree with
    // the new file. The actual topic ref is a real merge commit whose parents are
    // already reachable from main, so its only unique commit is the merge itself.
    fs.writeFileSync(path.join(d, 'base.txt'), 'base\n');
    gitIn(d, ['add', 'base.txt']);
    gitIn(d, ['commit', '-q', '-m', 'base parent']);
    const main = gitOut(d, ['rev-parse', 'HEAD']);
    const parent = gitOut(d, ['rev-parse', 'HEAD^']);
    gitIn(d, ['checkout', '-q', '-b', 'tree-source']);
    fs.writeFileSync(path.join(d, 'merge-only.txt'), 'merge-only content\n');
    gitIn(d, ['add', 'merge-only.txt']);
    gitIn(d, ['commit', '-q', '-m', 'tree source']);
    const sourceTree = gitOut(d, ['rev-parse', 'HEAD^{tree}']);
    const merge = gitOut(d, ['commit-tree', sourceTree, '-p', main, '-p', parent], { input: 'merge-only content\n' });
    gitIn(d, ['update-ref', 'refs/heads/merge-only', merge]);
    gitIn(d, ['checkout', '-q', 'merge-only']);

    const wt = await richWorktreeStatusForPath(d, { mainBranch: 'main' });
    assert.equal(gitOut(d, ['diff', '--name-only', 'main', 'merge-only']), 'merge-only.txt');
    assert.equal(wt.unmergedCommits, 0, 'legacy patch-only badge deliberately excludes merge commits');
    assert.equal(wt.rawAhead, 1, 'raw reachability includes the unique merge commit');
    assert.equal(wt.mergeEffect, 'changes');
    assert.equal(wt.netContentDiffers, true);
    assert.equal(wt.state, 'ahead', 'raw merge content must not be classified clean');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('returns null for a path that is not a git repo / does not exist', async () => {
  assert.equal(await richWorktreeStatusForPath(path.join(dir, 'nope')), null);
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'rwsfp-plain-'));
  try { assert.equal(await richWorktreeStatusForPath(plain), null); }
  finally { fs.rmSync(plain, { recursive: true, force: true }); }
});
