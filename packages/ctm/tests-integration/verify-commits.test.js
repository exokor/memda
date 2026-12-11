'use strict';
const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const gitUtils = require('../git-utils');

// CRITICAL: every git invocation must use a scrubbed env so a
// leaked ambient GIT_DIR can't redirect this file's git init/config/commit onto the
// real repo. See tools/git-test-env.js.
const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');

const _dirs = [];
function mkRepo() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-vc-'));
  _dirs.push(d);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: d, env: sanitizedGitEnv() });
  execFileSync('git', ['config', 'user.email', 'ctm@test'], { cwd: d, env: sanitizedGitEnv() });
  execFileSync('git', ['config', 'user.name', 'CTM Test'], { cwd: d, env: sanitizedGitEnv() });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: d, env: sanitizedGitEnv() });
  return d;
}
function gitSync(d, args) { return execFileSync('git', args, { cwd: d, stdio: 'pipe', env: sanitizedGitEnv() }).toString().trim(); }
function commitFile(d, name, body, msg) {
  fs.writeFileSync(path.join(d, name), body);
  gitSync(d, ['add', '.']);
  gitSync(d, ['commit', '-q', '-m', msg]);
  return gitSync(d, ['rev-parse', 'HEAD']);
}

afterEach(() => { for (const d of _dirs) fs.rmSync(d, { recursive: true, force: true }); _dirs.length = 0; });

describe('gitUtils.verifyCommits', () => {
  test('verifies real commits (short + long) and returns short + subject', async () => {
    const d = mkRepo();
    const c1 = commitFile(d, 'a.txt', 'one\n', 'first commit');
    const c2 = commitFile(d, 'b.txt', 'two\n', 'second commit');
    const short2 = c2.slice(0, 8);

    const res = await gitUtils.verifyCommits(d, [c1, short2]);
    assert.ok(res[c1], 'full sha verified');
    assert.strictEqual(res[c1].subject, 'first commit');
    assert.ok(res[short2], 'short sha verified');
    assert.strictEqual(res[short2].subject, 'second commit');
    assert.ok(res[short2].short.length >= 7, 'short hash present');
    assert.ok(c2.startsWith(res[short2].short), 'short is a prefix of the full sha');
  });

  test('rejects non-commit SHAs (bogus, blob, tree)', async () => {
    const d = mkRepo();
    commitFile(d, 'a.txt', 'one\n', 'first');
    const blob = gitSync(d, ['rev-parse', 'HEAD:a.txt']); // a blob object
    const tree = gitSync(d, ['rev-parse', 'HEAD^{tree}']); // a tree object
    const bogus = 'deadbee';

    const res = await gitUtils.verifyCommits(d, [blob, tree, bogus]);
    assert.ok(!res[blob], 'blob not a commit');
    assert.ok(!res[tree], 'tree not a commit');
    assert.ok(!res[bogus], 'bogus not a commit');
  });

  test('mixed valid + invalid in one call', async () => {
    const d = mkRepo();
    const c1 = commitFile(d, 'a.txt', 'one\n', 'real one');
    const res = await gitUtils.verifyCommits(d, [c1.slice(0, 9), 'abcdef0', '1234567']);
    assert.ok(res[c1.slice(0, 9)], 'real commit verified');
    assert.ok(!res['abcdef0'], 'fake hex rejected');
    assert.ok(!res['1234567'], 'decimal rejected');
  });

  test('resolves commits across linked worktrees (shared object store)', async () => {
    const main = mkRepo();
    const c1 = commitFile(main, 'a.txt', 'one\n', 'main commit');
    // Create a linked worktree on a feature branch and commit there.
    const wt = path.join(os.tmpdir(), `ctm-vc-wt-${path.basename(main)}`);
    _dirs.push(wt);
    gitSync(main, ['worktree', 'add', '-q', '-b', 'feature/x', wt]);
    const cWt = commitFile(wt, 'w.txt', 'wt\n', 'worktree commit');

    // Commit made on the worktree branch is visible from the main checkout.
    const fromMain = await gitUtils.verifyCommits(main, [cWt]);
    assert.ok(fromMain[cWt], 'worktree commit verifiable from main checkout');
    assert.strictEqual(fromMain[cWt].subject, 'worktree commit');

    // And the main commit is visible from the worktree.
    const fromWt = await gitUtils.verifyCommits(wt, [c1]);
    assert.ok(fromWt[c1], 'main commit verifiable from worktree');
  });

  test('empty / non-array input returns empty map', async () => {
    const d = mkRepo();
    assert.deepStrictEqual(await gitUtils.verifyCommits(d, []), {});
    assert.deepStrictEqual(await gitUtils.verifyCommits(d, null), {});
  });
});
