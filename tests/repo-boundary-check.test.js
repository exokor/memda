'use strict';

// Unit tier for tools/repo-boundary-check.js: the pure helpers only. The acceptance criteria
// spawn real git fixtures and real CLIs, so they live in
// tests-integration/repo-boundary.test.js; nothing here touches a repository.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const boundary = require('../tools/repo-boundary-check');

const missingAllow = () => path.join(os.tmpdir(), `rb-allow-missing-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

test('parseArgs: exactly one of --staged / --range, and the repo resolves to cwd by default', () => {
  const staged = boundary.parseArgs(['--staged']);
  assert.equal(staged.staged, true);
  assert.equal(staged.range, null);
  assert.equal(staged.repo, path.resolve(process.cwd()));

  const ranged = boundary.parseArgs(['--range', 'abc..def', '--repo', '/tmp']);
  assert.equal(ranged.staged, false);
  assert.deepEqual(ranged.range, { base: 'abc', tip: 'def' });
  assert.equal(ranged.repo, '/tmp');

  assert.throws(() => boundary.parseArgs([]), /choose exactly one of/);
  assert.throws(() => boundary.parseArgs(['--staged', '--range', 'a..b']), /choose exactly one of/);
  assert.throws(() => boundary.parseArgs(['--range', 'nodelimiter']), /needs <base>\.\.<tip>/);
  assert.throws(() => boundary.parseArgs(['--range', '..b']), /needs <base>\.\.<tip>/);
  assert.throws(() => boundary.parseArgs(['--wat']), /unknown argument/);
});

test('globToRegExp / allowMatches: * stays within a segment, **/ crosses them, ? is one char', () => {
  const rx = boundary.globToRegExp('LICENSE*');
  assert.equal(rx.test('LICENSE'), true);
  assert.equal(rx.test('LICENSE.md'), true);
  assert.equal(rx.test('LICENSES/COPYING'), false, '* does not cross a separator');
  assert.equal(boundary.globToRegExp('**/fixtures/*.json').test('a/b/fixtures/x.json'), true);
  assert.equal(boundary.globToRegExp('a?c').test('abc'), true);
  assert.equal(boundary.globToRegExp('a?c').test('ac'), false);
});

test('isExcepted: LICENSE* by basename, and an allow entry by path or glob', () => {
  const allow = [{ pattern: 'COPYING' }, { pattern: '**/generated/*.json' }];
  assert.equal(boundary.isExcepted('LICENSE', []), true);
  assert.equal(boundary.isExcepted('docs/LICENSE.txt', []), true);
  // `LICENSE*` is a prefix match on the basename, so any spelling of a licence file is excepted.
  assert.equal(boundary.isExcepted('src/LICENSE-MIT', []), true);
  assert.equal(boundary.isExcepted('COPYING', allow), true);
  assert.equal(boundary.isExcepted('a/generated/x.json', allow), true);
  assert.equal(boundary.isExcepted('a/generated/x.js', allow), false);
});

test('loadAllow: a missing file is an empty list; a malformed entry is unmeasured (exit 2)', () => {
  assert.deepEqual(boundary.loadAllow(missingAllow()), []);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-allow-'));
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{not json');
  assert.throws(() => boundary.loadAllow(bad), (error) => error instanceof boundary.BoundaryError
    && error.code === 'allow-invalid' && error.exitCode === 2);

  const notArray = path.join(dir, 'not-array.json');
  fs.writeFileSync(notArray, '{"path":"x"}');
  assert.throws(() => boundary.loadAllow(notArray), /must be an array/);

  const noReason = path.join(dir, 'no-reason.json');
  fs.writeFileSync(noReason, '[{"path":"x"}]');
  assert.throws(() => boundary.loadAllow(noReason), /needs a non-empty reason/);

  const both = path.join(dir, 'both.json');
  fs.writeFileSync(both, '[{"path":"x","glob":"y","reason":"r"}]');
  assert.throws(() => boundary.loadAllow(both), /exactly one of path or glob/);

  const ok = path.join(dir, 'ok.json');
  fs.writeFileSync(ok, '[{"glob":"LICENSE*","reason":"licences travel"}]');
  assert.deepEqual(boundary.loadAllow(ok), [{ pattern: 'LICENSE*' }]);
});

test('pluginIdOf: memda.id wins, else the package name, else null', () => {
  assert.equal(boundary.pluginIdOf({ memda: { id: 'acme-plugin' }, name: 'other' }), 'acme-plugin');
  assert.equal(boundary.pluginIdOf({ name: 'acme-plugin' }), 'acme-plugin');
  assert.equal(boundary.pluginIdOf({ memda: {} }), null);
  assert.equal(boundary.pluginIdOf({}), null);
  assert.equal(boundary.pluginIdOf(null), null);
});

test('parseDiffRawZ: reads one `:mode mode sha sha status\\0path\\0` entry per added/modified file', () => {
  const sha = 'a'.repeat(40);
  const body = `:100644 100644 ${'b'.repeat(40)} ${sha} M\0src/a.js\0`
    + `:100755 100755 ${'0'.repeat(40)} ${'c'.repeat(40)} A\0src/b.sh\0`;
  assert.deepEqual(boundary.parseDiffRawZ(body), [
    { mode: '100644', sha, status: 'M', path: 'src/a.js' },
    { mode: '100755', sha: 'c'.repeat(40), status: 'A', path: 'src/b.sh' },
  ]);
  assert.deepEqual(boundary.parseDiffRawZ(''), []);
});

test('resolveDataDir: --data-dir beats CTM_DATA_DIR beats MEMDA_DATA_DIR beats the default', () => {
  assert.equal(boundary.resolveDataDir('/explicit', { CTM_DATA_DIR: '/ctm' }), '/explicit');
  assert.equal(boundary.resolveDataDir(null, { CTM_DATA_DIR: '/ctm', MEMDA_DATA_DIR: '/memda' }), '/ctm');
  assert.equal(boundary.resolveDataDir(undefined, { MEMDA_DATA_DIR: '/memda' }), '/memda');
  assert.equal(boundary.resolveDataDir(null, {}), path.resolve(os.homedir(), '.memda', 'data'));
  assert.equal(boundary.resolveDataDir('  ', { CTM_DATA_DIR: '/ctm' }), '/ctm', 'blank --data-dir is unset');
});
