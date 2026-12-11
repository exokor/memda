'use strict';

// Quarantine ledger integration for
// packages/agent/tests/run-hermetic.js. Mirrors CTM's
// tests-integration/run-test-suite-args.test.js coverage of the same shared
// tools/quarantine-lib.js contract, spawned against memda's actual runner entry point.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const RUNNER = path.join(ROOT, 'tests', 'run-hermetic.js');

function mkFixtureDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-run-hermetic-quarantine-')));
}

function writeFixture(dir, { shouldFail = true } = {}) {
  const file = path.join(dir, 'fixture.test.js');
  fs.writeFileSync(file, `
'use strict';
const test = require('node:test');
const assert = require('node:assert');
test('fixture body', () => {
  ${shouldFail ? "assert.fail('deliberate fixture failure');" : 'assert.ok(true);'}
});
`);
  return file;
}

function runRunner(args, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [RUNNER, ...args], { cwd: ROOT, encoding: 'utf8', env });
}

test('quarantine: a quarantined failure is reported QUARANTINED and the run exits 0', () => {
  const dir = mkFixtureDir();
  try {
    const failing = writeFixture(dir, { shouldFail: true });
    const relFile = path.relative(ROOT, failing).split(path.sep).join('/');
    const quarantinePath = path.join(dir, 'quarantine.json');
    fs.writeFileSync(quarantinePath, JSON.stringify({
      entries: [{
        file: relFile,
        test: 'fixture body',
        evidence: 'tests/.deflake/fixture-20260101.log 10/10 fail',
        owner: 'test-fixture',
        created: '2026-01-01',
        expires: '2099-01-01',
      }],
    }));
    const r = runRunner([failing], { MEMDA_TEST_QUARANTINE_PATH: quarantinePath });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stderr, /QUARANTINED/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Release mode turns a
// quarantined failure into a FAIL, and the run must reach that verdict and PRINT
// it -- before the fix the legacy shadow verdict still said QUARANTINED, so
// tools/test-runner-adapter.js threw `explicit/legacy verdict shadow mismatch`
// before any summary line and the whole run reported nothing but a stack trace.
// The nested mode is set EXPLICITLY here (the runner scrubs its own policy
// keys out of a test child's env, so inheriting it is not an option).
test('quarantine: MEMDA_TEST_RELEASE_MODE=1 fails a quarantined test with a readable reason, not a shadow mismatch', () => {
  const dir = mkFixtureDir();
  try {
    const failing = writeFixture(dir, { shouldFail: true });
    const relFile = path.relative(ROOT, failing).split(path.sep).join('/');
    const quarantinePath = path.join(dir, 'quarantine.json');
    fs.writeFileSync(quarantinePath, JSON.stringify({
      entries: [{
        file: relFile,
        test: 'fixture body',
        evidence: 'tests/.deflake/fixture-20260101.log 10/10 fail',
        owner: 'test-fixture',
        created: '2026-01-01',
        expires: '2099-01-01',
      }],
    }));
    const r = runRunner([failing], {
      MEMDA_TEST_QUARANTINE_PATH: quarantinePath,
      MEMDA_TEST_RELEASE_MODE: '1',
    });
    const output = `${r.stdout}${r.stderr}`;
    assert.equal(r.status, 1, output);
    assert.match(output, /release mode forbids quarantine acceptance/);
    assert.doesNotMatch(output, /shadow mismatch/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quarantine: an UNquarantined failure still fails the run', () => {
  const dir = mkFixtureDir();
  try {
    const failing = writeFixture(dir, { shouldFail: true });
    const quarantinePath = path.join(dir, 'quarantine.json');
    fs.writeFileSync(quarantinePath, JSON.stringify({ entries: [] }));
    const r = runRunner([failing], { MEMDA_TEST_QUARANTINE_PATH: quarantinePath });
    assert.equal(r.status, 1, r.stdout + r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quarantine: an entry missing a required field fails the run before any test executes', () => {
  const dir = mkFixtureDir();
  try {
    const passing = writeFixture(dir, { shouldFail: false });
    const quarantinePath = path.join(dir, 'quarantine.json');
    fs.writeFileSync(quarantinePath, JSON.stringify({
      entries: [{ file: 'x', test: 'y', owner: 'nobody', created: '2026-01-01', expires: '2099-01-01' }],
    }));
    const r = runRunner([passing], { MEMDA_TEST_QUARANTINE_PATH: quarantinePath });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /missing required field "evidence"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quarantine: an expired entry no longer quarantines: reported, passing run exits 0', () => {
  const dir = mkFixtureDir();
  try {
    const passing = writeFixture(dir, { shouldFail: false });
    const quarantinePath = path.join(dir, 'quarantine.json');
    fs.writeFileSync(quarantinePath, JSON.stringify({
      entries: [{ file: 'x', test: 'y', evidence: 'e', owner: 'nobody', created: '2020-01-01', expires: '2020-06-01' }],
    }));
    const r = runRunner([passing], { MEMDA_TEST_QUARANTINE_PATH: quarantinePath });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stderr + r.stdout, /\[quarantine\] EXPIRED x :: y \(expired 2020-06-01\) \u2014 no longer quarantined/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quarantine: a plain passing fixture with an empty ledger still exits 0 (no false positives)', () => {
  const dir = mkFixtureDir();
  try {
    const passing = writeFixture(dir, { shouldFail: false });
    const quarantinePath = path.join(dir, 'quarantine.json');
    fs.writeFileSync(quarantinePath, JSON.stringify({ entries: [] }));
    const r = runRunner([passing], { MEMDA_TEST_QUARANTINE_PATH: quarantinePath });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --plan threads end to end through run-hermetic.js's own
// argv extraction -> buildExplicitRunnerConfig -> the adapter's --config JSON
// -> the receipt's planPath field, the same contract CTM's
// tests-integration/run-test-suite-args.test.js proves for the CTM runner.
test('--plan <path> threads through to the receipt planPath', () => {
  const dir = mkFixtureDir();
  try {
    const passing = writeFixture(dir, { shouldFail: false });
    const resultPath = path.join(dir, 'receipt.json');
    const planPath = path.join(dir, 'plan-123-456.json');
    fs.writeFileSync(planPath, '{}\n');
    const r = runRunner([passing, '--plan', planPath], { MEMDA_TEST_RESULT_PATH: resultPath });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const receipt = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    assert.equal(receipt.planPath, planPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no --plan given: the receipt planPath is null, not missing', () => {
  const dir = mkFixtureDir();
  try {
    const passing = writeFixture(dir, { shouldFail: false });
    const resultPath = path.join(dir, 'receipt.json');
    const r = runRunner([passing], { MEMDA_TEST_RESULT_PATH: resultPath });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const receipt = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    assert.equal(receipt.planPath, null);
    assert.ok(Object.hasOwn(receipt, 'planPath'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --no-cache is stripped from run-hermetic.js's
// own argv (same pattern as --no-broker/--plan) and threads through
// buildExplicitRunnerConfig -> the adapter's --config JSON -> the launcher, without
// being mistaken for a positional test file and without crashing the run. The
// actual cache mechanics (a real PASS hit, FAIL/FLAKY-never-cached, eligibility)
// are covered against isolated fixtures in bin/test-result-cache.test.js and
// tests-integration/test-process-launcher.test.js, not spawned end-to-end here.
test('--no-cache is accepted, is not treated as a file argument, and the run still completes normally', () => {
  const dir = mkFixtureDir();
  const cacheHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-run-hermetic-cache-home-'));
  try {
    const passing = writeFixture(dir, { shouldFail: false });
    const resultPath = path.join(dir, 'receipt.json');
    const r = runRunner([passing, '--no-cache'], { MEMDA_TEST_RESULT_PATH: resultPath, XDG_CACHE_HOME: cacheHome });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const receipt = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    assert.equal(receipt.tests.length, 1);
    assert.equal(receipt.cachedCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(cacheHome, { recursive: true, force: true });
  }
});

// The changed-file wrapper owns base/full/commit selection; this controlled
// child-process fixture captures its final hand-off to the hermetic runner.
const RUN_CHANGED_WRAPPER = path.join(ROOT, 'tests', 'run-changed.js');

function invokeRunChangedForwarding(args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-run-changed-argv-'));
  try {
    const capture = path.join(dir, 'capture.json');
    const hook = path.join(dir, 'hook.js');
    fs.writeFileSync(hook, `'use strict';
const fs = require('node:fs');
const cp = require('node:child_process');
const original = cp.spawnSync;
cp.spawnSync = (command, argv, options) => {
  if (command === 'git') {
    const key = argv.join(' ');
    if (key === 'rev-parse --verify fixture-base') return { status: 0, stdout: 'fixture-base\\n', stderr: '' };
    if (key === 'diff --name-only fixture-base...HEAD') return { status: 0, stdout: 'packages/agent/tests/json-stdout-boundary.test.js\\npackages/agent/tests-integration/agent-runtime.test.js\\n', stderr: '' };
    if (key === 'ls-files --others --exclude-standard' || key === 'diff --name-only HEAD') return { status: 0, stdout: '', stderr: '' };
  }
  if (command === 'node' && String(argv[0]).endsWith('/tests/run-hermetic.js')) {
    fs.writeFileSync(process.env.RUN_CHANGED_CAPTURE, JSON.stringify(argv));
    return { status: 0, stdout: '', stderr: '' };
  }
  return original(command, argv, options);
};
`);
    const env = { ...process.env, RUN_CHANGED_CAPTURE: capture };
    for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
    const result = spawnSync(process.execPath, ['--require', hook, RUN_CHANGED_WRAPPER, ...args], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
    });
    assert.equal(result.error, undefined, result.error?.stack);
    assert.equal(result.signal, null, `wrapper signal: ${result.signal}`);
    assert.equal(result.status, 0, `${result.stdout || ''}${result.stderr || ''}`);
    return {
      argv: fs.existsSync(capture) ? JSON.parse(fs.readFileSync(capture, 'utf8')) : [],
      output: `${result.stdout || ''}${result.stderr || ''}`,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('run-changed forwards --no-cache while preserving base/full/commit selection controls', () => {
  const cases = [
    { name: 'full', controls: ['fixture-base', '--full'], unit: true },
    { name: 'default', controls: ['fixture-base'], unit: true },
    { name: 'commit', controls: ['fixture-base', '--commit-mode'], unit: false },
  ];
  for (const scenario of cases) {
    const normal = invokeRunChangedForwarding(scenario.controls);
    const uncached = invokeRunChangedForwarding([...scenario.controls, '--no-cache']);
    assert.doesNotMatch(normal.output, /declared sites invalid|falling back/i, scenario.name);
    assert.doesNotMatch(uncached.output, /declared sites invalid|falling back/i, scenario.name);
    assert.ok(uncached.argv[0].endsWith('/tests/run-hermetic.js'), uncached.argv.join(' '));
    assert.equal(uncached.argv.filter((arg) => arg === '--no-cache').length, 1, uncached.argv.join(' '));
    assert.equal(normal.argv.includes('--no-cache'), false, normal.argv.join(' '));
    assert.deepEqual(uncached.argv.filter((arg) => arg !== '--no-cache'), normal.argv, scenario.name);
    assert.equal(normal.argv.includes('tests/json-stdout-boundary.test.js'), scenario.unit, `${scenario.name}: ${normal.argv}`);
    assert.ok(normal.argv.includes('tests-integration/agent-runtime.test.js'), `${scenario.name}: ${normal.argv}`);
  }
});
