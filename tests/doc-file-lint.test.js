'use strict';
// @test-inputs: ../tools/doc-file-lint.js

// Unit tier for the pure path-judging helpers of tools/doc-file-lint.js. No child process is spawned
// (the git-backed modes live in tests-integration/doc-file-lint.test.js), so this is pure logic. Every
// path here is synthetic.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  isDocLike, isTestFixturePath, alwaysRefused, isBuiltinAllowed, globToRe, extOf,
} = require('../tools/doc-file-lint.js');

test('isDocLike: a doc extension, or a docs/evidence segment, is judged', () => {
  for (const rel of [
    'notes.md', 'page.HTML', 'report.pdf', 'plain.txt', 'doc.docx', 'guide.rst', 'readme.adoc',
    'docs/whatever.png', 'a/docs/b.js', 'evidence/capture.png', 'packages/x/evidence/y.json',
  ]) {
    assert.equal(isDocLike(rel), true, rel);
  }
  for (const rel of ['src/app.js', 'lib/thing.ts', 'package.json', 'assets/logo.svg']) {
    assert.equal(isDocLike(rel), false, rel);
  }
});

test('extOf reads the final segment case-insensitively and tolerates no extension', () => {
  assert.equal(extOf('a/b/File.MD'), 'md');
  assert.equal(extOf('a/b/Makefile'), '');
});

test('isTestFixturePath: a tests*, fixtures, golden or __fixtures__ segment', () => {
  for (const rel of [
    'tests/fixtures/a.txt', 'packages/demo/tests/golden/x.md', 'tests-integration/fixtures/y.txt',
    'packages/demo/tests-slow/z.txt', 'pkg/fixtures/w.md', 'a/__fixtures__/q.txt', 'x/golden/r.md',
  ]) {
    assert.equal(isTestFixturePath(rel), true, rel);
  }
  assert.equal(isTestFixturePath('docs/site/src/content/docs/api.md'), false);
  assert.equal(isTestFixturePath('packages/demo2/prompts/coding/base.txt'), false);
});

test('alwaysRefused: private-doc shapes that no allow entry may exempt', () => {
  for (const rel of [
    'docs/x-2099-01-01.html', 'docs/a/sub-2099-01-01.md', 'docs/INDEX.html',
    'docs/evidence/a.png', 'docs/evidence/deep/b.txt', 'rollout-evidence.md',
    'packages/demo/public/report-2099-01-01.html', 'somewhere/note-2099-01-01.html',
  ]) {
    assert.equal(alwaysRefused(rel), true, rel);
  }
});

test('alwaysRefused: a test fixture is exempt from the date/evidence forms', () => {
  for (const rel of [
    'packages/demo/tests/fixtures/a-2099-01-01.txt',
    'packages/demo/tests/fixtures/rollout-evidence.md',
    'packages/demo/fixtures/phases/example-numbered-echo-2099-01-01.txt',
  ]) {
    assert.equal(alwaysRefused(rel), false, rel);
  }
});

test('isBuiltinAllowed: the published docs, agent files and package READMEs', () => {
  for (const rel of [
    'docs/site/src/content/docs/api.md', 'docs/contributing/ci.md', 'docs/README.md',
    'README.md', 'ARCHITECTURE.md', 'FEATURES.md', 'FEATURES.zh-CN.md', 'THIRD_PARTY_NOTICES.md',
    'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md', 'CODE_OF_CONDUCT.md',
    'LICENSE', 'LICENSE.md', 'NOTICE',
    'CLAUDE.md', 'AGENTS.md', 'packages/demo2/CLAUDE.md', 'packages/x/AGENTS.md',
    'packages/foo/README.md', 'packages/foo/bar/README.md',
  ]) {
    assert.equal(isBuiltinAllowed(rel), true, rel);
  }
  for (const rel of [
    'packages/foo/bar/baz/README.md', 'docs/notes/design.md', 'docs/README.txt',
    'other/README.md', 'top.txt',
  ]) {
    assert.equal(isBuiltinAllowed(rel), false, rel);
  }
});

test('globToRe: `*` crosses directory separators, so a dir/** glob matches any depth', () => {
  const re = globToRe('packages/demo/tests/**');
  assert.ok(re.test('packages/demo/tests/a.txt'));
  assert.ok(re.test('packages/demo/tests/deep/dir/b.txt'));
  assert.ok(!re.test('packages/demo/tests-extra/c.txt'));

  const exact = globToRe('packages/demo/protocol/ws-schema.md');
  assert.ok(exact.test('packages/demo/protocol/ws-schema.md'));
  assert.ok(!exact.test('packages/demo/protocol/other.md'));
});
