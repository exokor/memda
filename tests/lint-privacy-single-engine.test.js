'use strict';
// @test-inputs: ../tools/privacy-single-engine-lint.js ../tools/privacy-single-engine-lint.allow.json
//
// tools/privacy-single-engine-lint.js fails on (a) a second gitleaks caller, (b) a second reader of a
// denyTerms list, and (c) a second copy of the term-boundary matcher — the three shapes measured
// done twice in this repo. Its legacy allowlist is SHRINK-ONLY: the config records the entry count
// it was created with, and a config holding more entries fails the run.
//
// Every fixture is a throwaway tree under os.tmpdir(); nothing here writes inside the checkout
// (test hygiene), and each fixture directory is removed in `after`.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { binDirName, binScript, resolveRepoRoot } = require('../packages/shared/repo-root');

const REPO_ROOT = resolveRepoRoot(__dirname);
const BIN_DIR = binDirName(__dirname);
const LINT = binScript('privacy-single-engine-lint.js', __dirname);
const ALLOWLIST = path.join(REPO_ROOT, BIN_DIR, 'privacy-single-engine-lint.allow.json');

const tmpRoots = [];
after(() => { for (const dir of tmpRoots) fs.rmSync(dir, { recursive: true, force: true }); });

// A throwaway repository: `files` maps a repo-relative path to its source text, and `config` (when
// given) is written to the lint's own allowlist path. Not a git work tree, so the lint takes its
// filesystem-walk fallback -- the same path it uses for a tree that is not a checkout.
function makeFixture(files, config) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-single-engine-'));
  tmpRoots.push(root);
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  for (const [rel, text] of Object.entries(files)) write(rel, text);
  if (config !== undefined) write(path.join(BIN_DIR, 'privacy-single-engine-lint.allow.json'), JSON.stringify(config, null, 2));
  return root;
}

function runLint(root, extra = []) {
  return spawnSync(process.execPath, [LINT, '--root', root, ...extra], { encoding: 'utf8' });
}

const ENGINE = `${BIN_DIR}/privacy/scan.js`;

test('a gitleaks invocation outside the engine fails', () => {
  const root = makeFixture({
    'other/second-scan.js': [
      "const cp = require('node:child_process');",
      "const out = cp.spawnSync('gitleaks', ['dir', '.', '--report-path', '-']);",
      'module.exports = out;',
    ].join('\n'),
  }, { version: 1, count: 0, allowed: {} });

  const result = runLint(root);

  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /other\/second-scan\.js:2\s+gitleaks-invocation/, result.stderr);
  assert.match(result.stderr, /SHRINK|second engine|never a private copy/, result.stderr);
});

test('a copied term-boundary matcher in a new file fails', () => {
  const root = makeFixture({
    'other/copy.js': [
      'const camelStep = (a, b) => (a === a.toLowerCase()) && (b === b.toUpperCase());',
      'function onTokenBoundary(text, start, len) { return { start, len, camelStep }; }',
      'module.exports = { onTokenBoundary };',
    ].join('\n'),
  }, { version: 1, count: 0, allowed: {} });

  const result = runLint(root);

  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /other\/copy\.js:1\s+matcher-copy/, result.stderr);
  assert.match(result.stderr, /other\/copy\.js:2\s+matcher-copy/, result.stderr);
});

test('a legacy term-match importer outside the engine fails, and a denyTerms reader fails', () => {
  const root = makeFixture({
    'other/legacy-consumer.js': [
      "const { matchTerms } = require('./export/lib/term-match');",
      'module.exports = matchTerms;',
    ].join('\n'),
    'other/terms.js': [
      'function classes(cfg) { return Object.keys(cfg.denyTerms || {}); }',
      'module.exports = classes;',
    ].join('\n'),
  }, { version: 1, count: 0, allowed: {} });

  const result = runLint(root);

  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /other\/legacy-consumer\.js:1\s+matcher-copy/, result.stderr);
  assert.match(result.stderr, /other\/terms\.js:1\s+deny-terms-read/, result.stderr);
});

test('the engine itself is exempt: its own gitleaks call and matcher are the one allowed copy', () => {
  const root = makeFixture({
    [ENGINE]: [
      "const cp = require('node:child_process');",
      "cp.execFileSync('gitleaks', ['dir', '.']);",
      'function onTokenBoundary(text, start, len) { return { start, len }; }',
      'module.exports = { onTokenBoundary };',
    ].join('\n'),
  }, { version: 1, count: 0, allowed: {} });

  const result = runLint(root);

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /0 new site\(s\)/, result.stdout);
});

test('a test file may build its own matcher fixture: tests are out of the rule scope', () => {
  const root = makeFixture({
    'tests/fixture.test.js': 'function onTokenBoundary() { return null; }\nmodule.exports = onTokenBoundary;\n',
  }, { version: 1, count: 0, allowed: {} });

  const result = runLint(root);

  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('the allowlist is shrink-only: an entry may be removed, a growth past the recorded count fails', () => {
  const files = {
    'other/terms.js': 'function classes(cfg) { return Object.keys(cfg.denyTerms || {}); }\nmodule.exports = classes;\n',
  };
  const unlisted = makeFixture(files, { version: 1, count: 1, allowed: {} });
  assert.equal(runLint(unlisted).status, 1, 'an unlisted site still fails; the count is a ceiling, not a licence');

  const atCount = makeFixture(files, {
    version: 1,
    count: 1,
    allowed: { 'other/terms.js': 'legacy consumer, pending migration' },
  });
  assert.equal(runLint(atCount).status, 0, 'one entry, recorded count 1: allowed');

  const shrunkBelow = makeFixture({}, { version: 1, count: 1, allowed: {} });
  assert.equal(runLint(shrunkBelow).status, 0, 'fewer entries than the recorded count is a removal, never a growth');

  const grown = makeFixture(files, {
    version: 1,
    count: 0,
    allowed: { 'other/terms.js': 'added to pass' },
  });
  const grownResult = runLint(grown);
  assert.equal(grownResult.status, 1, grownResult.stdout + grownResult.stderr);
  assert.match(grownResult.stderr, /SHRINK-ONLY/, grownResult.stderr);
});

test('this repository is clean, and its allowlist sits exactly at its recorded count', () => {
  const result = spawnSync(process.execPath, [LINT], { encoding: 'utf8', cwd: REPO_ROOT });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  const config = JSON.parse(fs.readFileSync(ALLOWLIST, 'utf8'));
  const entries = Object.keys(config.allowed).length;
  assert.equal(entries, config.count, `recorded count ${config.count} must name every allowlist entry (${entries})`);
  assert.equal(entries, 10, `the legacy set is pinned at 10 files; found ${entries}`);
  assert.equal(result.stderr, '', result.stderr);
});
