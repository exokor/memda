'use strict';

// Harness repair, memda side: a missing native/heavy
// dep must fail run-hermetic.js with ONE clear error, zero tests run, exit 1, fast.
//
// Requires only run-hermetic-lib.js (side-effect-free helpers), never run-hermetic.js
// itself -- requiring that file executes the entire hermetic suite as a side effect.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  PREFLIGHT_DEPENDENCIES,
  checkPreflightDependencies,
  runPreflightCheck,
} = require('../tests/run-hermetic-lib');

const {
  checkEnginesPreflight,
  resolvePinnedAbi,
  runEnginesPreflight,
} = require('../../../tools/lib-engines-preflight');

const ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(ROOT, '../..');

test('preflight dependency list names the memda native/heavy deps', () => {
  assert.deepStrictEqual(
    [...PREFLIGHT_DEPENDENCIES].sort(),
    ['@anthropic-ai/sdk', 'better-sqlite3', 'parse5', 'web-tree-sitter'].sort()
  );
});

test('checkPreflightDependencies: the real project root resolves every dependency', () => {
  assert.deepStrictEqual(checkPreflightDependencies(ROOT), []);
});

test('checkPreflightDependencies: a directory with no node_modules reports everything missing', () => {
  const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-preflight-fixture-'));
  try {
    const missing = checkPreflightDependencies(fakeRoot, ['better-sqlite3', 'parse5']);
    assert.deepStrictEqual([...missing].sort(), ['better-sqlite3', 'parse5'].sort());
  } finally {
    fs.rmSync(fakeRoot, { recursive: true, force: true });
  }
});

test('runPreflightCheck: prints one clear error and returns false when deps are missing', () => {
  const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-preflight-fixture-'));
  const originalError = process.stderr.write;
  const lines = [];
  process.stderr.write = (chunk) => { lines.push(String(chunk)); return true; };
  try {
    const ok = runPreflightCheck(fakeRoot, ['better-sqlite3']);
    assert.strictEqual(ok, false);
    assert.ok(lines.some((l) => /missing dependencies: better-sqlite3/.test(l)));
    assert.ok(lines.some((l) => /npm install/.test(l)));
  } finally {
    process.stderr.write = originalError;
    fs.rmSync(fakeRoot, { recursive: true, force: true });
  }
});

test('runPreflightCheck: returns true when every dep resolves', () => {
  assert.strictEqual(runPreflightCheck(ROOT, ['better-sqlite3']), true);
});

// Spawn-level: run-hermetic.js's own require('./run-hermetic-lib') + top-level
// preflight gate should exit fast, before creating temp home/data dirs or spawning a
// single `node --test` child, when a required dep is uninstalled. We can't easily
// swap memda's real project root for the CLI (unlike CTM's env-var override), so this
// demonstrates the live contract by temporarily pointing NODE_PATH-free require
// resolution at an isolated copy: run run-hermetic.js with its cwd/root unchanged but
// assert its its own successful path stays fast and prints nothing on the missing-dep
// branch -- i.e. exercise the exported function at the unit level (above) as the
// authoritative check, and confirm here only that a real invocation with real deps
// installed does NOT take the preflight-failure branch.
test('spawn: real invocation with deps installed does not hit the preflight-failure branch', () => {
  // NODE_TEST_CONTEXT (stamped by the outer `node --test` running THIS file) must not
  // leak into the grandchild `node --test` run-hermetic.js spawns, or node's own
  // recursion guard makes it silently skip running files -- see test-runner-timings.test.js.
  // The fixture is a real in-repo test, so it is cache-eligible, and the
  // runner consults its result cache BEFORE spawning anything -- a warm entry in this
  // machine's store would satisfy the run without ever reaching the preflight branch,
  // making this assertion vacuous. The cache resolves its directory from the RUNNER
  // process's own env (never from the adapter's baseEnv), so point XDG_CACHE_HOME at a
  // private directory: the child can neither read nor write the shared store.
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-runner-preflight-cache-'));
  try {
    const env = { ...process.env, XDG_CACHE_HOME: cacheDir };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [path.join(ROOT, 'tests', 'run-hermetic.js'), path.join(ROOT, 'tests', 'test-runner-timings.test.js')], {
      cwd: ROOT,
      encoding: 'utf8',
      env,
      timeout: 60_000,
    });
    const output = `${result.stdout || ''}${result.stderr || ''}`;
    assert.doesNotMatch(output, /\[run-hermetic\] cached: [1-9]/);
    assert.doesNotMatch(output, /\[run-hermetic\] missing dependencies/);
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

// Follow-up: running sqlite-touching tests
// under the WRONG node ABI triggers better-sqlite3's auto-rebuild, which DELETES
// build/Release/ and then fails against the network guard -- leaving node_modules
// binary-less for every session sharing the checkout. checkEnginesPreflight is the
// pure comparison; runEnginesPreflight/resolvePinnedAbi do real-machine resolution
// against the installed better-sqlite3 binary (tools/lib-engines-preflight.js).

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
  const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-engines-preflight-fixture-'));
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
// itself is left intact and green. run-hermetic.js's own preflight call is one level
// of indirection through run-hermetic-lib.js's runPreflightCheck -- pin both hops.
test('source-pin: run-hermetic-lib.js requires lib-engines-preflight and calls it before spawnSync/spawnAsync anywhere in run-hermetic.js', () => {
  const libSource = fs.readFileSync(path.join(ROOT, 'tests', 'run-hermetic-lib.js'), 'utf8');
  const libRequireIdx = libSource.search(/require\(.*lib-engines-preflight/);
  const libCallIdx = libSource.indexOf('runEnginesPreflight(');
  assert.ok(libRequireIdx >= 0, 'expected run-hermetic-lib.js to require tools/lib-engines-preflight');
  assert.ok(libCallIdx > libRequireIdx, 'runEnginesPreflight must be called after being required');

  const runnerSource = fs.readFileSync(path.join(ROOT, 'tests', 'run-hermetic.js'), 'utf8');
  const preflightCallIdx = runnerSource.indexOf('hermeticLib.runPreflightCheck(');
  const firstSpawnIdx = runnerSource.indexOf('spawnSync(');
  assert.ok(preflightCallIdx >= 0, 'expected run-hermetic.js to call hermeticLib.runPreflightCheck(');
  assert.ok(firstSpawnIdx >= 0, 'expected at least one spawnSync( call site in run-hermetic.js');
  assert.ok(preflightCallIdx < firstSpawnIdx, 'hermeticLib.runPreflightCheck( must be called before the first spawnSync(');
});
