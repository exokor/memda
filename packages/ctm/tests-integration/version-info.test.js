'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const { loadRuntimeVersionInfo } = require('../lib/version-info');

// a `git` shim on PATH that records each argv (one line, one write, in plain sh so no per-call process start counts against a 3 s git timeout) and execs the real git,
// so a test can assert what a read-only wrapper really spawned.
function installGitArgvShim(t, tmpPrefix) {
  const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), tmpPrefix));
  const log = path.join(dir, 'argv.log');
  fs.writeFileSync(path.join(dir, 'git'),
    '#!/bin/sh\nl=; for a in "$@"; do l="$l$a\t"; done\nprintf \'%s\\n\' "$l" >> "' + log + '"\nexec "' + realGit + '" "$@"\n',
    { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PATH = dir + path.delimiter + savedPath;
  t.after(() => { process.env.PATH = savedPath; fs.rmSync(dir, { recursive: true, force: true }); });
  return () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => l.replace(/\t$/, '').split('\t')) : []);
}

// Own the history even in a source export or a depth-one checkout. All fixture
// git calls ignore ambient repository pointers and the host's global hooks.
function makeVersionRepo(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-version-repo-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const env = {
    ...sanitizedGitEnv(),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Version Test',
    GIT_AUTHOR_EMAIL: 'version-test@example.com',
    GIT_COMMITTER_NAME: 'Version Test',
    GIT_COMMITTER_EMAIL: 'version-test@example.com',
  };
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env: sanitizedGitEnv(env), encoding: 'utf8',
  }).trim();
  git('init', '-q', '-b', 'main');
  git('commit', '--allow-empty', '-qm', 'running version');
  git('commit', '--allow-empty', '-qm', 'pending version');
  return { cwd, env, git };
}

test('loadRuntimeVersionInfo reports the running git commit and dirty flag', async (t) => {
  const { cwd, git } = makeVersionRepo(t);
  const expected = git('rev-parse', 'HEAD');
  const info = await loadRuntimeVersionInfo({ cwd, bootedAt: 1234 });
  assert.equal(info.ok, true);
  assert.equal(info.commit, expected);
  assert.equal(info.shortCommit, expected.slice(0, 12));
  assert.equal(info.bootedAt, 1234);
  assert.equal(info.dirty, false);
  fs.writeFileSync(path.join(cwd, 'untracked.txt'), 'dirty fixture\n');
  assert.equal((await loadRuntimeVersionInfo({ cwd })).dirty, true);
});

test('pending-deploy helper lists commits between running commit and target branch', (t) => {
  const { cwd, env, git } = makeVersionRepo(t);
  const runningCommit = git('rev-parse', 'HEAD~1');
  const headShort = git('log', '-1', '--format=%h', 'HEAD');
  // The real helper derives its root from its own location, not the shell cwd.
  // Preserve that layout inside the fixture instead of consulting this checkout.
  const appBin = path.join(cwd, 'app', 'bin');
  fs.mkdirSync(appBin, { recursive: true });
  const helper = path.join(appBin, 'pending-deploy.sh');
  fs.copyFileSync(path.join(__dirname, '..', 'bin', 'pending-deploy.sh'), helper);
  const jsonPath = path.join(cwd, 'version.json');
  fs.writeFileSync(jsonPath, JSON.stringify({
    commit: runningCommit,
    shortCommit: runningCommit.slice(0, 12),
    branch: 'main-loop-perf',
    dirty: false,
    bootedAtIso: '2026-07-09T00:00:00.000Z',
  }));
  const output = execFileSync('bash', [helper], {
    cwd,
    encoding: 'utf8',
    env: {
      ...env,
      CTM_VERSION_JSON_FILE: jsonPath,
      CTM_PENDING_DEPLOY_BRANCH: 'HEAD',
      // pending-deploy.sh shells out to `node -e` to parse VERSION_JSON; that
      // subprocess inherits NODE_OPTIONS --require tests/env-guard.js, whose
      // banner line would otherwise land on stdout ahead of the parsed commit
      // hash and corrupt it.
      CTM_TEST_ENV_GUARD_QUIET: '1',
    },
  });
  assert.match(output, /Pending commits on HEAD not in running process:/);
  assert.match(output, new RegExp(headShort));
});

test('the read-only git status takes no optional locks (--no-optional-locks precedes the subcommand)', async (t) => {
  const { cwd } = makeVersionRepo(t);
  const readArgv = installGitArgvShim(t, 'ctm-vi-shim-');
  await loadRuntimeVersionInfo({ cwd, bootedAt: 1 });
  const status = readArgv().find((argv) => argv.includes('status'));
  assert.ok(status, 'git status was spawned');
  assert.ok(status.indexOf('--no-optional-locks') >= 0 && status.indexOf('--no-optional-locks') < status.indexOf('status'), JSON.stringify(status));
});
