'use strict';

// The fseventsd-runaway recurrence contract. Tests that spawn git
// live in the integration tier and route
// every `git` through sanitizedGitEnv() (tools/git-test-env.js; tier-placement git-spawn rule).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const { commitFixtureTree } = require('../tests/helpers/fixture-tree');

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: sanitizedGitEnv() });
}

function mkRepo(branch = 'main') {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-tree-repo-'));
  git(repo, ['init', '-q', '-b', branch]);
  return repo;
}

// Every entry (files, directories, symlinks) under `dir`, recursively.
function countEntries(dir) {
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    count += 1;
    if (entry.isDirectory()) count += countEntries(path.join(dir, entry.name));
  }
  return count;
}

test('commitFixtureTree commits 1,000 files in one fast-import with a clean status and preserved modes', () => {
  const repo = mkRepo();
  try {
    let firstExecutable = null;
    for (let i = 0; i < 1000; i += 1) {
      const rel = `d${i % 10}/sub${i % 5}/f${i}.txt`;
      const abs = path.join(repo, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, `file ${i}\n`);
      if (i % 7 === 0) {
        fs.chmodSync(abs, 0o755);
        if (!firstExecutable) firstExecutable = rel;
      }
    }

    const sha = commitFixtureTree(repo);
    assert.match(sha, /^[0-9a-f]{40}$/, `expected a commit sha, got ${sha}`);

    const gitEntries = countEntries(path.join(repo, '.git'));
    assert.ok(gitEntries <= 60, `expected <= 60 entries under .git (one pack), found ${gitEntries}`);

    assert.equal(git(repo, ['status', '--porcelain']), '', 'working tree must be clean after the fast-import commit');

    const tracked = git(repo, ['ls-files']).split('\n').filter(Boolean);
    assert.equal(tracked.length, 1000);

    assert.ok(firstExecutable, 'the fixture must have created an executable file');
    assert.match(git(repo, ['ls-files', '-s', '--', firstExecutable]).trim(), /^100755 /);
    const nonExecutable = 'd1/sub1/f1.txt';
    assert.match(git(repo, ['ls-files', '-s', '--', nonExecutable]).trim(), /^100644 /);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a second commitFixtureTree with parent links history and diffs to exactly the edited file', () => {
  const repo = mkRepo();
  try {
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'two\n');

    const first = commitFixtureTree(repo, { message: 'first' });
    assert.match(first, /^[0-9a-f]{40}$/);

    fs.writeFileSync(path.join(repo, 'a.txt'), 'one-edited\n');
    const second = commitFixtureTree(repo, { message: 'second', parent: first });
    assert.notEqual(second, first);

    assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), second);
    assert.equal(git(repo, ['rev-list', '--parents', '-n', '1', 'HEAD']).trim(), `${second} ${first}`);
    assert.deepEqual(git(repo, ['diff', '--name-only', 'HEAD~1', 'HEAD']).split('\n').filter(Boolean), ['a.txt']);
    assert.equal(git(repo, ['status', '--porcelain']), '');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('commitFixtureTree honours branch and date options', () => {
  const repo = mkRepo('fixture-branch');
  try {
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    const sha = commitFixtureTree(repo, { branch: 'fixture-branch', date: 1700000000 });
    assert.equal(git(repo, ['rev-parse', 'refs/heads/fixture-branch']).trim(), sha);
    assert.equal(git(repo, ['show', '-s', '--format=%an <%ae> %ct', sha]).trim(), 'fixture <fixture@example.invalid> 1700000000');
    assert.equal(git(repo, ['show', '-s', '--date=raw', '--format=%cd', sha]).trim(), '1700000000 +0000');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
