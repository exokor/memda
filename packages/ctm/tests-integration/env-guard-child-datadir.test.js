'use strict';
// tests/env-guard.js strips CTM_DATA_DIR and MEMDA_DATA_DIR
// from EVERY node child, because it rides NODE_OPTIONS --require into
// every process a hermetic test spawns (tools/lib-test-env.js's CTM_ENV_GUARD_PATH). A
// boot test that hands its spawned server child an explicit CTM_DATA_DIR (the pattern
// tests-integration/server-boot-smoke.test.js used before this fix) had that value
// stripped right back out inside the child by this same guard re-running, so the
// child fell back to lib/data-dir.js's os.homedir()-relative default — which, under
// the fake-HOME env every hermetic run sets, is the SAME path for every concurrent
// child of that run: a shared DB file two test processes could collide on.
//
// This test spawns two concurrent children the same way the real runner does (guard
// preloaded via NODE_OPTIONS --require, HOME pointed at a fake shared home, and an
// explicit CTM_DATA_DIR/MEMDA_DATA_DIR handed to each child that the guard is
// expected to strip) and asserts each child resolves its OWN private data dir,
// distinct from the other child's and never under the shared fake-HOME path.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const ENV_GUARD_PATH = path.join(ROOT, 'tests', 'env-guard.js');

function spawnChild(fakeHome, primaryLikeDataDir) {
  const result = spawnSync(
    process.execPath,
    ['-e', "process.stdout.write(require('./lib/data-dir').getDataDir())"],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        // The same shape the real runner's NODE_OPTIONS carries the guard with.
        NODE_OPTIONS: `--require=${ENV_GUARD_PATH}`,
        // Every hermetic run points HOME at ONE fake home for the whole run
        // (tools/lib-test-env.js) — this is what made the pre-fix fallback collide.
        HOME: fakeHome,
        CTM_TEST_ENV_GUARD_QUIET: '1',
        CTM_TEST_CHILD_DATA_DIR: '',
        // Simulate a boot-style test handing its child an explicit override —
        // the guard must strip this (never let a real-primary-shaped value ride
        // through) but must NOT then fall back to the shared fake-HOME default.
        CTM_DATA_DIR: primaryLikeDataDir,
        MEMDA_DATA_DIR: primaryLikeDataDir,
      },
      encoding: 'utf8',
    },
  );
  if (result.status !== 0) {
    throw new Error(`child exited ${result.status}: ${result.stderr}`);
  }
  return result.stdout.trim();
}

test('env-guard child data-dir: concurrent children never share the fallback data dir', (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-env-guard-fakehome-'));
  // The host TMPDIR has no sweep, so every temp dir this file
  // allocates is removed by the test that made it. Assertions are unchanged.
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));
  const primaryLikeDataDir = path.join(os.tmpdir(), 'ctm-primary-like-should-be-stripped');
  const sharedFallback = path.join(fakeHome, '.memda', 'data');

  const dirA = spawnChild(fakeHome, primaryLikeDataDir);
  const dirB = spawnChild(fakeHome, primaryLikeDataDir);

  assert.notStrictEqual(dirA, sharedFallback, `child A fell back to the shared fake-HOME path: ${dirA}`);
  assert.notStrictEqual(dirB, sharedFallback, `child B fell back to the shared fake-HOME path: ${dirB}`);
  assert.notStrictEqual(dirA, primaryLikeDataDir, 'child A must not keep the stripped primary-like value');
  assert.notStrictEqual(dirB, primaryLikeDataDir, 'child B must not keep the stripped primary-like value');
  assert.notStrictEqual(dirA, dirB, `two concurrent children resolved the SAME data dir: ${dirA}`);
});

test('env-guard child data-dir: CTM_TEST_CHILD_DATA_DIR passthrough is honored verbatim', (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-env-guard-fakehome-'));
  const explicitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-env-guard-explicit-'));
  // Both dirs this case allocates are removed with it.
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));
  t.after(() => fs.rmSync(explicitDir, { recursive: true, force: true }));

  const result = spawnSync(
    process.execPath,
    ['-e', "process.stdout.write(require('./lib/data-dir').getDataDir())"],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        NODE_OPTIONS: `--require=${ENV_GUARD_PATH}`,
        HOME: fakeHome,
        CTM_TEST_ENV_GUARD_QUIET: '1',
        CTM_TEST_CHILD_DATA_DIR: explicitDir,
      },
      encoding: 'utf8',
    },
  );
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout.trim(), explicitDir);
});
