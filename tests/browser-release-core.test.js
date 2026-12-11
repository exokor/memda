'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const core = require('../tools/browser-release-core');
const { parseCliArguments, validateReleaseBin, releaseOutcome, samePlannedBins, interruptionKind, CHECKPOINT_VERSION } = require('../tools/test-browser-release');

test('browser-release CLI parser accepts only no arguments or one absolute artifact root', () => {
  assert.deepEqual(parseCliArguments([]), {});
  assert.deepEqual(parseCliArguments(['--artifact-root', '/private/tmp/browser-release-artifacts']), {
    artifactRoot: '/private/tmp/browser-release-artifacts',
  });
  for (const args of [
    ['--unknown'],
    ['--artifact-root'],
    ['--artifact-root', ''],
    ['--artifact-root', 'relative/path'],
    ['--artifact-root', '/private/tmp/one', '--artifact-root', '/private/tmp/two'],
    ['--artifact-root', '/private/tmp/one', 'extra'],
    [null],
  ]) assert.throws(() => parseCliArguments(args), /artifact root|argument|absolute|unknown/i, JSON.stringify(args));
  assert.throws(() => parseCliArguments('not-an-array'), /arguments/i);
});

test('browser-release optional source-link record is an explicit validated pair', () => {
  const sha='a'.repeat(64);
  assert.deepEqual(parseCliArguments(['--artifact-root','/private/tmp/output','--source-link-record','/private/tmp/links.json','--source-link-record-sha',sha]),{artifactRoot:'/private/tmp/output',sourceLinkRecord:'/private/tmp/links.json',sourceLinkRecordSha:sha});
  for(const args of [['--source-link-record','/private/tmp/links.json'],['--source-link-record-sha',sha],['--source-link-record','relative','--source-link-record-sha',sha],['--source-link-record','/private/tmp/links.json','--source-link-record-sha','bad'],['constructor','x'],['__proto__','x']])assert.throws(()=>parseCliArguments(args));
});

function report(specs, { errors = [] } = {}) {
  return {
    config: { rootDir: '/repo/tests/rendering' },
    errors,
    suites: [{ title: 'root', suites: [{ title: 'nested', specs }], specs: [] }],
  };
}

function spec({ id, file, title = id, line = 1, column = 1, tests = [{ projectName: 'full', projectId: 'full', expectedStatus: 'passed', results: [] }] }) {
  return { id, file, title, line, column, tests };
}

function passed(id, file) {
  return spec({ id, file, tests: [{ projectName: 'full', projectId: 'full', expectedStatus: 'passed', results: [{ status: 'passed', retry: 0, errors: [] }] }] });
}

test('inventory keeps every non-soak full-project case and rejects global or foreign evidence', () => {
  const inventory = core.parseBrowserInventory(report([
    spec({ id: 'curated', file: '/repo/tests/rendering/curated.spec.js', title: 'curated static skip', tests: [{ projectName: 'full', projectId: 'full', expectedStatus: 'skipped', results: [] }] }),
    spec({ id: 'perf', file: '/repo/tests/rendering/perf.spec.js', title: 'perf: slow assertion' }),
    spec({ id: 'soak', file: '/repo/tests/rendering/soak/overnight.spec.js' }),
  ]), { testRoot: '/repo/tests/rendering' });
  assert.deepEqual(inventory.cases.map(({ id, file, title }) => ({ id, file, title })), [
    { id: 'full:curated', file: 'curated.spec.js', title: 'curated static skip' },
    { id: 'full:perf', file: 'perf.spec.js', title: 'perf: slow assertion' },
  ]);
  assert.throws(() => core.parseBrowserInventory(report([spec({ id: 'other', file: '/repo/tests/rendering/x.spec.js', tests: [{ projectName: 'smoke', projectId: 'smoke', expectedStatus: 'passed', results: [] }] })]), { testRoot: '/repo/tests/rendering' }), /full project/i);
  assert.throws(() => core.parseBrowserInventory(report([spec({ id: 'only', file: '/repo/tests/rendering/soak/x.spec.js' })]), { testRoot: '/repo/tests/rendering' }), /empty/i);
  assert.throws(() => core.parseBrowserInventory(report([], { errors: [{ message: 'global failure' }] }), { testRoot: '/repo/tests/rendering' }), /global/i);
});

test('whole-file bins are deterministic, oversized intact, and verify exact union', () => {
  const inventory = core.parseBrowserInventory(report([
    spec({ id: 'b2', file: '/repo/tests/rendering/b.spec.js' }), spec({ id: 'b1', file: '/repo/tests/rendering/b.spec.js' }),
    spec({ id: 'a1', file: '/repo/tests/rendering/a.spec.js' }), spec({ id: 'a2', file: '/repo/tests/rendering/a.spec.js' }), spec({ id: 'a3', file: '/repo/tests/rendering/a.spec.js' }),
  ]), { testRoot: '/repo/tests/rendering' });
  const bins = core.buildWholeFileBins(inventory, { maxCases: 2 });
  assert.deepEqual(bins.map(bin => ({ files: bin.files, caseIds: bin.caseIds, oversized: bin.oversized })), [
    { files: ['a.spec.js'], caseIds: ['full:a1', 'full:a2', 'full:a3'], oversized: true },
    { files: ['b.spec.js'], caseIds: ['full:b1', 'full:b2'], oversized: false },
  ]);
  assert.deepEqual(core.verifyWholeFileBins(inventory, bins).errors, []);
  const split = structuredClone(bins);
  split[1].files.push('a.spec.js');
  assert.match(core.verifyWholeFileBins(inventory, split).errors.join('\n'), /split|duplicate/i);
});

test('digest and literal Playwright file regex are stable and anchored', () => {
  const inventory = core.parseBrowserInventory(report([spec({ id: 'one', file: '/repo/tests/rendering/a[1](x)+.spec.js', line: 3, column: 4 })]), { testRoot: '/repo/tests/rendering' });
  assert.equal(core.inventoryDigest(inventory), core.inventoryDigest(structuredClone(inventory)));
  const expression = core.escapePlaywrightFileRegex('/repo/tests/rendering/a[1](x)+.spec.js');
  assert.equal(new RegExp(expression).test('/repo/tests/rendering/a[1](x)+.spec.js'), true);
  assert.equal(new RegExp(expression).test('/repo/tests/rendering/aX1x.spec.js'), false);
  assert.equal(new RegExp(expression).test('/repo/tests/rendering/a[1](x)+.spec.js.extra'), false);
});

test('execution receipt accepts only exact retry-zero passed evidence', () => {
  const inventory = core.parseBrowserInventory(report([passed('one', '/repo/tests/rendering/a.spec.js')]), { testRoot: '/repo/tests/rendering' });
  const receipt = core.validateBrowserExecution(report([passed('one', '/repo/tests/rendering/a.spec.js')]), inventory, { testRoot: '/repo/tests/rendering' });
  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.passed, ['full:one']);
  assert.deepEqual(receipt.failed, []);
  assert.deepEqual(receipt.unrun, []);
  assert.deepEqual(receipt.unverified, []);
});

test('execution receipt rejects discovery, missing/extra/duplicate, retries, skips, interruption and global errors', () => {
  const inventory = core.parseBrowserInventory(report([passed('one', '/repo/tests/rendering/a.spec.js')]), { testRoot: '/repo/tests/rendering' });
  const discovery = core.validateBrowserExecution(report([spec({ id: 'one', file: '/repo/tests/rendering/a.spec.js' })]), inventory, { testRoot: '/repo/tests/rendering' });
  assert.equal(discovery.ok, false); assert.deepEqual(discovery.unrun, ['full:one']);
  const retry = core.validateBrowserExecution(report([spec({ id: 'one', file: '/repo/tests/rendering/a.spec.js', tests: [{ projectName: 'full', projectId: 'full', expectedStatus: 'passed', results: [{ status: 'passed', retry: 1, errors: [] }] }] })]), inventory, { testRoot: '/repo/tests/rendering' });
  assert.deepEqual(retry.unverified, ['full:one']);
  const skipped = core.validateBrowserExecution(report([spec({ id: 'one', file: '/repo/tests/rendering/a.spec.js', tests: [{ projectName: 'full', projectId: 'full', expectedStatus: 'passed', results: [{ status: 'skipped', retry: 0, errors: [] }] }] })]), inventory, { testRoot: '/repo/tests/rendering' });
  assert.deepEqual(skipped.unverified, ['full:one']);
  const interrupted = core.validateBrowserExecution(report([spec({ id: 'one', file: '/repo/tests/rendering/a.spec.js', tests: [{ projectName: 'full', projectId: 'full', expectedStatus: 'passed', results: [{ status: 'interrupted', retry: 0, errors: [] }] }] })], { errors: [{ message: 'runner died' }] }), inventory, { testRoot: '/repo/tests/rendering' });
  assert.deepEqual(interrupted.failed, ['full:one']); assert.match(interrupted.errors.join('\n'), /global/i);
  const extra = core.validateBrowserExecution(report([passed('one', '/repo/tests/rendering/a.spec.js'), passed('extra', '/repo/tests/rendering/b.spec.js')]), inventory, { testRoot: '/repo/tests/rendering' });
  assert.match(extra.errors.join('\n'), /unexpected/i);
  const duplicate = core.validateBrowserExecution(report([passed('one', '/repo/tests/rendering/a.spec.js'), passed('one', '/repo/tests/rendering/a.spec.js')]), inventory, { testRoot: '/repo/tests/rendering' });
  assert.match(duplicate.errors.join('\n'), /duplicate/i);
});

test('actual JSON reporter relative files require the exact configured root', () => {
  const actual = report([spec({ id: 'relative', file: 'scenarios/a.spec.js' })]);
  const inventory = core.parseBrowserInventory(actual, { testRoot: '/repo/tests/rendering' });
  assert.equal(inventory.cases[0].file, 'scenarios/a.spec.js');
  assert.throws(() => core.parseBrowserInventory(actual, { testRoot: '/wrong/root' }), /root/i);
});

test('receipt rejects empty expected inventory, missing bin ownership, metadata aliases and result.error', () => {
  const empty = core.validateBrowserExecution(report([]), { testRoot: '/repo/tests/rendering', cases: [] }, { testRoot: '/repo/tests/rendering' });
  assert.equal(empty.ok, false);
  const inventory = core.parseBrowserInventory(report([passed('a', '/repo/tests/rendering/a.spec.js'), passed('b', '/repo/tests/rendering/b.spec.js')]), { testRoot: '/repo/tests/rendering' });
  const bins = core.buildWholeFileBins(inventory);
  bins[0].files = ['a.spec.js'];
  assert.match(core.verifyWholeFileBins(inventory, bins).errors.join('\n'), /missing.*file|file.*missing/i);
  const alias = core.validateBrowserExecution(report([passed('a', '/repo/tests/rendering/other.spec.js')]), core.parseBrowserInventory(report([passed('a', '/repo/tests/rendering/a.spec.js')]), { testRoot: '/repo/tests/rendering' }), { testRoot: '/repo/tests/rendering' });
  assert.equal(alias.ok, false);
  const withSingleError = passed('a', '/repo/tests/rendering/a.spec.js');
  withSingleError.tests[0].results[0].error = { message: 'single result error' };
  const singleError = core.validateBrowserExecution(report([withSingleError]), core.parseBrowserInventory(report([passed('a', '/repo/tests/rendering/a.spec.js')]), { testRoot: '/repo/tests/rendering' }), { testRoot: '/repo/tests/rendering' });
  assert.equal(singleError.ok, false);
});

test('execution defaults to the stored inventory root and rejects empty spec identity/items', () => {
  const original = report([passed('one', 'scenarios/a.spec.js')]);
  const inventory = core.parseBrowserInventory(original, { testRoot: '/repo/tests/rendering' });
  const changedRoot = report([passed('one', 'scenarios/a.spec.js')]);
  changedRoot.config.rootDir = '/other/tests/rendering';
  const receipt = core.validateBrowserExecution(changedRoot, inventory);
  assert.equal(receipt.ok, false);
  assert.match(receipt.errors.join('\n'), /root/i);
  assert.throws(() => core.parseBrowserInventory(report([spec({ id: '', file: 'scenarios/a.spec.js' })]), { testRoot: '/repo/tests/rendering' }), /malformed/i);
  assert.throws(() => core.parseBrowserInventory(report([{ id: 'empty', file: 'scenarios/a.spec.js', title: 'empty', line: 1, column: 1, tests: [] }]), { testRoot: '/repo/tests/rendering' }), /malformed/i);
});

test('inventory rejects malformed Playwright identity, location, and expected status fields', () => {
  const options = { testRoot: '/repo/tests/rendering' };
  assert.throws(() => core.parseBrowserInventory(report([spec({ id: 7, file: 'scenarios/a.spec.js' })]), options), /malformed/i);
  assert.throws(() => core.parseBrowserInventory(report([{ id: '  ', file: 'scenarios/a.spec.js', title: 'blank', line: 1, column: 1, tests: [{ projectName: 'full', projectId: 'full', expectedStatus: 'passed', results: [] }] }]), options), /malformed/i);
  assert.throws(() => core.parseBrowserInventory(report([spec({ id: 'line', file: 'scenarios/a.spec.js', line: '1' })]), options), /malformed/i);
  assert.throws(() => core.parseBrowserInventory(report([spec({ id: 'column', file: 'scenarios/a.spec.js', column: 0 })]), options), /malformed/i);
  assert.throws(() => core.parseBrowserInventory(report([spec({ id: 'status', file: 'scenarios/a.spec.js', tests: [{ projectName: 'full', projectId: 'full', expectedStatus: 'mystery', results: [] }] })]), options), /malformed/i);
});

test('runtime-mutated expectedStatus is not an identity alias or unrun evidence', () => {
  const inventory = core.parseBrowserInventory(report([passed('skip', 'scenarios/a.spec.js'), passed('xfail', 'scenarios/b.spec.js')]), { testRoot: '/repo/tests/rendering' });
  const runtimeSkip = spec({ id: 'skip', file: 'scenarios/a.spec.js', tests: [{ projectName: 'full', projectId: 'full', expectedStatus: 'skipped', results: [{ status: 'skipped', retry: 0, errors: [] }] }] });
  const runtimeFail = spec({ id: 'xfail', file: 'scenarios/b.spec.js', tests: [{ projectName: 'full', projectId: 'full', expectedStatus: 'failed', results: [{ status: 'failed', retry: 0, errors: [] }] }] });
  const receipt = core.validateBrowserExecution(report([runtimeSkip, runtimeFail]), inventory);
  assert.deepEqual(receipt.unverified, ['full:skip']);
  assert.deepEqual(receipt.failed, ['full:xfail']);
  assert.deepEqual(receipt.unrun, []);
});

test('discovery skipped expectation cannot qualify from a later passed execution', () => {
  const discovery = spec({ id: 'static-skip', file: 'scenarios/a.spec.js', tests: [{ projectName: 'full', projectId: 'full', expectedStatus: 'skipped', results: [] }] });
  const inventory = core.parseBrowserInventory(report([discovery]), { testRoot: '/repo/tests/rendering' });
  const execution = passed('static-skip', 'scenarios/a.spec.js');
  const receipt = core.validateBrowserExecution(report([execution]), inventory);
  assert.equal(receipt.ok, false);
  assert.deepEqual(receipt.unverified, ['full:static-skip']);
});

function releaseContext() {
  return {
    runId: 'run-1',
    binId: 'bin-1',
    sourceTree: 'a'.repeat(40),
    inventoryDigest: 'b'.repeat(64),
    testRoot: '/repo/tests/rendering',
    outputFile: '/tmp/release-sidecar.json',
  };
}

function releaseInventory() {
  return core.parseBrowserInventory(report([
    passed('one', '/repo/tests/rendering/a.spec.js'),
    passed('two', '/repo/tests/rendering/b.spec.js'),
  ]), { testRoot: '/repo/tests/rendering' });
}

function releaseCompletion(context, overrides = {}) {
  return {
    schema: 1,
    identity: {
      runId: context.runId,
      binId: context.binId,
      sourceTree: context.sourceTree,
      inventoryDigest: context.inventoryDigest,
    },
    context: { testRoot: context.testRoot, outputFile: context.outputFile },
    root: context.testRoot,
    beginSeen: true,
    endSeen: true,
    exitSeen: true,
    fullResultStatus: 'passed',
    expectedCaseIds: ['full:one', 'full:two'],
    attempts: [
      { id: 'full:one', status: 'passed', retry: 0 },
      { id: 'full:two', status: 'passed', retry: 0 },
    ],
    globalErrors: [],
    evidenceErrors: [],
    ...overrides,
  };
}

function cleanProcessResult() { return { error: null, signal: null, code: 0 }; }

test('release bin accepts only matching complete sidecar and clean child evidence', () => {
  const expectedContext = releaseContext();
  const receipt = validateReleaseBin({
    report: report([passed('one', '/repo/tests/rendering/a.spec.js'), passed('two', '/repo/tests/rendering/b.spec.js')]),
    inventory: releaseInventory(),
    completion: releaseCompletion(expectedContext),
    processResult: cleanProcessResult(),
    expectedContext,
  });
  assert.deepEqual(receipt, { ok: true, passed: ['full:one', 'full:two'], failed: [], unrun: [], unverified: [], errors: [] });
});

test('release bin downgrades JSON passes for identity, lifecycle, global/write, or child-close evidence failures', () => {
  const expectedContext = releaseContext();
  const sourceReport = report([passed('one', '/repo/tests/rendering/a.spec.js'), passed('two', '/repo/tests/rendering/b.spec.js')]);
  const cases = [
    { completion: releaseCompletion(expectedContext, { identity: { ...releaseCompletion(expectedContext).identity, inventoryDigest: 'c'.repeat(64) } }), processResult: cleanProcessResult() },
    { completion: releaseCompletion(expectedContext, { root: '/other/root' }), processResult: cleanProcessResult() },
    { completion: releaseCompletion(expectedContext, { endSeen: false }), processResult: cleanProcessResult() },
    { completion: releaseCompletion(expectedContext, { exitSeen: false }), processResult: cleanProcessResult() },
    { completion: releaseCompletion(expectedContext, { globalErrors: ['setup failed'], writeError: 'EIO' }), processResult: cleanProcessResult() },
    { completion: releaseCompletion(expectedContext), processResult: { error: null, signal: null, code: 1 } },
    { completion: releaseCompletion(expectedContext), processResult: { error: null, signal: 'SIGTERM', code: 1 } },
  ];
  for (const item of cases) {
    const receipt = validateReleaseBin({ report: sourceReport, inventory: releaseInventory(), expectedContext, ...item });
    assert.deepEqual(receipt.passed, []);
    assert.deepEqual(receipt.unverified, ['full:one', 'full:two']);
    assert.ok(receipt.errors.length);
  }
});

test('release bin never trusts observed sidecar attempts whose identity is malformed', () => {
  const expectedContext = releaseContext();
  const receipt = validateReleaseBin({
    report: report([spec({ id: 'one', file: '/repo/tests/rendering/a.spec.js' }), spec({ id: 'two', file: '/repo/tests/rendering/b.spec.js' })]),
    inventory: releaseInventory(), expectedContext, processResult: cleanProcessResult(),
    completion: releaseCompletion(expectedContext, {
      identity: { ...releaseCompletion(expectedContext).identity, sourceTree: 'c'.repeat(40) },
      attempts: [{ id: 'full:one', status: 'failed', retry: 0 }],
    }),
  });
  assert.deepEqual(receipt.failed, []);
  assert.deepEqual(receipt.unrun, ['full:one', 'full:two']);
});

test('release bin requires exactly one retry-zero passed sidecar attempt for every JSON-passed case', () => {
  const expectedContext = releaseContext();
  const allPassed = report([passed('one', '/repo/tests/rendering/a.spec.js'), passed('two', '/repo/tests/rendering/b.spec.js')]);
  const partial = validateReleaseBin({
    report: allPassed, inventory: releaseInventory(), expectedContext, processResult: cleanProcessResult(),
    completion: releaseCompletion(expectedContext, { attempts: [{ id: 'full:one', status: 'passed', retry: 0 }] }),
  });
  assert.deepEqual(partial.passed, []);
  assert.deepEqual(partial.unverified, ['full:one', 'full:two']);
  assert.match(partial.errors.join('\n'), /missing.*attempt/i);
  const none = validateReleaseBin({
    report: allPassed, inventory: releaseInventory(), expectedContext, processResult: cleanProcessResult(),
    completion: releaseCompletion(expectedContext, { attempts: [] }),
  });
  assert.deepEqual(none.passed, []);
  assert.deepEqual(none.unverified, ['full:one', 'full:two']);
});

test('release bin sidecar failures, skips, retries, and extras override JSON passes without losing terminal union', () => {
  const expectedContext = releaseContext();
  const allPassed = report([passed('one', '/repo/tests/rendering/a.spec.js'), passed('two', '/repo/tests/rendering/b.spec.js')]);
  const receipt = validateReleaseBin({
    report: allPassed, inventory: releaseInventory(), expectedContext, processResult: cleanProcessResult(),
    completion: releaseCompletion(expectedContext, {
      attempts: [
        { id: 'full:one', status: 'failed', retry: 0 },
        { id: 'full:two', status: 'skipped', retry: 0 },
      ],
    }),
  });
  assert.deepEqual(receipt.failed, ['full:one']);
  assert.deepEqual(receipt.unverified, ['full:two']);
  const retried = validateReleaseBin({
    report: allPassed, inventory: releaseInventory(), expectedContext, processResult: cleanProcessResult(),
    completion: releaseCompletion(expectedContext, {
      attempts: [{ id: 'full:one', status: 'passed', retry: 1 }, { id: 'full:two', status: 'passed', retry: 0 }],
    }),
  });
  assert.deepEqual(retried.passed, []);
  assert.deepEqual(retried.unverified, ['full:one', 'full:two']);
  assert.match(retried.errors.join('\n'), /retry/i);
  assert.deepEqual([...retried.passed, ...retried.failed, ...retried.unrun, ...retried.unverified].sort(), ['full:one', 'full:two']);
});

test('release bin strictly validates expected context and child close shape', () => {
  const expectedContext = releaseContext();
  const allPassed = report([passed('one', '/repo/tests/rendering/a.spec.js'), passed('two', '/repo/tests/rendering/b.spec.js')]);
  for (const context of [
    { ...expectedContext, runId: 'run\n1' },
    { ...expectedContext, binId: '' },
    { ...expectedContext, sourceTree: 'bad-tree' },
    { ...expectedContext, inventoryDigest: 'bad-digest' },
    { ...expectedContext, testRoot: 'relative/root' },
    { ...expectedContext, outputFile: 'relative/output.json' },
    { ...expectedContext, sourceTree: 7 },
    { ...expectedContext, inventoryDigest: null },
    { ...expectedContext, testRoot: 8 },
    { ...expectedContext, outputFile: null },
  ]) {
    let receipt;
    assert.doesNotThrow(() => { receipt = validateReleaseBin({ report: allPassed, inventory: releaseInventory(), completion: releaseCompletion(expectedContext), processResult: cleanProcessResult(), expectedContext: context }); });
    assert.deepEqual(receipt.passed, []);
    assert.deepEqual(receipt.unverified, ['full:one', 'full:two']);
    assert.ok(receipt.errors.length);
  }
  for (const processResult of [undefined, { error: null, signal: null, code: '0' }]) {
    const receipt = validateReleaseBin({ report: allPassed, inventory: releaseInventory(), completion: releaseCompletion(expectedContext), processResult, expectedContext });
    assert.deepEqual(receipt.passed, []);
    assert.deepEqual(receipt.unverified, ['full:one', 'full:two']);
    assert.match(receipt.errors.join('\n'), /child process/i);
  }
});

test('release bin uses trusted sidecar attempts to classify JSON-unrun cases without inventing execution', () => {
  const expectedContext = releaseContext();
  const partial = report([spec({ id: 'one', file: '/repo/tests/rendering/a.spec.js' })]);
  const failed = validateReleaseBin({
    report: partial, inventory: releaseInventory(), expectedContext, processResult: cleanProcessResult(),
    completion: releaseCompletion(expectedContext, { attempts: [{ id: 'full:one', status: 'failed', retry: 0 }] }),
  });
  assert.deepEqual(failed.failed, ['full:one']);
  assert.deepEqual(failed.unrun, ['full:two']);
  const unverified = validateReleaseBin({
    report: partial, inventory: releaseInventory(), expectedContext, processResult: cleanProcessResult(),
    completion: releaseCompletion(expectedContext, { attempts: [{ id: 'full:one', status: 'skipped', retry: 0 }] }),
  });
  assert.deepEqual(unverified.unverified, ['full:one']);
  assert.deepEqual(unverified.unrun, ['full:two']);
  const retried = validateReleaseBin({
    report: partial, inventory: releaseInventory(), expectedContext, processResult: cleanProcessResult(),
    completion: releaseCompletion(expectedContext, { attempts: [{ id: 'full:one', status: 'passed', retry: 1 }] }),
  });
  assert.deepEqual(retried.unverified, ['full:one']);
  assert.deepEqual(retried.unrun, ['full:two']);
});

test('release bin marks a retry-zero passed sidecar observation unverified when JSON has no execution result', () => {
  const expectedContext = releaseContext();
  const receipt = validateReleaseBin({
    report: report([spec({ id: 'one', file: '/repo/tests/rendering/a.spec.js' })]),
    inventory: releaseInventory(), expectedContext, processResult: cleanProcessResult(),
    completion: releaseCompletion(expectedContext, { attempts: [{ id: 'full:one', status: 'passed', retry: 0 }] }),
  });
  assert.deepEqual(receipt.passed, []);
  assert.deepEqual(receipt.unverified, ['full:one']);
  assert.deepEqual(receipt.unrun, ['full:two']);
  assert.deepEqual([...receipt.passed, ...receipt.failed, ...receipt.unrun, ...receipt.unverified].sort(), ['full:one', 'full:two']);
});

test('release bin rejects malformed, duplicate, unknown, or zero-attempt sidecars with an exact terminal union', () => {
  const expectedContext = releaseContext();
  const sourceReport = report([passed('one', '/repo/tests/rendering/a.spec.js'), spec({ id: 'two', file: '/repo/tests/rendering/b.spec.js' })]);
  const receipt = validateReleaseBin({
    report: sourceReport, inventory: releaseInventory(), expectedContext, processResult: cleanProcessResult(),
    completion: releaseCompletion(expectedContext, {
      attempts: [{ id: 'full:one', status: 'passed', retry: 0 }, { id: 'full:one', status: 'passed', retry: 0 }, { id: 'full:unknown', status: 'passed', retry: 0 }],
      expectedCaseIds: ['full:one', 'full:one'],
    }),
  });
  assert.deepEqual(receipt.passed, []);
  assert.deepEqual(receipt.unverified, ['full:one']);
  assert.deepEqual(receipt.unrun, ['full:two']);
  assert.equal(receipt.errors.some((line) => /duplicate|unknown|expected/i.test(line)), true);
  assert.deepEqual([...receipt.passed, ...receipt.failed, ...receipt.unrun, ...receipt.unverified].sort(), ['full:one', 'full:two']);
});

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
// The retry-qualification BINDINGS FACTORY (computeRetryQualificationBindings /
// retryQualificationPath) plus its strict portable runner-inputs normalization. Every case here
// injects the inspection/dependency/reader boundary and uses temporary files only: no real git, no
// host Node binary probe, no process spawn, no port, no broker, no timing assertion, no cache IO.
// ---------------------------------------------------------------------------------------------

const qualification = require('../tools/browser-retry-qualification');
const b1Crypto = require('node:crypto');
const { projectDirs } = require('../tools/lib-repo-layout');
// This tree's own CTM project directory (tools/lib-repo-layout.js#projectDirs), for the payload below
// that models the repository's files.
const CTM_DIR = projectDirs().ctm;
// The five runner-input files tools/browser-retry-qualification.js dependencies() reads per directory.
const RUNNER_INPUT_FILES = ['package.json', 'package-lock.json', 'node_modules/.package-lock.json', 'node_modules/playwright/package.json', 'node_modules/playwright/cli.js'];

// A local crypto hash helper. Deliberately NOT named `digest`: an earlier fixture in this file
// shadows that identifier with a string constant, so a helper of that name is not callable here.
function b1ContentDigest(value) { return b1Crypto.createHash('sha256').update(value).digest('hex'); }

// A `dependencies(repoRoot)` payload exactly as `browser-retry-qualification` emits it: Node runtime
// scalars, an absolute Node executable path with its binary hash, and per-file
// [absolute, realpath, digest] tuples whose digests are the content authority.
function runnerInputsJson(repoRoot, { contentDigest = b1ContentDigest('contents'), node = 'v25.2.1' } = {}) {
 // The FIRST declared file carries the caller-supplied content digest so a changed-content / drift
 // simulation actually changes a declared file's content identity. The rest are derived from their
 // own path, so the record stays a realistic mixed-digest payload. The files are the ones
 // tools/browser-retry-qualification.js dependencies() declares: the same five per directory, for the
 // repo root and this tree's CTM project directory (projectDirs). Built at runtime so the export
 // cannot re-spell one directory's `node_modules` onto another's.
  const files = ['', CTM_DIR].flatMap((dir) => RUNNER_INPUT_FILES.map((file) => (dir ? `${dir}/${file}` : file))).map((file, index) => [`${repoRoot}/${file}`, `${repoRoot}/${file}`, index === 0 ? contentDigest : b1ContentDigest(file)]);
  return JSON.stringify({
    node, abi: '141', platform: 'darwin', arch: 'arm64', executable: `${repoRoot}/.memda/node`, binaryHash: b1ContentDigest('node-binary'), files,
  });
}

// A fake inspection boundary returning the same canonical CONTENT identity regardless of which
// worktree LOCATION it was asked about (the real inspection hashes tracked bytes, not paths).
function inspectionAt(repoRoot, overrides = {}) {
  return {
    repoRoot,
    projectRoot: `${repoRoot}/packages/ctm`,
    testRoot: `${repoRoot}/packages/ctm/tests/rendering`,
    cli: `${repoRoot}/node_modules/playwright/cli.js`,
    node: '/usr/bin/node',
    headOid: 'b'.repeat(40),
    sourceTree: 'a'.repeat(40),
    configHash: b1ContentDigest('config'),
    cliHash: b1ContentDigest('cli'),
    packageJsonHash: b1ContentDigest('pkg'),
    playwrightVersion: '1.59.1',
    nodeVersion: 'v25.2.1',
    ...overrides,
  };
}

// Two DISTINCT checkout locations with identical content: the classic outgoing worktree pair.
const CHECKOUT_A = '/tmp/checkout-a';
const CHECKOUT_B = '/tmp/checkout-b';

// Minimal inventory: one bare row and one render-root-prefixed row (same case identity).
function bareInventory() {
  return [{ id: 'full:1', project: 'full', file: 'a.spec.js', title: 'leaf', line: 1, column: 1, expectedStatus: 'passed', titlePath: ['full', 'a.spec.js', 'suite', 'leaf'], retryUnit: null }];
}
function prefixedInventory() {
  return [{ id: 'full:1', project: 'full', file: 'tests/rendering/a.spec.js', title: 'leaf', line: 1, column: 1, expectedStatus: 'passed', titlePath: ['full', 'tests/rendering/a.spec.js', 'suite', 'leaf'], retryUnit: null }];
}

// Injected boundary. `inspection` may be a fixed object or a (callIndex) => object function so a
// case can make the second inspection differ.
function factoryDeps({ repoRoot = CHECKOUT_A, inspection = null, contentDigest = null, lockfile = null } = {}) {
  let inspections = 0;
  return {
    inspectReleaseSource: () => {
      const value = typeof inspection === 'function' ? inspection(inspections) : (inspection || inspectionAt(repoRoot));
      inspections += 1;
      return value;
    },
    inventoryDigest: core.inventoryDigest,
    dependencies: (root) => runnerInputsJson(root, contentDigest === null ? {} : { contentDigest }),
    fingerprintInstalledPlaywright: () => [{ name: 'playwright', files: [{ path: 'lib/runner.js', sha256: b1ContentDigest('installed-runner') }] }],
    sha256FileBounded: (file) => {
      if (lockfile !== null) return lockfile;
      if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('lockfile path must be absolute');
      return b1ContentDigest('lockfile-bytes');
    },
  };
}

test('the same tracked tree and content at two checkout paths yields identical bindings', () => {
  const first = qualification.computeRetryQualificationBindings({ projectRoot: `${CHECKOUT_A}/packages/ctm`, inventory: bareInventory() }, factoryDeps({ repoRoot: CHECKOUT_A }));
  const second = qualification.computeRetryQualificationBindings({ projectRoot: `${CHECKOUT_B}/packages/ctm`, inventory: bareInventory() }, factoryDeps({ repoRoot: CHECKOUT_B }));
  assert.deepEqual(first, second);
 // ...and they name the same cache artifact, so a portable identity is not location-keyed.
  assert.equal(qualification.retryQualificationPath({ bindings: first }), qualification.retryQualificationPath({ bindings: second }));
});

test('changed runner-input content or toolchain invalidates the bindings', () => {
  const options = { projectRoot: `${CHECKOUT_A}/packages/ctm`, inventory: bareInventory() };
  const base = qualification.computeRetryQualificationBindings(options, factoryDeps({}));
  const changedContent = qualification.computeRetryQualificationBindings(options, factoryDeps({ contentDigest: b1ContentDigest('other-contents') }));
  assert.notEqual(changedContent.runnerInputsSha256, base.runnerInputsSha256, 'a changed file content digest must change runnerInputsSha256');
  assert.notEqual(qualification.retryQualificationPath({ bindings: changedContent }), qualification.retryQualificationPath({ bindings: base }));
 // The same content under a DIFFERENT toolchain identity is also a different qualification.
  const otherToolchain = qualification.computeRetryQualificationBindings(options, {
    ...factoryDeps({}),
    dependencies: () => runnerInputsJson(CHECKOUT_A, { node: 'v24.0.0' }),
  });
  assert.notEqual(otherToolchain.runnerInputsSha256, base.runnerInputsSha256);
  assert.equal(otherToolchain.nodeVersion, base.nodeVersion, 'the node version binding comes from inspection, not the runtime record');
});

test('installed package contents bind retry qualification and a within-call rewrite refuses qualification', () => {
  const options = { projectRoot: `${CHECKOUT_A}/packages/ctm`, inventory: bareInventory() };
  const installed = (bytes) => [{ name: 'playwright', files: [{ path: 'lib/runner.js', sha256: b1ContentDigest(bytes) }] }];
  let stableCalls = 0;
  const first = qualification.computeRetryQualificationBindings(options, {
    ...factoryDeps({}),
    fingerprintInstalledPlaywright: ({ projectRoot, hashFile }) => {
      assert.equal(projectRoot, options.projectRoot);
      assert.equal(typeof hashFile, 'function');
      stableCalls += 1;
      return installed('first-runtime');
    },
  });
  assert.equal(stableCalls, 2, 'the actual installed runtime is measured before and after source inspection');
  const changed = qualification.computeRetryQualificationBindings(options, {
    ...factoryDeps({}), fingerprintInstalledPlaywright: () => installed('second-runtime'),
  });
  assert.notEqual(first.runnerInputsSha256, changed.runnerInputsSha256);
  let driftCalls = 0;
  assert.throws(() => qualification.computeRetryQualificationBindings(options, {
    ...factoryDeps({}), fingerprintInstalledPlaywright: () => installed(++driftCalls === 1 ? 'before' : 'after'),
  }), /installed.*drift/i);
  assert.equal(driftCalls, 2);
});

test('content-identity drift and inspection-location drift within one call both throw', () => {
  const options = { projectRoot: `${CHECKOUT_A}/packages/ctm`, inventory: bareInventory() };
 // (a) canonical CONTENT identity changes between the two inspections.
  let contentCall = 0;
  assert.throws(() => qualification.computeRetryQualificationBindings(options, {
    ...factoryDeps({}),
    inspectReleaseSource: () => (contentCall++ === 0 ? inspectionAt(CHECKOUT_A) : inspectionAt(CHECKOUT_A, { configHash: b1ContentDigest('config-2') })),
  }), /identity drifted/);
 // (b) only the LOCATION field (cli) changes: still unstable within one call, so it must throw even
 // though location is never hashed into a binding.
  let locationCall = 0;
  assert.throws(() => qualification.computeRetryQualificationBindings(options, {
    ...factoryDeps({}),
    inspectReleaseSource: () => (locationCall++ === 0
      ? inspectionAt(CHECKOUT_A)
      : inspectionAt(CHECKOUT_A, { cli: `${CHECKOUT_A}/node_modules/playwright/other-cli.js` })),
  }), /identity drifted/);
 // (c) runner-input drift.
  let runnerCall = 0;
  assert.throws(() => qualification.computeRetryQualificationBindings(options, {
    ...factoryDeps({}),
    dependencies: (root) => runnerInputsJson(root, { contentDigest: runnerCall++ === 0 ? b1ContentDigest('contents') : b1ContentDigest('contents-2') }),
  }), /runner inputs drifted/);
});

test('malformed runner-input records are rejected', () => {
  const options = { projectRoot: `${CHECKOUT_A}/packages/ctm`, inventory: bareInventory() };
  const withRaw = (raw) => () => qualification.computeRetryQualificationBindings(options, { ...factoryDeps({}), dependencies: () => raw });
  assert.throws(withRaw('not json'), /not JSON/);
  assert.throws(withRaw('{}'), /node|must be a non-empty string/);
  assert.throws(withRaw(JSON.stringify({ node: 'v25.2.1', abi: '141', platform: 'darwin', arch: 'arm64', executable: '/x/node', binaryHash: 'zz' })), /binaryHash is not a valid digest/);
  assert.throws(withRaw(JSON.stringify({ node: 'v25.2.1', abi: '141', platform: 'darwin', arch: 'arm64', executable: '/x/node', binaryHash: b1ContentDigest('n'), files: [], extra: 1 })), /unknown field/);
 // A file tuple whose path escapes the inspected repository is refused, not silently dropped.
  const escaping = JSON.stringify({ node: 'v25.2.1', abi: '141', platform: 'darwin', arch: 'arm64', executable: '/x/node', binaryHash: b1ContentDigest('n'), files: [['/etc/passwd', '/etc/passwd', b1ContentDigest('p')]] });
  assert.throws(withRaw(escaping), /outside the inspected repository|outside the repository/);
});

test('portable normalization keeps logical roles, drops worktree paths, and is deterministic', () => {
  const first = qualification.normalizeRunnerInputsMetadata(runnerInputsJson(CHECKOUT_A), CHECKOUT_A);
  const second = qualification.normalizeRunnerInputsMetadata(runnerInputsJson(CHECKOUT_B), CHECKOUT_B);
  assert.deepEqual(first, second, 'a different checkout path must not change the normalized record');
  assert.equal(qualification.stableStringify(first), qualification.stableStringify(second));
  assert.equal(first.files.some(([role]) => role.includes(CHECKOUT_A) || role.startsWith('/')), false, 'no absolute/transient path survives');
  assert.equal(first.files.some(([role]) => role === 'node_modules/playwright/cli.js'), true);
 // Duplicate logical roles are refused rather than collapsed.
  const duplicate = JSON.stringify({ node: 'v25.2.1', abi: '141', platform: 'darwin', arch: 'arm64', executable: '/x/node', binaryHash: b1ContentDigest('n'), files: [['/r/a', '/r/a', b1ContentDigest('1')], ['/r/a', '/r/a', b1ContentDigest('2')]] });
  assert.throws(() => qualification.normalizeRunnerInputsMetadata(duplicate, '/r'), /duplicate file role/);
});

test('bounded reader caps allocation, validates its window, and hashes temp files exactly', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bounded-reader-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const small = path.join(dir, 'small.bin');
  const smallBytes = Buffer.from('bounded-reader-payload');
  fs.writeFileSync(small, smallBytes);
  const smallDigest = b1ContentDigest(smallBytes);
  assert.equal(qualification.sha256FileBounded(small), smallDigest, 'the default window hashes the exact bytes');
  assert.equal(qualification.sha256FileBounded(small, { chunkBytes: 1 }), smallDigest, 'a tiny window still hashes the exact bytes');
  assert.equal(qualification.sha256FileBounded(small, { chunkBytes: 1024 * 1024 * 1024 }), smallDigest, 'an oversized window is capped, not allocated');
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1024']) {
    assert.throws(() => qualification.sha256FileBounded(small, { chunkBytes: bad }), /chunkBytes/, String(bad));
  }
  assert.throws(() => qualification.sha256FileBounded('relative/path.bin'), /absolute/);

 // The cap proof needs a file LARGER than the 64 KiB cap: spy the read buffer length to show an
 // oversized option never allocates the whole file.
  const large = path.join(dir, 'large.bin');
  const largeBytes = Buffer.alloc(200 * 1024, 0x61);
  fs.writeFileSync(large, largeBytes);
  const lengths = [];
  const originalReadSync = fs.readSync;
  fs.readSync = (fd, buffer, offset, length) => { lengths.push(buffer.length); return originalReadSync(fd, buffer, offset, length); };
  let largeDigest;
  try { largeDigest = qualification.sha256FileBounded(large, { chunkBytes: 1024 * 1024 * 1024 }); }
  finally { fs.readSync = originalReadSync; }
  assert.equal(largeDigest, b1ContentDigest(largeBytes), 'the large file still hashes exactly');
  assert.equal(lengths.length > 1, true, 'a 200 KiB file is read in more than one bounded chunk');
  assert.equal(lengths.every((length) => length <= 64 * 1024), true, `every read buffer must be <= 64 KiB, saw ${Math.max(...lengths)}`);
});

test('same-size rewrite and atomic path replacement are refused without timing assertions', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 // (a) same-size rewrite of the SAME inode: size/ino/dev are unchanged, so only the timestamp
 // fields can reveal it. The rewrite is performed from a mocked readSync at the end of the
 // first chunk -- a real side effect, not a timing assertion.
  const rewritten = path.join(dir, 'rewritten.bin');
  const rewrittenBytes = Buffer.alloc(128 * 1024, 0x61);
  fs.writeFileSync(rewritten, rewrittenBytes);
  let rewriteDone = false;
  const realReadSync = fs.readSync;
  fs.readSync = (fd, buffer, offset, length, position) => {
    const read = realReadSync(fd, buffer, offset, length, position);
    if (!rewriteDone) {
      rewriteDone = true;
      fs.writeFileSync(rewritten, Buffer.alloc(128 * 1024, 0x62));
 // Force the timestamps forward so the same-size-rewrite signal never depends on clock
 // granularity. This is a controlled state change, not an elapsed-time assertion.
      const future = new Date(Date.now() + 2000);
      fs.utimesSync(rewritten, future, future);
    }
    return read;
  };
  try {
    assert.throws(() => qualification.sha256FileBounded(rewritten, { chunkBytes: 32 * 1024 }), /changed during read/);
  } finally { fs.readSync = realReadSync; }
  assert.equal(rewriteDone, true, 'the same-size rewrite actually happened');

 // (b) atomic replacement: a DIFFERENT inode lands on the pathname after the read. POSIX rename
 // also updates the ctime of the OLD inode the open fd still refers to (its link count changes),
 // so the reader may legitimately refuse at the earlier ctime/mtime identity check instead of
 // reaching the pathname check. Either refusal is correct; the reader is not weakened and no
 // ordering is forced.
  const swapped = path.join(dir, 'swapped.bin');
  const replacement = path.join(dir, 'replacement.bin');
  fs.writeFileSync(swapped, Buffer.alloc(128 * 1024, 0x63));
  fs.writeFileSync(replacement, Buffer.alloc(128 * 1024, 0x64));
  let swapDone = false;
  fs.readSync = (fd, buffer, offset, length, position) => {
    const read = realReadSync(fd, buffer, offset, length, position);
    if (!swapDone) { swapDone = true; fs.renameSync(replacement, swapped); }
    return read;
  };
  try {
    assert.throws(
      () => qualification.sha256FileBounded(swapped, { chunkBytes: 32 * 1024 }),
      /changed during read|no longer names the opened file/,
      'an atomic replacement must be refused by the reader (timestamp identity or pathname identity)',
    );
  } finally { fs.readSync = realReadSync; }
  assert.equal(swapDone, true, 'the atomic replacement actually happened');
});

test('prefix normalization touches only the file token, and dirty/malformed inputs reject', () => {
  const options = { projectRoot: `${CHECKOUT_A}/packages/ctm` };
 // The same case identity handed over bare vs render-root-prefixed digests identically.
  const bare = qualification.computeRetryQualificationBindings({ ...options, inventory: bareInventory() }, factoryDeps({}));
  const prefixed = qualification.computeRetryQualificationBindings({ ...options, inventory: prefixedInventory() }, factoryDeps({}));
  assert.equal(prefixed.inventorySha256, bare.inventorySha256);
 // A title token that literally starts with the prefix is NOT a path and must not be rewritten.
  const titleToken = qualification.computeRetryQualificationBindings({
    ...options,
    inventory: [{ ...prefixedInventory()[0], titlePath: ['full', 'tests/rendering/a.spec.js', 'tests/rendering/literal title'] }],
  }, { ...factoryDeps({}), inventoryDigest: (inventory) => { assert.deepEqual(inventory.cases[0].titlePath, ['full', 'a.spec.js', 'tests/rendering/literal title']); return core.inventoryDigest(inventory); } });
  assert.equal(typeof titleToken.inventorySha256, 'string');
 // Malformed / dirty inputs throw rather than inventing a binding.
  assert.deepEqual([...qualification.QUALIFICATION_BINDINGS].sort(), ['configSha256', 'inventorySha256', 'lockfileSha256', 'nodeVersion', 'playwrightVersion', 'runnerInputsSha256', 'sourceTreeOid']);
  assert.throws(() => qualification.computeRetryQualificationBindings({ inventory: bareInventory() }, factoryDeps({})), /projectRoot/);
  assert.throws(() => qualification.computeRetryQualificationBindings({ ...options, inventory: [] }, factoryDeps({})), /empty/);
  assert.throws(() => qualification.computeRetryQualificationBindings({ ...options, inventory: bareInventory() }, { ...factoryDeps({}), inspectReleaseSource: () => { throw new Error('browser release requires a clean source worktree'); } }), /clean source worktree/);
});

test('release source inspection reads a tracked listing larger than the 1 MiB spawnSync default', (t) => {
  const { inspect } = require('../tools/test-browser-release');
  const { execFileSync } = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-release-large-tree-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const gitIn = (args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
  gitIn(['init', '-q']);
  const dir = path.join(root, 'd'.repeat(180));
  fs.mkdirSync(dir);
  for (let i = 0; i < 6000; i += 1) fs.writeFileSync(path.join(dir, `f${i}`), '');
  gitIn(['add', '-A']);
  gitIn(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--no-verify', '-m', 'large tree']);
  const head = gitIn(['rev-parse', 'HEAD']);
  assert.ok(Buffer.byteLength(gitIn(['ls-tree', '-r', '-z', head])) > 1024 * 1024, 'fixture listing exceeds 1 MiB');
  assert.equal(JSON.parse(inspect(root, head)).bytes.length, 6000);
});

// The runner-input identity reads each project's install AS THE INSPECTED TREE LAYS IT OUT
// (projectDirs), so in the memda-oss layout a changed packages/<x>/package.json changes it too. A
// copy of this tree's own manifests is the fixture, so the test holds in both layouts.
test('runner inputs follow the tree layout, and a project package.json edit changes the identity', (t) => {
  const repoRoot = path.resolve(__dirname, '..');
  const dirs = qualification.runnerInputDirs(repoRoot);
  const ctmDir = require('../tools/lib-repo-layout').projectDirs(repoRoot).ctm;
  assert.ok(dirs.includes(ctmDir), `the CTM project dir (${ctmDir}) is a runner-input dir: ${dirs.join(', ')}`);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-qual-deps-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(root, 'package.json'));
  for (const dir of dirs.filter(Boolean)) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, dir, 'package.json'), path.join(root, dir, 'package.json'));
  }
  assert.deepEqual(qualification.runnerInputDirs(root), dirs, 'the fixture resolves to the same layout as this tree');
  const roles = (raw) => qualification.normalizeRunnerInputsMetadata(raw, root).files.map(([role]) => role);
  const before = qualification.dependencies(root);
  for (const dir of dirs.filter(Boolean)) assert.ok(roles(before).includes(`${dir}/package.json`), `${dir}/package.json is a runner input`);
  const manifest = path.join(root, ctmDir, 'package.json');
  fs.writeFileSync(manifest, `${fs.readFileSync(manifest, 'utf8').trimEnd()}\n\n`);
  const after = qualification.dependencies(root);
  assert.notDeepEqual(
    qualification.normalizeRunnerInputsMetadata(after, root),
    qualification.normalizeRunnerInputsMetadata(before, root),
    'editing the CTM project package.json changes the runner-input identity',
  );
});

// ---------------------------------------------------------------------------
// A cooperative yield is resumable, not a dead end. These are the pure
// pieces of the checkpoint/resume contract; the end-to-end behaviour (a yielded
// run resuming to the same verdict as an uninterrupted one, a stale checkpoint
// being discarded, a partial bin re-running) is driven through runBrowserRelease
// in tests-integration/browser-release-operator-artifacts.test.js.
// ---------------------------------------------------------------------------
test('interruption kinds are distinguished by signal and background posture', () => {
  assert.equal(CHECKPOINT_VERSION, 1);
  assert.equal(interruptionKind('SIGTERM', { CTM_TEST_SLOT_BACKGROUND: '1' }), 'cooperative-yield', 'the wrapper SIGTERMs a background holder on a yield');
  assert.equal(interruptionKind('SIGTERM', {}), 'operator-interruption');
  assert.equal(interruptionKind('SIGINT', { CTM_TEST_SLOT_BACKGROUND: '1' }), 'operator-interruption');
  assert.equal(interruptionKind('SIGHUP', { CTM_TEST_SLOT_BACKGROUND: '1' }), 'operator-interruption');
});

test('the outcome vocabulary names the four cases and never launders an incomplete run', () => {
  const complete = { complete: true, errors: [], result: { failed: [], unverified: [] } };
  assert.equal(releaseOutcome({ manifest: complete, interruption: null, sourceChanged: false }), 'complete-pass');
  assert.equal(releaseOutcome({ manifest: { ...complete, result: { failed: ['full:x'], unverified: [] } }, interruption: null, sourceChanged: false }), 'test-failure');
  assert.equal(releaseOutcome({ manifest: complete, interruption: { kind: 'cooperative-yield', signal: 'SIGTERM' }, sourceChanged: false }), 'cooperative-yield');
  assert.equal(releaseOutcome({ manifest: complete, interruption: { kind: 'operator-interruption', signal: 'SIGINT' }, sourceChanged: false }), 'operator-interruption');
  assert.equal(releaseOutcome({ manifest: complete, interruption: null, sourceChanged: true }), 'source-change');
 // An incomplete run is never reported as a pass or a test failure.
  assert.equal(releaseOutcome({ manifest: { complete: false, errors: [], result: { failed: [], unverified: [] } }, interruption: null, sourceChanged: false }), 'incomplete');
  assert.equal(releaseOutcome({ manifest: { complete: false, errors: ['boom'], result: { failed: [], unverified: [] } }, interruption: null, sourceChanged: false }), 'release-error');
});

test('the bin plan is bound by membership and weight, not by object identity', () => {
  const bins = [{ binId: 'bin-0', files: ['a.spec.js'], caseIds: ['full:a'], weightMs: 10 }, { binId: 'bin-1', files: ['b.spec.js'], caseIds: ['full:b'], weightMs: 20 }];
  assert.equal(samePlannedBins(bins.map((bin) => ({ binId: bin.binId, files: [...bin.files], caseIds: [...bin.caseIds], weightMs: bin.weightMs })), bins), true, 'equal membership and weight resume');
  assert.equal(samePlannedBins([bins[0], { ...bins[1], weightMs: 21 }], bins), false, 'a weight change discards the plan');
  assert.equal(samePlannedBins([bins[0]], bins), false, 'a truncated plan is not the same plan');
  assert.equal(samePlannedBins([{ ...bins[0], caseIds: ['full:x'] }, bins[1]], bins), false, 'a case-membership change discards the plan');
  assert.equal(samePlannedBins([{ ...bins[0], binId: 'bin-1' }, bins[1]], bins), false, 'a bin at the wrong position is not the same plan');
});

// ---------------------------------------------------------------------------
// The nightly's re-entry decision -- extracted into tools/browser-release-core.js so the
// shipped shell loop (tools/nightly-gate.sh#nightly_render_phase) and this test read ONE implementation.
// Only a cooperative yield re-enters the pinned run; every other outcome stops the loop.
// ---------------------------------------------------------------------------
test('only a cooperative yield re-enters the pinned run; every terminal outcome stops', () => {
  assert.equal(core.releaseResumeDecision({ complete: false, outcome: 'cooperative-yield' }).resume, true, 'a cooperative yield resumes the pinned run');
  for (const outcome of ['source-change', 'operator-interruption', 'test-failure', 'release-error', 'incomplete']) {
    const decision = core.releaseResumeDecision({ complete: false, outcome });
    assert.equal(decision.resume, false, `${outcome} never re-enters`);
    assert.equal(decision.reason, outcome);
  }
});

test('a complete run and an unreadable manifest both stop the loop', () => {
  assert.equal(core.releaseResumeDecision({ complete: true, outcome: 'cooperative-yield' }).resume, false, 'a COMPLETE run is never re-entered even if it once yielded');
  assert.equal(core.releaseResumeDecision({ complete: true, outcome: 'complete-pass' }).reason, 'run is complete');
  assert.equal(core.releaseResumeDecision(null).resume, false, 'a missing manifest stops the loop rather than spinning');
  assert.equal(core.releaseResumeDecision(undefined).reason, 'no manifest');
  assert.equal(core.releaseResumeDecision({ complete: false }).reason, 'incomplete', 'an outcome-less incomplete run is not a yield');
});

// ---------------------------------------------------------------------------
// The THIRD resumable case. On a busy host the release's broker admission can expire
// (exit 3, "[with-test-slots] admission expired after 120s") BEFORE tools/test-browser-release.js ever
// starts -- and the release creates its own artifact root (it refuses one that already exists), so
// "rc 3, no manifest, no artifact root" means nothing ran and nothing was lost. The nightly used to
// read that "no manifest" and end the render phase unmeasured
// (~/.cache/ctm-memda/<run>/render-phase.out). Every neighbouring case
// still stops: an rc other than 3 is not an admission outcome, and an artifact root without a
// manifest means the release STARTED and did not finish cleanly (never silently restarted).
// ---------------------------------------------------------------------------
test('an attempt that exited 3 with no manifest and no artifact root was never admitted and re-enters', () => {
  const decision = core.releaseResumeDecision(null, { status: 3, artifactRootExists: false });
  assert.equal(decision.resume, true, 'rc 3 with no manifest and no artifact root never obtained its reservation');
  assert.equal(decision.reason, 'never admitted');
  assert.equal(core.releaseResumeDecision(undefined, { status: 3, artifactRootExists: false }).resume, true, 'an unreadable manifest file reads as null too');
});

test('every other no-manifest case still stops', () => {
  const withRoot = core.releaseResumeDecision(null, { status: 3, artifactRootExists: true });
  assert.equal(withRoot.resume, false, 'an artifact root without a manifest means the release started and did not finish cleanly');
  assert.equal(withRoot.reason, 'no manifest');
  for (const status of [0, 1, 2, 124, 137]) {
    assert.equal(core.releaseResumeDecision(null, { status, artifactRootExists: false }).resume, false, `rc ${status} is not an admission outcome`);
  }
  assert.equal(core.releaseResumeDecision(null, { status: 3 }).resume, false, 'a caller that cannot say the artifact root does not exist gets the safe stop');
  assert.equal(core.releaseResumeDecision(null, { status: '3', artifactRootExists: false }).resume, false, 'the status is the NUMBER exit code the shell passes, not a string');
});

test('the one-argument decision is byte-for-byte the earlier behavior', () => {
  assert.equal(core.releaseResumeDecision(null).resume, false);
  assert.equal(core.releaseResumeDecision(null).reason, 'no manifest');
  assert.equal(core.releaseResumeDecision(undefined).resume, false, 'a missing manifest still stops the loop rather than spinning');
  assert.equal(core.releaseResumeDecision({ complete: false, outcome: 'cooperative-yield' }).resume, true, 'a cooperative yield still resumes');
});

test('a complete manifest stops even when the attempt exited 3 with no artifact root', () => {
  const decision = core.releaseResumeDecision({ complete: true, outcome: 'complete-pass' }, { status: 3, artifactRootExists: false });
  assert.equal(decision.resume, false, 'the attempt status is only consulted when there is NO manifest; a complete run is never re-entered');
  assert.equal(decision.reason, 'run is complete');
});
