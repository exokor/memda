'use strict';
// @test-inputs: ../tools/person-name-lint.js ../tools/media-file-lint.js ../tools/pre-commit-hook.sh
// @test-inputs: ../tools/git-test-env.js ../tests/helpers/fast-precommit-hook-fixture.js

// Integration tier for the two "no person names, no media" pre-commit steps in
// tools/pre-commit-hook.sh. It drives the REAL hook (tools/pre-commit-hook.sh) inside a throwaway
// git repo built by tests/helpers/fast-precommit-hook-fixture.js, with the REAL lints copied beside
// it, so the wiring -- the `[ -f ]` guard, the staged-index judgement and the refusal message -- is
// exercised end to end. No real HOME is read and every git spawn goes through
// tools/git-test-env.js. Every planted value is synthetic: the name is assembled from two fragments
// so this file's own literals are never a "First Last" pair (this file is itself a *.test.js and so
// is inside the person-name lint's own scope), and the PNG is a header plus plain bytes.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { binScript } = require('../packages/shared/repo-root');
const {
  BIN_DIR_NAME, makeHookFixture, stage,
} = require('../tests/helpers/fast-precommit-hook-fixture');

const PERSON_LINT = binScript('person-name-lint.js', __dirname);
const MEDIA_LINT = binScript('media-file-lint.js', __dirname);
// The person-name lint reads its word lists from a directory beside its own file (`__dirname`), so a
// fixture that copies only the script would fault. Copy the directory too.
const NAMES_SRC = path.join(path.dirname(PERSON_LINT), 'person-name-lint');

// Assembled, so this test file itself carries no adjacent "First Last" literal.
const SYNTH = ['Quorra', 'Lindqvist'].join(' ');

// A generic media byte string -- a PNG signature plus junk, built here, never copied from a capture.
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const pngBytes = (junk = 'JUNK') => Buffer.concat([PNG_HEADER, Buffer.from(junk)]);

/** Copy the two REAL lints (and the name data) beside the copied real hook so the fixture reaches them. */
function installLints(root) {
  const binDir = path.join(root, BIN_DIR_NAME);
  fs.copyFileSync(PERSON_LINT, path.join(binDir, 'person-name-lint.js'));
  fs.copyFileSync(MEDIA_LINT, path.join(binDir, 'media-file-lint.js'));
  const namesDir = path.join(binDir, 'person-name-lint');
  fs.mkdirSync(namesDir, { recursive: true });
  for (const name of fs.readdirSync(NAMES_SRC)) {
    fs.copyFileSync(path.join(NAMES_SRC, name), path.join(namesDir, name));
  }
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
// The real hook carries both steps, each run on the staged index inside a `[ -f ]` guard.
// ---------------------------------------------------------------------------------------------

test('the real hook names and runs both lints on the staged index inside a [ -f ] guard', () => {
  const hook = fs.readFileSync(binScript('pre-commit-hook.sh', __dirname), 'utf8');
  // Both lints are named in the loop and each is run on the staged index, guarded by its own `[ -f ]`
  // so a partial tree that lacks the lint skips rather than faults.
  assert.match(hook, /for STAGED_LINT in person-name media-file/);
  assert.match(hook, /STAGED_LINT_JS="\$ROOT\/tools\/\$STAGED_LINT-lint\.js"/);
  assert.match(hook, /\[ -f "\$STAGED_LINT_JS" \]/);
  assert.match(hook, /"\$STAGED_LINT_JS" --staged --root "\$ROOT"/);
});

test('pre-commit: a staged media file blocks with the media message', (t) => {
  const { root, env } = makeHookFixture(t);
  installLints(root);
  stageFiles(root, env, { 'docs/shot.png': pngBytes() });

  const run = runHook(root, env);

  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[pre-commit\] media-file: staged files/);
  assert.match(run.stdout, /^docs\/shot\.png media-file media-extension$/m);
  assert.match(run.stderr, /blocked: a staged image or video file is not an allowlisted app icon/);
});

test('pre-commit: a staged fixture with a person name blocks and never prints the name', (t) => {
  const { root, env } = makeHookFixture(t);
  installLints(root);
  stageFiles(root, env, { 'tests/fixtures/person.json': JSON.stringify({ name: SYNTH }) });

  const run = runHook(root, env);

  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[pre-commit\] person-name: staged files/);
  assert.match(run.stdout, /tests\/fixtures\/person\.json:1 person-name col \d+/);
  assert.match(run.stderr, /blocked: a staged fixture or test string carries a person's name/);
  assert.doesNotMatch(run.stdout + run.stderr, /Quorra/, 'the matched name is never printed');
  assert.doesNotMatch(run.stdout + run.stderr, /Lindqvist/, 'the matched name is never printed');
});

test('pre-commit: a clean staged change passes both steps', (t) => {
  const { root, env } = makeHookFixture(t);
  installLints(root);
  stageFiles(root, env, { 'tests/fixtures/clean.json': '{"ok":true}\n' });

  const run = runHook(root, env);

  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /\[pre-commit\] person-name: staged files/);
  assert.match(run.stdout, /\[pre-commit\] media-file: staged files/);
  assert.match(run.stdout, /\[pre-commit\] ok/);
  assert.doesNotMatch(run.stderr, /blocked: a staged/);
});
