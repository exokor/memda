'use strict';
// @test-inputs: ../tools/test-broker-hook-bootstrap.sh
//
// The shared broker bootstrap (<git-common-dir>/ctm-test-broker-bootstrap/) is pinned by
// tools/install-hooks.sh and nothing else rewrote it, so a landing that changed the broker protocol
// code left every worktree based on the new target refused by the stale copy until someone re-ran
// the installer by hand. The shim now re-pins its four bootstrap files from the landing target's
// committed blobs on a refusal and retries once. These cases build a throwaway repo (never this
// checkout or its common dir) whose `origin/main` holds a working bootstrap, plant a STALE one in the
// common dir, and check that:
//   * a refused hook re-pins from origin/main and then runs the candidate's hook;
//   * a refusal whose bootstrap already equals the target's blobs is NOT retried (genuine
//     incompatibility, still blocked, nothing rewritten);
//   * the fallback copy under a worktree's own tools/ is never written.
// Every file below is synthetic.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const { binDirName } = require('../packages/shared/repo-root');

const REPO_ROOT = path.join(__dirname, '..');
const BIN = binDirName(__dirname);
const SHIM = fs.readFileSync(path.join(REPO_ROOT, BIN, 'test-broker-hook-bootstrap.sh'), 'utf8');

const scratchDirs = [];
test.after(() => { for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true }); });

const env = { ...sanitizedGitEnv(process.env), GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
delete env.CTM_BROKER_BOOTSTRAP_REFRESHED;

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

// A protocol checker that accepts (exit 0) or refuses (exit 1), a context registrar that prints the
// JSON the shim parses, and a candidate hook that proves it ran.
const PROTOCOL_OK = '#!/usr/bin/env node\nprocess.stdout.write("{}\\n");\n';
const PROTOCOL_REFUSE = '#!/usr/bin/env node\nprocess.exit(1);\n';
const CONTEXT = '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ brokerDir: require("os").tmpdir() }));\n';
const HOOK = '#!/bin/bash\n# synthetic hook; names privacy/cli.js so the shim admits it\necho HOOK-RAN\n';

function world({ targetProtocol }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-self-refresh-'));
  scratchDirs.push(root);
  const origin = path.join(root, 'origin.git');
  const repo = path.join(root, 'repo');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'init', '-q', '-b', 'main', repo);
  fs.mkdirSync(path.join(repo, BIN));
  const write = (rel, text, mode = 0o755) => { fs.writeFileSync(path.join(repo, rel), text); fs.chmodSync(path.join(repo, rel), mode); };
  write(`${BIN}/test-broker-hook-bootstrap.sh`, SHIM);
  write(`${BIN}/test-broker-protocol.js`, targetProtocol);
  write(`${BIN}/test-broker-context.js`, CONTEXT);
  write(`${BIN}/test-broker-protocol.manifest.json`, '{"protocolVersion":2}\n', 0o644);
  write(`${BIN}/pre-commit-hook.sh`, HOOK);
  write('.ctm.json', '{"landing":{"target":"main"}}\n', 0o644);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'synthetic target');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'fetch', '-q', 'origin');
  // The STALE shared bootstrap: same shim, but a protocol checker that refuses this tree.
  const bootstrap = path.join(repo, '.git', 'ctm-test-broker-bootstrap');
  fs.mkdirSync(bootstrap);
  for (const [name, text] of [['test-broker-hook-bootstrap.sh', SHIM], ['test-broker-protocol.js', PROTOCOL_REFUSE],
    ['test-broker-context.js', CONTEXT], ['test-broker-protocol.manifest.json', '{"protocolVersion":1}\n']]) {
    fs.writeFileSync(path.join(bootstrap, name), text);
    fs.chmodSync(path.join(bootstrap, name), 0o755);
  }
  return { repo, bootstrap };
}

function runShim(shimPath, repo) {
  return spawnSync('bash', [shimPath, repo, 'pre-commit'], { cwd: repo, env, encoding: 'utf8' });
}

test('a stale shared bootstrap re-pins from origin/main and the candidate hook then runs', () => {
  const { repo, bootstrap } = world({ targetProtocol: PROTOCOL_OK });
  const run = runShim(path.join(bootstrap, 'test-broker-hook-bootstrap.sh'), repo);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /re-pinned the shared broker bootstrap from origin\/main/);
  assert.match(run.stdout, /HOOK-RAN/);
  assert.equal(fs.readFileSync(path.join(bootstrap, 'test-broker-protocol.js'), 'utf8'), PROTOCOL_OK);
  assert.equal(fs.readFileSync(path.join(bootstrap, 'test-broker-protocol.manifest.json'), 'utf8'), '{"protocolVersion":2}\n');
  assert.ok(!fs.existsSync(path.join(repo, '.git', 'ctm-install-hooks.lock')), 'the installer lock is released');
});

test('a refusal by the target\'s own bootstrap is not retried and stays blocked', () => {
  const { repo, bootstrap } = world({ targetProtocol: PROTOCOL_REFUSE });
  // The shared copy already equals the target's blobs except the manifest; align it fully.
  fs.writeFileSync(path.join(bootstrap, 'test-broker-protocol.manifest.json'), '{"protocolVersion":2}\n');
  const run = runShim(path.join(bootstrap, 'test-broker-hook-bootstrap.sh'), repo);
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /blocked: candidate worktree is incompatible with fair broker protocol/);
  assert.doesNotMatch(run.stderr, /re-pinned/);
  assert.doesNotMatch(run.stdout, /HOOK-RAN/);
});

test('the fallback copy under a worktree\'s own tools/ is never re-pinned', () => {
  const { repo } = world({ targetProtocol: PROTOCOL_OK });
  const local = path.join(repo, BIN);
  fs.writeFileSync(path.join(local, 'test-broker-protocol.js'), PROTOCOL_REFUSE);
  const run = runShim(path.join(local, 'test-broker-hook-bootstrap.sh'), repo);
  assert.equal(run.status, 1, run.stdout);
  assert.equal(fs.readFileSync(path.join(local, 'test-broker-protocol.js'), 'utf8'), PROTOCOL_REFUSE, 'the worktree copy is untouched');
});
