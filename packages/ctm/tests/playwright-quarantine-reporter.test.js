'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { parseFile } = require('../../../tools/test-impact-graph');

const {
  QuarantineReporter,
  formatTestName,
} = require('./rendering/helpers/quarantine-reporter');
const {
  ReleaseCompletionReporter,
  parseReporterContext,
} = require('./rendering/helpers/release-completion-reporter');

const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeFixture(entries = []) {
  return { quarantineData: { entries }, streaks: {} };
}

function entry(file, testName) {
  return {
    file,
    test: testName,
    evidence: 'tests/.deflake/example.log 10/10 pass',
    owner: 'Test Owner',
    created: '2026-09-01',
    expires: '2099-01-01',
  };
}

function fakeTest(file, titlePath) {
  return {
    location: { file: path.join(PROJECT_ROOT, file) },
    title: titlePath.at(-1),
    titlePath: () => titlePath,
  };
}

function fakeResult(status, retry = 0) {
  return { status, retry, duration: 1 };
}

function reporterFor(fixture, output = []) {
  return new QuarantineReporter({
    projectRoot: PROJECT_ROOT,
    quarantineData: fixture.quarantineData,
    streaks: fixture.streaks,
    writeStreaks: () => {},
    write: (line) => output.push(line),
  });
}

test('quarantine reporter keeps its canonical quarantine dependency statically discoverable', async () => {
  const reporter = reporterFor(makeFixture([]));
  reporter.onTestEnd(fakeTest('tests/rendering/scenarios/example.spec.js', ['example']), fakeResult('passed'));
  assert.equal(await reporter.onEnd({ status: 'passed' }), undefined);
  assert.equal(reporter.printsToStdio(), false);

  const reporterPath = require.resolve('./rendering/helpers/quarantine-reporter');
  const parsed = parseFile('packages/ctm/tests/rendering/helpers/quarantine-reporter.js', fs.readFileSync(reporterPath, 'utf8'));
  assert.equal(parsed.scanError, null);
  assert.equal(parsed.dynamicCount, 0, 'the fixed quarantine dependency must not widen browser selection as an undeclared dynamic require');
  const specifier = '../../../../../tools/quarantine-lib.js';
  assert.ok(parsed.edges.includes(specifier), 'the planner must discover the literal quarantine dependency');
  const canonicalPath = require.resolve('../../../tools/quarantine-lib.js');
  assert.equal(fs.realpathSync(path.resolve(path.dirname(reporterPath), specifier)), canonicalPath);
  assert.ok(require.cache[reporterPath].children.some((child) => child.filename === canonicalPath), 'the real reporter must load that same canonical module');
});

test('quarantines matching final failures, prints rows, and records matching passes', async () => {
  const fixture = makeFixture([
    entry('tests/rendering/scenarios/example.spec.js', 'renders the example'),
  ]);
  const output = [];
  const reporter = reporterFor(fixture, output);
  const testCase = fakeTest('tests/rendering/scenarios/example.spec.js', ['Example', 'renders the example']);

  reporter.onTestEnd(testCase, fakeResult('failed'));
  const failedEnd = await reporter.onEnd({ status: 'failed' });
  assert.deepEqual(failedEnd, { status: 'passed' });
  assert.match(output.join(''), /QUARANTINED/);
  assert.match(output.join(''), /tests\/rendering\/scenarios\/example\.spec\.js/);
  assert.match(output.join(''), /Example › renders the example/);

  reporter.onTestEnd(testCase, fakeResult('passed'));
  await reporter.onEnd({ status: 'passed' });
  assert.equal(fixture.streaks['tests/rendering/scenarios/example.spec.js\trenders the example'], 1);
});

test('matches the full title path as well as the exact test title', () => {
  assert.equal(formatTestName({ titlePath: () => ['suite', 'test'] }), 'suite › test');
  assert.equal(formatTestName({ titlePath: () => [] }), '');
});

test('allows a quarantined per-test timeout when the overall run failed normally', async () => {
  const fixture = makeFixture([entry('tests/rendering/scenarios/example.spec.js', 'example')]);
  const reporter = reporterFor(fixture);
  reporter.onTestEnd(fakeTest('tests/rendering/scenarios/example.spec.js', ['example']), fakeResult('timedOut'));
  assert.deepEqual(await reporter.onEnd({ status: 'failed' }), { status: 'passed' });
});

test('an expired entry is reported but does not fail a passing run', async () => {
  const fixture = makeFixture([{ ...entry('tests/rendering/scenarios/example.spec.js', 'example'), expires: '2026-09-09' }]);
  const output = [];
  const reporter = reporterFor(fixture, output);
  reporter.onTestEnd(fakeTest('tests/rendering/scenarios/example.spec.js', ['example']), fakeResult('passed'));
  assert.equal(await reporter.onEnd({ status: 'passed' }), undefined);
  assert.match(output.join(''), /\[quarantine\] EXPIRED tests\/rendering\/scenarios\/example\.spec\.js :: example \(expired 2026-09-09\) \u2014 no longer quarantined/);
});

test('an expired entry whose test fails: the run stays failed, not quarantined', async () => {
  const fixture = makeFixture([{ ...entry('tests/rendering/scenarios/example.spec.js', 'example'), expires: '2026-09-09' }]);
  const output = [];
  const reporter = reporterFor(fixture, output);
  reporter.onTestEnd(fakeTest('tests/rendering/scenarios/example.spec.js', ['example']), fakeResult('failed'));
  assert.equal(await reporter.onEnd({ status: 'failed' }), undefined);
  assert.match(output.join(''), /EXPIRED/);
  assert.doesNotMatch(output.join(''), /QUARANTINED/);
});

test('a malformed ledger entry still fails the run', async () => {
  const fixture = makeFixture([{ file: 'x' }]);
  const reporter = reporterFor(fixture);
  reporter.onTestEnd(fakeTest('tests/rendering/scenarios/example.spec.js', ['example']), fakeResult('passed'));
  assert.deepEqual(await reporter.onEnd({ status: 'passed' }), { status: 'failed' });
});

test('fails a passing run when streak persistence reports an error', async () => {
  const fixture = makeFixture([entry('tests/rendering/scenarios/example.spec.js', 'example')]);
  const output = [];
  const reporter = new QuarantineReporter({
    projectRoot: PROJECT_ROOT,
    quarantineData: fixture.quarantineData,
    streaks: fixture.streaks,
    writeStreaks: () => { throw new Error('streak write failed'); },
    write: (line) => output.push(line),
  });
  reporter.onTestEnd(fakeTest('tests/rendering/scenarios/example.spec.js', ['example']), fakeResult('passed'));
  assert.deepEqual(await reporter.onEnd({ status: 'passed' }), { status: 'failed' });
  assert.match(output.join(''), /streak write failed/);
});

test('does not override an unquarantined failure', async () => {
  const fixture = makeFixture([]);
  const reporter = reporterFor(fixture);
  reporter.onTestEnd(fakeTest('tests/rendering/scenarios/example.spec.js', ['example']), fakeResult('failed'));
  assert.equal(await reporter.onEnd({ status: 'failed' }), undefined);
});

test('does not override global timeout, interruption, discovery failure, or zero-test runs', async () => {
  const fixture = makeFixture([entry('tests/rendering/scenarios/example.spec.js', 'example')]);
  const testCase = fakeTest('tests/rendering/scenarios/example.spec.js', ['example']);

  for (const status of ['timedout', 'interrupted']) {
    const reporter = reporterFor(fixture);
    reporter.onTestEnd(testCase, fakeResult('timedOut'));
    assert.equal(await reporter.onEnd({ status }), undefined, status);
  }

  const discoveryFailure = reporterFor(fixture);
  assert.equal(await discoveryFailure.onEnd({ status: 'failed' }), undefined);
  const zeroTests = reporterFor(fixture);
  assert.equal(await zeroTests.onEnd({ status: 'failed' }), undefined);
});

test('does not override when a reporter/global error was observed', async () => {
  const fixture = makeFixture([entry('tests/rendering/scenarios/example.spec.js', 'example')]);
  const output = [];
  const reporter = reporterFor(fixture, output);
  reporter.onTestEnd(fakeTest('tests/rendering/scenarios/example.spec.js', ['example']), fakeResult('failed'));
  reporter.onError(new Error('global setup failed'));
  assert.equal(await reporter.onEnd({ status: 'failed' }), undefined);
  assert.match(output.join(''), /global setup failed/);
});

function summaryReporter(fixture, summaryFile, output = []) {
  return new QuarantineReporter({
    projectRoot: PROJECT_ROOT,
    quarantineData: fixture.quarantineData,
    streaks: fixture.streaks,
    writeStreaks: () => {},
    write: (line) => output.push(line),
    summaryFile,
  });
}

test('run summary binds positive and failed observations to the discovered full-project case identities', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-summary-coverage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'run-summary.json');
  const reporter = summaryReporter(makeFixture([]), file);
  const cases = ['passed', 'failed'].map((status, i) => ({
    ...fakeTest('tests/rendering/scenarios/a.spec.js', ['Suite', status]), id: `case-${i}`,
    parent: { project: () => ({ name: 'full' }) },
  }));
  reporter.onBegin({ rootDir: path.join(PROJECT_ROOT, 'tests', 'rendering') }, { allTests: () => cases });
  reporter.onTestEnd(cases[0], fakeResult('passed'));
  reporter.onTestEnd(cases[1], fakeResult('failed'));
  reporter.onEnd({ status: 'failed' });
  const summary = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(summary.expectedCases, cases.map((row, i) => ({
    id: `full:case-${i}`, file: 'tests/rendering/scenarios/a.spec.js', name: `Suite › ${row.title}`, project: 'full',
  })));
  assert.deepEqual(summary.observedCases, summary.expectedCases.map((row, i) => ({ ...row, status: i ? 'failed' : 'passed', retry: 0 })));
  assert.equal(summary.unquarantinedFailures[0].id, 'full:case-1');
});

test('run summary preserves actual TestResult error messages and values on correlated failed identities', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-summary-errors-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'run-summary.json');
  const reporter = summaryReporter(makeFixture([]), file);
  const cases = ['message', 'value', 'multiple'].map((label, i) => ({
    ...fakeTest('tests/rendering/scenarios/a.spec.js', ['Suite', label]), id: `failure-${i}`,
    parent: { project: () => ({ name: 'full' }) },
  }));
  reporter.onBegin({}, { allTests: () => cases });
  reporter.onTestEnd(cases[0], { ...fakeResult('failed'), error: { message: 'actual assertion sentinel' } });
  reporter.onTestEnd(cases[1], { ...fakeResult('failed'), error: { value: 'actual thrown value sentinel' } });
  reporter.onTestEnd(cases[2], { ...fakeResult('failed'), errors: [{ message: 'first assertion sentinel' }, { value: 'second thrown sentinel' }] });
  reporter.onEnd({ status: 'failed' });
  const summary = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(summary.unquarantinedFailures.map(row => row.id), ['full:failure-0', 'full:failure-1', 'full:failure-2']);
  assert.equal(summary.unquarantinedFailures[0].error, 'actual assertion sentinel');
  assert.equal(summary.unquarantinedFailures[1].error, 'actual thrown value sentinel');
  assert.equal(summary.unquarantinedFailures[2].error, 'first assertion sentinel\nsecond thrown sentinel');
});

test('run summary: a timedout run records the interrupted test and passes, with no unquarantined failure', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-summary-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'run-summary.json');
  const reporter = summaryReporter(makeFixture([]), file);
  reporter.onTestEnd(fakeTest('tests/rendering/scenarios/a.spec.js', ['a']), fakeResult('passed'));
  reporter.onTestEnd(fakeTest('tests/rendering/scenarios/b.spec.js', ['b']), fakeResult('passed'));
  reporter.onTestEnd(fakeTest('tests/rendering/scenarios/c.spec.js', ['c']), fakeResult('interrupted'));
  assert.equal(await reporter.onEnd({ status: 'timedout' }), undefined);
  const summary = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(summary, {
    schema: 1, runStatus: 'timedout', finalStatus: 'timedout', observed: 3,
    counts: { passed: 2, failed: 0, timedOut: 0, interrupted: 1, skipped: 0 },
    unquarantinedFailures: [], quarantinedFailures: 0, reporterErrors: [],
  });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(`${file}.tmp`), false);
});

test('run summary: a failed run separates quarantined from unquarantined failures and reports the reclassified status', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-summary-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'run-summary.json');
  const fixture = makeFixture([entry('tests/rendering/scenarios/q.spec.js', 'quarantined')]);
  const mixed = summaryReporter(fixture, file);
  mixed.onTestEnd(fakeTest('tests/rendering/scenarios/q.spec.js', ['quarantined']), fakeResult('failed'));
  mixed.onTestEnd(fakeTest('tests/rendering/scenarios/u.spec.js', ['Suite', 'real']), fakeResult('timedOut'));
  assert.equal(await mixed.onEnd({ status: 'failed' }), undefined);
  let summary = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(summary.runStatus, 'failed');
  assert.equal(summary.finalStatus, 'failed');
  assert.deepEqual(summary.counts, { passed: 0, failed: 1, timedOut: 1, interrupted: 0, skipped: 0 });
  assert.equal(summary.quarantinedFailures, 1);
  assert.deepEqual(summary.unquarantinedFailures, [{ file: 'tests/rendering/scenarios/u.spec.js', name: 'Suite › real', status: 'timedOut' }]);

  const onlyQuarantined = summaryReporter(fixture, file);
  onlyQuarantined.onTestEnd(fakeTest('tests/rendering/scenarios/q.spec.js', ['quarantined']), fakeResult('failed'));
  assert.deepEqual(await onlyQuarantined.onEnd({ status: 'failed' }), { status: 'passed' });
  summary = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(summary.runStatus, 'failed');
  assert.equal(summary.finalStatus, 'passed');
  assert.deepEqual(summary.unquarantinedFailures, []);
});

test('run summary: a write failure is emitted and does not change the returned status', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-summary-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'missing-dir', 'run-summary.json');
  const output = [];
  const fixture = makeFixture([entry('tests/rendering/scenarios/q.spec.js', 'quarantined')]);
  const reporter = summaryReporter(fixture, file, output);
  reporter.onTestEnd(fakeTest('tests/rendering/scenarios/q.spec.js', ['quarantined']), fakeResult('failed'));
  assert.deepEqual(await reporter.onEnd({ status: 'failed' }), { status: 'passed' });
  assert.match(output.join(''), /\[playwright\] run summary write failed: /);
  assert.equal(fs.existsSync(file), false);
});

test('config keeps the standard list reporter alongside quarantine reporter', () => {
  const config = require('./rendering/playwright.config.js');
  assert.ok(Array.isArray(config.reporter));
  assert.ok(config.reporter.some(([name]) => name === 'list'));
  assert.ok(config.reporter.some(([name]) => String(name).endsWith('quarantine-reporter.js')));
});

function releaseContext(overrides = {}) {
  return {
    runId: 'run-123', binId: 'bin-4', testRoot: '/tmp/release-tests', sourceTree: 'a'.repeat(40),
    inventoryDigest: 'b'.repeat(64), outputFile: '/tmp/release-sidecar.json', ...overrides,
  };
}

function releaseCase(id, project = 'full') { return { id, title: `case ${id}`, parent: { project: () => ({ name: project }) } }; }
function releaseConfig(rootDir = '/tmp/release-tests') { return { rootDir }; }
function releaseSuite(cases) { return { allTests: () => cases }; }
function releaseResult(status, retry = 0) { return { status, retry }; }

function releaseReporter(context = releaseContext()) {
  const snapshots = [];
  return {
    reporter: new ReleaseCompletionReporter(context, { persist: (snapshot) => snapshots.push(snapshot) }),
    snapshots,
  };
}

test('release sidecar records full case IDs, attempt status, lifecycle completion, and never overrides status', async () => {
  const { reporter, snapshots } = releaseReporter();
  const first = releaseCase('first');
  const second = releaseCase('second');
  reporter.onBegin(releaseConfig(), releaseSuite([first, second]));
  reporter.onTestEnd(first, releaseResult('failed', 0));
  reporter.onTestEnd(first, releaseResult('passed', 1));
  reporter.onTestEnd(second, releaseResult('passed'));
  assert.equal(await reporter.onEnd({ status: 'passed' }), undefined);
  reporter.onExit();
  const snapshot = snapshots.at(-1);
  assert.equal(snapshot.schema, 1);
  assert.deepEqual(snapshot.expectedCaseIds, ['full:first', 'full:second']);
  assert.deepEqual(snapshot.attempts, [
    { id: 'full:first', status: 'failed', retry: 0 },
    { id: 'full:first', status: 'passed', retry: 1 },
    { id: 'full:second', status: 'passed', retry: 0 },
  ]);
  assert.equal(snapshot.beginSeen, true);
  assert.equal(snapshot.endSeen, true);
  assert.equal(snapshot.exitSeen, true);
  assert.equal(snapshot.fullResultStatus, 'passed');
  assert.equal(snapshot.root, '/tmp/release-tests');
});

test('release sidecar records every Playwright full-result status without overriding it', async () => {
  for (const status of ['passed', 'failed', 'timedout', 'interrupted']) {
    const { reporter, snapshots } = releaseReporter();
    reporter.onBegin(releaseConfig(), releaseSuite([]));
    assert.equal(await reporter.onEnd({ status }), undefined, status);
    assert.equal(snapshots.at(-1).fullResultStatus, status);
  }
});

test('release sidecar retains partial, duplicate, foreign, and global evidence without pretending it is valid', async () => {
  const { reporter, snapshots } = releaseReporter();
  const expected = releaseCase('expected');
  reporter.onBegin(releaseConfig(), releaseSuite([expected, releaseCase('expected')]));
  reporter.onTestEnd(releaseCase('foreign'), releaseResult('passed'));
  reporter.onError(new Error('global setup failed'));
  await reporter.onEnd({ status: 'failed' });
  const snapshot = snapshots.at(-1);
  assert.deepEqual(snapshot.evidenceErrors, ['duplicate expected case ID: full:expected', 'foreign attempt case ID: full:foreign']);
  assert.deepEqual(snapshot.globalErrors, ['global setup failed']);
  assert.equal(snapshot.endSeen, true);
  assert.equal(snapshot.exitSeen, false);
});

test('release sidecar keeps persistence errors sticky so a later write cannot make evidence complete', async () => {
  const persisted = [];
  let fails = true;
  const reporter = new ReleaseCompletionReporter(releaseContext(), { persist: (snapshot) => {
    if (fails) throw new Error('disk full');
    persisted.push(snapshot);
  } });
  reporter.onBegin(releaseConfig(), releaseSuite([releaseCase('only')]));
  fails = false;
  await reporter.onEnd({ status: 'passed' });
  assert.equal(persisted.at(-1).writeError, 'disk full');
  assert.equal(persisted.at(-1).endSeen, true);
});

test('release sidecar validates strict context and rejects an unrelated public Playwright root before recording evidence', () => {
  assert.throws(() => parseReporterContext('{"runId":"missing fields"}'), /missing required/i);
  assert.throws(() => parseReporterContext(releaseContext({ sourceTree: 'abc123' })), /sourceTree/i);
  assert.throws(() => parseReporterContext(releaseContext({ inventoryDigest: 'digest-456' })), /inventoryDigest/i);
  assert.throws(() => parseReporterContext(releaseContext({ testRoot: 'relative/tests' })), /absolute/i);
  assert.throws(() => parseReporterContext(releaseContext({ runId: 'run\n123' })), /missing required/i);
  assert.throws(() => new ReleaseCompletionReporter(releaseContext(), { persist: () => {} })
    .onBegin(releaseConfig('/tmp/other-root'), releaseSuite([])), /test root mismatch/i);
  const absoluteEquivalent = path.resolve('relative/tests');
  assert.throws(() => new ReleaseCompletionReporter(releaseContext({ testRoot: absoluteEquivalent }), { persist: () => {} })
    .onBegin(releaseConfig('relative/tests'), releaseSuite([])), /test root mismatch/i);
});

test('release sidecar requires full project and a nonempty string TestCase.id before prefixes are recorded', () => {
  const { reporter, snapshots } = releaseReporter();
  assert.throws(() => reporter.onBegin(releaseConfig(), releaseSuite([releaseCase(17)])), /TestCase.id/i);
  assert.equal(snapshots.at(-1).expectedCaseIds.length, 0);
  const otherProject = releaseReporter();
  assert.throws(() => otherProject.reporter.onBegin(releaseConfig(), releaseSuite([releaseCase('other', 'smoke')])), /full project/i);
});

test('release sidecar rejects malformed attempt status or retry instead of coercing fresh-looking data', () => {
  const { reporter, snapshots } = releaseReporter();
  const testCase = releaseCase('only');
  reporter.onBegin(releaseConfig(), releaseSuite([testCase]));
  reporter.onTestEnd(testCase, { status: 'passing', retry: 0 });
  reporter.onTestEnd(testCase, { status: 'passed' });
  reporter.onTestEnd(testCase, { status: 'passed', retry: -1 });
  reporter.onTestEnd(testCase, { status: 'passed', retry: 0 });
  reporter.onTestEnd(testCase, { status: 'passed', retry: 0 });
  const snapshot = snapshots.at(-1);
  assert.deepEqual(snapshot.attempts, [{ id: 'full:only', status: 'passed', retry: 0 }, { id: 'full:only', status: 'passed', retry: 0 }]);
  assert.equal(snapshot.evidenceErrors.filter((line) => /invalid attempt status|invalid attempt retry|duplicate attempt/.test(line)).length, 4);
});

test('release sidecar rejects an invalid injected persistence dependency before touching a default writer', () => {
  assert.throws(() => new ReleaseCompletionReporter(releaseContext(), { persist: null }), /persist/i);
});

test('release sidecar records onExit separately from a process close signal', () => {
  const { reporter, snapshots } = releaseReporter();
  reporter.onBegin(releaseConfig(), releaseSuite([]));
  reporter.onExit();
  const snapshot = snapshots.at(-1);
  assert.equal(snapshot.exitSeen, true);
  assert.equal(Object.hasOwn(snapshot, 'processClosed'), false);
});
