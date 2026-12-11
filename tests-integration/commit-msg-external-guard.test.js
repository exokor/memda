'use strict';

// @test-inputs: ../tools/commit-msg-hook.sh ../tools/git-test-env.js ../packages/shared/repo-root.js

// Integration tier for the commit-msg hook's EXTERNAL guard step: the hook runs whatever guard the
// repo's own configuration names (`git config memda.externalGuard`) and refuses the commit when that
// guard reports a finding or cannot run. What the guard looks for is deliberately absent from this
// tree -- the hook knows only the path and the invocation shape.
//
// The fixture repo carries the REAL hook plus stubs for the three unconditional node steps the hook
// runs before this one (the message scan and the two lint checks), so the case under test is reached
// without dragging the whole pre-commit chain into a throwaway repo. The stub guard itself is WRITTEN
// AT TEST TIME, so no marker value is ever committed; every marker below is built from parts, every
// git spawn goes through tools/git-test-env.js, and every scratch dir lives under os.tmpdir().

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const { binDirName } = require('../packages/shared/repo-root');

const BIN_DIR_NAME = binDirName(__dirname);
const TOOLS_DIR = path.join(__dirname, '..', BIN_DIR_NAME);
const REAL_HOOK = path.join(TOOLS_DIR, 'commit-msg-hook.sh');

const enc = (...parts) => parts.join('');
const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// One marker per branch the stub guard must exercise, plus the row / NOT RUN line it prints. Built
// from parts so this file names no real value.
const MARK_ROW = enc('ZZ', 'ROW', 'MARK');
const MARK_NORUN = enc('ZZ', 'NORUN', 'MARK');
const MARK_UNMEAS = enc('ZZ', 'UNMEAS', 'MARK');
const MARK_OTHER = enc('ZZ', 'OTHER', 'MARK');
const ROW = enc('message:1 ', 'extcheck ', 'sample-rule');
const NORUN_LINE = enc('extguard: extcheck NOT RUN: ', 'the fixture check did not run');

/** A scratch directory under the OS temp root, resolved so the hook's `pwd` equals this path. */
function scratch(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'commit-msg-guard-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/** A hermetic git environment: the fixture's own config only, never the host's. */
function gitEnv(root, extra = {}) {
  return {
    ...sanitizedGitEnv(),
    // The guard is selected by config, so the fixture must NOT inherit the host's global config.
    GIT_CONFIG_GLOBAL: '/dev/null',
    HOME: root,
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`,
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com',
    ...extra,
  };
}

function git(cwd, args, env) {
  return cp.execFileSync('git', args, { cwd, env, encoding: 'utf8' });
}

/** A throwaway repo carrying the REAL hook and stubs for the node steps it runs before the guard. */
function hookRepo(t) {
  const root = scratch(t);
  const env = gitEnv(root);
  git(root, ['init', '-q', '-b', 'main'], env);
  const binDir = path.join(root, BIN_DIR_NAME);
  fs.mkdirSync(path.join(binDir, 'privacy'), { recursive: true });
  fs.copyFileSync(REAL_HOOK, path.join(binDir, 'commit-msg-hook.sh'));
  fs.writeFileSync(path.join(binDir, 'privacy', 'cli.js'), "'use strict';\nprocess.exit(0);\n");
  fs.writeFileSync(path.join(binDir, 'doc-status-lint.js'), "'use strict';\nprocess.exit(0);\n");
  fs.writeFileSync(path.join(binDir, 'check-isolated-commit.js'), "'use strict';\nprocess.exit(0);\n");
  fs.writeFileSync(path.join(root, 'seed.txt'), 'seed\n');
  git(root, ['add', '-A'], env);
  git(root, ['commit', '--no-verify', '-q', '-m', 'seed'], env);
  return { root, env, binDir, hook: path.join(binDir, 'commit-msg-hook.sh'), msgFile: path.join(root, 'COMMIT_MSG') };
}

/** The stub guard as a `.js` file, so the hook runs it under node; its branch is chosen by marker. */
function writeJsGuard(dir) {
  const file = path.join(dir, 'guard.js');
  fs.writeFileSync(file, [
    '#!/usr/bin/env node',
    "'use strict';",
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    "if (args[0] !== 'message' || !args[1] || args.indexOf('--root') === -1) { process.stderr.write('stub: bad argv\\n'); process.exit(8); }",
    'if (process.env.GUARD_ARGS_LOG) fs.writeFileSync(process.env.GUARD_ARGS_LOG, JSON.stringify(args));',
    "const text = fs.readFileSync(args[1], 'utf8');",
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
    'if [ "${1:-}" != "message" ]; then echo "stub: bad argv" >&2; exit 8; fi',
    `if grep -q ${JSON.stringify(MARK_ROW)} "$2" 2>/dev/null; then echo ${JSON.stringify(ROW)}; exit 1; fi`,
    'exit 0',
    '',
  ].join('\n'));
  fs.chmodSync(file, 0o755);
  return file;
}

function setGuard(root, env, value) {
  git(root, ['config', 'memda.externalGuard', value], env);
}

function runHook(fx, extraEnv = {}) {
  return cp.spawnSync('bash', [fx.hook, fx.msgFile], { cwd: fx.root, env: { ...fx.env, ...extraEnv }, encoding: 'utf8' });
}

// ---------------------------------------------------------------------------------------------

test('config unset: the guard does not run, one line on stderr, the commit proceeds', (t) => {
  const fx = hookRepo(t);
  fs.writeFileSync(fx.msgFile, 'an honest commit message\n');

  const run = runHook(fx);

  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.match(run.stderr, /^commit-msg: external guard NOT RUN: memda\.externalGuard is not set$/m);
  assert.match(run.stdout, /\[commit-msg\] ok/);
});

test('config names a missing file: one line on stderr, the commit proceeds', (t) => {
  const fx = hookRepo(t);
  const missing = path.join(fx.root, 'no-such-guard.js');
  setGuard(fx.root, fx.env, missing);
  fs.writeFileSync(fx.msgFile, 'an honest commit message\n');

  const run = runHook(fx);

  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.equal(run.stderr.includes(`commit-msg: external guard NOT RUN: ${missing} not found`), true, run.stderr);
  assert.match(run.stdout, /\[commit-msg\] ok/);
});

test('guard exit 0: the commit proceeds, and it was run as `message <file> --root <root>`', (t) => {
  const fx = hookRepo(t);
  setGuard(fx.root, fx.env, writeJsGuard(fx.root));
  const log = path.join(fx.root, 'guard-args.json');
  fs.writeFileSync(fx.msgFile, 'an honest commit message\n');

  const run = runHook(fx, { GUARD_ARGS_LOG: log });

  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /\[commit-msg\] ok/);
  assert.deepEqual(JSON.parse(fs.readFileSync(log, 'utf8')), ['message', fx.msgFile, '--root', fx.root]);
});

test('guard exit 1: its row is printed and the commit is refused', (t) => {
  const fx = hookRepo(t);
  setGuard(fx.root, fx.env, writeJsGuard(fx.root));
  fs.writeFileSync(fx.msgFile, `a commit message mentioning ${MARK_ROW}\n`);

  const run = runHook(fx);

  assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
  assert.match(run.stdout, new RegExp(`^${escapeRe(ROW)}$`, 'm'), 'the guard row reaches stdout');
  assert.match(run.stderr, /^\[commit-msg\] blocked: the external guard refused the commit message/m);
  assert.equal(`${run.stdout}${run.stderr}`.includes(MARK_ROW), false, 'the marker value is never printed');
});

test('guard exit 2: the commit is refused', (t) => {
  const fx = hookRepo(t);
  setGuard(fx.root, fx.env, writeJsGuard(fx.root));
  fs.writeFileSync(fx.msgFile, `a commit message mentioning ${MARK_UNMEAS}\n`);

  const run = runHook(fx);

  assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
  assert.match(run.stderr, /^\[commit-msg\] blocked: the external guard refused the commit message/m);
});

test('guard exit 3: its NOT RUN line passes through and the commit proceeds', (t) => {
  const fx = hookRepo(t);
  setGuard(fx.root, fx.env, writeJsGuard(fx.root));
  fs.writeFileSync(fx.msgFile, `a commit message mentioning ${MARK_NORUN}\n`);

  const run = runHook(fx);

  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.equal(run.stderr.includes(NORUN_LINE), true, run.stderr);
  assert.match(run.stdout, /\[commit-msg\] ok/);
});

test('a guard that is not a .js file is executed directly', (t) => {
  const fx = hookRepo(t);
  setGuard(fx.root, fx.env, writeShGuard(fx.root));
  fs.writeFileSync(fx.msgFile, `a commit message mentioning ${MARK_ROW}\n`);

  const run = runHook(fx);

  assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
  assert.match(run.stdout, new RegExp(`^${escapeRe(ROW)}$`, 'm'), 'the direct-exec guard row reaches stdout');
});

test('an unexpected exit code refuses the commit as unmeasured', (t) => {
  const fx = hookRepo(t);
  setGuard(fx.root, fx.env, writeJsGuard(fx.root));
  fs.writeFileSync(fx.msgFile, `a commit message mentioning ${MARK_OTHER}\n`);

  const run = runHook(fx);

  assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
  assert.match(run.stderr, /^\[commit-msg\] blocked: the external guard is unmeasured \(exit 7\)$/m);
});

test('a guard path containing a space still runs', (t) => {
  const fx = hookRepo(t);
  const dir = path.join(fx.root, 'guard dir');
  fs.mkdirSync(dir, { recursive: true });
  const guard = writeJsGuard(dir);
  setGuard(fx.root, fx.env, guard);
  fs.writeFileSync(fx.msgFile, `a commit message mentioning ${MARK_ROW}\n`);

  const run = runHook(fx);

  assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
  assert.match(run.stdout, new RegExp(`^${escapeRe(ROW)}$`, 'm'));
});
