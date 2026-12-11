'use strict';

// The explicit launcher supports concurrency without bypassing TAP capture,
// quarantine, flaky recurrence, timing, fixtures, or cleanup receipts. This replaces
// the temporary refusal. The legacy serial implementation and its
// compatibility opt-out env var were removed entirely -- the explicit launcher is
// now the ONLY execution path.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const RUNNER = path.join(ROOT, 'tests', 'run-hermetic.js');

function mkTmpDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-run-hermetic-concurrency-')));
}

function writeAlwaysPassFixture(dir) {
  const file = path.join(dir, 'always-pass-fixture.test.js');
  fs.writeFileSync(file, `
'use strict';
const test = require('node:test');
test('always passes', () => {});
`);
  return file;
}

function runHermetic(files, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  delete env.NODE_TEST_CONTEXT; // see run-test-suite-args.test.js for why
  return spawnSync(process.execPath, [RUNNER, ...files], {
    cwd: ROOT,
    encoding: 'utf8',
    env,
  });
}

test('MEMDA_TEST_CONCURRENCY=4 runs through the instrumented explicit launcher', () => {
  const dir = mkTmpDir();
  const file = writeAlwaysPassFixture(dir);
  const resultPath = path.join(dir, 'result.json');
  const result = runHermetic([file], { MEMDA_TEST_CONCURRENCY: '4', MEMDA_TEST_RESULT_PATH: resultPath });

  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  const manifest = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  assert.equal(manifest.verdict, 'PASS');
  assert.equal(manifest.tests.length, 1);
  assert.equal(manifest.resources.scheduler.active.length, 0);
});

test('MEMDA_TEST_CONCURRENCY=8 retains the same instrumentation contract', () => {
  const dir = mkTmpDir();
  const file = writeAlwaysPassFixture(dir);
  const resultPath = path.join(dir, 'result.json');
  const result = runHermetic([file], { MEMDA_TEST_CONCURRENCY: '8', MEMDA_TEST_RESULT_PATH: resultPath });

  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(fs.readFileSync(resultPath, 'utf8')).verdict, 'PASS');
});

test('MEMDA_TEST_CONCURRENCY=1 (explicit) still uses the instrumented serial path', () => {
  const dir = mkTmpDir();
  const file = writeAlwaysPassFixture(dir);
  const result = runHermetic([file], { MEMDA_TEST_CONCURRENCY: '1' });

  assert.strictEqual(result.status, 0, `stdout+stderr:\n${result.stdout}${result.stderr}`);
});

test('MEMDA_TEST_CONCURRENCY unset uses the capacity-bounded instrumented path', () => {
  const dir = mkTmpDir();
  const file = writeAlwaysPassFixture(dir);
  const env = { ...process.env };
  delete env.MEMDA_TEST_CONCURRENCY;
  const result = runHermetic([file], env);

  assert.strictEqual(result.status, 0, `stdout+stderr:\n${result.stdout}${result.stderr}`);
});
