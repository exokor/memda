'use strict';

// Never start git in a folder that does not exist.
// Lives in tests-integration/ because it spawns real child processes.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const { execFile, execFileSync } = require('node:child_process');
const diagnostics_channel = require('node:diagnostics_channel');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const gitUtils = require('../git-utils');
const { missingGitCwdError } = require('../lib/git-cwd-presence');
// Any test that spawns its own git must sanitize the env (tools/git-test-env.js; git-spawn-lint).
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const GIT_ARGS = ['rev-parse', '--show-toplevel'];

// Pinned from the PRE-change code on node v25.2.1: `execFile('git', args, { cwd: missing })`
// fails with this error, and `_wrapGitError(err, args, opts, '', '')` preserves all three
// fields (it is not exported, so the values are literals).
const REFERENCE = { code: 'ENOENT', message: 'spawn git ENOENT', ctor: 'Error' };

let spawnCount = 0;
let missingDir;
let existingDir;
let gitDir;
let regularFilePath;

function onChildProcess() {
  spawnCount += 1;
}

// Direct spawn, exactly as the pre-change `_runGit` did — the reference error shape.
function referenceSpawnError(cwd, args) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, env: sanitizedGitEnv() }, (err) => resolve(err || null));
  });
}

function shapeOf(error) {
  return { code: error.code, message: error.message, ctor: error.constructor.name };
}

function assertSameShape(error, expected, label) {
  assert.ok(error instanceof Error, `${label}: expected an Error`);
  assert.strictEqual(error.code, expected.code, `${label}: code`);
  assert.strictEqual(error.message, expected.message, `${label}: message`);
  assert.strictEqual(error.constructor.name, expected.ctor, `${label}: constructor.name`);
}

describe('git-cwd-presence', { concurrency: false }, () => {
  before(() => {
    diagnostics_channel.subscribe('child_process', onChildProcess);
    const unique = crypto.randomBytes(8).toString('hex');
    missingDir = path.join(os.tmpdir(), `ctm-missing-${unique}`);
    existingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-exists-'));
    regularFilePath = path.join(existingDir, 'not-a-dir');
    fs.writeFileSync(regularFilePath, 'regular file\n');
    gitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gitdir-'));
    execFileSync('git', ['init', '-q'], { cwd: gitDir, stdio: 'ignore', env: sanitizedGitEnv() });
    spawnCount = 0;
  });

  after(() => {
    diagnostics_channel.unsubscribe('child_process', onChildProcess);
    for (const dir of [existingDir, gitDir]) {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('git() rejects a missing cwd without starting a child', async () => {
    const reference = await referenceSpawnError(missingDir, GIT_ARGS);
    assert.ok(reference, 'direct execFile on a missing cwd must fail');
    assert.strictEqual(reference.code, REFERENCE.code);
    assert.strictEqual(reference.message, REFERENCE.message);
    assert.strictEqual(reference.constructor.name, REFERENCE.ctor);

    spawnCount = 0;
    let captured = null;
    await assert.rejects(
      gitUtils.git(missingDir, GIT_ARGS),
      (error) => { captured = error; return true; }
    );
    assertSameShape(captured, shapeOf(reference), 'git()');
    assertSameShape(captured, REFERENCE, 'git() pinned');
    assert.strictEqual(spawnCount, 0, 'no child process may be started for a missing cwd');
  });

  test('gitStrict() rejects a missing cwd without starting a child', async () => {
    const reference = await referenceSpawnError(missingDir, GIT_ARGS);
    assert.ok(reference, 'direct execFile on a missing cwd must fail');

    spawnCount = 0;
    let captured = null;
    await assert.rejects(
      gitUtils.gitStrict(missingDir, GIT_ARGS),
      (error) => { captured = error; return true; }
    );
    assertSameShape(captured, shapeOf(reference), 'gitStrict()');
    assertSameShape(captured, REFERENCE, 'gitStrict() pinned');
    assert.strictEqual(spawnCount, 0, 'no child process may be started for a missing cwd');
  });

  test('git() in an existing git dir resolves and starts exactly one child', async () => {
    spawnCount = 0;
    const out = await gitUtils.git(gitDir, GIT_ARGS);
    assert.strictEqual(typeof out, 'string');
    assert.ok(out.trim().length > 0, 'rev-parse --show-toplevel should print the toplevel');
    assert.strictEqual(spawnCount, 1, 'exactly one child process for an existing cwd');
  });

  test('missingGitCwdError short-circuits only a missing directory', async () => {
    assert.strictEqual(await missingGitCwdError(existingDir, GIT_ARGS), null, 'existing dir');
    assert.strictEqual(await missingGitCwdError(regularFilePath, GIT_ARGS), null, 'ENOTDIR');

    const error = await missingGitCwdError(missingDir, GIT_ARGS);
    assert.ok(error instanceof Error);
    assert.strictEqual(error.message, 'spawn git ENOENT');
    assert.strictEqual(error.code, 'ENOENT');
    assert.strictEqual(error.errno, -2);
    assert.strictEqual(error.syscall, 'spawn git');
    assert.strictEqual(error.path, 'git');
    assert.deepStrictEqual(error.spawnargs, GIT_ARGS);
  });
});
