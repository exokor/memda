'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  buildExplicitRunnerConfig,
  parseGateRunnerArgs,
  resolveMemdaTestConcurrency,
} = require('./run-hermetic-lib');
const {
  RUNNER_POLICY_ENV_KEYS,
  PROVIDER_HOME_ENV_KEYS,
  DATA_HOME_ENV_KEYS,
  MEMDA_CTM_ADDRESS_ENV_KEYS,
  buildHermeticTestEnv,
} = require('../../../tools/lib-test-env.js');
// The two project ids a hermetic runner builds for, never a literal directory name
// (tools/layout-literal-lint.js: the export spells this project's directory
// packages/agent). The agent id is this file's OWN project, resolved by the layout table;
// the CTM id is not a directory name in either tree, so it is spelled here exactly as
// tools/lib-repo-layout.js's own PROJECT_IDS list spells it.
const { projectOf } = require('../../../tools/lib-repo-layout');
const DATA_HOME_PROJECTS = Object.freeze(['ctm', projectOf(__filename)]);

test('hermetic runner disables production telemetry', () => {
  assert.equal(process.env.MEMDA_TELEMETRY, '0');
});

// Runner POLICY (release mode,
// rerun/attempt defaults) is the runner's own decision for its children. Inherited
// into a test child it leaks the runner's mode into any nested runner that child
// starts -- the exact mechanism that made the nightly report the wrong verdict.
test('hermetic runner env drops runner policy keys so a nested runner chooses its own mode', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-hermetic-policy-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  assert.deepEqual(RUNNER_POLICY_ENV_KEYS, [
    'CTM_TEST_RELEASE_MODE', 'MEMDA_TEST_RELEASE_MODE',
    'CTM_TEST_RERUN_FAILED_ONCE', 'MEMDA_TEST_FILE_ATTEMPTS',
  ]);

  const env = buildHermeticTestEnv({
    project: 'memda',
    tmpRoot,
    baseEnv: {
      ...process.env,
      CTM_TEST_RELEASE_MODE: '1',
      MEMDA_TEST_RELEASE_MODE: '1',
      CTM_TEST_RERUN_FAILED_ONCE: '0',
      MEMDA_TEST_FILE_ATTEMPTS: '1',
    },
  });
  for (const key of RUNNER_POLICY_ENV_KEYS) {
    assert.equal(Object.hasOwn(env, key), false, `${key} must never reach a test child`);
  }
});

// A provider-home override (CODEX_HOME / CLAUDE_CONFIG_DIR /
// CTM_CODEX_SESSIONS_DIR) re-points a provider's state dir away from HOME, so next to
// the fake HOME it is the one path back to the user's REAL ~/.codex / ~/.claude. Every
// CTM-launched shell exports CODEX_HOME=$HOME/.codex, which is how
// coding-agent-models.test.js read the live ~/.codex/state_5.sqlite's model. Deleted in
// BOTH modes -- the fake HOME holds in both.
test('hermetic runner env drops provider-home overrides so they resolve under the fake HOME', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-hermetic-provider-home-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  assert.deepEqual(PROVIDER_HOME_ENV_KEYS, [
    'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'CTM_CODEX_SESSIONS_DIR',
  ]);

  const baseEnv = { ...process.env };
  for (const key of PROVIDER_HOME_ENV_KEYS) baseEnv[key] = path.join(os.homedir(), '.real-state', key);

  const plain = buildHermeticTestEnv({ project: 'ctm', tmpRoot, runLiveE2e: false, baseEnv });
  const live = buildHermeticTestEnv({ project: 'ctm', tmpRoot, runLiveE2e: true, baseEnv });
  for (const env of [plain, live]) {
    assert.equal(env.HOME, path.join(tmpRoot, 'home'));
    for (const key of PROVIDER_HOME_ENV_KEYS) {
      assert.equal(Object.hasOwn(env, key), false, `${key} must never reach a test child`);
    }
  }
});

// Data-home overrides (CTM_DATA_DIR / CTM_BACKUP_DIR / MEMDA_BACKUP_DIR): every shell CTM
// spawns exports CTM_DATA_DIR=<a real data home>, and CTM's pre-v18 ladder backs a
// brand-new DB up into CTM_BACKUP_DIR (else <CTM_DATA_DIR>/backups) while pruning that series
// to the newest 2 -- so a test child that inherits either backs its temp DB up into a
// real data home's backups and can prune a real pre-upgrade backup out of them. Deleted in every
// project and both modes. MEMDA_DATA_DIR is NOT in the list: the builder pins it under the
// run's tmp root, which is why the pinned value is asserted here.
test('hermetic runner env drops data-home overrides so no test DB backs up into the live data home', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-hermetic-data-home-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  assert.deepEqual(DATA_HOME_ENV_KEYS, [
    'CTM_DATA_DIR', 'CTM_BACKUP_DIR', 'MEMDA_BACKUP_DIR',
  ]);

  const baseEnv = { ...process.env };
  for (const key of DATA_HOME_ENV_KEYS) baseEnv[key] = path.join(os.homedir(), '.real-state', key);

  for (const project of DATA_HOME_PROJECTS) {
    for (const runLiveE2e of [false, true]) {
      const env = buildHermeticTestEnv({ project, tmpRoot, runLiveE2e, baseEnv });
      for (const key of DATA_HOME_ENV_KEYS) {
        assert.equal(Object.hasOwn(env, key), false, `${key} must never reach a ${project} test child (runLiveE2e=${runLiveE2e})`);
      }
      assert.equal(env.MEMDA_DATA_DIR, path.join(tmpRoot, 'memda-data'));
    }
  }
});

// Release mode forbids skips, so the env builder
// supplies the REAL browser a hermetic test may gate on; every other run keeps the
// browser cap off. CTM_TEST_REAL_BROWSER is one of the 24 hermeticity keys, so it is
// always SET -- the release mode only decides which value.
test('release mode turns the real browser on, every other mode keeps it off', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-hermetic-browser-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const release = buildHermeticTestEnv({
    project: 'ctm',
    tmpRoot,
    baseEnv: { ...process.env, CTM_TEST_RELEASE_MODE: '1' },
  });
  assert.equal(release.CTM_TEST_REAL_BROWSER, '1');

  const memdaRelease = buildHermeticTestEnv({
    project: 'ctm',
    tmpRoot,
    baseEnv: { ...process.env, MEMDA_TEST_RELEASE_MODE: '1' },
  });
  assert.equal(memdaRelease.CTM_TEST_REAL_BROWSER, '1');

  const plain = buildHermeticTestEnv({
    project: 'ctm',
    tmpRoot,
    baseEnv: { ...process.env, CTM_TEST_RELEASE_MODE: '0', MEMDA_TEST_RELEASE_MODE: '0' },
  });
  assert.equal(plain.CTM_TEST_REAL_BROWSER, '0');

  const noReleaseKey = { ...process.env };
  delete noReleaseKey.CTM_TEST_RELEASE_MODE;
  delete noReleaseKey.MEMDA_TEST_RELEASE_MODE;
  const absent = buildHermeticTestEnv({ project: 'ctm', tmpRoot, baseEnv: noReleaseKey });
  assert.equal(absent.CTM_TEST_REAL_BROWSER, '0');
});

// Companion: the flag alone is not the capability. Puppeteer resolves its
// browser cache from $HOME when the module first loads, and a hermetic child's $HOME is the
// per-run fake, so a release child that actually launched Chromium died with
// "Could not find Chrome" pointing at <tmpRoot>/home/.cache/puppeteer. Release mode therefore
// also exports the real host cache; every other mode stays hermetic (no cache path at all).
test('release mode hands over the real host browser cache, every other mode stays hermetic', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-hermetic-browser-cache-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  // Pin the "real home" so the expectation does not depend on whether this file's own
  // runner exported MEMDA_REAL_HOME (the runner's real home) or a fake one.
  const baseEnv = { ...process.env, HOME: '/real/home' };
  delete baseEnv.CTM_TEST_REAL_HOME;
  delete baseEnv.MEMDA_REAL_HOME;
  delete baseEnv.PUPPETEER_CACHE_DIR;

  const release = buildHermeticTestEnv({ project: 'ctm', tmpRoot, baseEnv: { ...baseEnv, CTM_TEST_RELEASE_MODE: '1' } });
  assert.equal(release.HOME, path.join(tmpRoot, 'home'), 'release mode still fakes $HOME');
  assert.equal(release.CTM_TEST_REAL_HOME, '/real/home');
  assert.equal(release.PUPPETEER_CACHE_DIR, path.join('/real/home', '.cache', 'puppeteer'));

  const memdaRelease = buildHermeticTestEnv({ project: 'ctm', tmpRoot, baseEnv: { ...baseEnv, MEMDA_TEST_RELEASE_MODE: '1' } });
  assert.equal(memdaRelease.PUPPETEER_CACHE_DIR, path.join('/real/home', '.cache', 'puppeteer'));

  const plain = buildHermeticTestEnv({ project: 'ctm', tmpRoot, baseEnv: { ...baseEnv, CTM_TEST_RELEASE_MODE: '0' } });
  assert.equal(Object.hasOwn(plain, 'PUPPETEER_CACHE_DIR'), false, 'a non-release child gets no host cache path');

  // An explicit cache path from the caller is never overwritten.
  const explicit = buildHermeticTestEnv({
    project: 'ctm', tmpRoot, baseEnv: { ...baseEnv, CTM_TEST_RELEASE_MODE: '1', PUPPETEER_CACHE_DIR: '/pinned/cache' },
  });
  assert.equal(explicit.PUPPETEER_CACHE_DIR, '/pinned/cache');
});

test('hermetic runner enforces a local-only network policy', () => {
  assert.equal(process.env.CTM_NETWORK_MODE, 'local-only');
  assert.equal(process.env.CTM_NETWORK_GUARD_CONTEXT, 'memda-tests');
});

// A REAL Memda
// hermetic child carries no CTM address and the no-CTM switch, so production code
// under test resolves "no CTM" instead of reaching the live primary on 3456.
test('hermetic runner strips every CTM address and sets the no-CTM switch', () => {
  assert.equal(process.env.MEMDA_CTM_API, '0');
  for (const key of MEMDA_CTM_ADDRESS_ENV_KEYS) {
    assert.equal(process.env[key], undefined, `${key} must never leak into a hermetic Memda test child`);
  }
});

test('hermetic runner keeps fixture repos free of the HOST git policy (system hooksPath)', () => {
  // A test that `git commit`s in its own tmpdir must not run /etc/gitconfig's
  // core.hooksPath chain (a host git wrapper can be slow and intermittently
  // non-zero under load). GIT_CONFIG_NOSYSTEM skips ONLY the system-wide file,
  // so fixture-local hooks and per-fixture user.name/email keep working.
  assert.equal(process.env.GIT_CONFIG_NOSYSTEM, '1');
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) {
    assert.equal(process.env[key], undefined, `${key} must never leak into a hermetic test child`);
  }
});

// The legacy serial loop (its own per-file fileDataDir isolation,
// its own retry-and-FLAKY printing, its own flaky-ledger append) was removed --
// run-hermetic.js now unconditionally delegates to the ONE shared explicit
// launcher (tools/test-process-launcher.js via tools/test-runner-adapter.js), which
// owns per-file isolation (tools/test-fixture.js), the default attempts=2 rerun-
// once policy (tools/test-runner-adapter.js's attemptsFor), and the flaky ledger
// (tools/flaky-ledger-lib.js) for BOTH projects now. Assert the delegation, not
// fragile source substrings of code that no longer exists.
test('hermetic runner delegates to the shared explicit launcher, not a bespoke serial loop', () => {
  const runner = fs.readFileSync(path.join(__dirname, 'run-hermetic.js'), 'utf8');
  assert.match(runner, /hermeticLib\.resolveMemdaTestConcurrency/);
  assert.match(runner, /hermeticLib\.buildExplicitRunnerConfig/);
  // The adapter's directory is a layout fact (bin/ in tools, tools/ in the export): match the file only.
  assert.match(runner, /, 'test-runner-adapter\.js'\)/);
  // No bespoke per-file MEMDA_DATA_DIR override or in-file retry loop remains --
  // that responsibility now belongs entirely to the shared launcher/fixture.
  assert.doesNotMatch(runner, /MEMDA_DATA_DIR: fileDataDir/);
  assert.doesNotMatch(runner, /flaky-ledger\.jsonl/);
});

test('attemptsFor: memda default is attempts=2 (one retry), matching the ON-by-default rerun-once gate amendment', () => {
  const { attemptsFor } = require(path.join(__dirname, '..', '..', '..', 'tools', 'test-runner-adapter'));
  assert.equal(attemptsFor({ project: 'memda', mode: 'development', env: {} }), 2);
  assert.equal(attemptsFor({ project: 'memda', mode: 'development', env: { MEMDA_TEST_FILE_ATTEMPTS: '1' } }), 1);
});

test('explicit runner config carries paths and policy but never serializes ambient env', () => {
  const config = buildExplicitRunnerConfig({
    projectRoot: '/repo/memda',
    repoRoot: '/repo',
    files: ['/repo/memda/tests/example.test.js'],
    concurrency: 4,
    runRoot: '/tmp/run',
    resultPath: '/tmp/result.json',
    timingsPath: '/tmp/timings.json',
    quarantinePath: '/tmp/quarantine.json',
    streaksPath: '/tmp/streaks.json',
    flakyLedgerPath: '/tmp/flaky.jsonl',
    attempts: 2,
  });
  assert.equal(config.project, 'memda');
  assert.equal(config.concurrency, 4);
  assert.equal(config.mode, 'development');
  assert.equal(Object.hasOwn(config, 'baseEnv'), false);
  assert.equal(JSON.stringify(config).includes('process.env'), false);
});

test('gate project transport: hermetic parser resolves caller-relative identities before cwd changes', () => {
  const cwd = path.resolve('/fixture/memda/caller');
  const parsed = parseGateRunnerArgs([
    '--no-cache', '--plan', '../plan.json', '--tier', 'unit', 'tests/a.test.js',
    '--gate-invocation=../gate/memda-unit', '--slow',
  ], { cwd });
  assert.deepEqual(parsed, {
    args: ['--no-cache', '--tier', 'unit', 'tests/a.test.js', '--slow'],
    planPath: path.resolve(cwd, '../plan.json'),
    gateInvocation: path.resolve(cwd, '../gate/memda-unit'),
  });
  assert.deepEqual(parseGateRunnerArgs(['--tier', 'integration', 'tests-integration/a.test.js'], { cwd }), {
    args: ['--tier', 'integration', 'tests-integration/a.test.js'],
    planPath: undefined,
    gateInvocation: undefined,
  });
  assert.deepEqual(parseGateRunnerArgs(['--plan=./plan.json', '--gate-invocation', './gate'], { cwd }), {
    args: [], planPath: path.resolve(cwd, './plan.json'), gateInvocation: path.resolve(cwd, './gate'),
  });
  for (const argv of [
    ['--plan'], ['--plan', ''], ['--plan', '  '], ['--plan', '--tier'], ['--plan='],
    ['--gate-invocation'], ['--gate-invocation', ''], ['--gate-invocation', '--tier'], ['--gate-invocation='],
    ['--plan', 'one', '--plan', 'two'], ['--gate-invocation', 'one', '--gate-invocation', 'two'],
  ]) assert.throws(() => parseGateRunnerArgs(argv, { cwd }), /plan|gate|invocation|path|option/i, argv.join(' '));
});

test('gate project transport: explicit hermetic runner config carries the gate owner without ambient env', () => {
  const config = buildExplicitRunnerConfig({
    projectRoot: '/fixture/memda', repoRoot: '/fixture', files: ['tests/one.test.js'],
    concurrency: 1, runRoot: '/tmp/run', resultPath: '/tmp/result.json',
    timingsPath: '/tmp/timings.json', quarantinePath: '/tmp/quarantine.json',
    streaksPath: '/tmp/streaks.json', flakyLedgerPath: '/tmp/flaky.jsonl',
    planPath: '/tmp/plan.json', gateInvocation: '/tmp/gate/memda-explicit', noCache: true,
  });
  assert.equal(config.planPath, '/tmp/plan.json');
  assert.equal(config.gateInvocation, '/tmp/gate/memda-explicit');
  assert.equal(Object.hasOwn(config, 'baseEnv'), false);
  assert.equal(JSON.stringify(config).includes('process.env'), false);
});

test('Memda explicit concurrency is bounded by host capacity and validates overrides', () => {
  assert.equal(resolveMemdaTestConcurrency({}, () => 8), 6);
  assert.equal(resolveMemdaTestConcurrency({}, () => 2), 2);
  assert.equal(resolveMemdaTestConcurrency({ MEMDA_TEST_CONCURRENCY: '4' }), 4);
  assert.throws(
    () => resolveMemdaTestConcurrency({ MEMDA_TEST_CONCURRENCY: '0' }),
    /must be a positive integer/,
  );
});
