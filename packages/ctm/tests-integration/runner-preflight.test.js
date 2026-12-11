'use strict';

// A missing native/heavy dep must fail
// the runner with ONE clear error, zero tests run, exit 1, fast -- not a wall of
// per-file MODULE_NOT_FOUND crashes.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  PREFLIGHT_DEPENDENCIES,
  checkPreflightDependencies,
  preflightRootDir,
  runPreflightCheck,
} = require('../bin/run-test-suite');

const {
  checkEnginesPreflight,
  resolvePinnedAbi,
  runEnginesPreflight,
} = require('../../../tools/lib-engines-preflight');

const ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(ROOT, '../..');

test('preflight dependency list names the CTM native/heavy deps', () => {
  assert.deepStrictEqual(
    [...PREFLIGHT_DEPENDENCIES].sort(),
    ['@xterm/headless', 'better-sqlite3', 'node-pty'].sort()
  );
});

test('checkPreflightDependencies: the real project root resolves every dependency', () => {
  assert.deepStrictEqual(checkPreflightDependencies(ROOT), []);
});

test('checkPreflightDependencies: a directory with no node_modules reports everything missing', () => {
  const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-preflight-fixture-'));
  try {
    const missing = checkPreflightDependencies(fakeRoot, ['better-sqlite3', '@xterm/headless', 'node-pty']);
    assert.deepStrictEqual([...missing].sort(), ['@xterm/headless', 'better-sqlite3', 'node-pty'].sort());
  } finally {
    fs.rmSync(fakeRoot, { recursive: true, force: true });
  }
});

test('checkPreflightDependencies: a dep that IS resolvable is not reported missing', () => {
  // node:test's own require path always resolves 'node:assert' -- use a real,
  // always-present module to prove a present dep is excluded from the missing list.
  const missing = checkPreflightDependencies(ROOT, ['better-sqlite3', 'does-not-exist-xyz']);
  assert.deepStrictEqual(missing, ['does-not-exist-xyz']);
});

test('runPreflightCheck: prints one clear error and returns false when deps are missing', () => {
  const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-preflight-fixture-'));
  const originalError = console.error;
  const lines = [];
  console.error = (msg) => lines.push(msg);
  try {
    const ok = runPreflightCheck(fakeRoot, ['better-sqlite3']);
    assert.strictEqual(ok, false);
    assert.strictEqual(lines.length, 2);
    assert.match(lines[0], /missing dependencies: better-sqlite3/);
    assert.match(lines[1], /npm install/);
    assert.match(lines[1], new RegExp(fakeRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  } finally {
    console.error = originalError;
    fs.rmSync(fakeRoot, { recursive: true, force: true });
  }
});

test('runPreflightCheck: returns true when every dep resolves', () => {
  assert.strictEqual(runPreflightCheck(ROOT, ['better-sqlite3']), true);
});

test('preflightRootDir: honors CTM_TEST_PREFLIGHT_ROOT override, defaults to the real root otherwise', () => {
  assert.strictEqual(preflightRootDir({}), ROOT);
  assert.strictEqual(preflightRootDir({ CTM_TEST_PREFLIGHT_ROOT: '/tmp/fake' }), '/tmp/fake');
});

// Spawn-level: point the real runner CLI at a directory with no node_modules via the
// override env var and confirm it fails fast, prints ONE error, and (critically) never
// gets far enough to spawn a `node --test` child -- i.e. 0 tests run.
//
// The 15 s budget is a hang guard: runner startup no longer depends on how much /tmp
// history the host has accumulated (tools/lib-test-env.js swept the whole host /tmp and
// spawned one `ps` per leftover root -- enough to blow this budget under parity load).
test('spawn: runner with CTM_TEST_PREFLIGHT_ROOT pointed at a dep-less dir fails fast, 0 tests, exit 1', () => {
  const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-preflight-spawn-'));
  try {
    const result = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'run-test-suite.js')], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, CTM_TEST_PREFLIGHT_ROOT: fakeRoot },
      timeout: 15_000,
    });
    assert.ok(
      !(result.error && result.error.code === 'ETIMEDOUT'),
      'runner still running after 15000ms -- a hang, or a startup cost the budget no longer covers'
    );
    assert.strictEqual(result.status, 1);
    assert.match(result.stderr, /missing dependencies: better-sqlite3/);
    assert.match(result.stderr, /npm install/);
    // No "[test-suite]" phase log line (parallel core / isolated) means no
    // `node --test` child was ever spawned.
    assert.doesNotMatch(result.stdout || '', /\[test-suite\] owner=/);
    // "Fails fast" is proven structurally above (no node --test child was spawned); a wall-clock
    // bound on this spawn measured host load instead.
  } finally {
    fs.rmSync(fakeRoot, { recursive: true, force: true });
  }
});

// Follow-up: running sqlite-touching tests
// under the WRONG node ABI triggers better-sqlite3's auto-rebuild, which DELETES
// build/Release/ and then fails against the network guard -- leaving node_modules
// binary-less for every session sharing the checkout. checkEnginesPreflight is the
// pure comparison; runEnginesPreflight/resolvePinnedAbi do real-machine resolution
// against the installed better-sqlite3 binary (bin/lib-engines-preflight.js).

test('checkEnginesPreflight: matching ABI is ok', () => {
  const result = checkEnginesPreflight({ abi: '141', expectedAbi: '141' });
  assert.strictEqual(result.ok, true);
  assert.match(result.message, /matches installed native modules ABI 141/);
});

test('checkEnginesPreflight: mismatched ABI fails with the rebuild/PATH fix in the message', () => {
  const result = checkEnginesPreflight({ abi: '147', expectedAbi: '141' });
  assert.strictEqual(result.ok, false);
  assert.match(result.message, /node ABI 147/);
  assert.match(result.message, /installed native modules were built for node ABI 141/);
  assert.match(result.message, /npm rebuild/);
});

test('resolvePinnedAbi: resolves the installed native modules numeric ABI for the real repo root', () => {
  const abi = resolvePinnedAbi(REPO_ROOT);
  assert.match(abi, /^\d+$/);
});

test('runEnginesPreflight: real repo root + the installed native ABI is ok', () => {
  const expectedAbi = resolvePinnedAbi(REPO_ROOT);
  const result = runEnginesPreflight({ repoRoot: REPO_ROOT, abi: expectedAbi });
  assert.strictEqual(result.ok, true);
});

test('runEnginesPreflight: real repo root + a wrong ABI fails', () => {
  const expectedAbi = resolvePinnedAbi(REPO_ROOT);
  const wrongAbi = `${expectedAbi}9`; // guaranteed different
  const result = runEnginesPreflight({ repoRoot: REPO_ROOT, abi: wrongAbi });
  assert.strictEqual(result.ok, false);
});

test('runEnginesPreflight: a root with no built native module degrades gracefully (ok, not a hard failure)', () => {
  const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-engines-preflight-fixture-'));
  try {
    const result = runEnginesPreflight({ repoRoot: fakeRoot, abi: '141' });
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /no resolvable native ABI/);
  } finally {
    fs.rmSync(fakeRoot, { recursive: true, force: true });
  }
});

// Source-pin: the runner must call the engines preflight before it spawns any
// `node --test` child. Grepping the source (rather than only unit-testing the pure
// function) guards against someone later removing the wiring while the module
// itself is left intact and green.
test('source-pin: run-test-suite.js requires lib-engines-preflight and calls it before spawnSync', () => {
  const source = fs.readFileSync(path.join(ROOT, 'bin', 'run-test-suite.js'), 'utf8');
  const requireIdx = source.search(/require\(.*lib-engines-preflight/);
  const callIdx = source.indexOf('runEnginesPreflight(');
  const firstSpawnIdx = source.indexOf('spawnSync(');
  assert.ok(requireIdx >= 0, 'expected run-test-suite.js to require tools/lib-engines-preflight');
  assert.ok(callIdx > requireIdx, 'runEnginesPreflight must be called after being required');
  assert.ok(firstSpawnIdx >= 0, 'expected at least one spawnSync( call site in run-test-suite.js');
  assert.ok(callIdx < firstSpawnIdx, 'runEnginesPreflight must be called before the first spawnSync(');
});
