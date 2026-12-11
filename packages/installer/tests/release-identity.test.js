'use strict';

// The release identity file and the publish-time helper that writes it. The helper is the
// only writer -- and it validates every field before it touches the file.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { bake, USAGE } = require('../bin/bake-release-identity');
const { validateIdentity, readBakedIdentity, isBaked, identitySummary } = require('../lib/release-identity');
const { tmpDir, TEST_TAG, TEST_COMMIT } = require('./helpers');

const SHA = 'e'.repeat(64);
const REPO = 'https://github.com/example/memda';
const IDENTITY = { tag: TEST_TAG, commit: TEST_COMMIT, tarballSha256: SHA, repoUrl: REPO };
const argvFor = (identity) => ['--tag', identity.tag, '--commit', identity.commit, '--sha256', identity.tarballSha256, '--repo', identity.repoUrl];

test('bake writes exactly the four fields, in the file\'s own order, with a trailing newline', (t) => {
  const file = path.join(tmpDir(t), 'release-identity.json');
  const result = bake({ argv: argvFor(IDENTITY), file });
  assert.equal(result.code, 0);
  const expected = `${JSON.stringify(IDENTITY, null, 2)}\n`;
  assert.equal(fs.readFileSync(file, 'utf8'), expected);
  assert.deepEqual(readBakedIdentity(fs, file), IDENTITY);
  assert.equal(isBaked(IDENTITY), true);
  assert.equal(identitySummary(IDENTITY), `${TEST_TAG}@${TEST_COMMIT}`);

  // `--x=v` is the same thing, and re-baking is idempotent.
  const again = bake({ argv: [`--tag=${TEST_TAG}`, `--commit=${TEST_COMMIT}`, `--sha256=${SHA}`, `--repo=${REPO}`], file });
  assert.equal(again.code, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), expected);
});

test('bake creates the directory and leaves no temp file behind', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'nested', 'deeper', 'release-identity.json');
  assert.equal(bake({ argv: argvFor(IDENTITY), file }).code, 0);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['release-identity.json']);
});

test('bake refuses an invalid identity and writes nothing', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'release-identity.json');
  const cases = [
    [['--tag', 'v1', '--commit', TEST_COMMIT, '--sha256', SHA], 1, /--repo must be an https repository URL/],
    [['--tag', 'v1', '--commit', TEST_COMMIT, '--sha256', SHA, '--repo', 'http://github.com/x/y'], 1, /--repo must be an https repository URL/],
    [['--tag', 'v1', '--commit', 'not-a-sha', '--sha256', SHA, '--repo', REPO], 1, /--commit must be the 40-hex/],
    [['--tag', 'v1', '--commit', 'a'.repeat(41), '--sha256', SHA, '--repo', REPO], 1, /--commit must be the 40-hex/],
    [['--tag', 'v1', '--commit', 'g'.repeat(40), '--sha256', SHA, '--repo', REPO], 1, /--commit must be the 40-hex/],
    [['--tag', 'v1', '--commit', TEST_COMMIT, '--sha256', 'abc', '--repo', REPO], 1, /--sha256 must be the 64-hex/],
    [['--tag', '../evil', '--commit', TEST_COMMIT, '--sha256', SHA, '--repo', REPO], 1, /--tag must be a git tag name/],
    [['--tag', '', '--commit', TEST_COMMIT, '--sha256', SHA, '--repo', REPO], 2, /needs a value/],
    [['--tag', 'v1', '--commit', TEST_COMMIT, '--sha256', SHA, '--repo', REPO, '--bogus'], 2, /unknown option/],
  ];
  for (const [argv, code, match] of cases) {
    const result = bake({ argv, file });
    assert.equal(result.code, code, argv.join(' '));
    assert.match(result.message, match, argv.join(' '));
    assert.equal(fs.existsSync(file), false, `${argv.join(' ')}: nothing written`);
  }
  assert.deepEqual(fs.readdirSync(dir), [], 'no temp file either');
});

test('--help is usage, not an identity', () => {
  const result = bake({ argv: ['--help'] });
  assert.equal(result.code, 0);
  assert.equal(result.message, USAGE);
});

test('validateIdentity checks each field independently', () => {
  assert.deepEqual(validateIdentity(IDENTITY).identity, IDENTITY);
  assert.equal(validateIdentity({ ...IDENTITY, tag: 'v1..2' }).ok, false);
  assert.equal(validateIdentity({ ...IDENTITY, commit: TEST_COMMIT.slice(0, 39) }).ok, false);
  assert.equal(validateIdentity({ ...IDENTITY, commit: TEST_COMMIT.toUpperCase() }).identity.commit, TEST_COMMIT, 'a hex sha1 is case-insensitive');
  assert.equal(validateIdentity({ ...IDENTITY, tarballSha256: SHA.toUpperCase() }).ok, true, 'a hex digest is case-insensitive');
  assert.equal(validateIdentity({ ...IDENTITY, tarballSha256: 'z'.repeat(64) }).ok, false);
  assert.equal(validateIdentity({ ...IDENTITY, repoUrl: 'git@github.com:example/memda' }).ok, false);
  assert.equal(validateIdentity({}).ok, false);
  assert.equal(validateIdentity(null).ok, false);
});

test('an absent or blank identity file reads as unbaked, never as an error', (t) => {
  const dir = tmpDir(t);
  const missing = path.join(dir, 'nope.json');
  assert.deepEqual(readBakedIdentity(fs, missing), { tag: null, commit: null, tarballSha256: null, repoUrl: null });
  assert.equal(isBaked(readBakedIdentity(fs, missing)), false);
  const blank = path.join(dir, 'blank.json');
  fs.writeFileSync(blank, JSON.stringify({ tag: '', commit: null }));
  assert.deepEqual(readBakedIdentity(fs, blank), { tag: null, commit: null, tarballSha256: null, repoUrl: null });
  const broken = path.join(dir, 'broken.json');
  fs.writeFileSync(broken, 'not json');
  assert.throws(() => readBakedIdentity(fs, broken), /is not valid JSON/);
});
