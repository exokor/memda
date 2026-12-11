'use strict';

// @test-inputs: ../tools/pre-commit-hook.sh ../tools/git-test-env.js ../tests/helpers/fast-precommit-hook-fixture.js

// Integration tier for the pre-commit hook's EXTERNAL guard step: the hook runs whatever guard the
// repo's own configuration names (`git config memda.externalGuard`) after its privacy step, and
// refuses the commit when that guard reports a finding or cannot run. What the guard looks for is
// deliberately absent from this tree -- the hook knows only the path and the invocation shape.
//
// The fixture is the shared pre-commit hook fixture (tests/helpers/fast-precommit-hook-fixture.js,
// the same one tests/fast-precommit.test.js drives): the REAL hook over a throwaway repo whose
// node steps are stubs, so the case under test is reached without running the real gate. The stub
// guard is WRITTEN AT TEST TIME, so no marker value is ever committed; every marker below is built
// from parts, every git spawn goes through tools/git-test-env.js, and every scratch dir lives under
// os.tmpdir() (makeHookFixture).

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');

const {
  BIN_DIR_NAME, makeHookFixture, sh, stage,
} = require('../tests/helpers/fast-precommit-hook-fixture');

const enc = (...parts) => parts.join('');
const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// One marker per branch the stub guard must exercise, plus the row / NOT RUN line it prints. Built
// from parts so this file names no real value.
const MARK_ROW = enc('ZZ', 'ROW', 'MARK');
const MARK_NORUN = enc('ZZ', 'NORUN', 'MARK');
const MARK_UNMEAS = enc('ZZ', 'UNMEAS', 'MARK');
const MARK_OTHER = enc('ZZ', 'OTHER', 'MARK');
const ROW = enc('staged:1 ', 'extcheck ', 'sample-rule');
const NORUN_LINE = enc('extguard: extcheck NOT RUN: ', 'the fixture check did not run');
const STAGED_FILE = 'staged-note.txt';

function hookPath(root) {
  return path.join(root, BIN_DIR_NAME, 'pre-commit-hook.sh');
}

/** Run the copied REAL hook, capturing stdout and stderr separately (the row / NOT RUN split matters). */
function runHook(root, env, overrides = {}) {
  const result = cp.spawnSync('bash', [hookPath(root)], {
    cwd: root, env: { ...env, ...overrides }, encoding: 'utf8',
  });
  return { status: result.status === null ? 1 : result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

/** The stub guard as a `.js` file, so the hook runs it under node; its branch is chosen by marker. */
function writeJsGuard(dir) {
  const file = path.join(dir, 'guard.js');
  fs.writeFileSync(file, [
    '#!/usr/bin/env node',
    "'use strict';",
    "const fs = require('node:fs');",
    "const cp = require('node:child_process');",
    'const args = process.argv.slice(2);',
    "if (args[0] !== 'staged' || args.indexOf('--root') === -1) { process.stderr.write('stub: bad argv\\n'); process.exit(8); }",
    "if (process.env.GUARD_ARGS_LOG) fs.writeFileSync(process.env.GUARD_ARGS_LOG, JSON.stringify(args));",
    "const root = args[args.indexOf('--root') + 1];",
    "const diff = cp.execFileSync('git', ['-C', root, 'diff', '--cached', '--no-color', '-U0'], { encoding: 'utf8' });",
    "const text = diff.split('\\n').filter((line) => line.startsWith('+') && !line.startsWith('+++')).join('\\n');",
    `if (text.includes(${JSON.stringify(MARK_ROW)})) { process.stdout.write(${JSON.stringify(`${ROW}\n`)}); process.exit(1); }`,
    `if (text.includes(${JSON.stringify(MARK_NORUN)})) { process.stderr.write(${JSON.stringify(`${NORUN_LINE}\n`)}); process.exit(3); }`,
    `if (text.includes(${JSON.stringify(MARK_UNMEAS)})) { process.exit(2); }`,
    `if (text.includes(${JSON.stringify(MARK_OTHER)})) { process.exit(7); }`,
    'process.exit(0);',
    '',
  ].join('\n'));
  return file;
}

/** The direct-exec stub: a bash script (no `.js`), so the hook executes it itself. */
function writeShGuard(dir) {
  const file = path.join(dir, 'guard.sh');
  fs.writeFileSync(file, [
    '#!/bin/bash',
    'set -u',
    'if [ "${1:-}" != "staged" ]; then echo "stub: bad argv" >&2; exit 8; fi',
    'root="${3:-}"',
    `if git -C "$root" diff --cached --no-color -U0 2>/dev/null | grep -q '^+.*${MARK_ROW}'; then echo ${JSON.stringify(ROW)}; exit 1; fi`,
    'exit 0',
    '',
  ].join('\n'));
  fs.chmodSync(file, 0o755);
  return file;
}

function setGuard(root, env, value) {
  sh(root, ['git', 'config', 'memda.externalGuard', value], env);
}

/** Stage one file whose added line carries `content`, so a `staged` guard sees it in the index. */
function stageLine(root, env, content) {
  stage(root, env, { [STAGED_FILE]: `${content}\n` });
}

// ---------------------------------------------------------------------------------------------

test('config unset: the guard does not run, one line on stderr, the commit proceeds', (t) => {
  const { root, env } = makeHookFixture(t);
  stageLine(root, env, 'an honest staged change');

  const run = runHook(root, env);

  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.match(run.stderr, /^pre-commit: external guard NOT RUN: memda\.externalGuard is not set$/m);
  assert.match(run.stdout, /\[pre-commit\] ok/);
});

test('config names a missing file: one line on stderr, the commit proceeds', (t) => {
  const { root, env } = makeHookFixture(t);
  const missing = path.join(root, 'no-such-guard.js');
  setGuard(root, env, missing);
  stageLine(root, env, 'an honest staged change');

  const run = runHook(root, env);

  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.equal(run.stderr.includes(`pre-commit: external guard NOT RUN: ${missing} not found`), true, run.stderr);
  assert.match(run.stdout, /\[pre-commit\] ok/);
});

test('guard exit 0: the commit proceeds, and it was run as `staged --root <root>`', (t) => {
  const { root, env } = makeHookFixture(t);
  setGuard(root, env, writeJsGuard(root));
  const log = path.join(root, 'guard-args.json');
  stageLine(root, env, 'an honest staged change');

  const run = runHook(root, env, { GUARD_ARGS_LOG: log });

  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /\[pre-commit\] ok/);
  assert.deepEqual(JSON.parse(fs.readFileSync(log, 'utf8')), ['staged', '--root', root]);
});

test('guard exit 1: a marker in a STAGED file prints its row and the commit is refused', (t) => {
  const { root, env } = makeHookFixture(t);
  setGuard(root, env, writeJsGuard(root));
  stageLine(root, env, `a staged line mentioning ${MARK_ROW}`);

  const run = runHook(root, env);

  assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
  assert.match(run.stdout, new RegExp(`^${escapeRe(ROW)}$`, 'm'), 'the guard row reaches stdout');
  assert.match(run.stderr, /^\[pre-commit\] blocked: the external guard refused the staged change/m);
  assert.equal(`${run.stdout}${run.stderr}`.includes(MARK_ROW), false, 'the marker value is never printed');
});

test('guard exit 2: the commit is refused', (t) => {
  const { root, env } = makeHookFixture(t);
  setGuard(root, env, writeJsGuard(root));
  stageLine(root, env, `a staged line mentioning ${MARK_UNMEAS}`);

  const run = runHook(root, env);

  assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
  assert.match(run.stderr, /^\[pre-commit\] blocked: the external guard refused the staged change/m);
});

test('guard exit 3: its NOT RUN line passes through and the commit proceeds', (t) => {
  const { root, env } = makeHookFixture(t);
  setGuard(root, env, writeJsGuard(root));
  stageLine(root, env, `a staged line mentioning ${MARK_NORUN}`);

  const run = runHook(root, env);

  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.equal(run.stderr.includes(NORUN_LINE), true, run.stderr);
  assert.match(run.stdout, /\[pre-commit\] ok/);
});

test('a guard that is not a .js file is executed directly', (t) => {
  const { root, env } = makeHookFixture(t);
  setGuard(root, env, writeShGuard(root));
  stageLine(root, env, `a staged line mentioning ${MARK_ROW}`);

  const run = runHook(root, env);

  assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
  assert.match(run.stdout, new RegExp(`^${escapeRe(ROW)}$`, 'm'), 'the direct-exec guard row reaches stdout');
});

test('an unexpected exit code refuses the commit as unmeasured', (t) => {
  const { root, env } = makeHookFixture(t);
  setGuard(root, env, writeJsGuard(root));
  stageLine(root, env, `a staged line mentioning ${MARK_OTHER}`);

  const run = runHook(root, env);

  assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
  assert.match(run.stderr, /^\[pre-commit\] blocked: the external guard is unmeasured \(exit 7\)$/m);
});

test('a guard path containing a space still runs', (t) => {
  const { root, env } = makeHookFixture(t);
  const dir = path.join(root, 'guard dir');
  fs.mkdirSync(dir, { recursive: true });
  setGuard(root, env, writeJsGuard(dir));
  stageLine(root, env, `a staged line mentioning ${MARK_ROW}`);

  const run = runHook(root, env);

  assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
  assert.match(run.stdout, new RegExp(`^${escapeRe(ROW)}$`, 'm'));
});

test('the guard reads the STAGED index, not the working tree', (t) => {
  const { root, env } = makeHookFixture(t);
  setGuard(root, env, writeJsGuard(root));
  // Staged content is honest; the marker sits only in the WORKING TREE.
  stageLine(root, env, 'an honest staged change');
  fs.writeFileSync(path.join(root, STAGED_FILE), `a working-tree line mentioning ${MARK_ROW}\n`);

  const run = runHook(root, env);

  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /\[pre-commit\] ok/);
});
