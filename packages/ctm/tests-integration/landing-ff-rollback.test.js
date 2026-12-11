'use strict';
// A refused ref move must leave the checkout exactly as it was.
//
// `git merge --ff-only <sha>` writes the INDEX and WORKTREE and only then updates the ref, so a
// refusal that comes from the ref update itself — a `reference-transaction` hook (the landing guard)
// aborting it — leaves the whole fast-forward STAGED, which then makes every land-first admission
// fall back to gate-first (`target_dirty`). `lib/landing/git.js#ffCheckedOut` now unwinds exactly
// what the attempt touched, before it throws.
//
// These are the primitive's own cases (the integration half — the real guard, a held lease, a real
// `land sync --pull-only` — lives in tests-integration/landing-sync.test/init/02.js).

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const gitLib = require('../lib/landing/git');

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing Test',
  GIT_AUTHOR_EMAIL: 'landing-test@example.com',
  GIT_COMMITTER_NAME: 'Landing Test',
  GIT_COMMITTER_EMAIL: 'landing-test@example.com',
};

const tmpDirs = [];

after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* expected: a fixture directory already removed (or a busy handle on a slow filesystem) — the
         process is exiting and the OS tmp dir is swept regardless */
    }
  }
});

// Every git child passes `env: sanitizedGitEnv(...)` literally (git-spawn-lint, tools/git-test-env.js).
function run(cwd, args, opts = {}) {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...sanitizedGitEnv({ ...process.env, ...IDENTITY }),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      ...(opts.env || {}),
    },
    encoding: 'utf8',
    input: opts.input,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function mkRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-ff-rollback-'));
  tmpDirs.push(dir);
  run(dir, ['init', '-q', '-b', 'main', '.']);
  run(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  run(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  return dir;
}

function write(dir, rel, content) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
}

function commit(dir, rel, content, message) {
  write(dir, rel, content);
  run(dir, ['add', '-A']);
  run(dir, ['commit', '-qm', message]);
  return run(dir, ['rev-parse', 'HEAD']).trim();
}

// A `reference-transaction` hook that refuses every ref update in this repository. It is the shape a
// stale/foreign guard has: git writes the ref through the hook, the hook exits non-zero, and git aborts
// the transaction (the index and worktree are whatever the merge already made them).
function installRefusingHook(dir) {
  const hooks = path.join(dir, '.git', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, 'reference-transaction'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
}

function statusZ(dir) {
  return run(dir, ['status', '--porcelain=v1', '-z']);
}

function stagedEntries(dir) {
  return run(dir, ['diff', '--cached', '--name-only']);
}

describe('a refused fast-forward leaves the checkout exactly as it was', () => {
  test('the index and worktree a refused ff already wrote are restored to the pre-call HEAD', () => {
    const dir = mkRepo();
    write(dir, 'a.txt', 'one\n');
    write(dir, 'sub/keep.txt', 'keep\n');
    run(dir, ['add', '-A']);
    run(dir, ['commit', '-qm', 'c1']);
    const preHead = run(dir, ['rev-parse', 'HEAD']).trim();

    run(dir, ['checkout', '-q', '-b', 'side']);
    write(dir, 'a.txt', 'two\n'); // modifies a.txt
    write(dir, 'new.txt', 'new\n');
    write(dir, 'sub/new.txt', 'subnew\n');
    fs.unlinkSync(path.join(dir, 'sub/keep.txt'));
    run(dir, ['add', '-A']);
    run(dir, ['commit', '-qm', 'side: edit + add + delete']);
    const sha = run(dir, ['rev-parse', 'HEAD']).trim();
    run(dir, ['checkout', '-q', 'main']);
    assert.strictEqual(run(dir, ['rev-parse', 'HEAD']).trim(), preHead);

    // Unrelated work that exists on NEITHER commit: a staged file and an untracked file. Neither is
    // part of the fast-forward, so neither may move.
    write(dir, 'unrelated-staged.txt', 'mine\n');
    run(dir, ['add', 'unrelated-staged.txt']);
    write(dir, 'unrelated-dirty.txt', 'wip\n');

    // The exact state `git merge --ff-only` writes before it updates the ref (its own unpack_trees
    // primitive): index + worktree at `sha`, HEAD still at `preHead`.
    run(dir, ['read-tree', '-m', '-u', preHead, sha]);
    const polluted = statusZ(dir);
    assert.match(polluted, /new\.txt/, 'precondition: the ff is staged in the checkout');
    installRefusingHook(dir);

    let error = null;
    try {
      gitLib.ffCheckedOut(dir, sha);
    } catch (caught) {
      error = caught;
    }
    assert.ok(error, 'the refused ref move must still throw');
    assert.strictEqual(error.code, 'git_failed', error.message);
    assert.strictEqual(typeof error.rolledBack, 'number', 'the error names how much was rolled back');
    assert.ok(error.rolledBack >= 2, `rolled back the whole attempt: ${error.rolledBack}`);

    assert.strictEqual(run(dir, ['rev-parse', 'HEAD']).trim(), preHead, 'the ref did not move');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'one\n', 'a modified path is back at preHead');
    assert.strictEqual(fs.existsSync(path.join(dir, 'new.txt')), false, 'a path the attempt ADDED is gone');
    assert.strictEqual(fs.existsSync(path.join(dir, 'sub/new.txt')), false, 'and so is the nested one');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'sub/keep.txt'), 'utf8'), 'keep\n', 'a deleted path is back');
    assert.strictEqual(stagedEntries(dir).trim(), 'unrelated-staged.txt', 'the index carries no fast-forward staged entries, only the user work that was already staged');
    // The unrelated work is byte-identical: staged file still staged, dirty file still untracked.
    assert.strictEqual(fs.readFileSync(path.join(dir, 'unrelated-dirty.txt'), 'utf8'), 'wip\n');
    assert.strictEqual(statusZ(dir), 'A  unrelated-staged.txt\0?? unrelated-dirty.txt\0', 'only the unrelated work is left');
  });

  test('a plain non-fast-forward refusal touches nothing and never deletes a user file', () => {
    const dir = mkRepo();
    commit(dir, 'a.txt', 'one\n', 'c1');
    run(dir, ['checkout', '-q', '-b', 'side']);
    const sideCommit = run(dir, ['rev-parse', 'HEAD']).trim();
    commit(dir, 'b.txt', 'side\n', 'side: add b.txt');
    run(dir, ['checkout', '-q', 'main']);
    const mainCommit = commit(dir, 'a.txt', 'main-side\n', 'main: edit a.txt');
    // The user has an UNTRACKED file at a path the side branch also adds. A diverged (non-ff) merge
    // creates nothing, so the rollback must not treat this as "added by the attempt" and delete it.
    write(dir, 'b.txt', 'user work in progress\n');
    const before = statusZ(dir);
    installRefusingHook(dir);

    let error = null;
    try {
      gitLib.ffCheckedOut(dir, sideCommit);
    } catch (caught) {
      error = caught;
    }
    assert.ok(error, 'a diverged branch is never a fast-forward');
    assert.strictEqual(error.code, 'git_failed', error.message);
    // `rolledBack` counts the paths the diff named; the contract that matters is that nothing was
    // DESTROYED — the index/worktree were never written by this refusal, so they read as before.
    assert.strictEqual(sideCommit === mainCommit, false, 'the two commits really diverged');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8'), 'user work in progress\n', 'the untracked user file survives');
    assert.strictEqual(statusZ(dir), before, 'the checkout is byte-identical');
  });

  test('the existing target_dirty refusal stays non-mutating', () => {
    const dir = mkRepo();
    commit(dir, 'a.txt', 'one\n', 'c1');
    run(dir, ['checkout', '-q', '-b', 'side']);
    const sha = commit(dir, 'a.txt', 'two\n', 'side: edit a.txt');
    run(dir, ['checkout', '-q', 'main']);
    write(dir, 'a.txt', 'local uncommitted\n'); // overlaps the ff
    const before = statusZ(dir);

    let error = null;
    try {
      gitLib.ffCheckedOut(dir, sha);
    } catch (caught) {
      error = caught;
    }
    assert.ok(error);
    assert.strictEqual(error.code, 'target_dirty', error.message);
    assert.deepStrictEqual(error.paths, ['a.txt']);
    assert.strictEqual(error.rolledBack, undefined, 'the overlap refusal is not a rollback');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'local uncommitted\n');
    assert.strictEqual(statusZ(dir), before);
  });
});
