'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const {
  buildChildEnvWithNetworkGuard,
  createSuiteRun,
  discoverTestFiles,
  formatSuiteLogLine,
  formatSuiteProcessTitle,
  resolveCoreTestConcurrency,
} = require('../bin/run-test-suite');

test('every Puppeteer test declares an explicit real-browser capability gate', () => {
  const acceptedGate = /process\.env\.(?:CTM_TEST_REAL_BROWSER|CTM_TEST_URL|CTM_TEST_BASE_URL|CTM_CLIENT_HEALTH_E2E_URL)/;
  // Built from parts (not a literal `require('puppeteer')` substring) so this
  // file's OWN source doesn't itself trip the tier classifier's
  // browser-automation signal (tools/classify-test-tier.js) -- it would read as
  // a real require of puppeteer even though it's only being searched for here.
  const puppeteerRequireNeedle = `require(${"'"}puppeteer${"'"})`;
  const offenders = discoverTestFiles().filter((file) => file !== 'tests/run-test-suite.test.js').filter((file) => {
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    return source.includes(puppeteerRequireNeedle) && !acceptedGate.test(source);
  });

  assert.deepStrictEqual(offenders, []);
});

test('hermetic suite clears ambient real-browser opt-in', () => {
  const env = buildChildEnvWithNetworkGuard({
    PATH: '/usr/bin',
    CTM_TEST_REAL_BROWSER: '1',
  });

  assert.strictEqual(env.CTM_TEST_REAL_BROWSER, '0');
});

test('hermetic suite disables host Git hooks and credential prompts', () => {
  const env = buildChildEnvWithNetworkGuard({
    PATH: '/usr/bin',
    GIT_CONFIG_GLOBAL: '/Users/example/.gitconfig',
    GIT_CONFIG_NOSYSTEM: '0',
    GIT_TERMINAL_PROMPT: '1',
  });

  assert.strictEqual(env.GIT_CONFIG_GLOBAL, '/dev/null');
  assert.strictEqual(env.GIT_CONFIG_NOSYSTEM, '1');
  assert.strictEqual(env.GIT_TERMINAL_PROMPT, '0');
});

test('local test suites default to max(2, availableParallelism - 2) (no cap)', () => {
  assert.strictEqual(resolveCoreTestConcurrency({}, () => 8), 6);
  assert.strictEqual(resolveCoreTestConcurrency({}, () => 4), 2);
  assert.strictEqual(resolveCoreTestConcurrency({}, () => 1), 2);
  // The old cap of 8 guarded wall-clock-budget tests that no longer exist
  assert.strictEqual(resolveCoreTestConcurrency({}, () => 16), 14);
  assert.strictEqual(resolveCoreTestConcurrency({}, () => 32), 30);
});

test('isolated workers can explicitly override test concurrency', () => {
  assert.strictEqual(resolveCoreTestConcurrency({ CTM_TEST_CONCURRENCY: '6' }), 6);
});

test('invalid explicit test concurrency is rejected', () => {
  for (const value of ['0', '-1', '2.5', 'many']) {
    assert.throws(
      () => resolveCoreTestConcurrency({ CTM_TEST_CONCURRENCY: value }),
      /CTM_TEST_CONCURRENCY must be a positive integer/
    );
  }
});

test('test concurrency preserves the Node maximum and rejects values above it', () => {
  assert.strictEqual(
    resolveCoreTestConcurrency({ CTM_TEST_CONCURRENCY: '4294967295' }),
    4294967295
  );
  assert.throws(
    () => resolveCoreTestConcurrency({ CTM_TEST_CONCURRENCY: '4294967296' }),
    /CTM_TEST_CONCURRENCY must be at most 4294967295/
  );
});

test('suite process titles and logs expose deterministic non-PII ownership metadata', () => {
  const suite = createSuiteRun({
    pid: 4242,
    now: () => new Date('2026-08-11T17:03:04.567Z'),
  });

  assert.deepStrictEqual(suite, {
    owner: 'pid-4242',
    startedAt: '2026-08-11T17:03:04.567Z',
  });
  assert.strictEqual(
    formatSuiteProcessTitle(suite, 2),
    'ctm-test owner=pid-4242 started=2026-08-11T17:03:04.567Z concurrency=2'
  );
  assert.strictEqual(
    formatSuiteLogLine(suite, 2, 'parallel core', 17),
    '[test-suite] owner=pid-4242 started=2026-08-11T17:03:04.567Z concurrency=2 phase="parallel core" files=17'
  );
});

// buildNodeTestArgs and partitionTestFiles were removed with the legacy
// serial/captured-spawn execution path -- tools/test-runner-adapter.js's deriveFileSpec
// is the one place a file's isolation/resource classification is decided now (see
// tests/test-runner-adapter.test.js). The RESOURCE_SENSITIVE_TESTS opt-in is gone
// along with its wall-clock tests, which were made load-independent.

// --slow CLI parsing + tests-slow/ opt-in for --tier all.
const { parseCliArgs } = require('../bin/test-cli-args');

test('parseCliArgs: --slow is recognized and defaults to false', () => {
  assert.strictEqual(parseCliArgs([]).slow, false);
  assert.strictEqual(parseCliArgs(['--slow']).slow, true);
  assert.strictEqual(parseCliArgs(['--tier', 'all', '--slow']).slow, true);
  // --slow must not be swallowed into the positional file list.
  assert.deepStrictEqual(parseCliArgs(['--slow', 'tests/foo.test.js']).files, ['tests/foo.test.js']);
});

test('discoverAllTierFiles / resolveTierFiles: tests-slow/ is excluded from "all" unless includeSlow', () => {
  const { discoverAllTierFiles, resolveTierFiles, TIER_ROOTS } = require('../bin/run-test-suite');
  assert.ok(fs.existsSync(TIER_ROOTS.slow), 'TIER_ROOTS.slow must point at an existing tests-slow/ directory');

  const withoutSlow = discoverAllTierFiles(false);
  const withSlow = discoverAllTierFiles(true);
  assert.ok(withSlow.length > withoutSlow.length, 'includeSlow=true must return strictly more files than the default');
  assert.ok(withoutSlow.every((f) => !f.startsWith('tests-slow/')), '"all" without includeSlow must not contain any tests-slow/ file');
  assert.ok(withSlow.some((f) => f.startsWith('tests-slow/')), '"all" with includeSlow must contain tests-slow/ files');

  assert.deepStrictEqual(resolveTierFiles('all', { includeSlow: false }), withoutSlow);
  assert.deepStrictEqual(resolveTierFiles('all', { includeSlow: true }), withSlow);
  // --tier slow itself is unaffected by includeSlow -- it always IS the tests-slow/ set.
  const slowTierFiles = resolveTierFiles('slow');
  assert.ok(slowTierFiles.length > 0);
  assert.ok(slowTierFiles.every((f) => f.startsWith('tests-slow/')));
});


test('parseCliArgs rejects a tier combined with file or changed selection before it can broaden the run', () => {
  assert.throws(() => parseCliArgs(['--tier', 'integration', 'tests-integration/one.test.js']), /Choose --tier OR/);
  assert.throws(() => parseCliArgs(['--tier=unit', '--changed']), /Choose --tier OR/);
  assert.deepStrictEqual(parseCliArgs(['tests-integration/one.test.js']).files, ['tests-integration/one.test.js']);
});

// The --changed discovery set the plan projection is built
// against includes the opt-in tests-slow tier, so a plan row the planner
// self-selected for a changed slow file is projected instead of rejected.
test('changedDiscoverableTests adds tests-slow to the --changed projection without changing the slow-free pool', () => {
  const { changedDiscoverableTests, discoverAllTierFiles, discoverTierFiles } = require('../bin/run-test-suite');
  const { plannedTestsForProject } = require('../../../tools/test-plan-consumer');

  const slowFree = discoverAllTierFiles();
  const slowFiles = discoverTierFiles('slow');
  const discoverable = changedDiscoverableTests();
  assert.ok(slowFiles.length > 0, 'the opt-in tier is nonempty in this checkout');
  assert.ok(slowFree.every((file) => !file.startsWith('tests-slow/')));
  assert.ok(slowFree.every((file) => discoverable.includes(file)), 'the union keeps every slow-free file');
  assert.ok(slowFiles.every((file) => discoverable.includes(file)), 'the union adds every tests-slow file');
  assert.deepStrictEqual(discoverable, [...new Set([...slowFree, ...slowFiles])].sort(), 'the union is de-duplicated and sorted');
  assert.deepStrictEqual(changedDiscoverableTests(['tests/b.test.js', 'tests/a.test.js'], ['tests/c.test.js']), ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js']);

  // The project directory is DERIVED from this file's own position, never spelled as a bare
  // literal: the OSS export relocates each project under packages/, so a literal directory name
  // is true in one tree and stale in the export (tools/deps-doctor.js records the same rule).
  // This test file lives at <repo>/<projectDir>/tests/, and tools/test-plan-consumer.js's pair
  // check wants exactly that directory for project 'ctm'.
  const projectDir = path.relative(path.join(__dirname, '..', '..', '..'), path.join(__dirname, '..'));
  const slowFile = slowFiles[0];
  const plan = {
    version: 1,
    changes: [],
    uncertainty: [],
    dispositions: [{ file: `${projectDir}/${slowFile}`, project: 'ctm', disposition: 'run', reasons: [{ changedSlowTest: true }] }],
  };
  assert.deepStrictEqual(plannedTestsForProject(plan, { project: 'ctm', projectDir, allTests: discoverable }), [slowFile]);
  assert.throws(
    () => plannedTestsForProject(plan, { project: 'ctm', projectDir, allTests: slowFree }),
    /required planned test is not discovered/,
    'the slow-free pool alone still rejects the planned slow row',
  );
});

test('gate project transport: CTM parser keeps plan and invocation authority out of selectors', () => {
  const empty = parseCliArgs([]);
  assert.equal(empty.gateInvocation, undefined);
  assert.equal(empty.plan, undefined);
  const parsed = parseCliArgs([
    '--plan=../plan.json', '--gate-invocation', '../gate/ctm-run', '--changed', '--base', 'HEAD~2', '--no-cache',
  ]);
  assert.equal(parsed.plan, '../plan.json');
  assert.equal(parsed.gateInvocation, '../gate/ctm-run');
  assert.equal(parsed.changed, true);
  assert.equal(parsed.base, 'HEAD~2');
  assert.equal(parsed.noCache, true);
  assert.deepStrictEqual(parsed.files, [], 'transport paths never leak into positional test selectors');
  assert.equal(parseCliArgs(['--gate-invocation=/tmp/gate', '--tier', 'unit']).gateInvocation, '/tmp/gate');
  assert.equal(parseCliArgs(['--plan', '../plan-separate.json', '--gate-invocation=../gate-equal']).plan, '../plan-separate.json');

  for (const argv of [
    ['--gate-invocation'], ['--gate-invocation', ''], ['--gate-invocation', '   '],
    ['--gate-invocation', '--changed'], ['--gate-invocation='],
    ['--gate-invocation', 'one', '--gate-invocation', 'two'],
  ]) {
    assert.throws(() => parseCliArgs(argv), /gate|invocation|path|value/i, argv.join(' '));
  }
});
