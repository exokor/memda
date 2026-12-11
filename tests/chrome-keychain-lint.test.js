'use strict';
// @test-inputs: ../tools/chrome-keychain-lint.js ../lint/chrome-keychain.allow.json ../packages/shared/repo-root.js
//
// The chrome-keychain lint's
// mechanism. Each case runs the real bin against a tiny fixture tree under
// tests/fixtures/chrome-keychain-lint/ (the lint's own fixtures dir), so the five shapes the rule
// names are proven: a bad raw spawn; the same spawn taking the shared constant (clean); an
// `ignoreDefaultArgs: true` launch; a literal keychain flag in non-test source; and
// switch text that appears only in a comment (clean).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
// The bin directory is resolved, never spelled: repo-root-join-lint / layout-literal-lint refuse a
// literal `tools` segment on the repo root, and the OSS export renames that directory.
const { binScript } = require('../packages/shared/repo-root.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const LINT = binScript('chrome-keychain-lint.js', __dirname);
const FIXTURES = path.join(REPO_ROOT, 'tests', 'fixtures', 'chrome-keychain-lint');
const FIXTURE_DIR = 'tests/fixtures/chrome-keychain-lint';

// Run the lint against one fixture case directory (a tiny tree), or (with no argument) against the
// real repository in its default git-tracked mode.
function run(caseDir) {
  const args = caseDir ? [LINT, '--root', path.join(FIXTURES, caseDir)] : [LINT];
  return spawnSync(process.execPath, args, { cwd: REPO_ROOT, encoding: 'utf8' });
}

test('a raw browser spawn without the shared constant fails', () => {
  const result = run('raw-spawn-bad');
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /K-1 \S*spawn\.js:\d+ raw browser spawn without CHROME_KEYCHAIN_SAFE_ARGS/);
});

test('the same spawn taking the shared constant is clean', () => {
  const result = run('raw-spawn-constant');
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /\[chrome-keychain-lint\] ok/);
});

test('ignoreDefaultArgs: true fails', () => {
  const result = run('ignore-default-args');
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /K-2 \S*launch\.js:\d+ ignoreDefaultArgs: true/);
});

test('a literal keychain flag in non-test source fails', () => {
  const result = run('literal-flag');
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /K-3 \S*launch\.js:\d+ literal keychain flag/);
});

test('switch text only in a comment is clean', () => {
  const result = run('comment-only');
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /\[chrome-keychain-lint\] ok/);
});

test('the lint passes on the real tree against its allowlist', () => {
 // Every fixture file under the lint's own fixtures dir is either a test file (K-3-exempt) or
 // outside the packages//tools/ scan set, so the default scan must report no findings.
  assert.ok(fs.existsSync(path.join(FIXTURES, 'raw-spawn-bad', 'spawn.js')), 'fixture tree is present');
  const result = run();
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /\[chrome-keychain-lint\] ok/);
  assert.ok(!result.stdout.includes(FIXTURE_DIR), 'the fixtures dir is never part of the scan set');
});
