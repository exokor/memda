'use strict';
// @test-inputs: ../tools/real-life-lint.js ../tools/real-life-terms.js ../tools/person-name-lint.js ../tools/pre-commit-hook.sh
// @test-inputs: ../tests/helpers/fast-precommit-hook-fixture.js ../tools/git-test-env.js ../packages/shared/test-synthetic.js

// Integration tier for the `real-life` step of the pre-commit hook's staged-lint loop
// (tools/pre-commit-hook.sh). It drives the REAL hook inside a throwaway git repo built by
// tests/helpers/fast-precommit-hook-fixture.js, with the REAL lint reached through a symlink beside
// the copied hook, so the wiring -- the `[ -f ]` guard, the staged-index judgement, the refusal
// messages and the exit-2 (could not judge) refusal -- is exercised end to end. The hook's gate and
// fast-runner steps are the fixture's stubs, exactly like the sibling tests-integration/pre-commit-name-media.test.js
// and tests/fast-precommit.test.js: the full gate never runs here. No real HOME is read and every git
// spawn goes through tools/git-test-env.js.
//
// Every trigger is SYNTHETIC and built at RUN TIME: the blocking value is a "Given Surname" pair the
// shipped person-name lists themselves agree fires, and the accepted value comes from
// packages/shared/test-synthetic.js. No rule-shaped literal sits in this file.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');

const { binScript } = require('../packages/shared/repo-root');
const { BIN_DIR_NAME, makeHookFixture, stage } = require('../tests/helpers/fast-precommit-hook-fixture');
const nameLint = require('../tools/person-name-lint.js');
const synthetic = require('../packages/shared/test-synthetic.js');

const REAL_LIFE_LINT = binScript('real-life-lint.js', __dirname);

/**
 * Reach the REAL lint (and, through its own realpath, its data and require tree) from the copied
 * hook's directory. A symlink keeps the fixture's `--root` a throwaway repo while the lint still
 * finds `tools/real-life-lint/`, `tools/privacy/hashed-terms.js` and `packages/shared`.
 */
function installRealLifeLint(root) {
  const target = path.join(root, BIN_DIR_NAME, 'real-life-lint.js');
  fs.symlinkSync(REAL_LIFE_LINT, target);
}

/** A "Given Surname" pair built at run time from the shipped lists (mirrors the staged suite's helper). */
function syntheticNamePair() {
  const given = nameLint.loadWords(nameLint.GIVEN_NAMES_FILE);
  const surnames = nameLint.loadWords(nameLint.SURNAMES_FILE);
  const cap = (w) => w[0].toUpperCase() + w.slice(1);
  for (const g of given) {
    for (const s of surnames) {
      if (nameLint.STOP_WORDS.has(g) || nameLint.STOP_WORDS.has(s)) continue;
      const G = cap(g);
      const S = cap(s);
      if (nameLint.pairFires(given, surnames, G, S)) return [G, S];
    }
  }
  throw new Error('no synthetic name pair found');
}

function runHook(root, env, overrides = {}) {
  const result = spawnSync('bash', [path.join(root, BIN_DIR_NAME, 'pre-commit-hook.sh')], {
    cwd: root, env: { ...env, ...overrides }, encoding: 'utf8',
  });
  return { status: result.status === null ? 1 : result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

/** The shared `stage` writes files but never makes their directory; make it first. */
function stageFiles(root, env, files) {
  for (const name of Object.keys(files)) fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  stage(root, env, files);
}

// ---------------------------------------------------------------------------------------------
// Static wiring: the real hook names and runs the lint on the staged index inside its `[ -f ]` guard.
// ---------------------------------------------------------------------------------------------

test('the real hook names real-life in the staged-lint loop and runs it on the staged index', () => {
  const hook = fs.readFileSync(binScript('pre-commit-hook.sh', __dirname), 'utf8');
  assert.match(hook, /for STAGED_LINT in person-name media-file doc-file real-life/);
  assert.match(hook, /STAGED_LINT_JS="\$ROOT\/tools\/\$STAGED_LINT-lint\.js"/);
  assert.match(hook, /\[ -f "\$STAGED_LINT_JS" \]/);
  assert.match(hook, /"\$STAGED_LINT_JS" --staged --root "\$ROOT"/);
  // The exit-2 (could not judge) contract of the lint is its own message, never the generic one.
  assert.match(hook, /blocked: real-life-lint could not judge the staged index/);
});

// ---------------------------------------------------------------------------------------------
// A staged real-life example is refused; the synthetic-placeholder version is accepted.
// ---------------------------------------------------------------------------------------------

test('pre-commit: a staged real-life example blocks with the real-life message and never prints the value', (t) => {
  const { root, env } = makeHookFixture(t);
  installRealLifeLint(root);
  const [given, surname] = syntheticNamePair();
  stageFiles(root, env, { 'tests/fixtures/person.json': JSON.stringify({ name: `${given} ${surname}` }) });

  const run = runHook(root, env);

  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[pre-commit\] real-life: staged files/);
  assert.match(run.stdout, /tests\/fixtures\/person\.json:1 real-life people col \d+/);
  assert.match(run.stderr, /\[pre-commit\] blocked: a staged change adds a real-life example/);
  assert.equal(`${run.stdout}${run.stderr}`.includes(`${given} ${surname}`), false, 'the matched value is never printed');
});

test('pre-commit: the synthetic-placeholder version of the same fixture commits (hook exits 0)', (t) => {
  const { root, env } = makeHookFixture(t);
  installRealLifeLint(root);
  stageFiles(root, env, { 'tests/fixtures/person.json': JSON.stringify({ name: synthetic.person(1) }) });

  const run = runHook(root, env);

  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /\[pre-commit\] real-life: staged files/);
  assert.match(run.stdout, /\[real-life\] clean/);
  assert.doesNotMatch(run.stderr, /blocked: a staged change adds a real-life example/);
});

// ---------------------------------------------------------------------------------------------
// Exit 2 blocks the hook (never clean): a required private family with no readable terms file.
// ---------------------------------------------------------------------------------------------

test('pre-commit: real-life exit 2 (required private family, no terms file) blocks with the could-not-judge line', (t) => {
  const { root, env } = makeHookFixture(t);
  installRealLifeLint(root);
  stageFiles(root, env, { 'tests/fixtures/clean.json': '{"ok":true}\n' });
  // The repo itself requires the private family, but points REAL_LIFE_TERMS_FILE at a missing file:
  // the lint cannot measure it, so it exits 2 and the hook must refuse rather than pass.
  execFileSync('git', ['config', 'memda.realLifeTermsRequired', 'true'], { cwd: root, env });

  const run = runHook(root, env, { REAL_LIFE_TERMS_FILE: path.join(root, 'no-such-terms.json') });

  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /\[pre-commit\] blocked: real-life-lint could not judge the staged index/);
  assert.doesNotMatch(run.stdout, /\[pre-commit\] ok/);
});
