'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const { resolveBootBuildSha } = require('../lib/build-info');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

// The boot
// banner's `[boot] build=<sha> node=<version>` line must never throw or block boot — this
// exercises the real `git` binary (spawnSync-family execFileSync, no mock) against both a real
// repo cwd and a cwd that isn't inside any git work tree.

test('resolveBootBuildSha returns a sha-looking string for the repo', () => {
  const sha = resolveBootBuildSha(path.resolve(__dirname, '..', '..', '..'));
  assert.match(sha, /^[0-9a-f]{4,40}$/i);
});

test('resolveBootBuildSha falls back to "unknown" on a cwd outside any git repo', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-sha-'));
  try {
    const sha = resolveBootBuildSha(dir);
    assert.equal(sha, 'unknown');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveBootBuildSha falls back to "unknown" when the runner throws', () => {
  const sha = resolveBootBuildSha('/irrelevant', () => { throw new Error('no git'); });
  assert.equal(sha, 'unknown');
});

test('resolveBootBuildSha falls back to "unknown" on a non-sha-looking runner result', () => {
  const sha = resolveBootBuildSha('/irrelevant', () => 'not-a-sha!!\n');
  assert.equal(sha, 'unknown');
});

// Fleet status (lib/api/fleet.js, server.js fleetApi.configure) reports this as `runningSha`, and
// the hub only calls a box `current` when it EQUALS the 40-hex target (lib/fleet-hub.js). The
// abbreviated form left a box that had restarted onto the target at `restart_pending`.
test('resolveBootBuildSha({ full: true }) returns the full HEAD commit', () => {
  const root = path.resolve(__dirname, '..', '..', '..');
  const head = require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, env: sanitizedGitEnv(), encoding: 'utf8' }).trim();
  assert.equal(resolveBootBuildSha(root, undefined, { full: true }), head);
  assert.match(head, /^[0-9a-f]{40}$/);
});
