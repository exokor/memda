'use strict';

// Bins are packed by recorded duration, a bin's global timeout covers its own
// weight, and the weights a plan was packed with are recorded so verification
// rebuilds the same bins. Case-count packing can put most of a bin's window in
// deliberate idle-soak tests, so a heavy 1-worker bin can time out at
// Playwright's globalTimeout with zero failures.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const core = require('../tools/browser-release-core');
const { verifyStoredBinPlan, validateStoredBrowserRelease, resolveDurationStore, runBrowserRelease } = require('../tools/test-browser-release');
const { defaultDurationStorePath, readBrowserDurationHistory, recordBrowserDurations } = require('../tools/browser-duration-history');
const { ReleaseCompletionReporter } = require('../packages/ctm/tests/rendering/helpers/release-completion-reporter');

const TEST_ROOT = '/repo/tests/rendering';

// --- fixtures ---------------------------------------------------------------
function inventoryOf(files) {
  const specs = [];
  for (const [file, count] of Object.entries(files)) {
    for (let index = 0; index < count; index += 1) {
      specs.push({
        id: `${file}#${index}`, file: `${TEST_ROOT}/${file}`, title: `${file} case ${index}`, line: index + 1, column: 1,
        tests: [{ projectName: 'full', projectId: 'full', expectedStatus: 'passed', results: [] }],
      });
    }
  }
  return core.parseBrowserInventory({ config: { rootDir: TEST_ROOT }, errors: [], suites: [{ title: 'root', specs, suites: [] }] }, { testRoot: TEST_ROOT });
}

// Release weights: one file held a long deliberate idle soak, and the
// case-count packer put every heavy file in the same bin.
function nightOneFiles() {
  const files = {
    'blank-tab-long-idle.spec.js': 3,
    'blank-tab-worker-saturation.spec.js': 3,
    'blank-tab-real-click.spec.js': 3,
    'cell-validation.spec.js': 3,
  };
  for (let index = 0; index < 15; index += 1) files[`small-${String(index).padStart(2, '0')}.spec.js`] = 3;
  return files;
}
const NIGHT_ONE_WEIGHTS = {
  files: {
    'blank-tab-long-idle.spec.js': 520234,
    'blank-tab-worker-saturation.spec.js': 109410,
    'blank-tab-real-click.spec.js': 66746,
    'cell-validation.spec.js': 150529,
    ...Object.fromEntries(Array.from({ length: 15 }, (_value, index) => [`small-${String(index).padStart(2, '0')}.spec.js`, 10000])),
  },
  medianCaseMs: 2526,
};
const HEAVY_BLANK_TAB_FILES = ['blank-tab-long-idle.spec.js', 'blank-tab-real-click.spec.js', 'blank-tab-worker-saturation.spec.js'];
function binIndexOf(bins, file) { return bins.findIndex((bin) => bin.files.includes(file)); }
function weightOfFiles(files, weights) { return files.reduce((sum, file) => sum + (weights.files[file] ?? 0), 0); }
function storedPlan(inventory, weights) {
  const bins = core.buildWholeFileBins(inventory, { weights });
  return {
    inventoryDigest: core.inventoryDigest(inventory),
    inventoryCount: inventory.cases.length,
    binsPlanned: bins.length,
    binWeights: weights ? { files: weights.files, medianCaseMs: weights.medianCaseMs, source: '/tmp/browser-file-durations.json' } : null,
    bins: bins.map((bin, index) => ({
      binId: `bin-${index}`, files: bin.files, caseIds: bin.caseIds,
      ...(bin.weightMs === undefined ? {} : { weightMs: bin.weightMs, globalTimeoutMs: core.binGlobalTimeoutMs(bin.weightMs) }),
    })),
  };
}

// --- unweighted bins unchanged -----------------------------------------------
test('a null weight set reproduces today\'s case-count bins byte for byte', () => {
  const inventory = inventoryOf({ 'a.spec.js': 3, 'b.spec.js': 2 });
  const today = core.buildWholeFileBins(inventory, { maxCases: 2 });
  assert.deepEqual(today.map((bin) => ({ files: bin.files, caseIds: bin.caseIds, oversized: bin.oversized })), [
    { files: ['a.spec.js'], caseIds: ['full:a.spec.js#0', 'full:a.spec.js#1', 'full:a.spec.js#2'], oversized: true },
    { files: ['b.spec.js'], caseIds: ['full:b.spec.js#0', 'full:b.spec.js#1'], oversized: false },
  ]);
  assert.deepEqual(core.buildWholeFileBins(inventory, { maxCases: 2, weights: null }), today);
  assert.deepEqual(core.buildWholeFileBins(inventory, { maxCases: 2, weights: undefined }), today);
 // A budget is meaningless without weights: it can never change the unweighted plan.
  assert.deepEqual(core.buildWholeFileBins(inventory, { maxCases: 2, weights: null, binBudgetMs: 1 }), today);
 // The unweighted path is not the old plan plus zeroed weights: it stays clean.
  for (const bin of today) assert.equal(Object.hasOwn(bin, 'weightMs'), false);

  const night = inventoryOf(nightOneFiles());
  const unweighted = core.buildWholeFileBins(night);
  assert.equal(binIndexOf(unweighted, 'blank-tab-long-idle.spec.js'), binIndexOf(unweighted, 'blank-tab-worker-saturation.spec.js'));
  assert.equal(binIndexOf(unweighted, 'blank-tab-real-click.spec.js'), binIndexOf(unweighted, 'blank-tab-long-idle.spec.js'));
  assert.equal(weightOfFiles(unweighted[0].files, NIGHT_ONE_WEIGHTS), 966919);
});

// --- weighted bins split heavy files --------------------------------------------
test('night-1 weights split the soak files and keep every multi-file bin under its budget', () => {
  const inventory = inventoryOf(nightOneFiles());
  const bins = core.buildWholeFileBins(inventory, { weights: NIGHT_ONE_WEIGHTS });
  const indexes = new Set(HEAVY_BLANK_TAB_FILES.map((file) => binIndexOf(bins, file)));
  assert.ok(indexes.size >= 2, `the three blank-tab files must not share one bin: ${JSON.stringify(bins.map((bin) => bin.files))}`);
  for (const file of HEAVY_BLANK_TAB_FILES) assert.ok(binIndexOf(bins, file) >= 0, `${file} must be owned`);
  assert.ok(bins.filter((bin) => bin.files.length > 1).every((bin) => bin.weightMs <= core.DEFAULT_BIN_BUDGET_MS),
    JSON.stringify(bins.map((bin) => [bin.files, bin.weightMs])));
 // Every bin's global timeout covers its own weight, which is the whole point.
  assert.ok(bins.every((bin) => bin.weightMs <= core.binGlobalTimeoutMs(bin.weightMs)));
  assert.deepEqual(core.verifyWholeFileBins(inventory, bins).errors, []);
 // Deterministic for the same inputs, including a re-read of the same store.
  assert.deepEqual(core.buildWholeFileBins(inventory, { weights: structuredClone(NIGHT_ONE_WEIGHTS) }), bins);
 // A file with no recorded duration is weighed by case count, never dropped.
  const uncovered = inventoryOf({ 'unknown.spec.js': 4 });
  const unknown = core.buildWholeFileBins(uncovered, { weights: { files: {}, medianCaseMs: 1000 } });
  assert.deepEqual(unknown.map((bin) => [bin.files, bin.weightMs]), [[['unknown.spec.js'], 4000]]);
});

// --- bin global timeout ---------------------------------------------------------
test('a bin global timeout is max(1200000, 2 x weight) and a single 816 s file gets 1632000', () => {
  assert.equal(core.binGlobalTimeoutMs(816000), 1632000);
  assert.equal(core.binGlobalTimeoutMs(600000), 1200000);
  assert.equal(core.binGlobalTimeoutMs(0), 1200000);
  assert.equal(core.binGlobalTimeoutMs(600001), 1200002);
  assert.throws(() => core.binGlobalTimeoutMs(-1), /weight/i);
  assert.throws(() => core.binGlobalTimeoutMs('816000'), /weight/i);

  const inventory = inventoryOf({ 'unified-history-scroll.spec.js': 2, 'light.spec.js': 1 });
  const bins = core.buildWholeFileBins(inventory, { weights: { files: { 'unified-history-scroll.spec.js': 816000 }, medianCaseMs: 2526 } });
  const heavy = bins.find((bin) => bin.files.includes('unified-history-scroll.spec.js'));
  assert.deepEqual(heavy.files, ['unified-history-scroll.spec.js']);
  assert.equal(heavy.oversized, true);
  assert.equal(heavy.weightMs, 816000);
  assert.equal(core.binGlobalTimeoutMs(heavy.weightMs), 1632000);
});

// --- stored-plan verification ---------------------------------------------------
test('stored-plan verification accepts a weighted manifest and rejects tampered weights', () => {
  const inventory = inventoryOf(nightOneFiles());
  const manifest = storedPlan(inventory, NIGHT_ONE_WEIGHTS);
  assert.deepEqual(verifyStoredBinPlan(inventory, manifest).errors, []);

 // A weight that would repack the night is refused.
  const reweighted = structuredClone(manifest);
  reweighted.binWeights.files['blank-tab-long-idle.spec.js'] = 1000;
  assert.notDeepEqual(verifyStoredBinPlan(inventory, reweighted).errors, []);

 // A weight that is recorded inconsistently with the plan is refused.
  const inconsistent = structuredClone(manifest);
  inconsistent.bins[0].weightMs += 1;
  assert.match(verifyStoredBinPlan(inventory, inconsistent).errors.join('\n'), /weight or global timeout is invalid/);
  const wrongTimeout = structuredClone(manifest);
  wrongTimeout.bins[0].globalTimeoutMs = 600000;
  assert.match(verifyStoredBinPlan(inventory, wrongTimeout).errors.join('\n'), /weight or global timeout is invalid/);
  const missing = structuredClone(manifest);
  delete missing.bins[0].weightMs;
  assert.match(verifyStoredBinPlan(inventory, missing).errors.join('\n'), /weight or global timeout is missing/);
 // A weighted plan may not silently drop the weights it was packed with.
  const stripped = structuredClone(manifest);
  stripped.binWeights = null;
  assert.match(verifyStoredBinPlan(inventory, stripped).errors.join('\n'), /weight or global timeout is invalid/);

 // A malformed weight set is refused as weights, not read as "no history".
  for (const bad of [
    { files: { 'a.spec.js': 0 }, medianCaseMs: 2526, source: '/tmp/store.json' },
    { files: { 'a.spec.js': Number.NaN }, medianCaseMs: 2526, source: '/tmp/store.json' },
    { files: {}, medianCaseMs: 'x', source: '/tmp/store.json' },
    { files: {}, medianCaseMs: 2526, source: '' },
    { files: [], medianCaseMs: 2526, source: '/tmp/store.json' },
  ]) {
    const tampered = { ...structuredClone(manifest), binWeights: bad };
    assert.match(verifyStoredBinPlan(inventory, tampered).errors.join('\n'), /weights are invalid/, JSON.stringify(bad));
  }

 // Legacy (pre-weight) and unweighted manifests keep verifying.
  const legacy = storedPlan(inventory, null);
  assert.deepEqual(verifyStoredBinPlan(inventory, legacy).errors, []);
});

// --- duration history -----------------------------------------------------------
function executionReport(rootDir, files) {
  const specs = [];
  for (const [file, results] of Object.entries(files)) {
    specs.push({
      id: file, file: `${rootDir}/${file}`, title: file, line: 1, column: 1,
      tests: [{ projectName: 'full', projectId: 'full', expectedStatus: 'passed', results }],
    });
  }
  return { config: { rootDir }, errors: [], suites: [{ title: 'root', specs, suites: [] }] };
}
function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'browser-durations-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('durations are recorded only for files whose every result passed', (t) => {
  const dir = tempDir(t);
  const store = path.join(dir, 'nested', 'browser-file-durations.json');
  const outcome = recordBrowserDurations(store, executionReport(TEST_ROOT, {
    'clean.spec.js': [{ status: 'passed', retry: 0, duration: 1000 }, { status: 'passed', retry: 0, duration: 2000 }],
    'failed.spec.js': [{ status: 'passed', retry: 0, duration: 500 }, { status: 'failed', retry: 0, duration: 300 }],
    'timeout.spec.js': [{ status: 'passed', retry: 0, duration: 400 }, { status: 'timedOut', retry: 0, duration: 600 }],
    'interrupted.spec.js': [{ status: 'interrupted', retry: 0, duration: 600 }],
    'skipped.spec.js': [{ status: 'skipped', retry: 0, duration: 0 }],
    'unmeasured.spec.js': [{ status: 'passed', retry: 0 }],
  }), { testRoot: TEST_ROOT });

  assert.deepEqual(outcome, { ok: true, recorded: ['clean.spec.js'], store });
  const history = readBrowserDurationHistory(store);
  assert.deepEqual(history, { files: { 'clean.spec.js': 3000 }, medianCaseMs: 1500 });
  assert.equal(fs.statSync(store).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(store)), ['browser-file-durations.json']);
});

test('the store keeps the last five totals per file and the last 500 case durations', (t) => {
  const dir = tempDir(t);
  const store = path.join(dir, 'browser-file-durations.json');
  for (const duration of [100, 200, 300, 400, 500, 600, 700]) {
    recordBrowserDurations(store, executionReport(TEST_ROOT, { 'a.spec.js': [{ status: 'passed', retry: 0, duration }] }), { testRoot: TEST_ROOT });
  }
 // The median of the last five samples, not of the whole history.
  assert.equal(readBrowserDurationHistory(store).files['a.spec.js'], 500);

  const cases = Array.from({ length: 501 }, (_value, index) => ({ status: 'passed', retry: 0, duration: index + 1 }));
  const wide = path.join(dir, 'wide.json');
  recordBrowserDurations(wide, executionReport(TEST_ROOT, { 'wide.spec.js': cases }), { testRoot: TEST_ROOT });
 // Durations 1..501 capped to the last 500 (2..501) put the median at 251.5.
  assert.equal(readBrowserDurationHistory(wide).medianCaseMs, 251.5);
  assert.equal(readBrowserDurationHistory(wide).files['wide.spec.js'], 501 * 502 / 2);
});

test('an unusable report or store is no history and never a written store', (t) => {
  const dir = tempDir(t);
  const store = path.join(dir, 'browser-file-durations.json');
  const report = executionReport(TEST_ROOT, { 'a.spec.js': [{ status: 'passed', retry: 0, duration: 10 }] });
  assert.deepEqual(recordBrowserDurations(store, report, { testRoot: '/other/tests/rendering' }), { ok: false, reason: 'execution report is malformed or from another test root' });
  assert.deepEqual(recordBrowserDurations(store, null, { testRoot: TEST_ROOT }), { ok: false, reason: 'execution report is not an object' });
  assert.equal(fs.existsSync(store), false);

  assert.equal(readBrowserDurationHistory(store), null);
  for (const body of ['not json', '{"schema":1,"files":{"a.spec.js":[0]},"caseDurations":[1]}', '{"schema":2,"files":{},"caseDurations":[1]}', '{"schema":1,"files":[],"caseDurations":[1]}', '[]']) {
    fs.writeFileSync(store, body);
    assert.equal(readBrowserDurationHistory(store), null, body);
  }
 // A store the recorder cannot read is replaced by a well-formed one, not merged blindly.
  fs.writeFileSync(store, 'not json');
  recordBrowserDurations(store, report, { testRoot: TEST_ROOT });
  assert.deepEqual(readBrowserDurationHistory(store).files, { 'a.spec.js': 10 });
});

test('the default duration store is a private file outside the repository', () => {
  const store = defaultDurationStorePath();
  assert.equal(path.isAbsolute(store), true);
  assert.equal(path.basename(store), 'browser-file-durations.json');
  assert.match(store, /[/\\]\.cache[/\\]ctm-memda-test-results[/\\]/);
});

// --- runner wiring ----------------------------------------------------------
function identity(root) {
  return {
    repoRoot: root, projectRoot: root, testRoot: root,
    headOid: 'a'.repeat(40), sourceTree: 'b'.repeat(40), cli: path.join(root, 'cli.js'), config: path.join(root, 'config.js'),
    cliHash: 'c', configHash: 'd', packageJsonHash: 'e', playwrightVersion: '1', node: process.execPath, nodeVersion: process.version,
  };
}
const RELEASE_FILES = { 'alpha.spec.js': ['a1', 'a2'], 'beta.spec.js': ['b1', 'b2'], 'gamma.spec.js': ['g1', 'g2'] };
const RELEASE_DURATIONS = {
  'alpha.spec.js': [300000, 400000],
  'beta.spec.js': [200000, 200000],
  'gamma.spec.js': [5000, 5000],
};
// The runner hands Playwright one literal file regex per bin member.
function requestedFiles(args, root) {
  return args.map((arg) => /^\^(.*)\$$/.exec(arg)).filter(Boolean)
    .map((match) => path.relative(root, match[1].replace(/\\(.)/g, '$1')).split(path.sep).join('/'));
}
function executeRelease(root, envs) {
  return async (_command, args, runOptions) => {
    const requested = requestedFiles(args, root);
    const listed = args.includes('--list');
 // Discovery lists the whole inventory; a bin's rediscovery lists only its files.
    const files = requested.length ? requested : Object.keys(RELEASE_FILES);
    const specs = files.flatMap((file) => RELEASE_FILES[file].map((id, index) => ({
      id: `${file}#${id}`, file: path.join(root, file), title: `${file} case ${index}`, line: index + 1, column: 1,
      tests: [{
        projectName: 'full', projectId: 'full', expectedStatus: 'passed',
        results: listed ? [] : [{ status: 'passed', retry: 0, errors: [], duration: RELEASE_DURATIONS[file][index] }],
      }],
    })));
    fs.writeFileSync(runOptions.outputFile, JSON.stringify({ config: { rootDir: root }, errors: [], suites: [{ title: 'root', specs, suites: [] }] }));
    if (listed) return { error: null, signal: null, code: 0 };
    envs.push(runOptions.env.CTM_RENDER_GLOBAL_TIMEOUT_MS);
    const context = JSON.parse(runOptions.env.CTM_BROWSER_RELEASE_REPORTER_CONTEXT);
    const reporter = new ReleaseCompletionReporter(context);
    const testCases = specs.map((spec) => ({ id: spec.id, parent: { project: () => ({ name: 'full' }) } }));
    reporter.onBegin({ rootDir: root }, { allTests: () => testCases });
    for (const testCase of testCases) reporter.onTestEnd(testCase, { status: 'passed', retry: 0 });
    reporter.onEnd({ status: 'passed' });
    reporter.onExit();
    return { error: null, signal: null, code: 0 };
  };
}

test('the runner records the weights it packed with, extends each heavy bin timeout, and re-verifies', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'browser-weighted-release-')));
  const artifactRoot = path.join(fs.realpathSync(os.tmpdir()), `browser-weighted-artifacts-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const store = path.join(root, 'browser-file-durations.json');
  const source = identity(root);
  fs.writeFileSync(source.cli, '');
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(artifactRoot, { recursive: true, force: true }); });
 // One heavy file alone in its bin, everything else light.
  const seeded = { schema: 1, files: { 'alpha.spec.js': [816000], 'beta.spec.js': [400000], 'gamma.spec.js': [10000] }, caseDurations: [816000, 400000, 10000] };
  fs.writeFileSync(store, `${JSON.stringify(seeded)}\n`);

  const envs = [];
  const result = await runBrowserRelease({
    artifactRoot, durationStore: store, reservation: { processRegistries: [] },
    inspectSource: () => ({ ...source }), execute: executeRelease(root, envs),
  });
  assert.equal(result.ok, true, JSON.stringify({ errors: result.errors, manifest: result.manifest }, null, 2));
  const manifest = result.manifest;
  assert.deepEqual(manifest.binWeights, { files: { 'alpha.spec.js': 816000, 'beta.spec.js': 400000, 'gamma.spec.js': 10000 }, medianCaseMs: 400000, source: store });
  assert.deepEqual(manifest.bins.map((bin) => bin.files), [['alpha.spec.js'], ['beta.spec.js', 'gamma.spec.js']]);
  for (const record of manifest.bins) assert.equal(record.globalTimeoutMs, core.binGlobalTimeoutMs(record.weightMs));
  assert.deepEqual(manifest.bins.map((bin) => bin.globalTimeoutMs), [1632000, 1200000]);
 // Each bin's own child is told the timeout its weight needs.
  assert.deepEqual(envs, manifest.bins.map((bin) => String(bin.globalTimeoutMs)));

  const valid = validateStoredBrowserRelease({ manifestPath: result.manifestPath, expectedHeadOid: source.headOid, expectedSourceTree: source.sourceTree });
  assert.equal(valid.ok, true, JSON.stringify(valid, null, 2));
 // Tampered stored weights cannot re-verify against the recorded plan.
  const stored = JSON.parse(fs.readFileSync(result.manifestPath, 'utf8'));
  stored.binWeights.files['alpha.spec.js'] = 1000;
  fs.writeFileSync(result.manifestPath, JSON.stringify(stored));
  assert.equal(validateStoredBrowserRelease({ manifestPath: result.manifestPath, expectedHeadOid: source.headOid, expectedSourceTree: source.sourceTree }).ok, false);

 // Each bin's own execution report fed the store.
  const history = readBrowserDurationHistory(store);
  assert.deepEqual(history.files, { 'alpha.spec.js': 758000, 'beta.spec.js': 400000, 'gamma.spec.js': 10000 });
  assert.equal(history.medianCaseMs, 200000);
});

test('a run without history packs as today, records itself and verifies', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'browser-unweighted-release-')));
  const artifactRoot = path.join(fs.realpathSync(os.tmpdir()), `browser-unweighted-artifacts-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const store = path.join(root, 'browser-file-durations.json');
  const source = identity(root);
  fs.writeFileSync(source.cli, '');
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(artifactRoot, { recursive: true, force: true }); });

  const envs = [];
  const result = await runBrowserRelease({
    artifactRoot, durationStore: store, reservation: { processRegistries: [] },
    inspectSource: () => ({ ...source }), execute: executeRelease(root, envs),
  });
  assert.equal(result.ok, true, JSON.stringify({ errors: result.errors }, null, 2));
  assert.equal(result.manifest.binWeights, null);
  assert.deepEqual(result.manifest.bins.map((bin) => [bin.files, bin.weightMs, bin.globalTimeoutMs]),
    [[['alpha.spec.js', 'beta.spec.js', 'gamma.spec.js'], 0, 1200000]]);
  assert.deepEqual(envs, ['1200000']);
  const valid = validateStoredBrowserRelease({ manifestPath: result.manifestPath, expectedHeadOid: source.headOid, expectedSourceTree: source.sourceTree });
  assert.equal(valid.ok, true, JSON.stringify(valid, null, 2));
 // The run that had no history still records its own measurements for the next one.
  assert.deepEqual(readBrowserDurationHistory(store).files, { 'alpha.spec.js': 700000, 'beta.spec.js': 400000, 'gamma.spec.js': 10000 });
});

test('a relative duration store path is refused before any bin runs', async () => {
  await assert.rejects(
    runBrowserRelease({ durationStore: 'relative/browser-file-durations.json', reservation: { processRegistries: [] }, inspectSource: () => ({}) }),
    /duration store must be an absolute path/);
});

// --- hermeticity: only the CLI owns the operator's store ---------------------
test('a library caller with no store option reads no history and records nothing', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'browser-nostore-release-')));
  const artifactRoot = path.join(fs.realpathSync(os.tmpdir()), `browser-nostore-artifacts-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const source = identity(root);
  fs.writeFileSync(source.cli, '');
 // os.homedir() reads HOME at call time, so this is the home a default store
 // path would resolve to for this run.
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(artifactRoot, { recursive: true, force: true });
  });
 // Seed that home's default store with a weight that would visibly repack the
 // run: a caller with no store option must neither read it nor append to it.
  const operatorStore = path.join(home, '.cache', 'ctm-memda-test-results', 'browser-file-durations.json');
  fs.mkdirSync(path.dirname(operatorStore), { recursive: true });
  const seeded = `${JSON.stringify({ schema: 1, files: { 'alpha.spec.js': [816000] }, caseDurations: [816000] })}\n`;
  fs.writeFileSync(operatorStore, seeded);

  const envs = [];
  const result = await runBrowserRelease({
    artifactRoot, reservation: { processRegistries: [] },
    inspectSource: () => ({ ...source }), execute: executeRelease(root, envs),
  });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.manifest.binWeights, null);
 // Today's case-count packing, not the seeded weight: alpha is not alone at 816 s.
  assert.deepEqual(result.manifest.bins.map((bin) => [bin.files, bin.weightMs, bin.globalTimeoutMs]),
    [[['alpha.spec.js', 'beta.spec.js', 'gamma.spec.js'], 0, 1200000]]);
  assert.deepEqual(envs, ['1200000']);
 // Nothing read it and nothing wrote it: the operator's history is byte-identical.
  assert.equal(fs.readFileSync(operatorStore, 'utf8'), seeded);
  assert.deepEqual(fs.readdirSync(path.dirname(operatorStore)), ['browser-file-durations.json']);
});

test('resolveDurationStore gives a library caller no store and the CLI the operator default', () => {
  assert.equal(resolveDurationStore({}, {}, {}), null);
  assert.equal(resolveDurationStore({}, {}, { cli: false }), null);
  assert.equal(resolveDurationStore({}, { CTM_BROWSER_DURATION_STORE: undefined }, {}), null);
  assert.equal(resolveDurationStore({ durationStore: null }, {}, {}), null);
  assert.equal(resolveDurationStore({ durationStore: '/tmp/durations/a.json' }, {}, {}), '/tmp/durations/a.json');
  assert.equal(resolveDurationStore({}, { CTM_BROWSER_DURATION_STORE: '/tmp/durations/b.json' }, {}), '/tmp/durations/b.json');
  assert.equal(resolveDurationStore({ durationStore: '/tmp/durations/a.json' }, { CTM_BROWSER_DURATION_STORE: '/tmp/durations/b.json' }, {}), '/tmp/durations/a.json');
 // Only the CLI entry falls back to the operator's real cache path.
  assert.equal(resolveDurationStore({}, {}, { cli: true }), defaultDurationStorePath());
  assert.equal(resolveDurationStore({}, { CTM_BROWSER_DURATION_STORE: '/tmp/durations/b.json' }, { cli: true }), '/tmp/durations/b.json');
  for (const bad of ['relative/store.json', '', 42, {}]) {
    assert.throws(() => resolveDurationStore({ durationStore: bad }, {}, {}), /duration store must be an absolute path/, JSON.stringify(bad));
    assert.throws(() => resolveDurationStore({}, { CTM_BROWSER_DURATION_STORE: bad }, { cli: true }), /duration store must be an absolute path/, JSON.stringify(bad));
  }
});
