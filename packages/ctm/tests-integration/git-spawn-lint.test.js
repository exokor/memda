'use strict';

// git-spawn-requires-sanitized-env.
// A test file that spawns 'git' without routing its env through
// tools/git-test-env.js's sanitizedGitEnv() must fail this rule -- see
// tools/tier-placement-lint.js's scanGitSpawnViolationsInSource. Red against a
// fixture that spawns git with process.env, green after the helper; 0 baselined
// exceptions for this rule (unlike the tier-placement baseline it lives beside).

const assert = require('node:assert/strict');
const test = require('node:test');

const { scanGitSpawnViolationsInSource } = require('../../../tools/tier-placement-lint.js');

test('RED: a git spawn with an explicit process.env is a violation', () => {
  const fixture = `
    const { execFileSync } = require('node:child_process');
    execFileSync('git', ['init'], { cwd: d, env: process.env });
  `;
  const violations = scanGitSpawnViolationsInSource(fixture, 'fixture.test.js');
  assert.equal(violations.length, 1);
  assert.equal(violations[0].file, 'fixture.test.js');
});

test('a git spawn with NO env option at all is also a violation (inherits process.env implicitly)', () => {
  const fixture = `
    const { execFileSync } = require('node:child_process');
    execFileSync('git', ['init'], { cwd: d });
  `;
  const violations = scanGitSpawnViolationsInSource(fixture, 'fixture.test.js');
  assert.equal(violations.length, 1);
});

test('GREEN: a git spawn using sanitizedGitEnv() is not a violation', () => {
  const fixture = `
    const { execFileSync } = require('node:child_process');
    const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');
    execFileSync('git', ['init'], { cwd: d, env: sanitizedGitEnv() });
  `;
  const violations = scanGitSpawnViolationsInSource(fixture, 'fixture.test.js');
  assert.deepEqual(violations, []);
});

test('a git spawn using sanitizedGitEnv(process.env) is not a violation', () => {
  const fixture = `
    execFileSync('git', ['init'], { cwd: d, env: sanitizedGitEnv(process.env) });
  `;
  const violations = scanGitSpawnViolationsInSource(fixture, 'fixture.test.js');
  assert.deepEqual(violations, []);
});

test('multiple git spawns in one file are each reported independently', () => {
  const fixture = `
    execFileSync('git', ['init'], { cwd: d, env: sanitizedGitEnv() });
    execFileSync('git', ['add', '.'], { cwd: d, env: process.env });
    spawnSync('git', ['status'], { cwd: d });
  `;
  const violations = scanGitSpawnViolationsInSource(fixture, 'fixture.test.js');
  assert.equal(violations.length, 2);
});

test('a git spawn inside a comment or string is not a false positive', () => {
  const fixture = `
    // execFileSync('git', ['init'], { cwd: d, env: process.env });
    const note = "execFileSync('git', ['init'], { cwd: d, env: process.env });";
  `;
  const violations = scanGitSpawnViolationsInSource(fixture, 'fixture.test.js');
  assert.deepEqual(violations, []);
});
