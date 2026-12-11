'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  EXCLUDED_CASES, classifyShard, countCases, countCasesByFile, partitionFiles, resolveShardCount, resolveShardBudgetMs, formatReceiptAge, runSelectedBrowser,
  parsePsFootprint, defaultFootprintSample, createFootprintSampler, parsePsTree, footprintForTree, failedFilesFromRun, main,
} = require('../tools/test-browser-selection');

const { HostSlotBroker } = require('../tools/test-slot-broker');
const { descriptorFromGrant, encodeDescriptor } = require('../tools/test-slot-delegation');

const tmpDirs = [];
const mockInventories = new Map();
const { escapePlaywrightFileRegex } = require('../tools/browser-release-core');
const selectorsFor = (root, files) => files.map(file => escapePlaywrightFileRegex(path.resolve(root, file)));
// The inherited reservation: a real stamped lease on a private broker dir, so validateDescriptor accepts it.
const RESOURCE = { cpuSlots: 2, memoryBytes: 1536 * 1024 * 1024 };
let heldLease = null;
let encodedReservation = null;
let savedLedgerEnv;
test.before(async () => {
 // No test in this file may ever write the real machine flake store.
  savedLedgerEnv = process.env.CTM_TEST_FLAKY_LEDGER_PATH;
  const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sel-shards-ledger-default-'));
  tmpDirs.push(ledgerDir);
  process.env.CTM_TEST_FLAKY_LEDGER_PATH = path.join(ledgerDir, 'flake-events.jsonl');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sel-shards-broker-')));
  tmpDirs.push(dir);
  const broker = new HostSlotBroker({ dir, capacity: 4, memoryBudgetBytes: 8 * 1024 ** 3 });
  const lease = await broker.acquire({ phase: 'sel-shards-fixture', resource: RESOURCE });
  heldLease = lease;
  encodedReservation = encodeDescriptor(descriptorFromGrant({ dir, grant: { granted: 1, slots: [lease], resource: lease.resource, release: lease.release }, owner: lease.records[0].record }));
});
test.after(() => {
  if (savedLedgerEnv === undefined) delete process.env.CTM_TEST_FLAKY_LEDGER_PATH; else process.env.CTM_TEST_FLAKY_LEDGER_PATH = savedLedgerEnv;
  try {
    if (heldLease) heldLease.release();
  } finally {
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A granting admission double: resolves at once with a lease whose release() is counted.
function grantingAcquire() {
  const state = { calls: [], releases: 0 };
  state.acquire = async (request) => { state.calls.push(request); return { release: () => { state.releases += 1; return true; } }; };
  return state;
}

function makeProject(counts) {
  const repoRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sel-shards-project-')));
  const root = path.join(repoRoot, require('../tools/lib-repo-layout.js').projectDirs(path.resolve(__dirname, '..')).ctm);
  fs.mkdirSync(root, { recursive: true });
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sel-shards-artifacts-')));
  tmpDirs.push(repoRoot, parent);
  fs.mkdirSync(path.join(root, 'tests', 'rendering'), { recursive: true });
  const pw = path.join(root, 'node_modules', 'playwright');
  fs.mkdirSync(pw, { recursive: true });
  fs.writeFileSync(path.join(pw, 'package.json'), JSON.stringify({ name: 'playwright', bin: { playwright: 'cli.js' } }));
  fs.writeFileSync(path.join(pw, 'cli.js'), '');
  const files = [];
  for (const name of Object.keys(counts)) {
    fs.writeFileSync(path.join(root, 'tests', 'rendering', name), '');
    files.push(`tests/rendering/${name}`);
  }
  const report = { errors: [], config: { rootDir: path.join(root, 'tests', 'rendering') }, suites: Object.entries(counts).map(([name, n]) => ({
    file: name, specs: [], suites: [{ specs: Array.from({ length: n }, (_, i) => ({
      id: `${name}-${i}`, title: i === 0 ? 'chip › shows' : `case ${i}`, file: name, line: i + 1, column: 1,
      tests: [{ projectName: 'full', projectId: 'full', expectedStatus: 'passed', results: [] }],
    })), suites: [] }],
  })) };
  mockInventories.set(root, report);
  return { root, repoRoot, parent, files, discover: () => JSON.stringify(report) };
}

function persistedPlan(dispositions, overrides = {}) {
  return { version: 1, changes: [], uncertainty: [], snapshot: {
    base: 'HEAD', target: 'HEAD', mode: 'worktree', includes: ['committed', 'staged', 'unstaged', 'untracked'],
  }, dispositions, ...overrides };
}

function readManifest(parent) {
  const dir = fs.readdirSync(parent).find((n) => n.startsWith('ctm-browser-selected-'));
  return JSON.parse(fs.readFileSync(path.join(parent, dir, 'manifest.json'), 'utf8'));
}

async function run(counts, execute, env = {}, extra = {}) {
  const project = makeProject(counts);
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  const origWrite = process.stdout.write;
  const lines = [];
  process.stdout.write = function write(chunk, ...rest) {
 // Only the module's own progress lines are captured; the test reporter's output passes through.
    if (String(chunk).startsWith('[browser-selection]')) { lines.push(String(chunk)); return true; }
    return origWrite.call(process.stdout, chunk, ...rest);
  };
  try {
 // Shards beyond the first need an inherited reservation and an admission; default to a granting double.
    const defaults = { reservation: encodedReservation, acquire: grantingAcquire().acquire };
    const { planData, ...runOptions } = extra;
    if (planData) {
      const dir = path.join(project.repoRoot, 'tests', '.results');
      fs.mkdirSync(dir, { recursive: true });
      runOptions.planPath = path.join(dir, 'plan-unit.json');
      fs.writeFileSync(runOptions.planPath, JSON.stringify(planData));
      runOptions.readPlanContext ??= ({ root }) => ({ root, plan: planData });
    }
    const code = await runSelectedBrowser(project.files, { projectRoot: project.root, artifactParent: project.parent, discover: project.discover,
      execute: (cmd, args, opts) => execute(cmd, args, { ...opts, mockCases: mockCases(args, opts) }), ...defaults, ...runOptions });
    return { code, project, lines: lines.join('') };
  } finally {
    process.stdout.write = origWrite;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

test('countCases stays compatible and countCasesByFile attributes per file', () => {
  const { discover } = makeProject({ 'a.spec.js': 3, 'b.spec.js': 2 });
  const report = JSON.parse(discover());
  assert.equal(countCases(report), 5);
  assert.deepEqual([...countCasesByFile(report)], [['a.spec.js', 3], ['b.spec.js', 2]]);
  const unattributed = { suites: [{ specs: [{ tests: [{}] }], suites: [] }] };
  assert.equal(countCasesByFile(unattributed), null);
  assert.throws(() => countCasesByFile({ suites: [{ specs: [{}], suites: [] }] }), /no test inventory/);
});

test('a discovery report without per-spec file attribution fails closed before execution', async () => {
  const project = makeProject({ 'a.spec.js': 3, 'b.spec.js': 2 });
  const report = { suites: [{ specs: Array.from({ length: 5 }, () => ({ tests: [{}] })), suites: [] }] };
  const calls = [];
  const execute = async (cmd, args) => { calls.push(args); return { code: 0, signal: null }; };
  const origWrite = process.stdout.write;
  process.stdout.write = function write(chunk, ...rest) {
    if (String(chunk).startsWith('[browser-selection]')) return true;
    return origWrite.call(process.stdout, chunk, ...rest);
  };
  try {
    await assert.rejects(runSelectedBrowser(project.files, { projectRoot: project.root, artifactParent: project.parent, discover: () => JSON.stringify(report), execute, reservation: encodedReservation, acquire: grantingAcquire().acquire }), /browser discovery errors/);
  } finally {
    process.stdout.write = origWrite;
  }
  assert.equal(calls.length, 0);
  assert.equal(readManifest(project.parent).state, 'failed');
});

test('partitionFiles balances greedily and deterministically', () => {
  const entries = [{ file: 'c', cases: 2 }, { file: 'a', cases: 5 }, { file: 'b', cases: 3 }, { file: 'd', cases: 2 }];
  const first = partitionFiles(entries, 2);
  assert.deepEqual(first, [{ files: ['a', 'd'], cases: 7 }, { files: ['b', 'c'], cases: 5 }]);
  assert.deepEqual(partitionFiles([...entries].reverse(), 2), first);
  assert.equal(partitionFiles(entries, 9).length, 4);
});

test('resolveShardCount defaults to min(3, files), accepts 1..4, ignores invalid', () => {
  assert.equal(resolveShardCount(5, {}), 3);
  assert.equal(resolveShardCount(3, {}), 3);
  assert.equal(resolveShardCount(2, {}), 2);
  assert.equal(resolveShardCount(1, {}), 1);
  assert.equal(resolveShardCount(5, { CTM_BROWSER_SHARDS: '4' }), 4);
  assert.equal(resolveShardCount(3, { CTM_BROWSER_SHARDS: '4' }), 3);
  for (const bad of ['0', '5', 'x', '', '2.5', '-1']) assert.equal(resolveShardCount(5, { CTM_BROWSER_SHARDS: bad }), 3, bad);
});

test('all shards pass -> 0, shards run concurrently with distinct env and manifest records them', async () => {
  const calls = [];
  let inFlight = 0; let maxInFlight = 0;
  const execute = async (cmd, args, opts) => {
    calls.push({ args, env: opts.env });
    inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setImmediate(r)); // yield so the sibling shard starts while this one is in flight
    inFlight -= 1;
    return passMockShard(args, opts);
  };
  const { code, project, lines } = await run({ 'a.spec.js': 5, 'b.spec.js': 3, 'c.spec.js': 2 }, execute, { CTM_BROWSER_SHARDS: '2' });
  assert.equal(code, 0);
  assert.equal(calls.length, 2);
  assert.equal(maxInFlight, 2);
  assert.notEqual(calls[0].env.CTM_RENDER_RUN_ID, calls[1].env.CTM_RENDER_RUN_ID);
  assert.notEqual(calls[0].env.CTM_RENDER_OUTPUT_DIR, calls[1].env.CTM_RENDER_OUTPUT_DIR);
  assert.equal(calls[0].env.CTM_RENDER_GLOBAL_TIMEOUT_MS, String(20 * 60000));
  assert.match(lines, /shard 1\/2 start: 5 cases, 1 files/);
  assert.match(lines, /shard 2\/2 finish: code=0 signal=null in /);
  const manifest = readManifest(project.parent);
  assert.equal(manifest.schema, 1);
  assert.equal(manifest.shards.length, 2);
  assert.deepEqual(manifest.shards.map((s) => s.cases).sort(), [5, 5]);
  for (const s of manifest.shards) for (const k of ['index', 'files', 'cases', 'code', 'signal', 'error', 'seconds', 'lease', 'runner', 'admissionWaitMs']) assert.ok(k in s, k);
  assert.deepEqual(manifest.shards.map((s) => s.lease).sort(), ['admitted', 'inherited']);
  assert.equal(manifest.admission.concurrent, 2);
  assert.equal(manifest.admission.reservation, 'inherited');
  assert.deepEqual(manifest.admission.resource, RESOURCE);
  assert.match(lines, /shards: 2 planned, 2 concurrent, 0 serial/);
});

test('one unqualified failing shard -> inconclusive, never invented FAIL', async () => {
  let n = 0;
  const execute = async () => ({ code: (n++ === 0) ? 1 : 0, signal: null });
  const { code, lines } = await run({ 'a.spec.js': 5, 'b.spec.js': 3 }, execute);
  assert.equal(code, 3);
  assert.match(lines, /INCONCLUSIVE/);
});

// The fake child writes the reporter's run-summary.json into the output dir it was handed.
function summaryFor(overrides = {}) {
  return {
    schema: 1, runStatus: 'passed', finalStatus: 'passed', observed: 1,
    counts: { passed: 1, failed: 0, timedOut: 0, interrupted: 0, skipped: 0 },
    unquarantinedFailures: [], quarantinedFailures: 0, reporterErrors: [], ...overrides,
  };
}
function writeSummary(opts, summary) {
 // Legacy positive doubles describe successful execution of their selected mock inventory.
 // Explicit observedCases are never filled in: partial/foreign/zero evidence controls stay raw.
  if (!Object.hasOwn(summary, 'observedCases') && opts.mockCases) {
    let rows = opts.mockCases.map(row => ({ ...row, status: 'passed', retry: 0 }));
    if (summary.runStatus === 'timedout' || summary.runStatus === 'interrupted') {
      const statuses = Object.entries(summary.counts).flatMap(([status, n]) => Array(n).fill(status));
      rows = rows.slice(0, summary.observed).map((row, i) => ({ ...row, status: statuses[i] }));
    }
    for (const failure of summary.unquarantinedFailures) {
      const row = rows.find(r => r.file === failure.file && r.name === failure.name);
      if (row) row.status = failure.status;
    }
    const counts = { passed: 0, failed: 0, timedOut: 0, interrupted: 0, skipped: 0 };
    for (const row of rows) counts[row.status] += 1;
    summary = { ...summary, observed: rows.length, counts, observedCases: rows,
      unquarantinedFailures: summary.unquarantinedFailures.map(f => ({ ...f, id: rows.find(r => r.file === f.file && r.name === f.name)?.id || 'full:foreign' })) };
  }
  fs.mkdirSync(opts.env.CTM_RENDER_OUTPUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(opts.env.CTM_RENDER_OUTPUT_DIR, 'run-summary.json'), JSON.stringify(summary));
}
function mockCases(args, opts) {
  const report = mockInventories.get(opts.cwd);
  const selectors = args.slice(args.indexOf('--retries=0') + 1);
  return (report?.suites || []).filter(suite => selectors.includes(selectorsFor(opts.cwd, [`tests/rendering/${suite.file}`])[0]))
      .flatMap(suite => suite.suites[0].specs.map(spec => ({ id: `full:${spec.id}`, file: `tests/rendering/${spec.file}`, name: spec.title, project: 'full' })));
}
function passMockShard(args, opts) {
  writeSummary({ ...opts, mockCases: mockCases(args, opts) }, summaryFor());
  return { code: 0, signal: null };
}
const TIMEDOUT = summaryFor({
  runStatus: 'timedout', finalStatus: 'timedout', observed: 3,
  counts: { passed: 2, failed: 0, timedOut: 0, interrupted: 1, skipped: 0 },
});
const FAILED_ONE = summaryFor({
  runStatus: 'failed', finalStatus: 'failed',
  counts: { passed: 0, failed: 1, timedOut: 0, interrupted: 0, skipped: 0 },
  unquarantinedFailures: [{ file: 'tests/rendering/a.spec.js', name: 'chip › shows', status: 'failed' }],
});

test('summaries: all pass -> 0 and the manifest records verdict pass', async () => {
  const execute = async (cmd, args, opts) => { writeSummary(opts, summaryFor()); return { code: 0, signal: null }; };
  const { code, project, lines } = await run({ 'a.spec.js': 1, 'b.spec.js': 1 }, execute);
  assert.equal(code, 0);
  assert.doesNotMatch(lines, /VERDICT/);
  assert.deepEqual(readManifest(project.parent).shards.map((s) => s.verdict), ['pass', 'pass']);
});

test('summaries: global timeout with no test failure is INCONCLUSIVE, exit 3', async () => {
  const execute = async (cmd, args, opts) => { writeSummary(opts, TIMEDOUT); return { code: 1, signal: null }; };
  const { code, project, lines } = await run({ 'a.spec.js': 3, 'b.spec.js': 3 }, execute, { CTM_BROWSER_SHARDS: '1' });
  assert.equal(code, 3);
  assert.match(lines, /VERDICT: INCONCLUSIVE \(shard 1\/1 hit its \d+s budget with no test failure; 2 passed, 4 not finished/);
  const shard = readManifest(project.parent).shards[0];
  assert.equal(shard.verdict, 'inconclusive');
  assert.equal(shard.summary.runStatus, 'timedout');
});

test('summaries: global timeout plus a real failure is FAIL naming the test, exit 1', async () => {
  const execute = async (cmd, args, opts) => {
    writeSummary(opts, { ...FAILED_ONE, runStatus: 'timedout', finalStatus: 'timedout' });
    return { code: 1, signal: null };
  };
  const { code, lines } = await run({ 'a.spec.js': 3, 'b.spec.js': 3 }, execute, { CTM_BROWSER_SHARDS: '1' });
  assert.equal(code, 1);
  assert.match(lines, /VERDICT: FAIL \(shard 1\/1: 1 failed: tests\/rendering\/a\.spec\.js :: chip › shows \[failed\]/);
  assert.doesNotMatch(lines, /INCONCLUSIVE/);
});

test('summaries: exit 1 with runStatus failed is FAIL', async () => {
  const execute = async (cmd, args, opts) => { writeSummary(opts, FAILED_ONE); return { code: 1, signal: null }; };
  const { code, lines } = await run({ 'a.spec.js': 1, 'b.spec.js': 1 }, execute, { CTM_BROWSER_SHARDS: '1' });
  assert.equal(code, 1);
  assert.match(lines, /VERDICT: FAIL \(shard 1\/1: 1 failed:/);
});

test('summaries: exit 1 with no summary is infrastructure-inconclusive', async () => {
  const { code, lines } = await run({ 'a.spec.js': 1, 'b.spec.js': 1 }, async () => ({ code: 1, signal: null }), { CTM_BROWSER_SHARDS: '1' });
  assert.equal(code, 3);
  assert.match(lines, /INCONCLUSIVE/);
});

test('summaries: one inconclusive shard plus one failing shard -> 1; plus a passing shard -> 3', async () => {
  const make = (second) => {
    let n = 0;
    return async (cmd, args, opts) => {
      const mine = n++;
      if (mine === 0) { writeSummary(opts, TIMEDOUT); return { code: 1, signal: null }; }
      if (second === 'fail') {
        const selected = mockCases(args, opts)[0];
        writeSummary({ ...opts, mockCases: mockCases(args, opts) }, summaryFor({ runStatus: 'failed', finalStatus: 'failed', counts: { passed: 0, failed: 1, timedOut: 0, interrupted: 0, skipped: 0 }, unquarantinedFailures: [{ file: selected.file, name: selected.name, status: 'failed' }] }));
        return { code: 1, signal: null };
      }
      writeSummary(opts, summaryFor());
      return { code: 0, signal: null };
    };
  };
  const mixed = await run({ 'a.spec.js': 3, 'b.spec.js': 3 }, make('fail'));
  assert.equal(mixed.code, 1);
  assert.match(mixed.lines, /VERDICT: INCONCLUSIVE \(shard 1\/2/);
  assert.match(mixed.lines, /VERDICT: FAIL \(shard 2\/2/);
  const clean = await run({ 'a.spec.js': 3, 'b.spec.js': 3 }, make('pass'));
  assert.equal(clean.code, 3);
  assert.match(clean.lines, /VERDICT: INCONCLUSIVE \(shard 1\/2/);
  assert.doesNotMatch(clean.lines, /VERDICT: FAIL/);
});

test('a signalled shard is never a pass', async () => {
  const execute = async () => ({ code: null, signal: 'SIGTERM' });
  const { code } = await run({ 'a.spec.js': 1, 'b.spec.js': 1 }, execute);
  assert.equal(code, 3);
});

test('a shard whose execute throws rejects with that error after all shards settle; manifest keeps both records', async () => {
  const boom = new Error('boom');
  let n = 0;
  const execute = async () => { if (n++ === 0) throw boom; return { code: 0, signal: null }; };
  const project = makeProject({ 'a.spec.js': 1, 'b.spec.js': 1 });
  const origWrite = process.stdout.write;
  process.stdout.write = function write(chunk, ...rest) {
    if (String(chunk).startsWith('[browser-selection]')) return true;
    return origWrite.call(process.stdout, chunk, ...rest);
  };
  try {
    await assert.rejects(runSelectedBrowser(project.files, { projectRoot: project.root, artifactParent: project.parent, discover: project.discover, execute, reservation: encodedReservation, acquire: grantingAcquire().acquire }), (e) => e === boom);
  } finally {
    process.stdout.write = origWrite;
  }
  assert.equal(n, 2);
  const manifest = readManifest(project.parent);
  assert.equal(manifest.state, 'failed');
  assert.equal(manifest.shards.length, 2);
  assert.ok(manifest.shards.every((s) => s.seconds !== null));
});

test('CTM_BROWSER_SHARDS=1 behaves like the legacy single invocation', async () => {
  const calls = [];
  const execute = async (cmd, args, opts) => { calls.push({ args, env: opts.env }); return passMockShard(args, opts); };
  const { code, project } = await run({ 'a.spec.js': 5, 'b.spec.js': 3 }, execute, { CTM_BROWSER_SHARDS: '1' });
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  const args = calls[0].args;
  assert.deepEqual(args.slice(1), ['test', '--project=full', '--config', 'tests/rendering/playwright.config.js',
    '--grep-invert', EXCLUDED_CASES, '--retries=0', ...selectorsFor(project.root, project.files)]);
  assert.equal(calls[0].env.CTM_RENDER_RUN_ID, process.env.CTM_RENDER_RUN_ID);
  assert.equal(calls[0].env.CTM_RENDER_OUTPUT_DIR, path.join(fs.readdirSync(project.parent).map((n) => path.join(project.parent, n))[0], 'playwright-output'));
  assert.equal(readManifest(project.parent).shards.length, 1);
});

test('selected K1 and K3 executions receive declared supervision budgets and registry roles', async () => {
  for (const [counts, env] of [[{ 'a.spec.js': 2 }, { CTM_BROWSER_SHARDS: '1' }], [{ 'a.spec.js': 2, 'b.spec.js': 2, 'c.spec.js': 2 }, { CTM_BROWSER_SHARDS: '3' }]]) {
    const calls = [];
    const execute = async (cmd, args, opts) => { calls.push(opts); return passMockShard(args, opts); };
    const { code, project } = await run(counts, execute, env);
    assert.equal(code, 0);
    const manifest = readManifest(project.parent);
    assert.equal(calls.length, manifest.shards.length);
    for (let index = 0; index < calls.length; index += 1) {
      assert.equal(calls[index].timeoutMs, manifest.shards[index].budgetMs + 120000);
      assert.ok(calls[index].registry);
      assert.equal(calls[index].registryEntry.id, `selected-shard-${manifest.shards[index].index}`);
      assert.equal(calls[index].registryEntry.role, 'browser-selected-shard');
    }
  }
});

test('discovery ETIMEDOUT persists diagnostics and returns inconclusive without execute', async () => {
  const project = makeProject({ 'a.spec.js': 1 }); let executed = 0; let options;
  const timeout = Object.assign(new Error('discovery timed out'), { code: 'ETIMEDOUT', stdout: 'partial discovery' });
  const code = await runSelectedBrowser(project.files, { projectRoot: project.root, artifactParent: project.parent, discover: (_cmd, _args, opts) => { options = opts; throw timeout; }, execute: () => { executed += 1; } });
  assert.equal(code, 3); assert.equal(executed, 0); assert.equal(options.timeout, 60000); assert.equal(options.killSignal, 'SIGKILL');
  const manifest = readManifest(project.parent); assert.equal(manifest.discoveryFailure.budgetMs, 60000); assert.equal(manifest.discoveryFailure.kind, 'timeout');
});

test('every shard record carries the sampled footprint, lease and runner; the verdict is unchanged', async () => {
  const MIB300 = 300 * 1024 * 1024;
  const spawned = [];
  const execute = async (cmd, args, opts) => { opts.onSpawn({ pid: 4242 }); return passMockShard(args, opts); };
  const sampleFootprint = (pid) => { spawned.push(pid); return { rssBytes: MIB300, cpuSeconds: 12.5, processes: 4 }; };
  const { code, project, lines } = await run({ 'a.spec.js': 5, 'b.spec.js': 3, 'c.spec.js': 2 }, execute, { CTM_BROWSER_SHARDS: '2' }, { sampleFootprint });
  assert.equal(code, 0);
  assert.deepEqual(spawned, [4242, 4242]);
  const manifest = readManifest(project.parent);
  assert.equal(manifest.shards.length, 2);
  for (const s of manifest.shards) {
    assert.equal(s.footprint.peakRssBytes, MIB300);
    assert.equal(s.footprint.cpuSecondsLowerBound, 12.5);
    assert.equal(s.footprint.processes, 4);
    assert.ok(s.footprint.samples >= 1);
    assert.equal(typeof s.footprint.sampledAt, 'string');
    assert.ok(['inherited', 'admitted'].includes(s.lease));
    assert.equal(s.runner, s.lease === 'inherited' ? 1 : 2);
    assert.equal(s.verdict, 'pass');
  }
  assert.equal(manifest.execution.code, 0);
  assert.match(lines, /shard 1\/2 footprint: peak rss 300 MiB, cpu ≥ 12\.5s, 4 procs over 1 samples/);
});

test('a throwing or null sampler, or an execute that never reports a spawn, yields footprint null and the same exit code', async () => {
  const spawning = async (cmd, args, opts) => { opts.onSpawn({ pid: 4242 }); return passMockShard(args, opts); };
  const cases = [
    [spawning, () => { throw new Error('ps exploded'); }],
    [spawning, () => null],
    [async (cmd, args, opts) => passMockShard(args, opts), () => ({ rssBytes: 1, cpuSeconds: 1 })],
  ];
  for (const [execute, sampleFootprint] of cases) {
    const { code, project, lines } = await run({ 'a.spec.js': 5, 'b.spec.js': 3 }, execute, {}, { sampleFootprint });
    assert.equal(code, 0);
    const manifest = readManifest(project.parent);
    for (const s of manifest.shards) { assert.equal(s.footprint, null); assert.equal(s.verdict, 'pass'); }
    assert.match(lines, /shard 1\/2 footprint: unavailable/);
  }
});

test('createFootprintSampler keeps the max cpu over samples, not the last, and the peak rss', () => {
  const values = [{ rssBytes: 10, cpuSeconds: 12.5 }, { rssBytes: 5, cpuSeconds: 9.0 }, null];
  const s = createFootprintSampler(() => values.shift());
  s.take(1); s.take(1); s.take(1);
  s.stop();
  const r = s.result();
  assert.equal(r.cpuSecondsLowerBound, 12.5);
  assert.equal(r.peakRssBytes, 10);
  assert.equal(r.samples, 2);
});

test('parsePsFootprint sums rss and cpu time across forms; defaultFootprintSample(-1) is null', () => {
  const text = ['  1000   00:01.50', '', '  2000 1:02:03', ' 3000 2-01:00:00', 'garbage line', '   4 12:30'].join('\n');
  const parsed = parsePsFootprint(text);
  assert.equal(parsed.rssBytes, 6004 * 1024);
  assert.equal(parsed.cpuSeconds, 1.5 + 3723 + (2 * 86400 + 3600) + 750);
  assert.equal(parsePsFootprint('\n  \n'), null);
  assert.equal(parsePsFootprint(''), null);
  assert.equal(defaultFootprintSample(-1), null);
});

test('resolveShardBudgetMs: operator verbatim, per-case scaling, 20 min floor', () => {
  assert.equal(resolveShardBudgetMs(1263 / 2, { CTM_RENDER_GLOBAL_TIMEOUT_MS: '777000' }), 777000);
  assert.equal(resolveShardBudgetMs(100, { CTM_RENDER_GLOBAL_TIMEOUT_MS: 'bad' }), 20 * 60000);
  assert.equal(resolveShardBudgetMs(632, {}), 120000 + 632 * 10000);
  assert.equal(resolveShardBudgetMs(631.5, {}), 120000 + 631.5 * 10000);
  assert.equal(resolveShardBudgetMs(10, {}), 20 * 60000);
});

test('resolveShardBudgetMs: each spec file adds its 8 s boot', () => {
  assert.equal(resolveShardBudgetMs(100, {}, 10), 20 * 60000); // 1,200 s, at the floor
  assert.equal(resolveShardBudgetMs(600, {}, 120), 7080000);
  assert.equal(resolveShardBudgetMs(600, {}), 120000 + 6000000);
  assert.equal(resolveShardBudgetMs(600, { CTM_RENDER_GLOBAL_TIMEOUT_MS: '777000' }, 120), 777000);
});

test('formatReceiptAge prints Xh Ym', () => {
  assert.equal(formatReceiptAge(0), '0h 0m');
  assert.equal(formatReceiptAge(59999), '0h 0m');
  assert.equal(formatReceiptAge(3 * 3600000 + 25 * 60000), '3h 25m');
  assert.equal(formatReceiptAge(-5), '0h 0m');
  assert.equal(formatReceiptAge(NaN), '0h 0m');
});

test('large shards get a scaled CTM_RENDER_GLOBAL_TIMEOUT_MS; a summary-less failure is inconclusive; K=1 injects nothing', async () => {
  const saved = process.env.CTM_RENDER_GLOBAL_TIMEOUT_MS; delete process.env.CTM_RENDER_GLOBAL_TIMEOUT_MS;
  try {
    const envs = [];
    const execute = async (cmd, args, opts) => { envs.push(opts.env.CTM_RENDER_GLOBAL_TIMEOUT_MS); return passMockShard(args, opts); };
    const big = await run({ 'a.spec.js': 700, 'b.spec.js': 563 }, execute);
    assert.deepEqual(envs.sort(), [String(120000 + 563 * 10000 + 8000), String(120000 + 700 * 10000 + 8000)].sort());
    assert.match(big.lines, /start: 700 cases, 1 files, budget 7128s/);
 // a failing shard with no reporter evidence is infrastructure-inconclusive, never PASS
    const failing = await run({ 'a.spec.js': 1, 'b.spec.js': 1 }, async () => ({ code: 1, signal: null }), { CTM_RENDER_GLOBAL_TIMEOUT_MS: '60000' });
    assert.match(failing.lines, /VERDICT: INCONCLUSIVE/);
    envs.length = 0;
    await run({ 'a.spec.js': 5, 'b.spec.js': 3 }, execute, { CTM_BROWSER_SHARDS: '1' });
    assert.deepEqual(envs, [undefined]);
  } finally { if (saved !== undefined) process.env.CTM_RENDER_GLOBAL_TIMEOUT_MS = saved; }
});

// ---- Shards beyond the first are broker admissions; a refused shard runs serially ----

function deferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const flush = () => new Promise((r) => setImmediate(r));
function admissionError(details = { lastWhy: 'no head fits' }) {
  return Object.assign(new Error('HostSlotBroker: admission exceeded'), { code: 'TEST_RESOURCE_ADMISSION_TIMEOUT', details });
}
// Per-shard execute double: records start order and lets the test finish each shard explicitly.
function controlledExecute() {
  const state = { started: [], gates: [] };
  state.execute = (cmd, args, opts) => {
    const gate = deferred();
    state.started.push(opts.env.CTM_RENDER_RUN_ID);
    state.gates.push(gate);
    return gate.promise.then(() => passMockShard(args, opts));
  };
  return state;
}

test('K=2 granted at once -> shards overlap, leases inherited/admitted, admitted lease released exactly once', async () => {
  const ctl = controlledExecute();
  const grant = grantingAcquire();
  const pending = run({ 'a.spec.js': 5, 'b.spec.js': 3, 'c.spec.js': 2 }, ctl.execute, { CTM_BROWSER_SHARDS: '2' }, { acquire: grant.acquire });
  while (ctl.started.length < 2) await flush();
  assert.equal(grant.releases, 0, 'not released while its shard runs');
  assert.deepEqual(grant.calls.map((c) => c.phase), ['ctm-render-selected shard 2']);
  assert.deepEqual(grant.calls[0].resource, { cpuSlots: 3, memoryBytes: 3221225472 });
  assert.equal(grant.calls[0].signal.aborted, true, 'the queue is already empty, so the admission signal is aborted');
  for (const gate of ctl.gates) gate.resolve();
  const { code, project, lines } = await pending;
  assert.equal(code, 0);
  assert.equal(grant.releases, 1);
  const manifest = readManifest(project.parent);
  assert.deepEqual(manifest.shards.map((s) => [s.lease, s.runner]).sort(), [['admitted', 2], ['inherited', 1]]);
  assert.equal(manifest.shards.find((s) => s.lease === 'admitted').admissionWaitMs >= 0, true);
  assert.equal(manifest.shards.find((s) => s.lease === 'inherited').admissionWaitMs, null);
  assert.equal(manifest.admission.concurrent, 2);
  assert.match(lines, /shard 2\/2 admission: granted after \d+ms \(runner 2\)/);
  assert.match(lines, /shards: 2 planned, 2 concurrent, 0 serial/);
});

test('default plan for >= 3 files is 3 shards; shards 2 and 3 each request the measured browser vector', async () => {
  const ctl = controlledExecute();
  const grant = grantingAcquire();
  const pending = run({ 'a.spec.js': 5, 'b.spec.js': 3, 'c.spec.js': 2 }, ctl.execute, {}, { acquire: grant.acquire });
  while (ctl.started.length < 3) await flush();
  assert.deepEqual(grant.calls.map((c) => c.phase), ['ctm-render-selected shard 2', 'ctm-render-selected shard 3']);
  for (const call of grant.calls) assert.deepEqual(call.resource, { cpuSlots: 3, memoryBytes: 3221225472 });
  for (const gate of ctl.gates) gate.resolve();
  const { code, project, lines } = await pending;
  assert.equal(code, 0);
  assert.equal(readManifest(project.parent).shards.length, 3);
  assert.match(lines, /shards: 3 planned, 3 concurrent, 0 serial/);
});

test('the third shard admission refused -> it runs serially, both counts are logged', async () => {
  const order = [];
  const execute = async (cmd, args, opts) => { order.push(opts.env.CTM_RENDER_RUN_ID); await flush(); return passMockShard(args, opts); };
  let calls = 0;
  const acquire = async () => { calls += 1; if (calls === 2) throw admissionError(); return { release: () => true }; };
  const { code, project, lines } = await run({ 'a.spec.js': 5, 'b.spec.js': 3, 'c.spec.js': 2 }, execute, {}, { acquire });
  assert.equal(code, 0);
  assert.equal(order.length, 3);
  const manifest = readManifest(project.parent);
  assert.equal(manifest.admission.refused.length, 1);
  assert.equal(manifest.admission.refused[0].runner, 3);
  assert.match(lines, /shard 3\/3 admission: refused \(TEST_RESOURCE_ADMISSION_TIMEOUT: no head fits\) — runs serially/);
  assert.match(lines, /shards: 3 planned, 2 concurrent, 1 serial/);
});

test('K=2 refused with TEST_RESOURCE_ADMISSION_TIMEOUT -> shard 2 runs serially on runner 1, exit 0, refusal recorded', async () => {
  const order = [];
  const execute = async (cmd, args, opts) => { order.push(opts.env.CTM_RENDER_RUN_ID); await flush(); return passMockShard(args, opts); };
  const acquire = async () => { throw admissionError(); };
  const { code, project, lines } = await run({ 'a.spec.js': 5, 'b.spec.js': 3, 'c.spec.js': 2 }, execute, { CTM_BROWSER_SHARDS: '2' }, { acquire });
  assert.equal(code, 0);
  assert.equal(order.length, 2);
  const manifest = readManifest(project.parent);
  assert.deepEqual(manifest.shards.map((s) => [s.index, s.lease, s.runner]), [[1, 'inherited', 1], [2, 'serial', 1]]);
  assert.equal(manifest.admission.refused.length, 1);
  assert.deepEqual(manifest.admission.refused[0], { runner: 2, code: 'TEST_RESOURCE_ADMISSION_TIMEOUT', details: { lastWhy: 'no head fits' } });
  assert.equal(manifest.admission.concurrent, 1);
  assert.match(lines, /shard 2\/2 admission: refused \(TEST_RESOURCE_ADMISSION_TIMEOUT: no head fits\) — runs serially/);
  assert.match(lines, /shards: 2 planned, 1 concurrent, 1 serial/);
});

test('K=3, one admission granted after shard 1 finished and one refused -> every shard runs exactly once', async () => {
  const ctl = controlledExecute();
  const late = deferred();
  const released = [];
  let calls = 0;
  const acquire = (request) => {
    calls += 1;
    if (calls === 1) return late.promise;
    return Promise.reject(admissionError({ lastWhy: 'saturated' }));
  };
  const pending = run({ 'a.spec.js': 4, 'b.spec.js': 3, 'c.spec.js': 2, 'd.spec.js': 1 }, ctl.execute, { CTM_BROWSER_SHARDS: '3' }, { acquire });
  while (ctl.started.length < 1) await flush();
  await flush();
  assert.equal(ctl.started.length, 1, 'only runner 1 is running while the admissions are pending/refused');
  ctl.gates[0].resolve(); // shard 1 finishes; runner 1 takes shard 2 (shard 3 stays queued)
  while (ctl.started.length < 2) await flush();
  late.resolve({ release: () => { released.push('late'); return true; } }); // the late runner takes the remaining shard
  while (ctl.started.length < 3) await flush();
  for (const gate of ctl.gates) gate.resolve();
  const { code, project } = await pending;
  assert.equal(code, 0);
  assert.equal(calls, 2);
  assert.deepEqual(released, ['late']);
  const manifest = readManifest(project.parent);
  assert.deepEqual(manifest.shards.map((s) => s.index).sort(), [1, 2, 3]);
  assert.equal(new Set(ctl.started).size, 3, 'no shard ran twice');
  assert.deepEqual(manifest.shards.map((s) => s.lease).sort(), ['admitted', 'inherited', 'serial']);
  assert.equal(manifest.admission.refused.length, 1);
  assert.equal(manifest.admission.concurrent, 2);
});

test('a grant that arrives after the queue emptied is released at once and runs nothing', async () => {
  const ctl = controlledExecute();
  const late = deferred();
  let seenSignal = null;
  let releases = 0;
  const acquire = ({ signal }) => { seenSignal = signal; return late.promise; };
  const pending = run({ 'a.spec.js': 5, 'b.spec.js': 3, 'c.spec.js': 2 }, ctl.execute, { CTM_BROWSER_SHARDS: '2' }, { acquire });
  while (ctl.started.length < 1) await flush();
  assert.equal(seenSignal.aborted, false);
  ctl.gates[0].resolve(); // runner 1 takes shard 2, the queue is now empty
  while (ctl.started.length < 2) await flush();
  assert.equal(seenSignal.aborted, true, 'the pending admission is told to give up');
  late.resolve({ release: () => { releases += 1; return true; } }); // ...and the broker grants anyway
  ctl.gates[1].resolve();
  const { code, project } = await pending;
  assert.equal(code, 0);
  assert.equal(releases, 1);
  assert.equal(ctl.started.length, 2);
  const manifest = readManifest(project.parent);
  assert.deepEqual(manifest.shards.map((s) => s.runner), [1, 1]);
  assert.equal(manifest.admission.concurrent, 1);
});

test('an AbortError from our own abort is ignored, not recorded as a refusal or a failure', async () => {
  const acquire = ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }));
  const { code, project } = await run({ 'a.spec.js': 5, 'b.spec.js': 3, 'c.spec.js': 2 }, async (cmd, args, opts) => passMockShard(args, opts), { CTM_BROWSER_SHARDS: '2' }, { acquire });
  assert.equal(code, 0);
  const manifest = readManifest(project.parent);
  assert.equal(manifest.admission.refused.length, 0);
  assert.equal(manifest.shards.length, 2);
});

test('an ABSENT reservation (null/empty string) -> one legacy invocation, acquire never called, admission records why', async () => {
  for (const reservation of [null, '']) {
    const calls = [];
    const grant = grantingAcquire();
    const execute = async (cmd, args, opts) => { calls.push(args); return passMockShard(args, opts); };
    const { code, project } = await run({ 'a.spec.js': 5, 'b.spec.js': 3, 'c.spec.js': 2 }, execute, {}, { reservation, acquire: grant.acquire });
    assert.equal(code, 0, String(reservation));
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].slice(-project.files.length), selectorsFor(project.root, project.files));
    assert.equal(grant.calls.length, 0);
    const manifest = readManifest(project.parent);
    assert.deepEqual(manifest.admission, { planned: 1, concurrent: 1, observedPeakShards: 1, reservation: 'none: no inherited reservation', resource: null, refused: [] });
    assert.equal(manifest.shards.length, 1);
    assert.equal(manifest.shards[0].lease, 'inherited');
  }
});

// (corrected contract): serial ABSENCE stays the root path above, but a value that
// WAS supplied must decode AND be a descriptor-shaped authority. A malformed or
// unsupported-version inheritance is therefore the ONE fixed typed protocol refusal, and
// it happens before discovery, before any test workload and before any shard admission --
// a silent fall back to the root path would run an unadmitted full shard, which is exactly
// what this case forbids.
test('a supplied but unusable reservation is a typed DELEGATION_PROTOCOL refusal with zero discovery, workload or extra admission', async () => {
  const cases = [
    ['malformed JSON', 'not json'],
    ['an unsupported encoded version', encodeDescriptor({ version: 99 })],
  ];
  for (const [label, reservation] of cases) {
    const calls = [];
    const grant = grantingAcquire();
    const discovered = [];
    const execute = async (cmd, args, opts) => { calls.push(args); return passMockShard(args, opts); };
    const outcome = await run(
      { 'a.spec.js': 5, 'b.spec.js': 3, 'c.spec.js': 2 },
      execute,
      {},
      {
        reservation,
        acquire: grant.acquire,
        discover: (...args) => { discovered.push(args); return JSON.stringify({ errors: [], config: { rootDir: path.join('unused', 'rendering') }, suites: [] }); },
      },
    ).then(() => null, (error) => error);
    assert.ok(outcome, `${label}: a supplied unusable reservation must refuse, never fall back`);
    assert.equal(outcome.code, 'TEST_RESOURCE_ADMISSION_DELEGATION_PROTOCOL', `${label}: the fixed typed protocol code (observed ${JSON.stringify({ code: outcome.code, message: outcome.message })})`);
    assert.equal(discovered.length, 0, `${label}: discovery never runs`);
    assert.equal(calls.length, 0, `${label}: no test workload runs`);
    assert.equal(grant.calls.length, 0, `${label}: no extra shard admission is attempted`);
  }
});

test('a non-timeout admission error rejects after the running shard settled; the manifest keeps its record', async () => {
  const ctl = controlledExecute();
  const boom = new Error('broker dir unwritable');
  const project = makeProject({ 'a.spec.js': 5, 'b.spec.js': 3, 'c.spec.js': 2 });
  const origWrite = process.stdout.write;
  process.stdout.write = function write(chunk, ...rest) {
    if (String(chunk).startsWith('[browser-selection]')) return true;
    return origWrite.call(process.stdout, chunk, ...rest);
  };
  let settled = false;
  try {
    const pending = runSelectedBrowser(project.files, { projectRoot: project.root, artifactParent: project.parent, discover: project.discover,
      execute: ctl.execute, reservation: encodedReservation, acquire: async () => { throw boom; } });
    const outcome = pending.then(() => 'resolved', (e) => { settled = true; return e; });
    while (ctl.started.length < 1) await flush();
    await flush(); await flush();
    assert.equal(settled, false, 'does not reject while a shard is still running');
    ctl.gates[0].resolve();
    assert.equal(await outcome, boom);
  } finally {
    process.stdout.write = origWrite;
  }
  assert.equal(ctl.started.length, 1, 'an infrastructure failure starts no further shard');
  const manifest = readManifest(project.parent);
  assert.equal(manifest.state, 'failed');
  assert.equal(manifest.error, 'broker dir unwritable');
  assert.equal(manifest.shards.length, 1);
  assert.notEqual(manifest.shards[0].seconds, null);
});

test('footprintForTree sums the descendant tree (including detached children) and nothing else', () => {
  const table = [
    '   10     1   1000   00:01.50',
    '   11    10   2000   1:02:03',
    '   20    10   4000   2-01:00:00',
    '   30    20    500   12:30.25',
    '   40     1  99999   05:00:00',
    'garbage',
  ].join('\n');
  const rows = parsePsTree(table);
  assert.equal(rows.length, 5);
  const fp = footprintForTree(rows, 10);
  assert.equal(fp.processes, 4);
  assert.equal(fp.rssBytes, 7500 * 1024);
  assert.equal(fp.cpuSeconds, 1.5 + 3723 + (2 * 86400 + 3600) + 750.25);
  assert.equal(footprintForTree(rows, 999), null);
  assert.equal(footprintForTree(rows, 30).processes, 1);
});

test('the sampler reports the max process count', () => {
  const values = [{ rssBytes: 1, cpuSeconds: 1, processes: 3 }, { rssBytes: 1, cpuSeconds: 1, processes: 5 }, { rssBytes: 1, cpuSeconds: 1, processes: 2 }];
  const s = createFootprintSampler(() => values.shift());
  s.take(1); s.take(1); s.take(1); s.stop();
  assert.equal(s.result().processes, 5);
});

function makeRunDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rerun-'));
  tmpDirs.push(dir);
  return dir;
}
const fail = (...files) => ({ unquarantinedFailures: files.map((file) => ({ file })) });
async function quiet(fn) {
  const orig = process.stdout.write;
  process.stdout.write = () => true;
  try { return await fn(); } finally { process.stdout.write = orig; }
}

test('--failed-from selects the unique sorted failing files (summary or run-summary fallback) and runs once', async () => {
  const dir = makeRunDir();
  const spec = (n) => `tests/rendering/scenarios/${n}.spec.js`;
  fs.mkdirSync(path.join(dir, 'playwright-output', 'shard-3'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'playwright-output', 'shard-3', 'run-summary.json'), JSON.stringify(fail(spec('f'))));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ shards: [
    { index: 1, summary: fail(spec('e'), spec('b'), spec('a')) },
    { index: 2, summary: fail(spec('c'), spec('b'), spec('d')) },
    { index: 3 },
  ] }));
  const calls = [];
  const code = await quiet(() => main(['--failed-from', dir], async (files) => { calls.push(files); return 0; }));
  assert.equal(code, 0);
  assert.deepEqual(calls, [['a', 'b', 'c', 'd', 'e', 'f'].map(spec)]);
});

test('--failed-from with zero failures exits 0 and runs nothing; a missing manifest throws', async () => {
  const dir = makeRunDir();
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ shards: [{ index: 1, summary: fail() }] }));
  let ran = 0;
  assert.equal(await quiet(() => main(['--failed-from', dir], async () => { ran += 1; return 0; })), 0);
  assert.equal(ran, 0);
  assert.throws(() => failedFilesFromRun(path.join(dir, 'nope')), /cannot read manifest\.json/);
  await assert.rejects(main(['--failed-from', path.join(dir, 'nope')], async () => { ran += 1; }), /cannot read manifest/);
  await assert.rejects(main(['--failed-from', dir, 'x.spec.js'], async () => 0), /exactly one run dir/);
  assert.equal(ran, 0);
});

// ---- One isolated rerun of the failed files; a pass on rerun is FLAKY evidence, not a gate failure ----
function ledgerPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sel-shards-ledger-'));
  tmpDirs.push(dir);
  return path.join(dir, 'flake-events.jsonl');
}
function readLedger(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}
const failedIn = (file, name = 'chip › shows') => summaryFor({
  runStatus: 'failed', finalStatus: 'failed', counts: { passed: 0, failed: 1, timedOut: 0, interrupted: 0, skipped: 0 },
  unquarantinedFailures: [{ file, name, status: 'failed' }],
});
// Two shards (a=3 -> shard 1, b=2 -> shard 2). Shard 2's file b fails once; `rerunBehavior` answers the rerun shard.
function rerunExecute({ rerunBehavior, shard2 = failedIn('tests/rendering/b.spec.js'), shard1 = summaryFor() }) {
  const calls = [];
  const execute = async (cmd, args, opts) => {
    const out = opts.env.CTM_RENDER_OUTPUT_DIR;
    calls.push({ args, env: opts.env });
    if (/-sel-rerun$/.test(opts.env.CTM_RENDER_RUN_ID)) return rerunBehavior(opts);
    if (/-sel-1$/.test(opts.env.CTM_RENDER_RUN_ID)) { writeSummary(opts, shard1); return { code: shard1.unquarantinedFailures.length || shard1.runStatus === 'timedout' ? 1 : 0, signal: null }; }
    assert.match(out, /shard-2$/);
    if (shard2) { writeSummary(opts, shard2); return { code: 1, signal: null }; }
    return { code: 1, signal: null }; // no run-summary.json
  };
  return { execute, calls };
}

test('a file red on the shard and green on its isolated rerun is FLAKY, ledgered, exit 0', async () => {
  const store = ledgerPath();
  const { execute, calls } = rerunExecute({ rerunBehavior: (opts) => { writeSummary(opts, summaryFor()); return { code: 0, signal: null }; } });
  const { code, project, lines } = await run({ 'a.spec.js': 3, 'b.spec.js': 2 }, execute, { CTM_TEST_FLAKY_LEDGER_PATH: store });
  assert.equal(code, 0);
  assert.equal(calls.length, 3);
  const rerunCall = calls[2];
  assert.deepEqual(rerunCall.args.slice(rerunCall.args.indexOf('--retries=0') + 1), selectorsFor(project.root, ['tests/rendering/b.spec.js']));
  assert.match(rerunCall.env.CTM_RENDER_OUTPUT_DIR, /playwright-output\/rerun$/);
  assert.match(lines, /FLAKY \(rerun passed alone\): tests\/rendering\/b\.spec\.js — first attempt: 1 failed case\(s\): chip › shows/);
  assert.equal((lines.match(/FLAKY \(rerun passed alone\)/g) || []).length, 1);
  assert.match(lines, new RegExp(`VERDICT: PASS \\(with 1 FLAKY file\\(s\\), evidence appended to ${store.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`));
  assert.doesNotMatch(lines, /VERDICT: FAIL/);
  const records = readLedger(store);
  assert.equal(records.length, 1);
  assert.equal(records[0].project, 'ctm');
  assert.equal(records[0].file, 'tests/rendering/b.spec.js');
  assert.equal(records[0].test, 'chip › shows');
  assert.equal(records[0].source, 'render-shard-rerun');
  assert.equal(records[0].concurrency, 2, 'records observed initial overlapping shard invocations, not the one rerun shard');
  const manifest = readManifest(project.parent);
  assert.deepEqual(manifest.rerun.files, ['tests/rendering/b.spec.js']);
  assert.deepEqual(manifest.rerun.verdicts, { 'tests/rendering/b.spec.js': 'flaky' });
  assert.equal(manifest.rerun.storePath, store);
});

test('a file that fails again on the rerun is FAIL, exit 1, nothing ledgered', async () => {
  const store = ledgerPath();
  const { execute } = rerunExecute({ rerunBehavior: (opts) => { writeSummary(opts, failedIn('tests/rendering/b.spec.js')); return { code: 1, signal: null }; } });
  const { code, lines } = await run({ 'a.spec.js': 3, 'b.spec.js': 2 }, execute, { CTM_TEST_FLAKY_LEDGER_PATH: store });
  assert.equal(code, 1);
  assert.match(lines, /VERDICT: FAIL \(rerun: tests\/rendering\/b\.spec\.js failed again: chip › shows\)/);
  assert.doesNotMatch(lines, /FLAKY/);
  assert.deepEqual(readLedger(store), []);
});

test('CTM_TEST_RERUN_FAILED_ONCE=0 runs no rerun shard and keeps today\'s FAIL', async () => {
  const store = ledgerPath();
  const { execute, calls } = rerunExecute({ rerunBehavior: () => { throw new Error('rerun must not run'); } });
  const { code, lines, project } = await run({ 'a.spec.js': 3, 'b.spec.js': 2 }, execute, { CTM_TEST_RERUN_FAILED_ONCE: '0', CTM_TEST_FLAKY_LEDGER_PATH: store });
  assert.equal(code, 1);
  assert.equal(calls.length, 2);
  assert.match(lines, /VERDICT: FAIL \(shard 2\/2: 1 failed:/);
  assert.doesNotMatch(lines, /rerun/);
  assert.equal(readManifest(project.parent).rerun, undefined);
  assert.deepEqual(readLedger(store), []);
});

test('a shard with no readable run-summary.json is never rerun and stays inconclusive', async () => {
  const store = ledgerPath();
  const { execute, calls } = rerunExecute({ shard2: null, rerunBehavior: () => { throw new Error('rerun must not run'); } });
  const { code, lines } = await run({ 'a.spec.js': 3, 'b.spec.js': 2 }, execute, { CTM_TEST_FLAKY_LEDGER_PATH: store });
  assert.equal(code, 3);
  assert.equal(calls.length, 2);
  assert.match(lines, /INCONCLUSIVE/);
  assert.doesNotMatch(lines, /rerun 1\/1/);
  assert.deepEqual(readLedger(store), []);
});

test('an inconclusive shard stays INCONCLUSIVE while the failed file in another shard is rerun (3 if it passes, 1 if it fails)', async () => {
  for (const [rerunPasses, expected] of [[true, 3], [false, 1]]) {
    const store = ledgerPath();
    const { execute, calls } = rerunExecute({
      shard1: TIMEDOUT,
      rerunBehavior: (opts) => {
        if (rerunPasses) { writeSummary(opts, summaryFor()); return { code: 0, signal: null }; }
        writeSummary(opts, failedIn('tests/rendering/b.spec.js')); return { code: 1, signal: null };
      },
    });
    const { code, lines } = await run({ 'a.spec.js': 3, 'b.spec.js': 2 }, execute, { CTM_TEST_FLAKY_LEDGER_PATH: store });
    assert.equal(code, expected);
    assert.equal(calls.length, 3);
    assert.match(lines, /VERDICT: INCONCLUSIVE \(shard 1\/2/);
    assert.equal(/FLAKY \(rerun passed alone\)/.test(lines), rerunPasses);
    assert.doesNotMatch(lines, /VERDICT: PASS/);
    assert.equal(readLedger(store).length, rerunPasses ? 1 : 0);
  }
});

test('coverage: exit zero without a summary is never pass', async () => {
  const { code } = await run({ 'a.spec.js': 1 }, async () => ({ code: 0, signal: null }));
  assert.equal(code, 3);
});

test('discovery: a valid full-project empty report executes no browser', async () => {
  let executions = 0;
  const { code, project } = await run({ 'a.spec.js': 0 }, async () => { executions += 1; });
  assert.equal(code, 0);
  assert.equal(executions, 0);
  assert.equal(readManifest(project.parent).state, 'empty-discovery');
});

test('discovery: a malformed zero-test spec fails before execution and retains evidence', async () => {
  const project = makeProject({ 'a.spec.js': 0 });
  const report = JSON.parse(project.discover());
  report.suites = [{ specs: [{ tests: [] }], suites: [] }];
  let executions = 0;
  await assert.rejects(runSelectedBrowser(project.files, { projectRoot: project.root, artifactParent: project.parent,
    discover: () => JSON.stringify(report), execute: async () => { executions += 1; }, reservation: encodedReservation }), /no test inventory/);
  assert.equal(executions, 0);
  const manifest = readManifest(project.parent);
  assert.equal(manifest.state, 'failed');
  assert.equal(manifest.phase, 'discovery-parse');
  assert.deepEqual(JSON.parse(fs.readFileSync(manifest.artifacts.discovery, 'utf8')), report);
});

for (const defect of ['primitive-suite', 'null-specs', 'false-specs']) {
  test(`discovery: ${defect} cannot masquerade as an empty inventory`, async () => {
    const project = makeProject({ 'a.spec.js': 0 });
    const report = JSON.parse(project.discover());
    report.suites = defect === 'primitive-suite' ? [1] : [{ specs: defect === 'null-specs' ? null : false, suites: [] }];
    let executions = 0;
    await assert.rejects(runSelectedBrowser(project.files, { projectRoot: project.root, artifactParent: project.parent,
      discover: () => JSON.stringify(report), execute: async () => { executions += 1; }, reservation: encodedReservation }), /invalid browser suite inventory/);
    assert.equal(executions, 0);
    const manifest = readManifest(project.parent);
    assert.equal(manifest.state, 'failed');
    assert.equal(manifest.phase, 'discovery-parse');
    assert.deepEqual(JSON.parse(fs.readFileSync(manifest.artifacts.discovery, 'utf8')), report);
  });
}

for (const invalid of [[], [{}]]) {
  test(`discovery: array suite row ${JSON.stringify(invalid)} fails before execution and retains evidence`, async () => {
    const project = makeProject({ 'a.spec.js': 0 });
    const report = JSON.parse(project.discover());
    report.suites = [invalid];
    let executions = 0;
    await assert.rejects(runSelectedBrowser(project.files, { projectRoot: project.root, artifactParent: project.parent,
      discover: () => JSON.stringify(report), execute: async () => { executions += 1; }, reservation: encodedReservation }), /invalid browser suite inventory/);
    assert.equal(executions, 0);
    const manifest = readManifest(project.parent);
    assert.equal(manifest.state, 'failed');
    assert.equal(manifest.phase, 'discovery-parse');
    assert.deepEqual(JSON.parse(fs.readFileSync(manifest.artifacts.discovery, 'utf8')), report);
  });
}

for (const invalid of [null, false, 0, '']) {
  test(`discovery: nested suites ${JSON.stringify(invalid)} fails before execution and retains evidence`, async () => {
    const project = makeProject({ 'a.spec.js': 0 });
    const report = JSON.parse(project.discover());
    report.suites = [{ specs: [], suites: invalid }];
    let executions = 0;
    await assert.rejects(runSelectedBrowser(project.files, { projectRoot: project.root, artifactParent: project.parent,
      discover: () => JSON.stringify(report), execute: async () => { executions += 1; }, reservation: encodedReservation }), /invalid browser suite inventory/);
    assert.equal(executions, 0);
    const manifest = readManifest(project.parent);
    assert.equal(manifest.state, 'failed');
    assert.equal(manifest.phase, 'discovery-parse');
    assert.deepEqual(JSON.parse(fs.readFileSync(manifest.artifacts.discovery, 'utf8')), report);
  });
}

for (const defect of ['missing-errors', 'non-array-errors', 'missing-root', 'wrong-root']) {
  test(`discovery: ${defect} empty report fails before execution and retains evidence`, async () => {
    const project = makeProject({ 'a.spec.js': 0 });
    const report = JSON.parse(project.discover());
    if (defect === 'missing-errors') delete report.errors;
    if (defect === 'non-array-errors') report.errors = {};
    if (defect === 'missing-root') delete report.config.rootDir;
    if (defect === 'wrong-root') report.config.rootDir = path.join(project.repoRoot, 'unrelated');
    let executions = 0;
    await assert.rejects(runSelectedBrowser(project.files, { projectRoot: project.root, artifactParent: project.parent,
      discover: () => JSON.stringify(report), execute: async () => { executions += 1; }, reservation: encodedReservation }), /browser discovery.*errors|browser discovery.*root/);
    assert.equal(executions, 0);
    const manifest = readManifest(project.parent);
    assert.equal(manifest.state, 'failed');
    assert.equal(manifest.phase, 'discovery-parse');
    assert.deepEqual(JSON.parse(fs.readFileSync(manifest.artifacts.discovery, 'utf8')), report);
  });
}

test('coverage: failed plus interrupted/unobserved original cases never rerun or clear the shard', async () => {
  const store = ledgerPath();
  let calls = 0;
  const { code } = await run({ 'a.spec.js': 3 }, async (cmd, args, opts) => {
    calls += 1;
    if (calls > 1) return passMockShard(args, opts);
    const rows = opts.mockCases.slice(0, 2).map((r, i) => ({ ...r, status: i ? 'interrupted' : 'failed', retry: 0 }));
    writeSummary(opts, summaryFor({ runStatus: 'failed', finalStatus: 'failed', observed: 2,
      counts: { passed: 0, failed: 1, timedOut: 0, interrupted: 1, skipped: 0 }, observedCases: rows,
      unquarantinedFailures: [rows[0]] }));
    return { code: 1, signal: null };
  }, { CTM_TEST_FLAKY_LEDGER_PATH: store });
  assert.equal(code, 1);
  assert.equal(calls, 1);
  assert.deepEqual(readLedger(store), []);
});

for (const defect of ['missing-summary', 'zero', 'skipped-original', 'partial-file', 'foreign-id', 'duplicate-id', 'wrong-name', 'counts-mismatch', 'wrong-schema']) {
  test(`coverage: rerun ${defect} cannot replace the original red`, async () => {
    const store = ledgerPath();
    const { execute } = rerunExecute({ rerunBehavior: (opts) => {
      if (defect === 'missing-summary') return { code: 0, signal: null };
      let rows = opts.mockCases.map(r => ({ ...r, status: 'passed', retry: 0 }));
      if (defect === 'zero') rows = [];
      if (defect === 'skipped-original') rows[0].status = 'skipped';
      if (defect === 'partial-file') rows = rows.slice(0, 1);
      if (defect === 'foreign-id') rows[0].id = 'full:unrelated';
      if (defect === 'duplicate-id') rows[1].id = rows[0].id;
      if (defect === 'wrong-name') rows[0].name = 'not the original failed case';
      const counts = { passed: rows.filter(r => r.status === 'passed').length, failed: 0, timedOut: 0, interrupted: 0,
        skipped: rows.filter(r => r.status === 'skipped').length };
      if (defect === 'counts-mismatch') counts.passed += 1;
      writeSummary(opts, summaryFor({ observed: rows.length, counts, observedCases: rows,
        ...(defect === 'wrong-schema' ? { schema: 99 } : {}) }));
      return { code: 0, signal: null };
    } });
    const { code } = await run({ 'a.spec.js': 3, 'b.spec.js': 2 }, execute, { CTM_TEST_FLAKY_LEDGER_PATH: store });
    assert.equal(code, 1);
    assert.deepEqual(readLedger(store), []);
  });
}

test('coverage: a rerun failure attributed to an unrelated file cannot clear the selected file', async () => {
  const store = ledgerPath();
  const { execute } = rerunExecute({ rerunBehavior: opts => {
    writeSummary(opts, failedIn('tests/rendering/not-selected.spec.js'));
    return { code: 1, signal: null };
  } });
  const { code } = await run({ 'a.spec.js': 3, 'b.spec.js': 2 }, execute, { CTM_TEST_FLAKY_LEDGER_PATH: store });
  assert.equal(code, 1);
  assert.deepEqual(readLedger(store), []);
});

test('ledger: append failure cannot clear the original red', async () => {
  const store = ledgerPath();
  fs.mkdirSync(store);
  const { execute } = rerunExecute({ rerunBehavior: opts => { writeSummary(opts, summaryFor()); return { code: 0, signal: null }; } });
  const { code } = await run({ 'a.spec.js': 3, 'b.spec.js': 2 }, execute, { CTM_TEST_FLAKY_LEDGER_PATH: store });
  assert.equal(code, 1);
});

for (const disposition of ['run', 'not-impacted', 'scheduled-broad-lane', 'deferred-full-release', 'missing-plan', 'missing-row']) {
  test(`recurrence: ${disposition} has honest persisted-plan attribution`, async () => {
    const store = ledgerPath();
    fs.writeFileSync(store, ['prior-a', 'prior-b'].map(run_id => JSON.stringify({
      ts: new Date().toISOString(), project: 'ctm', file: 'tests/rendering/b.spec.js', test: 'chip › shows', run_id,
      kind: 'flaky', cause: 'assertion',
    })).join('\n') + '\n');
    const planData = disposition === 'missing-plan' ? undefined : persistedPlan(disposition === 'missing-row' ? [] : [{
      file: 'packages/ctm/tests/rendering/b.spec.js', project: 'browser', disposition, ...(disposition === 'deferred-full-release' ? { obligation: 'complete-non-soak-browser-release' } : {}),
    }]);
    const { execute } = rerunExecute({ rerunBehavior: opts => { writeSummary(opts, summaryFor()); return { code: 0, signal: null }; } });
    const { code, lines } = await run({ 'a.spec.js': 3, 'b.spec.js': 2 }, execute,
      { CTM_TEST_FLAKY_LEDGER_PATH: store }, { planData });
    assert.equal(code, ['not-impacted', 'scheduled-broad-lane', 'deferred-full-release'].includes(disposition) ? 0 : 1);
    assert.match(lines, /recurr/);
    if (['missing-plan', 'missing-row'].includes(disposition)) assert.doesNotMatch(lines, /not reached/);
  });
}

test('coverage: an entirely unobserved second file cannot be lost when the first file is red', async () => {
  let calls = 0;
  const store = ledgerPath();
  const { code } = await run({ 'a.spec.js': 2, 'c.spec.js': 1 }, async (cmd, args, opts) => {
    calls += 1;
    if (calls > 1) return passMockShard(args, opts);
    const observedCases = opts.mockCases.filter(row => row.file.endsWith('/a.spec.js'))
      .map((row, i) => ({ ...row, retry: 0, status: i ? 'passed' : 'failed' }));
    writeSummary(opts, summaryFor({ runStatus: 'failed', finalStatus: 'failed', observed: 2, observedCases,
      counts: { passed: 1, failed: 1, timedOut: 0, interrupted: 0, skipped: 0 },
      unquarantinedFailures: [observedCases[0]] }));
    return { code: 1, signal: null };
  }, { CTM_BROWSER_SHARDS: '1', CTM_TEST_FLAKY_LEDGER_PATH: store });
  assert.equal(code, 1);
  assert.equal(calls, 1);
  assert.deepEqual(readLedger(store), []);
});

for (const defect of ['version', 'mode', 'mode-type', 'arrays', 'target', 'target-type', 'project', 'foreign-path']) {
  test(`recurrence: ${defect} plan cannot assert not-reached`, async () => {
    const store = ledgerPath();
    fs.writeFileSync(store, ['prior-a', 'prior-b'].map(run_id => JSON.stringify({
      ts: new Date().toISOString(), project: 'ctm', file: 'tests/rendering/b.spec.js', test: 'chip › shows', run_id,
      kind: 'flaky', cause: 'assertion',
    })).join('\n') + '\n');
    const plan = persistedPlan([{ file: 'packages/ctm/tests/rendering/b.spec.js', project: 'browser', disposition: 'not-impacted' }]);
    if (defect === 'version') plan.version = 99;
    if (defect === 'mode') plan.snapshot.mode = 'other-tree';
    if (defect === 'mode-type') plan.snapshot.mode = ['worktree'];
    if (defect === 'arrays') delete plan.changes;
    if (defect === 'target') plan.snapshot = { base: 'a'.repeat(40), target: 'b'.repeat(40), mode: 'outgoing', includes: ['exact-endpoints'] };
    if (defect === 'target-type') plan.snapshot.target = ['b'.repeat(40)];
    if (defect === 'project') plan.dispositions[0].project = 'root';
    const foreign = path.join(path.dirname(store), 'plan-foreign.json');
    if (defect === 'foreign-path') fs.writeFileSync(foreign, JSON.stringify(plan));
    const { execute } = rerunExecute({ rerunBehavior: opts => { writeSummary(opts, summaryFor()); return { code: 0, signal: null }; } });
    const { code, lines } = await run({ 'a.spec.js': 3, 'b.spec.js': 2 }, execute, { CTM_TEST_FLAKY_LEDGER_PATH: store },
      defect === 'foreign-path' ? { planPath: foreign, readPlanContext: ({ root }) => ({ root, plan: persistedPlan([]) }) }
        : { planData: plan, ...(defect === 'target' ? { readPlanContext: ({ root }) => ({ root, plan: persistedPlan([]) }) } : {}) });
    assert.equal(code, 1);
    assert.doesNotMatch(lines, /not reached/);
  });
}

test('recurrence accepts the actual deferred-full-release enum on unrelated plan rows', async () => {
  const store = ledgerPath();
  fs.writeFileSync(store, ['prior-a', 'prior-b'].map(run_id => JSON.stringify({ ts: new Date().toISOString(), project: 'ctm',
    file: 'tests/rendering/b.spec.js', test: 'chip › shows', run_id, kind: 'flaky', cause: 'assertion' })).join('\n') + '\n');
  const planData = persistedPlan([
    { file: 'packages/ctm/tests/rendering/a.spec.js', project: 'browser', disposition: 'deferred-full-release', obligation: 'complete-non-soak-browser-release' },
    { file: 'packages/ctm/tests/rendering/b.spec.js', project: 'browser', disposition: 'not-impacted' },
  ]);
  const { execute } = rerunExecute({ rerunBehavior: opts => { writeSummary(opts, summaryFor()); return { code: 0, signal: null }; } });
  const { code } = await run({ 'a.spec.js': 3, 'b.spec.js': 2 }, execute, { CTM_TEST_FLAKY_LEDGER_PATH: store }, { planData });
  assert.equal(code, 0);
});

for (const defect of ['stale-same-repo', 'changed-inputs', 'wrong-root']) {
  test(`recurrence: ${defect} current context cannot bless a not-reached plan`, async () => {
    const store = ledgerPath();
    fs.writeFileSync(store, ['prior-a', 'prior-b'].map(run_id => JSON.stringify({ ts: new Date().toISOString(), project: 'ctm',
      file: 'tests/rendering/b.spec.js', test: 'chip › shows', run_id, kind: 'flaky', cause: 'assertion' })).join('\n') + '\n');
    const row = { file: 'packages/ctm/tests/rendering/b.spec.js', project: 'browser', disposition: 'not-impacted' };
    const planData = persistedPlan([row]);
    let readCount = 0;
    const readPlanContext = ({ root }) => {
      readCount += 1;
      return { root: defect === 'wrong-root' ? path.dirname(store) : root,
        plan: persistedPlan([{ ...row, disposition: defect === 'stale-same-repo' ? 'run' : row.disposition }],
          defect === 'changed-inputs' ? { changes: [{ status: 'M', to: 'packages/ctm/public/index.html' }] } : {}) };
    };
    const { execute } = rerunExecute({ rerunBehavior: opts => { writeSummary(opts, summaryFor()); return { code: 0, signal: null }; } });
    const { code, lines } = await run({ 'a.spec.js': 3, 'b.spec.js': 2 }, execute, { CTM_TEST_FLAKY_LEDGER_PATH: store }, { planData, readPlanContext });
    assert.equal(code, 1);
    assert.equal(readCount, 1);
    assert.doesNotMatch(lines, /not reached/);
  });
}

test('CLI forwards the persisted plan without treating it as a selected browser file', async () => {
  const calls = [];
  const plan = path.join(path.dirname(ledgerPath()), 'plan.json');
  assert.equal(await main(['--plan', plan, 'tests/rendering/a.spec.js'], async (files, options) => {
    calls.push({ files, options }); return 0;
  }), 0);
  assert.deepEqual(calls, [{ files: ['tests/rendering/a.spec.js'], options: { planPath: plan } }]);
  await assert.rejects(main(['--plan']), /requires a persisted plan/);
});

for (const form of ['absolute', 'dot-relative', 'duplicate-aliases']) {
  test(`selector normalization preserves ${form} whole-file selection`, async () => {
    const project = makeProject({ 'a.spec.js': 2 });
    const absolute = path.join(project.root, project.files[0]);
    const selected = form === 'absolute' ? [absolute] : form === 'dot-relative' ? [`./${project.files[0]}`]
      : [project.files[0], absolute, `./${project.files[0]}`];
    const calls = [];
    const code = await runSelectedBrowser(selected, { projectRoot: project.root, artifactParent: project.parent,
      discover: project.discover, execute: async (cmd, args, opts) => {
        calls.push(args.slice(args.indexOf('--retries=0') + 1)); return passMockShard(args, opts);
      }, reservation: encodedReservation });
    assert.equal(code, 0);
    assert.deepEqual(calls, [selectorsFor(project.root, project.files)]);
    assert.deepEqual(readManifest(project.parent).selectedFiles, project.files);
  });
}

test('selector normalization rejects a symlink that escapes the rendering root', async () => {
  const project = makeProject({ 'a.spec.js': 1 });
  const outside = path.join(project.parent, 'outside.spec.js');
  fs.writeFileSync(outside, '');
  const link = path.join(project.root, 'tests', 'rendering', 'escape.spec.js');
  fs.symlinkSync(outside, link);
  await assert.rejects(runSelectedBrowser([link], { projectRoot: project.root, artifactParent: project.parent,
    discover: project.discover, execute: async () => { throw new Error('escaped source must not execute'); }, reservation: encodedReservation }), /invalid selected browser file/);
});

test('unknown initial concurrency is null and cannot fabricate a one-shard flake event', async () => {
  const { rerunFailedFilesOnce } = require('../tools/test-browser-selection-rerun');
  const store = ledgerPath();
  const row = { id: 'full:b-0', project: 'full', file: 'tests/rendering/b.spec.js', name: 'chip › shows' };
  const result = await rerunFailedFilesOnce({
    projectRoot: path.dirname(store), env: { CTM_TEST_FLAKY_LEDGER_PATH: store }, write: () => {}, writeErr: () => {},
    outcomes: [{ rerunnable: true, failedByFile: new Map([[row.file, [{ ...row, status: 'failed' }]]]),
      summary: { observedCases: [{ ...row, status: 'failed', retry: 0 }] } }],
    runOne: async () => ({ record: {}, classified: { verdict: 'pass', coverage: { complete: true },
      summary: { observedCases: [{ ...row, status: 'passed', retry: 0 }] } } }),
  });
  assert.equal(result.summary.concurrency, null);
  assert.equal(result.verdicts[row.file], 'fail');
  assert.match(result.summary.evidenceError, /concurrency/);
  assert.deepEqual(readLedger(store), []);
});

// ---- per-file rerun truth; a rerun the budget cut short proves nothing for the files it never finished ----
const firstA = () => failedIn('tests/rendering/a.spec.js');
const firstB = () => failedIn('tests/rendering/b.spec.js');
function rerunBudgetHit(opts, failedIds = []) {
  const observedCases = opts.mockCases.filter(row => row.file === 'tests/rendering/a.spec.js')
    .map(row => ({ ...row, status: failedIds.includes(row.id) ? 'failed' : 'passed', retry: 0 }));
  const unquarantinedFailures = observedCases.filter(row => row.status === 'failed');
  return summaryFor({
    runStatus: 'timedout', finalStatus: 'timedout', observed: observedCases.length,
    counts: { passed: observedCases.filter(row => row.status === 'passed').length, failed: unquarantinedFailures.length,
      timedOut: 0, interrupted: 0, skipped: 0 },
    observedCases, reporterErrors: ['Timed out waiting 1200s for the test suite to run'], unquarantinedFailures,
  });
}

test('a budget-hit rerun fails only the file whose own case failed; the unfinished file is INCONCLUSIVE, unledgered', async () => {
  const store = ledgerPath();
  const { execute } = rerunExecute({
    shard1: firstA(), shard2: firstB(),
    rerunBehavior: (opts) => { writeSummary(opts, rerunBudgetHit(opts, [opts.mockCases.find(row => row.file === 'tests/rendering/a.spec.js').id])); return { code: 1, signal: null }; },
  });
  const { code, project, lines } = await run({ 'a.spec.js': 3, 'b.spec.js': 2 }, execute, { CTM_TEST_FLAKY_LEDGER_PATH: store });
  assert.equal(code, 1);
  assert.match(lines, /VERDICT: FAIL \(rerun: tests\/rendering\/a\.spec\.js failed again: chip › shows\)/);
  assert.doesNotMatch(lines, /rerun: tests\/rendering\/b\.spec\.js failed again/);
  assert.match(lines, /INCONCLUSIVE \(rerun did not finish: [\s\S]*?\): tests\/rendering\/b\.spec\.js — first attempt: 1 failed case\(s\): chip › shows/);
  assert.doesNotMatch(lines, /FLAKY/);
  assert.deepEqual(readLedger(store), []);
  assert.deepEqual(readManifest(project.parent).rerun.verdicts, { 'tests/rendering/a.spec.js': 'fail', 'tests/rendering/b.spec.js': 'inconclusive' });
});

test('a budget-hit rerun with no failures leaves every file INCONCLUSIVE, exit 3, nothing ledgered', async () => {
  const store = ledgerPath();
  const { execute } = rerunExecute({
    shard1: firstA(), shard2: firstB(),
    rerunBehavior: (opts) => { writeSummary(opts, rerunBudgetHit(opts)); return { code: 1, signal: null }; },
  });
  const { code, project, lines } = await run({ 'a.spec.js': 3, 'b.spec.js': 2 }, execute, { CTM_TEST_FLAKY_LEDGER_PATH: store });
  assert.equal(code, 3);
  assert.equal((lines.match(/INCONCLUSIVE \(rerun did not finish/g) || []).length, 2);
  assert.match(lines, /VERDICT: INCONCLUSIVE \(rerun budget: 2 file\(s\) unproven\)/);
  assert.doesNotMatch(lines, /VERDICT: FAIL|FLAKY|VERDICT: PASS/);
  assert.deepEqual(readLedger(store), []);
  assert.deepEqual(readManifest(project.parent).rerun.verdicts, { 'tests/rendering/a.spec.js': 'inconclusive', 'tests/rendering/b.spec.js': 'inconclusive' });
});

test('malformed failure attribution retains the original red without inventing failed again', async () => {
  const store = ledgerPath();
  const { execute } = rerunExecute({
    rerunBehavior: (opts) => {
      const rows = opts.mockCases.map(row => ({ ...row, status: 'passed', retry: 0 }));
      rows[0].status = 'failed';
      writeSummary(opts, summaryFor({ runStatus: 'failed', finalStatus: 'failed', observed: rows.length,
        counts: { passed: rows.length - 1, failed: 1, timedOut: 0, interrupted: 0, skipped: 0 }, observedCases: rows,
        unquarantinedFailures: [{ ...rows[0], id: 'full:foreign' }] }));
      return { code: 1, signal: null };
    },
  });
  const { code, lines } = await run({ 'a.spec.js': 3, 'b.spec.js': 2 }, execute, { CTM_TEST_FLAKY_LEDGER_PATH: store });
  assert.equal(code, 1);
  assert.match(lines, /VERDICT: FAIL \(rerun evidence: tests\/rendering\/b\.spec\.js:/);
  assert.doesNotMatch(lines, /failed again/);
  assert.deepEqual(readLedger(store), []);
});

// ---- Rerun eligibility is per failed case; a per-test timedOut is a failure, not a veto ----
// Builds the shard summary a reporter would write plus the matching discovery inventory. A status string
// per file: p passed, f failed, t timedOut, s skipped, i interrupted. `failures` supply the real ids/names
// of the f/t cases, in order.
const STATUS_OF = { p: 'passed', f: 'failed', t: 'timedOut', s: 'skipped', i: 'interrupted' };
function shardFixture(groups, failures = [], overrides = {}) {
  const queue = [...failures];
  const rows = [];
  const failed = [];
  for (const [file, statuses] of groups) {
    for (const code of statuses) {
      const status = STATUS_OF[code];
      const real = (code === 'f' || code === 't') ? queue.shift() : null;
      const row = { id: real?.id || `full:fx-${rows.length}`, file: `tests/rendering/${file}`, name: real?.name || `case ${rows.length}`, project: 'full' };
      rows.push({ ...row, status, retry: 0 });
      if (real) failed.push({ id: row.id, file: row.file, name: row.name, status });
    }
  }
  const counts = { passed: 0, failed: 0, timedOut: 0, interrupted: 0, skipped: 0 };
  for (const row of rows) counts[row.status] += 1;
  const expected = rows.map(({ id, file, name, project }) => ({ id, file, name, project }));
  const summary = { schema: 1, runStatus: 'failed', finalStatus: 'failed', observed: rows.length, counts,
    unquarantinedFailures: failed, quarantinedFailures: 0, reporterErrors: [], expectedCases: expected, observedCases: rows, ...overrides };
  return { expected, summary };
}
function classifyFixture({ expected, summary }, record = { code: 1, signal: null, error: null }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sel-shards-classify-'));
  tmpDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'run-summary.json'), JSON.stringify(summary));
  return classifyShard(record, dir, expected);
}
const FX_FAILED_A = { id: 'full:fx-a', name: 'chip › shows' };
const FX_TIMED_OUT_B = { id: 'full:fx-b', name: 'chip › times out' };
const mixedFixture = () => shardFixture([['a.spec.js', 'fpp'], ['b.spec.js', 'tp']], [FX_FAILED_A, FX_TIMED_OUT_B]);

// One shard holding a (3 cases) and b (2 cases): a's first case failed, b's first case timed out.
function mixedFirstAttempt(opts) {
  writeSummary(opts, summaryFor({ runStatus: 'failed', finalStatus: 'failed', unquarantinedFailures: [
    { file: 'tests/rendering/a.spec.js', name: 'chip › shows', status: 'failed' },
    { file: 'tests/rendering/b.spec.js', name: 'chip › shows', status: 'timedOut' },
  ] }));
  return { code: 1, signal: null };
}
const RERUN_ID = /-sel-rerun$/;

test('one failed case and one timedOut case in the same shard are both rerunnable; both rerun alone and both pass -> FLAKY, exit 0', async () => {
  const classified = classifyFixture(mixedFixture());
  assert.equal(classified.verdict, 'fail');
  assert.equal(classified.rerunnable, true);
  assert.equal(classified.rerunSkipReason, null);
  assert.deepEqual([...classified.failedByFile.keys()].sort(), ['tests/rendering/a.spec.js', 'tests/rendering/b.spec.js']);

  const store = ledgerPath();
  const calls = [];
  const execute = async (cmd, args, opts) => {
    calls.push({ args, env: opts.env });
    if (RERUN_ID.test(opts.env.CTM_RENDER_RUN_ID)) return passMockShard(args, opts);
    return mixedFirstAttempt(opts);
  };
  const { code, project, lines } = await run({ 'a.spec.js': 3, 'b.spec.js': 2 }, execute, { CTM_BROWSER_SHARDS: '1', CTM_TEST_FLAKY_LEDGER_PATH: store });
  assert.equal(code, 0);
  assert.equal(calls.length, 2, 'one shard plus exactly one rerun');
  assert.deepEqual(calls[1].args.slice(calls[1].args.indexOf('--retries=0') + 1), selectorsFor(project.root, ['tests/rendering/a.spec.js', 'tests/rendering/b.spec.js']));
  assert.equal((lines.match(/FLAKY \(rerun passed alone\)/g) || []).length, 2);
  assert.match(lines, /VERDICT: PASS \(with 2 FLAKY file\(s\)/);
  assert.doesNotMatch(lines, /VERDICT: FAIL|rerun skipped/);
  assert.deepEqual(readManifest(project.parent).rerun.verdicts, { 'tests/rendering/a.spec.js': 'flaky', 'tests/rendering/b.spec.js': 'flaky' });
  assert.equal(readLedger(store).length, 2);
});

test('inside the rerun, a passes alone (FLAKY) while b times out again (FAIL failed again) -> exit 1', async () => {
  const store = ledgerPath();
  const execute = async (cmd, args, opts) => {
    if (!RERUN_ID.test(opts.env.CTM_RENDER_RUN_ID)) return mixedFirstAttempt(opts);
    writeSummary(opts, summaryFor({ runStatus: 'failed', finalStatus: 'failed',
      unquarantinedFailures: [{ file: 'tests/rendering/b.spec.js', name: 'chip › shows', status: 'timedOut' }] }));
    return { code: 1, signal: null };
  };
  const { code, project, lines } = await run({ 'a.spec.js': 3, 'b.spec.js': 2 }, execute, { CTM_BROWSER_SHARDS: '1', CTM_TEST_FLAKY_LEDGER_PATH: store });
  assert.equal(code, 1);
  assert.match(lines, /FLAKY \(rerun passed alone\): tests\/rendering\/a\.spec\.js/);
  assert.doesNotMatch(lines, /FLAKY \(rerun passed alone\): tests\/rendering\/b\.spec\.js/);
  assert.match(lines, /VERDICT: FAIL \(rerun: tests\/rendering\/b\.spec\.js failed again: chip › shows\)/);
  assert.deepEqual(readManifest(project.parent).rerun.verdicts, { 'tests/rendering/a.spec.js': 'flaky', 'tests/rendering/b.spec.js': 'fail' });
  const records = readLedger(store);
  assert.deepEqual(records.map((r) => r.file), ['tests/rendering/a.spec.js']);
});

test('a budget-hit shard with no failed case stays INCONCLUSIVE and is not rerun', async () => {
  const calls = [];
  const execute = async (cmd, args, opts) => {
    calls.push(opts.env.CTM_RENDER_RUN_ID);
    if (/-sel-1$/.test(opts.env.CTM_RENDER_RUN_ID)) { writeSummary(opts, TIMEDOUT); return { code: 1, signal: null }; }
    return passMockShard(args, opts);
  };
  const { code, lines } = await run({ 'a.spec.js': 3, 'b.spec.js': 2 }, execute);
  assert.equal(code, 3);
  assert.equal(calls.length, 2, 'no rerun shard');
  assert.match(lines, /VERDICT: INCONCLUSIVE \(shard 1\/2/);
  assert.doesNotMatch(lines, /rerun/);
  const classified = classifyFixture(shardFixture([['a.spec.js', 'ppi']], [], { runStatus: 'timedout', finalStatus: 'timedout' }));
  assert.equal(classified.verdict, 'inconclusive');
  assert.equal(classified.rerunnable, undefined);
});

test('an interrupted case makes the shard non-rerunnable and the runner says why', async () => {
  const calls = [];
  const execute = async (cmd, args, opts) => {
    calls.push(opts.env.CTM_RENDER_RUN_ID);
    if (!/-sel-1$/.test(opts.env.CTM_RENDER_RUN_ID)) return passMockShard(args, opts);
 // shard 1 (file a, 3 cases): first failed, second interrupted, third never observed
    const rows = opts.mockCases.slice(0, 2).map((r, i) => ({ ...r, status: i ? 'interrupted' : 'failed', retry: 0 }));
    writeSummary(opts, summaryFor({ runStatus: 'failed', finalStatus: 'failed', observed: 2,
      counts: { passed: 0, failed: 1, timedOut: 0, interrupted: 1, skipped: 0 }, observedCases: rows, unquarantinedFailures: [rows[0]] }));
    return { code: 1, signal: null };
  };
  const { code, lines } = await run({ 'a.spec.js': 3, 'b.spec.js': 2 }, execute, { CTM_TEST_FLAKY_LEDGER_PATH: ledgerPath() });
  assert.equal(code, 1);
  assert.equal(calls.length, 2, 'no rerun shard');
  assert.match(lines, /\[browser-selection\] rerun skipped for shard 1\/2: coverage\n/);
  assert.doesNotMatch(lines, /rerun skipped for shard 2\/2/);
  assert.doesNotMatch(lines, /rerun 1\/1/);
  const classified = classifyFixture(shardFixture([['a.spec.js', 'fi']], [FX_FAILED_A]));
  assert.equal(classified.rerunnable, false);
  assert.equal(classified.rerunSkipReason, 'coverage');
});

test('rerunSkipReason names the first false conjunct, in order', () => {
  const red = () => shardFixture([['a.spec.js', 'fp']], [FX_FAILED_A]);
  const reason = (fixture, record) => classifyFixture(fixture, record).rerunSkipReason;
  assert.equal(reason(red(), { code: 2, signal: null, error: null }), 'code');
  assert.equal(reason(shardFixture([['a.spec.js', 'fp']], [FX_FAILED_A], { runStatus: 'interrupted' })), 'runStatus');
  assert.equal(reason(shardFixture([['a.spec.js', 'fp']], [FX_FAILED_A], { finalStatus: 'passed' })), 'finalStatus');
  assert.equal(reason(shardFixture([['a.spec.js', 'pp']])), 'no-failed-cases');
  assert.equal(reason(shardFixture([['a.spec.js', 'fp']], [FX_FAILED_A], { reporterErrors: ['boom'] })), 'reporterErrors');
  assert.equal(reason(shardFixture([['a.spec.js', 'fi']], [FX_FAILED_A])), 'coverage');
  assert.equal(reason(red()), null);
  assert.equal(classifyFixture(red(), { code: 1, signal: 'SIGKILL', error: null }).rerunSkipReason, 'signal');
});

// A minimised replay: two shard run-summaries. Every shard holds one per-test timedOut, which vetoed
// the rerun of every red in it. Only the fields classifyShard reads are kept: per-file status strings
// in run order and the failed/timedOut case ids and names.
const GATE_RUN_FIXTURE = {
 // shard 1: 638 cases in run order
  1: {
    groups: [
      ["pane-presentation-owner.spec.js", "pp"],
      ["scenarios/active-session-title-sync.spec.js", "p"],
      ["scenarios/active-sidebar-divider.spec.js", "pppppp"],
      ["scenarios/approval-intervention-chip.spec.js", "ppp"],
      ["scenarios/approval-preflight-recovery.spec.js", "pp"],
      ["scenarios/approval-toast.spec.js", "ppppp"],
      ["scenarios/approval-transition.spec.js", "p"],
      ["scenarios/blank-tab-long-idle.spec.js", "pppp"],
      ["scenarios/blank-tab-real-click.spec.js", "pp"],
      ["scenarios/blank-tab-retry-recovery.spec.js", "p"],
      ["scenarios/browser-renderer-lane.spec.js", "p"],
      ["scenarios/claude-approval-long-tool-line.spec.js", "p"],
      ["scenarios/claude-tui-sticky-block.spec.js", "ppp"],
      ["scenarios/client-error-rollup.spec.js", "p"],
      ["scenarios/codex-auto-follow.spec.js", "fppppp"],
      ["scenarios/codex-busy-scan-throttle.spec.js", "p"],
      ["scenarios/codex-durable-final.spec.js", "ppppppppp"],
      ["scenarios/codex-local-echo.spec.js", "ppp"],
      ["scenarios/codex-operational-warning-terminal.spec.js", "p"],
      ["scenarios/codex-stale-snapshot-typing.spec.js", "p"],
      ["scenarios/codex-terminal-affordances.spec.js", "ppp"],
      ["scenarios/codex-typing-heal-exemption.spec.js", "pp"],
      ["scenarios/compact-banner-idle-signal.spec.js", "ppppp"],
      ["scenarios/composer-control-trial.spec.js", "s"],
      ["scenarios/composer-stable-diverge-typing-heal.spec.js", "ppp"],
      ["scenarios/conversation-monotonic-history.spec.js", "p"],
      ["scenarios/conversation-reprime.spec.js", "ppppppppp"],
      ["scenarios/conversation-search.spec.js", "p"],
      ["scenarios/conversation-streaming-partial-dedup.spec.js", "pp"],
      ["scenarios/deferred-session-revive.spec.js", "pp"],
      ["scenarios/dpi-change.spec.js", "p"],
      ["scenarios/exit-visibility.spec.js", "ps"],
      ["scenarios/feedback-composer.spec.js", "ppp"],
      ["scenarios/flow-control.spec.js", "p"],
      ["scenarios/harvest-deferred.spec.js", "p"],
      ["scenarios/hot-cache-prune-triggers.spec.js", "pppp"],
      ["scenarios/idle-stale-frame-heal.spec.js", "ppppp"],
      ["scenarios/image-upload-priority-wedge.spec.js", "p"],
      ["scenarios/input-settle-recheck.spec.js", "p"],
      ["scenarios/micro-flap-converge.spec.js", "pp"],
      ["scenarios/mobile-devtunnel-origin.spec.js", "pppppppppp"],
      ["scenarios/mobile-pwa.spec.js", "pppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppp"],
      ["scenarios/mobile-skill-picker.spec.js", "p"],
      ["scenarios/model-identity.spec.js", "ppppp"],
      ["scenarios/models-layout.spec.js", "ppppppp"],
      ["scenarios/models-panel-layout.spec.js", "p"],
      ["scenarios/new-session-mcp-profile.spec.js", "pp"],
      ["scenarios/output-budget.spec.js", "p"],
      ["scenarios/output-freeze.spec.js", "pppppppp"],
      ["scenarios/prompts-interaction-resilience.spec.js", "ppp"],
      ["scenarios/prompts-toolbar.spec.js", "pp"],
      ["scenarios/queue-draft-resilience.spec.js", "p"],
      ["scenarios/real-cc-startup.spec.js", "p"],
      ["scenarios/real-codex-dsr-query.spec.js", "pp"],
      ["scenarios/real-codex-skill-row.spec.js", "s"],
      ["scenarios/recent-session-sort.spec.js", "ppppp"],
      ["scenarios/reconnect.spec.js", "pppppp"],
      ["scenarios/render-completion-ledger.spec.js", "p"],
      ["scenarios/resource-map.spec.js", "p"],
      ["scenarios/restart-resume-narration-detail.spec.js", "pppp"],
      ["scenarios/restore-readiness-state.spec.js", "p"],
      ["scenarios/resume-loading-overlay-visual.spec.js", "p"],
      ["scenarios/review-empty-terminal.spec.js", "ppp"],
      ["scenarios/review-tab.spec.js", "pppppppppppppppp"],
      ["scenarios/routing-workflows.spec.js", "pp"],
      ["scenarios/screenshot-editor.spec.js", "ppppp"],
      ["scenarios/scrollback-archive-blank-burst.spec.js", "t"],
      ["scenarios/session-image-ref-recovery.spec.js", "p"],
      ["scenarios/session-rename-mirror.spec.js", "ppp"],
      ["scenarios/session-search-dedupe.spec.js", "ppppppppp"],
      ["scenarios/session-surface-switching.spec.js", "p"],
      ["scenarios/session-tab-status.spec.js", "pppp"],
      ["scenarios/session-title-branch-badge.spec.js", "pppppppppppp"],
      ["scenarios/setup-gws-reauth-alert.spec.js", "ppp"],
      ["scenarios/setup-provider-default.spec.js", "ppppppp"],
      ["scenarios/setup-slack-auth-flow.spec.js", "p"],
      ["scenarios/smart-routing-picker.spec.js", "pp"],
      ["scenarios/stale-tab-recovery.spec.js", "ppppppppp"],
      ["scenarios/standup-command-nav.spec.js", "ppppppppppppppp"],
      ["scenarios/state-sync-predict.spec.js", "p"],
      ["scenarios/status-detector.spec.js", "pppppppppp"],
      ["scenarios/stream-chrome-governance.spec.js", "pp"],
      ["scenarios/switch-in-sidebar-width.spec.js", "p"],
      ["scenarios/tab-overflow-menu.spec.js", "p"],
      ["scenarios/tab-switch-idempotency.spec.js", "ppppppp"],
      ["scenarios/tabswitch-lease-recovery.spec.js", "pppp"],
      ["scenarios/terminal-bootstrap-cold-switch.spec.js", "p"],
      ["scenarios/terminal-history-keyboard-isolation.spec.js", "p"],
      ["scenarios/terminal-image-attachments.spec.js", "pppppppppppppppppppppppppppppppppppp"],
      ["scenarios/terminal-input-routing.spec.js", "pp"],
      ["scenarios/toast-dismiss.spec.js", "pppp"],
      ["scenarios/topbar-mic-light.spec.js", "p"],
      ["scenarios/tui-redraw.spec.js", "p"],
      ["scenarios/tui-rerender.spec.js", "ppppp"],
      ["scenarios/update-wizard.spec.js", "pppppppp"],
      ["scenarios/memda-attachment-switch-dialog.spec.js", "pp"],
      ["scenarios/memda-hidden-turn.spec.js", "p"],
      ["scenarios/memda-live-transcript-design.spec.js", "pppp"],
      ["scenarios/memda-repair-probe-detail.spec.js", "p"],
      ["scenarios/memda-replace-preservation.spec.js", "pp"],
      ["scenarios/memda-session-default-model.spec.js", "pppppppppppppppppppp"],
      ["scenarios/memda-session-linear-history.spec.js", "ppppppppp"],
      ["scenarios/memda-session-real-message.spec.js", "pppppppppppppppppppppppppppp"],
      ["scenarios/memda-session-scroll.spec.js", "ppppppppppppppppppppppppp"],
      ["scenarios/warm-switch-geometry-reclaim.spec.js", "pp"],
      ["scenarios/wedge-context-loss.spec.js", "s"],
      ["scenarios/wedge-flap-load.spec.js", "p"],
      ["scenarios/worktree-refresh.spec.js", "ppppp"],
      ["scenarios/resume-input-readiness-client.spec.js", "ppp"],
      ["scenarios/xterm-resize-invariant.spec.js", "p"],
      ["scenarios/history-overlay-escape.spec.js", "pppppp"],
    ],
    failures: [
      { id: "full:aaaa0000000000000000-aaaa0000000000000000", status: "failed", name: "full › scenarios/codex-auto-follow.spec.js › Codex auto-follow scroll policy › live output repairs stale non-follow state when the user did not scroll back" },
      { id: "full:bbbb0000000000000000-bbbb0000000000000000", status: "timedOut", name: "full › scenarios/scrollback-archive-blank-burst.spec.js › 300+ blank lines then content on a cold-started session fires exactly one scrollback-archive-blank-burst diag" },
    ],
  },
 // shard 2: 638 cases, counts {"passed":630,"failed":2,"timedOut":1,"interrupted":0,"skipped":5}
  2: {
    groups: [
      ["scenarios/active-session-hash.spec.js", "ppp"],
      ["scenarios/approval-delivery-blocked.spec.js", "ppp"],
      ["scenarios/approval-escalation-layout.spec.js", "p"],
      ["scenarios/approval-ghost-input.spec.js", "pppppp"],
      ["scenarios/approval-manual-review-hold.spec.js", "pppp"],
      ["scenarios/baseline-output.spec.js", "pp"],
      ["scenarios/baseline-reset-parity.spec.js", "p"],
      ["scenarios/blank-tab-worker-saturation.spec.js", "p"],
      ["scenarios/budget-snapshot-race.spec.js", "p"],
      ["scenarios/chrome-toggle-no-resize.spec.js", "ppp"],
      ["scenarios/claude-composer-wheel-routing.spec.js", "p"],
      ["scenarios/client-health-worker-main-stall.spec.js", "p"],
      ["scenarios/codex-clear-scrollback.spec.js", "pfp"],
      ["scenarios/codex-ctrl-c-confirm.spec.js", "p"],
      ["scenarios/codex-frame-owned-viewport.spec.js", "pp"],
      ["scenarios/codex-panel-restore-gap.spec.js", "p"],
      ["scenarios/codex-pin-grid-no-strand.spec.js", "pfp"],
      ["scenarios/codex-render-controller-contract.spec.js", "ppppp"],
      ["scenarios/codex-skill-typing-visual-stability.spec.js", "pppppppppppppppppppppppppppppppppppppppppppppppppppppp"],
      ["scenarios/codex-tab-switch-no-double-render.spec.js", "p"],
      ["scenarios/codex-title-preservation.spec.js", "ppp"],
      ["scenarios/codex-working-status-line.spec.js", "pp"],
      ["scenarios/conversation-catchup-refetch.spec.js", "ppppppppp"],
      ["scenarios/conversation-deferred-restore.spec.js", "p"],
      ["scenarios/conversation-layout.spec.js", "ppppppppppp"],
      ["scenarios/conversation-meta-cards.spec.js", "pppp"],
      ["scenarios/conversation-prompt-jump.spec.js", "p"],
      ["scenarios/conversation-windowing.spec.js", "pp"],
      ["scenarios/cross-surface-deferred-resilience.spec.js", "ppp"],
      ["scenarios/deferred-restore-input-release.spec.js", "t"],
      ["scenarios/deferred-restore-ready.spec.js", "ppppp"],
      ["scenarios/dimension-authority.spec.js", "pp"],
      ["scenarios/dimension-mismatch.spec.js", "pppppppp"],
      ["scenarios/document-review-links.spec.js", "pppppppppppp"],
      ["scenarios/feedback-topbar.spec.js", "p"],
      ["scenarios/final-answer-deep-link.spec.js", "pppppp"],
      ["scenarios/geometry-forced-ack-loop.spec.js", "p"],
      ["scenarios/hidden-return-typing.spec.js", "p"],
      ["scenarios/replay-scenario.spec.js", "p"],
      ["scenarios/input-freeze.spec.js", "ppppp"],
      ["scenarios/input-independent-of-render.spec.js", "pp"],
      ["scenarios/lazy-creation.spec.js", "p"],
      ["scenarios/micro-rows-flap-suppressed.spec.js", "pppppp"],
      ["scenarios/modal-over-terminal-escape.spec.js", "p"],
      ["scenarios/model-selector-focus.spec.js", "ppppppp"],
      ["scenarios/models-page.spec.js", "ppppppppppppppppppppppppppppppppppp"],
      ["scenarios/multi-tab-stress.spec.js", "pp"],
      ["scenarios/native-created-bootstrap.spec.js", "p"],
      ["scenarios/new-session-cwd.spec.js", "pppppppppp"],
      ["scenarios/password-manager-autocomplete.spec.js", "ppppp"],
      ["scenarios/post-restart-claude-stale-frame.spec.js", "p"],
      ["scenarios/prompt-nav-cache.spec.js", "pppppppppppppppp"],
      ["scenarios/prompts-deferred-resilience.spec.js", "pp"],
      ["scenarios/queue-panel-never-retires.spec.js", "p"],
      ["scenarios/real-agent-tab-switch.spec.js", "ppp"],
      ["scenarios/real-cc-tab-switch.spec.js", "pppp"],
      ["scenarios/real-cc-tool-turn.spec.js", "pp"],
      ["scenarios/real-cc-truecolor.spec.js", "p"],
      ["scenarios/reconciliation.spec.js", "pppppppp"],
      ["scenarios/recovered-prompt-input-lock.spec.js", "p"],
      ["scenarios/reflow-recovery.spec.js", "ppppp"],
      ["scenarios/renderer-local-fallback.spec.js", "p"],
      ["scenarios/restart-banner.spec.js", "ppppppppp"],
      ["scenarios/restart-resume-retryable-banner.spec.js", "pp"],
      ["scenarios/restart-resume-single-surface.spec.js", "p"],
      ["scenarios/restore-seed-before-live.spec.js", "p"],
      ["scenarios/resume-lifecycle-agent-agnostic.spec.js", "ppppppp"],
      ["scenarios/saved-scrollback-release-truth.spec.js", "p"],
      ["scenarios/secondary-push-fenced-primary.spec.js", "p"],
      ["scenarios/seed-then-altscreen-history.spec.js", "ps"],
      ["scenarios/session-lifecycle.spec.js", "ppp"],
      ["scenarios/session-runtime-authority-matrix.spec.js", "p"],
      ["scenarios/session-status-parity.spec.js", "ppppppppp"],
      ["scenarios/session-status-typing.spec.js", "pppp"],
      ["scenarios/session-tooltip-freshness.spec.js", "ppp"],
      ["scenarios/settle-recheck-fast-confirm.spec.js", "p"],
      ["scenarios/setup-network-access.spec.js", "pppppppppppppppppppppppppppppppppppp"],
      ["scenarios/sidebar-width-persistence.spec.js", "pppp"],
      ["scenarios/slash-picker.spec.js", "pppppppppppppppppppppppppppppppppppppppppp"],
      ["scenarios/snapshot-restore-ordering.spec.js", "pppppp"],
      ["scenarios/state-sync-apply.spec.js", "ppppppppp"],
      ["scenarios/state-sync-bg-throttle.spec.js", "p"],
      ["scenarios/state-sync-e2e.spec.js", "pp"],
      ["scenarios/stream-resize-deferral.spec.js", "ppppppp"],
      ["scenarios/stuck-turn-watchdog.spec.js", "p"],
      ["scenarios/switch-latency-budget.spec.js", "s"],
      ["scenarios/tab-overflow-navigation.spec.js", "p"],
      ["scenarios/tab-switch-queue.spec.js", "ppppppppppppppppppppppp"],
      ["scenarios/terminal-history-back-to-live.spec.js", "p"],
      ["scenarios/terminal-history-file-backed.spec.js", "pp"],
      ["scenarios/terminal-history-scroll-to-live.spec.js", "p"],
      ["scenarios/terminal-prompt-chip-anchor.spec.js", "pppp"],
      ["scenarios/theme-preference.spec.js", "ppppp"],
      ["scenarios/topbar-more-menu.spec.js", "pppp"],
      ["scenarios/transport-only-reconnect.spec.js", "p"],
      ["scenarios/tui-wheel-down-unstrand.spec.js", "pppppppppp"],
      ["scenarios/typing-under-compact-burst.spec.js", "pp"],
      ["scenarios/typing-under-provider-stream.spec.js", "s"],
      ["scenarios/unified-history-scroll.spec.js", "pppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppss"],
      ["scenarios/memda-default-chat-tree.spec.js", "ppppppp"],
      ["scenarios/memda-permission-history.spec.js", "ppppp"],
      ["scenarios/memda-prompt-nav.spec.js", "pp"],
      ["scenarios/memda-provider-error.spec.js", "p"],
      ["scenarios/memda-service-alert-repair.spec.js", "ppp"],
      ["scenarios/memda-session-branching.spec.js", "pppppppppppppppp"],
      ["scenarios/memda-session-composer.spec.js", "ppppppppppppppppppppppppppp"],
      ["scenarios/memda-task-message-expand.spec.js", "pp"],
      ["scenarios/warm-session-instant-switch.spec.js", "p"],
      ["scenarios/wedge-desync-storm.spec.js", "p"],
      ["scenarios/wedge-stale-hidden.spec.js", "p"],
      ["scenarios/wedge-two-viewer.spec.js", "pp"],
      ["switch-churn-fuzz.spec.js", "p"],
      ["switch-single-paint.spec.js", "ppp"],
      ["scenarios/history-top-edge-truth.spec.js", "ppp"],
    ],
    failures: [
      { id: "full:cccc0000000000000000-cccc0000000000000000", status: "failed", name: "full › scenarios/codex-clear-scrollback.spec.js › Codex clear scrollback handling › Codex prompt anchors to semantic bottom when unfocused; focused typing does NOT re-anchor viewport" },
      { id: "full:dddd0000000000000000-dddd0000000000000000", status: "failed", name: "full › scenarios/codex-pin-grid-no-strand.spec.js › legacy pin (CTM_FIT_AGENT_PANE=false): narrow keeps grid width, scrolls horizontally" },
      { id: "full:eeee0000000000000000-eeee0000000000000000", status: "timedOut", name: "full › scenarios/deferred-restore-input-release.spec.js › deferred-restore terminal input release (live contract) › a real deferred restore admits raw bytes from transport facts alone, with no lease key on the wire" },
    ],
  },
};

for (const [shard, replay] of Object.entries(GATE_RUN_FIXTURE)) {
  test(`a gate shard ${shard} is rerunnable (a per-test timedOut no longer vetoes it)`, () => {
    const rows = replay.groups.reduce((n, [, statuses]) => n + statuses.length, 0);
    assert.equal(rows, 638);
    const fixture = shardFixture(replay.groups, replay.failures);
    assert.ok(fixture.summary.counts.timedOut >= 1, 'the fixture keeps the per-test timedOut that caused the veto');
    const classified = classifyFixture(fixture);
    assert.equal(classified.verdict, 'fail');
    assert.equal(classified.rerunnable, true);
    assert.equal(classified.rerunSkipReason, null);
    assert.equal(classified.coverage.complete, true);
    assert.equal(classified.failures.length, replay.failures.length);
  });
}

// ---------------------------------------------------------------------------------------------
// tools/test-render-lane.js -- the image and curated lanes rerun failed cases once.
// A fake Playwright CLI stands in for the real one (injected through runRenderLane's `cli`
// parameter); it logs every invocation, writes .last-run.json + run-summary.json like the real
// reporters, and fails or passes according to FAKE_MODE.
// ---------------------------------------------------------------------------------------------
const flakyLedgerLibForLane = require('../tools/flaky-ledger-lib');
const { runRenderLane, parseArgs: parseLaneArgs } = require('../tools/test-render-lane');

const FAKE_PLAYWRIGHT = `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const out = process.env.CTM_RENDER_OUTPUT_DIR;
const lastFailed = args.includes('--last-failed');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, out, lastFailed, budget: process.env.CTM_RENDER_GLOBAL_TIMEOUT_MS, runId: process.env.CTM_RENDER_RUN_ID || null,
  hadLastRun: out ? fs.existsSync(path.join(out, '.last-run.json')) : false }) + '\\n');
const mode = process.env.FAKE_MODE;
const failure = { file: 'scenarios/fake.spec.js', name: 'fake › renders cleanly', status: 'failed', error: 'boom', id: 'smoke-image:abc' };
const expected = { id: 'smoke-image:abc', file: 'scenarios/fake.spec.js', name: 'fake › renders cleanly', project: 'smoke-image' };
const summary = (runStatus, failures) => ({ schema: 1, runStatus, finalStatus: runStatus === 'passed' ? 'passed' : 'failed', observed: 1, counts: { passed: failures.length ? 0 : 1, failed: failures.length, timedOut: 0, interrupted: 0, skipped: 0 }, unquarantinedFailures: failures, quarantinedFailures: 0, reporterErrors: process.env.FAKE_REPORTER_ERROR ? ['reporter exploded'] : [], expectedCases: [expected], observedCases: [{ ...expected, status: failures.length ? 'failed' : 'passed', retry: 0 }] });
function finish(code, runStatus, failures) {
  if (out) {
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, '.last-run.json'), JSON.stringify({ status: runStatus === 'passed' ? 'passed' : 'failed', failedTests: failures.map(f => f.id) }));
    fs.writeFileSync(path.join(out, 'run-summary.json'), JSON.stringify(summary(runStatus, failures)));
  }
  process.exit(code);
}
if (mode === 'pass') finish(0, 'passed', []);
if (!lastFailed) {
  if (mode === 'timedout') finish(1, 'timedout', [failure]);
  if (mode === 'crash') process.exit(2);
  finish(1, 'failed', [failure]);
}
if (!out || !fs.existsSync(path.join(out, '.last-run.json'))) { process.stderr.write('no .last-run.json to rerun from\\n'); process.exit(1); }
if (mode === 'flaky') finish(0, 'passed', []);
if (mode === 'rerun-timedout') finish(1, 'timedout', []);
finish(1, 'failed', [failure]);
`;

async function laneFixture(mode, { env = {}, seed = 0, runOptions = {} } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'render-lane-')));
  tmpDirs.push(dir);
  const cli = path.join(dir, 'fake-playwright.js');
  fs.writeFileSync(cli, FAKE_PLAYWRIGHT);
  const outputDir = path.join(dir, 'out');
  const storePath = path.join(dir, 'flake-events.jsonl');
  const log = path.join(dir, 'invocations.jsonl');
  for (let i = 0; i < seed; i++) {
    const at = new Date().toISOString();
    flakyLedgerLibForLane.appendFlakeEvents(flakyLedgerLibForLane.buildLedgerRecords([{
      file: 'scenarios/fake.spec.js', test: 'fake › renders cleanly', at, attempt: 1, concurrency: 1, tier: 'render', failureText: 'earlier flake',
    }], { project: 'ctm', runId: `prior-run-${i}` }), { storePath });
  }
  const lines = [];
  const code = await runRenderLane({
    projectRoot: dir, projects: ['smoke-image', 'other'], budgetMs: 240000, cli, storePath,
    env: { PATH: process.env.PATH, FAKE_MODE: mode, FAKE_LOG: log, CTM_RENDER_OUTPUT_DIR: outputDir, CTM_RENDER_RUN_ID: 'gate-1-lane', ...env },
    write: s => lines.push(s), writeErr: s => lines.push(s), ...runOptions,
  });
  const invocations = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
  const ledger = fs.existsSync(storePath) ? fs.readFileSync(storePath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
  return { code, text: lines.join(''), invocations, ledger, outputDir };
}

test('a render-lane failure reruns only the failed cases once; a rerun pass is FLAKY evidence and exit 0', async () => {
  const r = await laneFixture('flaky');
  assert.equal(r.code, 0);
  assert.match(r.text, /rerun 1\/1: 1 failed case\(s\) alone/);
  assert.match(r.text, /FLAKY \(rerun passed\): scenarios\/fake\.spec\.js :: fake › renders cleanly/);
  assert.equal(r.invocations.length, 2);
  const [first, second] = r.invocations;
  assert.deepEqual(first.args, ['test', '--config', 'tests/rendering/playwright.config.js', '--project=smoke-image', '--project=other']);
  assert.equal(first.lastFailed, false);
  assert.equal(first.budget, '240000');
  assert.equal(second.lastFailed, true);
  assert.equal(second.out, path.join(r.outputDir, 'rerun'));
  assert.equal(second.hadLastRun, true);
  assert.equal(second.runId, 'gate-1-lane-rerun');
  assert.equal(r.ledger.length, 1);
  assert.equal(r.ledger[0].source, 'render-lane-rerun');
  assert.equal(r.ledger[0].file, 'scenarios/fake.spec.js');
  assert.equal(r.ledger[0].test, 'fake › renders cleanly');
  assert.equal(r.ledger[0].project, 'ctm');
});

test('a passing first run is exit 0 with no rerun and no ledger write', async () => {
  const r = await laneFixture('pass');
  assert.equal(r.code, 0);
  assert.equal(r.invocations.length, 1);
  assert.equal(r.ledger.length, 0);
  assert.doesNotMatch(r.text, /rerun/);
});

test('a case that fails again on rerun is a FAIL', async () => {
  const r = await laneFixture('always');
  assert.equal(r.code, 1);
  assert.match(r.text, /VERDICT: FAIL \(rerun: scenarios\/fake\.spec\.js :: fake › renders cleanly failed again\)/);
  assert.equal(r.invocations.length, 2);
  assert.equal(r.ledger.length, 0);
});

test('a run-level timedout is never rerun and keeps its exit code', async () => {
  const r = await laneFixture('timedout');
  assert.equal(r.code, 1);
  assert.match(r.text, /VERDICT: FAIL/);
  assert.equal(r.invocations.length, 1);
});

test('reporter errors, a non-1 exit and a missing summary are never rerun either', async () => {
  const reporter = await laneFixture('always', { env: { FAKE_REPORTER_ERROR: '1' } });
  assert.equal(reporter.code, 1);
  assert.match(reporter.text, /VERDICT: FAIL/);
  assert.equal(reporter.invocations.length, 1);
  const crash = await laneFixture('crash');
  assert.equal(crash.code, 3);
  assert.match(crash.text, /INCONCLUSIVE/);
  assert.equal(crash.invocations.length, 1);
  const noDir = await laneFixture('always', { env: { CTM_RENDER_OUTPUT_DIR: '' } });
  assert.equal(noDir.code, 1);
  assert.match(noDir.text, /rerun 1\/1:/);
});

test('CTM_TEST_RERUN_FAILED_ONCE=0 disables the rerun', async () => {
  const r = await laneFixture('flaky', { env: { CTM_TEST_RERUN_FAILED_ONCE: '0' } });
  assert.equal(r.code, 1);
  assert.match(r.text, /rerun skipped: CTM_TEST_RERUN_FAILED_ONCE=0/);
  assert.equal(r.invocations.length, 1);
  assert.equal(r.ledger.length, 0);
});

test('a rerun pass that recurs in the flake store is a FAIL (a rerun-pass no longer clears it)', async () => {
  const r = await laneFixture('flaky', { seed: 1 });
  assert.equal(r.code, 1);
  assert.match(r.text, /VERDICT: FAIL \(rerun evidence: scenarios\/fake\.spec\.js :: fake › renders cleanly: \[flaky-recurrence\]/);
  assert.doesNotMatch(r.text, /FLAKY \(rerun passed\)/);
  assert.equal(r.ledger.length, 2);
});

test('a ledger write failure is a FAIL, never a silent FLAKY pass', async () => {
  const r = await laneFixture('flaky', { runOptions: { storePath: path.join(os.tmpdir(), 'render-lane-no-such-dir', '\0bad') } });
  assert.equal(r.code, 1);
  assert.match(r.text, /FLAKY evidence NOT appended/);
  assert.match(r.text, /VERDICT: FAIL \(rerun evidence:/);
});

test('a rerun that itself times out at the run level is INCONCLUSIVE (exit 3)', async () => {
  const r = await laneFixture('rerun-timedout');
  assert.equal(r.code, 3);
  assert.match(r.text, /INCONCLUSIVE \(rerun did not finish:/);
  assert.equal(r.ledger.length, 0);
});

test('test-render-lane argument parsing: repeated --project, --budget-ms, bad input rejected', () => {
  assert.deepEqual(parseLaneArgs(['--project', 'curated', '--project=curated-latency-cat', '--budget-ms', '5310000']),
    { projects: ['curated', 'curated-latency-cat'], budgetMs: 5310000 });
  assert.throws(() => parseLaneArgs([]), /usage/);
  assert.throws(() => parseLaneArgs(['--project', 'x', '--budget-ms', 'soon']), /positive integer/);
  assert.throws(() => parseLaneArgs(['--project', 'x', '--surprise']), /unknown argument/);
});

// The per-spec coverage map is recorded and printed, never used for selection.
test('writeCoverageMap builds map.json with repo-relative paths and prints the exact gate line', () => {
  const { writeCoverageMap } = require('../tools/test-browser-selection');
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cov-map-')));
  tmpDirs.push(repo);
  const project = path.join(repo, require('../tools/lib-repo-layout.js').projectDirs(path.resolve(__dirname, '..')).ctm);
  fs.mkdirSync(path.join(project, 'public', 'js'), { recursive: true });
  fs.mkdirSync(path.join(project, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(project, 'public', 'js', 'app.js'), '');
  fs.writeFileSync(path.join(project, 'public', 'index.html'), '');
  const out = path.join(repo, 'out');
  fs.mkdirSync(path.join(out, 'coverage', 'server', 'f-1'), { recursive: true });
  fs.mkdirSync(path.join(out, 'coverage', 'client'), { recursive: true });
  fs.writeFileSync(path.join(out, 'coverage', 'server', 'f-1', 'x.json'), JSON.stringify({ result: [
    { url: `file://${project}/lib/db.js` }, { url: `file://${project}/node_modules/dep/i.js` },
    { url: 'node:fs' }, { url: `file://${os.tmpdir()}/outside.js` },
  ] }));
  fs.writeFileSync(path.join(out, 'coverage', 'server', 'f-1', 'y.json'), JSON.stringify({ result: [{ url: `file://${project}/server.js` }] }));
  fs.writeFileSync(path.join(out, 'coverage', 'client', 'f-1.json'), JSON.stringify({ spec: 'tests/rendering/a.spec.js', urls: [
    'http://127.0.0.1:5000/js/app.js?v=1', 'http://127.0.0.1:5000/', 'http://127.0.0.1:5000/api/health', 'data:text/javascript,1', 'blob:http://x/1',
  ] }));
 // a second spec with a client record only
  fs.writeFileSync(path.join(out, 'coverage', 'client', 'f-2.json'), JSON.stringify({ spec: 'tests/rendering/b.spec.js', urls: ['http://127.0.0.1:5001/js/app.js'] }));
  fs.mkdirSync(path.join(out, 'coverage', 'server', 'f-2'), { recursive: true });
  fs.writeFileSync(path.join(out, 'coverage', 'server', 'f-2', 'x.json'), JSON.stringify({ result: [{ url: `file://${project}/lib/b.js` }] }));
 // a third spec with server files only (incomplete)
  fs.mkdirSync(path.join(out, 'coverage', 'server', 'f-3'), { recursive: true });
  fs.writeFileSync(path.join(out, 'coverage', 'server', 'f-3', 'x.json'), JSON.stringify({ result: [{ url: `file://${project}/lib/c.js` }] }));
  fs.writeFileSync(path.join(out, 'coverage', 'client', 'f-3.json'), JSON.stringify({ spec: 'tests/rendering/c.spec.js', urls: [] }));
 // executed specs: a, b, c ran; d only has skipped cases
  const cases = (specCases) => specCases.map(([file, status], i) => ({ id: `i${i}`, file, name: 'n', project: 'p', status, retry: 0 }));
  fs.mkdirSync(path.join(out, 'shard-1'), { recursive: true });
  fs.mkdirSync(path.join(out, 'rerun'), { recursive: true });
  fs.mkdirSync(path.join(out, 'shard-2'), { recursive: true });
  fs.writeFileSync(path.join(out, 'shard-1', 'run-summary.json'), JSON.stringify({ schema: 1, observedCases: cases([
    ['tests/rendering/a.spec.js', 'passed'], ['tests/rendering/b.spec.js', 'passed'], ['tests/rendering/d.spec.js', 'skipped']]) }));
  fs.writeFileSync(path.join(out, 'rerun', 'run-summary.json'), JSON.stringify({ schema: 1, observedCases: cases([['tests/rendering/c.spec.js', 'failed']]) }));
  fs.writeFileSync(path.join(out, 'shard-2', 'run-summary.json'), '{not json');
  const plan = path.join(repo, 'plan.json');
  fs.writeFileSync(plan, JSON.stringify({ changes: [{ status: 'M', to: 'packages/ctm/lib/db.js' }] }));
  const lines = [];
  const result = writeCoverageMap({ outputRoot: out, projectRoot: project, planPath: plan, write: (t) => lines.push(t) });
  const map = JSON.parse(fs.readFileSync(path.join(out, 'coverage', 'map.json'), 'utf8'));
  assert.deepEqual(map, { version: 1, specs: {
    'tests/rendering/a.spec.js': ['packages/ctm/lib/db.js', 'packages/ctm/public/index.html', 'packages/ctm/public/js/app.js', 'packages/ctm/server.js'],
    'tests/rendering/b.spec.js': ['packages/ctm/lib/b.js', 'packages/ctm/public/js/app.js'],
    'tests/rendering/c.spec.js': ['packages/ctm/lib/c.js'],
  } });
  assert.deepEqual(lines, ['[browser-selection] coverage: 3 specs mapped; this change would have reached 1; complete 2/3 executed\n']);
  assert.equal(result.mapped, 3);
  assert.equal(result.reached, 1);
  assert.equal(result.complete, 2);
  assert.equal(result.executed, 3);
});

test('writeCoverageMap prints nothing and writes nothing when no coverage dir exists', () => {
  const { writeCoverageMap } = require('../tools/test-browser-selection');
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cov-none-')));
  tmpDirs.push(repo);
  fs.mkdirSync(path.join(repo, require('../tools/lib-repo-layout.js').projectDirs(path.resolve(__dirname, '..')).ctm), { recursive: true });
  fs.mkdirSync(path.join(repo, 'out'));
  const lines = [];
  assert.equal(writeCoverageMap({ outputRoot: path.join(repo, 'out'), projectRoot: path.join(repo, require('../tools/lib-repo-layout.js').projectDirs(path.resolve(__dirname, '..')).ctm), write: (t) => lines.push(t) }), null);
  assert.deepEqual(lines, []);
  assert.equal(fs.existsSync(path.join(repo, 'out', 'coverage')), false);
});

test('no selection code path reads coverage/map.json; only the map writer references it', () => {
  const bin = path.join(__dirname, '..', 'tools');
  const selectionPaths = ['test-plan.js', 'curated-browser-membership.js', 'browser-release-core.js', 'test-browser-selection-rerun.js'];
  for (const name of selectionPaths) {
    const file = path.join(bin, name);
    if (!fs.existsSync(file)) continue;
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /coverage[\\/'"`,\s]*map\.json|coverage\/map|writeCoverageMap/, `${name} must not read the coverage map`);
  }
  const source = fs.readFileSync(path.join(bin, 'test-browser-selection.js'), 'utf8');
  const code = source.split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n');
  assert.equal(code.match(/map\.json/g).length, 1, 'exactly one code reference to map.json (the writer)');
  assert.equal(source.match(/writeCoverageMap\(/g).length, 2, 'the writer is defined once and called once; the shard builder never reads the map');
  assert.doesNotMatch(source, /readFileSync\([^)]*map\.json/);
  const consumers = (source.match(/selectUncuratedBrowserFiles/g) || []).length;
  assert.equal(consumers, 0);
});
