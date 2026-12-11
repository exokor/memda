'use strict';

// The admission reading in tools/fast-precommit.js, made permanent.
//
// Landed the reader side of the fast hook: a phase whose exit status is the slot broker's
// ADMISSION_EXIT_CODE (tools/test-slot-broker/init/03.js) judged NOTHING about the tree — the broker
// refused it a slot — so it is INCONCLUSIVE, never a content FAIL, and the run returns that distinct
// code unless a real failure also happened (a masked red is worse than a mislabelled one). These
// tests drive the REAL fast.main over throwaway stub trees and pin the three exit statuses plus the
// selection record's `exit`/`failed` fields, so the classification cannot silently regress.
//
// They live in their own file (not tests/fast-precommit.test.js, which is at its 1500-line ratchet
// cap) and are discovered like any other suite: packages/ctm/bin/run-test-suite.js's
// discoverTestFiles picks up every tests/**/*.test.js. The shell side — the fast branch of
// tools/pre-commit-hook.sh — is pinned by the two hook tests that stay in
// tests/fast-precommit.test.js, because they need that file's hook fixture (a test file cannot be
// require'd for its helpers without re-registering its tests).
//
// No project directory is ever spelled here (lint/layout-literal-lint.js): the layout table
// (tools/lib-repo-layout.js) and BIN_DIR_NAME are the only sources of those names.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const { projectDirs } = require('../tools/lib-repo-layout');
const { resolveBinDir } = require('../packages/shared/repo-root');
const fast = require('../tools/fast-precommit');

const REPO_ROOT = path.resolve(__dirname, '..');
// The bin directory's own name comes from packages/shared/repo-root.js (tools/ in this checkout, tools/ in the
// OSS export), never a literal (lint/layout-literal-lint.js).
const BIN_DIR_NAME = path.basename(resolveBinDir(__dirname, { root: REPO_ROOT }));
const CTM_DIR = projectDirs().ctm;

function sh(cwd, args, env) {
  return execFileSync(args[0], args.slice(1), { cwd, env, encoding: 'utf8' });
}

/** A throwaway git tree whose fast checks are zero-exit stubs, except the script stems named in
 *  `exits` (stem -> exit code). `--no-tests` drives the fast-check surface alone; the CTM chain
 *  phase is `tools/lint-parallel.js`, so `exits['lint-parallel']` is the code `report()` reads. */
function makeAdmissionStubTree(t, exits = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fast-admission-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...sanitizedGitEnv(), GIT_CONFIG_GLOBAL: '/dev/null', HOME: root };
  fs.mkdirSync(path.join(root, BIN_DIR_NAME), { recursive: true });
  fs.mkdirSync(path.join(root, CTM_DIR, 'lint'), { recursive: true });
  fs.mkdirSync(path.join(root, 'lint'), { recursive: true });
  for (const name of ['file-size-lint', 'platform-seam-lint', 'closure-policy-rebind', 'stabilization-lint', 'migrate-column-classes', 'lint-parallel']) {
    fs.writeFileSync(path.join(root, BIN_DIR_NAME, `${name}.js`), `process.exit(${Number(exits[name] ?? 0)});\n`);
  }
  fs.writeFileSync(path.join(root, CTM_DIR, 'lint', 'lint-chain.json'), '{"scripts":[["node","lint/noop.js"]]}\n');
  fs.writeFileSync(path.join(root, 'lint', 'file-size.config.json'), '{}\n');
  fs.writeFileSync(path.join(root, 'lint', 'platform-seam.config.json'), '{}\n');
  sh(root, ['git', 'init', '-q', '-b', 'main'], env);
  sh(root, ['git', 'config', 'user.email', 'fixture@example.com'], env);
  sh(root, ['git', 'config', 'user.name', 'Fixture'], env);
  sh(root, ['git', 'add', '-A', '.'], env);
  sh(root, ['git', 'commit', '-q', '--no-verify', '-m', 'base'], env);
  return { root, env };
}

/** Drive the REAL fast.main over a stub tree, capturing both streams and the code it returns. */
async function runFastMain(argv) {
  const out = [];
  const saved = { log: console.log, error: console.error };
  console.log = (...args) => out.push(args.join(' '));
  console.error = (...args) => out.push(args.join(' '));
  try {
    return { code: await fast.main(argv), out: out.join('\n') };
  } finally {
    console.log = saved.log;
    console.error = saved.error;
  }
}

/** Capture everything fast.report writes to stderr while `fn` runs. */
async function captureFastStderr(fn) {
  const chunks = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => { chunks.push(String(chunk)); return write(chunk, ...rest); };
  try {
    return { value: await fn(), out: chunks.join('') };
  } finally {
    process.stderr.write = write;
  }
}

test('the admission code and its predicate come from the broker, and a killed run is not it', () => {
  assert.equal(fast.ADMISSION_EXIT_CODE, 3, 'the broker owns the number (tools/test-slot-broker/init/03.js)');
  assert.equal(fast.isInconclusiveResult({ code: 3, killed: false }), true);
  assert.equal(fast.isInconclusiveResult({ code: 1, killed: false }), false, 'a real failure is not INCONCLUSIVE');
  assert.equal(fast.isInconclusiveResult({ code: 0, killed: false }), false);
  assert.equal(fast.isInconclusiveResult({ code: null, killed: true }), false, 'a deadline kill keeps its own message');
  assert.equal(fast.isInconclusiveResult({ code: 3, killed: true }), false);
});

test('report() reads an admission expiry as INCONCLUSIVE and a real red as FAIL', async () => {
  const inconclusive = await captureFastStderr(() => fast.report({ name: fast.CHECK_PHASES.ctmLint, code: fast.ADMISSION_EXIT_CODE, killed: false, seconds: 123.3, output: '[lint-parallel] admission expired after 120s: usedCpu 20/15, rows 31\n' }));
  assert.equal(inconclusive.value, false, 'an INCONCLUSIVE phase is never a pass');
  assert.match(inconclusive.out, /ctm-lint: INCONCLUSIVE \(rc=3, broker admission expiry, 123\.3s\)/);
  assert.doesNotMatch(inconclusive.out, /ctm-lint: FAIL/, 'the phase is never misreported as a content FAIL');
  assert.match(inconclusive.out, /admission expired after 120s/, 'the admission line is still printed');

  const real = await captureFastStderr(() => fast.report({ name: fast.CHECK_PHASES.ctmLint, code: 1, killed: false, seconds: 1.5, output: '' }));
  assert.equal(real.value, false, 'a real red still blocks');
  assert.match(real.out, /ctm-lint: FAIL \(rc=1, 1\.5s\)/);
});

test('(a): every phase passing exits 0', async (t) => {
  const tree = makeAdmissionStubTree(t);
  const run = await runFastMain(['--root', tree.root, '--base', 'HEAD', '--no-tests']);
  assert.equal(run.code, 0, run.out);
  assert.match(run.out, /all checks passed/);
});

test('(b): a real phase failure still blocks with exit 1 and a FAIL line', async (t) => {
  const tree = makeAdmissionStubTree(t, { 'lint-parallel': 1 });
  const run = await runFastMain(['--root', tree.root, '--base', 'HEAD', '--no-tests']);
  assert.equal(run.code, 1, run.out);
  assert.match(run.out, /ctm-lint: FAIL \(rc=1/);
  assert.doesNotMatch(run.out, /INCONCLUSIVE/);
});

test('(c): a phase refused admission (rc=3) exits with the distinct broker code, not 1', async (t) => {
  const tree = makeAdmissionStubTree(t, { 'lint-parallel': fast.ADMISSION_EXIT_CODE });
  const run = await runFastMain(['--root', tree.root, '--base', 'HEAD', '--no-tests']);
  assert.equal(run.code, fast.ADMISSION_EXIT_CODE, run.out);
  assert.match(run.out, /ctm-lint: INCONCLUSIVE \(rc=3, broker admission expiry/);
  assert.doesNotMatch(run.out, /ctm-lint: FAIL/, 'the phase is never misreported as a content FAIL');
  assert.match(run.out, /no check failed, but a phase was INCONCLUSIVE/);
});

test('a real failure wins over an admission failure (exit 1 — a masked red is worse)', async (t) => {
  // The CTM chain never reached a verdict (rc=3) AND an always-run check is genuinely red (rc=1).
  const tree = makeAdmissionStubTree(t, { 'lint-parallel': fast.ADMISSION_EXIT_CODE, 'file-size-lint': 1 });
  const run = await runFastMain(['--root', tree.root, '--base', 'HEAD', '--no-tests']);
  assert.equal(run.code, 1, `a genuine FAIL must win: ${run.out}`);
  assert.match(run.out, /ctm-lint: INCONCLUSIVE/);
  assert.match(run.out, /file-size-lint: FAIL \(rc=1/);
});

test('the selection record carries the process exit code and never names an INCONCLUSIVE phase as failed', async (t) => {
  const tree = makeAdmissionStubTree(t, { 'lint-parallel': fast.ADMISSION_EXIT_CODE });
  const run = await runFastMain(['--root', tree.root, '--base', 'HEAD', '--no-tests']);
  assert.equal(run.code, fast.ADMISSION_EXIT_CODE, run.out);
  const file = path.join(tree.root, '.git', 'landing', 'precommit-runs', `${new Date().toISOString().slice(0, 10)}.jsonl`);
  const record = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').pop());
  assert.equal(record.exit, fast.ADMISSION_EXIT_CODE, 'the record\'s exit is the process code, not a false 1');
  assert.deepEqual(record.failed, [], 'a phase that never ran is not recorded as failed');
});
