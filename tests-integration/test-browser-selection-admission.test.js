'use strict';

// Meta-tests: runSelectedBrowser against a REAL
// HostSlotBroker on a private tmp dir. Saturation: shards the broker refuses all run serially under the
// inherited lease and leak neither a slot nor a queue row. Fairness: a shard's admission does not jump
// a queue row another tenant registered first.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter } = require('node:events');

const { runSelectedBrowser } = require('../tools/test-browser-selection');
const { escapePlaywrightFileRegex } = require('../tools/browser-release-core');
const { HostSlotBroker } = require('../tools/test-slot-broker');
const { DESCRIPTOR_ENV, descriptorFromGrant, encodeDescriptor, validateDescriptor } = require('../tools/test-slot-delegation');
const { spawnDetachedWithSignalForwarding } = require('../tools/test-process-launcher');
const { runRenderLane } = require('../tools/test-render-lane');
const { readQueue } = require('../tools/test-admission-queue');
const { descendantState } = require('../tools/test-process-registry');
const { waitFor } = require('../tools/wait-for');

const RESOURCE = { cpuSlots: 2, memoryBytes: 1536 * 1024 * 1024 };
const BUDGET = 8 * 1024 ** 3;
const tmpDirs = [];
const leases = [];
test.after(() => {
  for (const lease of leases) { try { lease.release(); } catch { /* expected: already released by the test body */ } }
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// Every cpus() read advances only the `user` counter: the host never has an idle core.
function busyCpus() {
  let user = 0;
  return () => { user += 1000; return [{ times: { user, nice: 0, sys: 0, idle: 0, irq: 0 } }]; };
}
function idleCpus() {
  let idle = 0;
  return () => { idle += 1000; return [{ times: { user: 0, nice: 0, sys: 0, idle, irq: 0 } }]; };
}

function makeBrokerDir() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sel-admission-broker-')));
  tmpDirs.push(dir);
  return dir;
}

function owner(tenantId) {
  return { pid: process.pid, ppid: process.ppid, worktree: process.cwd(), phase: 'sel-admission-test', tenantId, runId: `${tenantId}-run` };
}

function provenanceAcquire(dir, base, tenantId = 'tenant-gate') {
  return async (request) => {
    const stampedOwner = { ...owner(tenantId), processRegistry: request.processRegistry };
    const broker = new HostSlotBroker({ dir, ...base, owner: stampedOwner });
    const grant = await broker.acquire(request);
    const records = grant.records?.length ? grant.records : (grant.slots || []).flatMap(slot => slot.records || []);
    const actual = records[0]?.record;
    const descriptorGrant = grant.records?.length ? { slots: [grant], resource: grant.resource, exclusive: grant.exclusive } : grant;
    grant.childDescriptor = encodeDescriptor(descriptorFromGrant({ dir, grant: descriptorGrant, owner: actual }));
    return grant;
  };
}

// The gate's inherited lease: one real stamped acquire, encoded exactly as with-test-slots does.
async function inheritedReservation(dir, options) {
  const broker = new HostSlotBroker({ dir, owner: owner('tenant-gate'), memoryBudgetBytes: BUDGET, ...options });
  const held = await broker.acquire({ phase: 'sel-admission-inherited', resource: RESOURCE });
  leases.push(held);
  const grant = { granted: 1, slots: [held], resource: held.resource, release: held.release };
  return { held, encoded: encodeDescriptor(descriptorFromGrant({ dir, grant, owner: held.records[0].record })) };
}

function makeProject(names) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sel-admission-project-')));
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sel-admission-artifacts-')));
  tmpDirs.push(root, parent);
  fs.mkdirSync(path.join(root, 'tests', 'rendering'), { recursive: true });
  const pw = path.join(root, 'node_modules', 'playwright');
  fs.mkdirSync(pw, { recursive: true });
  fs.writeFileSync(path.join(pw, 'package.json'), JSON.stringify({ name: 'playwright', bin: { playwright: 'cli.js' } }));
  fs.writeFileSync(path.join(pw, 'cli.js'), '');
  const files = [];
  for (const name of names) {
    fs.writeFileSync(path.join(root, 'tests', 'rendering', name), '');
    files.push(`tests/rendering/${name}`);
  }
  const report = { errors: [], config: { rootDir: path.join(root, 'tests', 'rendering') },
    suites: names.map(name => ({ file: name, specs: Array.from({ length: 2 }, (_, index) => ({
      id: `${name}-${index}`, title: `fixture ${index}`, file: name, line: index + 1, column: 1,
      tests: [{ projectName: 'full', projectId: 'full', expectedStatus: 'passed', results: [] }],
    })), suites: [] })) };
  const complete = (args, options) => {
    const expectedCases = report.suites.filter(suite => args.includes(escapePlaywrightFileRegex(path.resolve(root, `tests/rendering/${suite.file}`))))
      .flatMap(suite => suite.specs.map(spec => ({ id: `full:${spec.id}`, file: `tests/rendering/${spec.file}`,
        name: spec.title, project: 'full' })));
    fs.writeFileSync(path.join(options.env.CTM_RENDER_OUTPUT_DIR, 'run-summary.json'), JSON.stringify({
      schema: 1, runStatus: 'passed', finalStatus: 'passed', observed: expectedCases.length, expectedCases,
      observedCases: expectedCases.map(row => ({ ...row, status: 'passed', retry: 0 })),
      counts: { passed: expectedCases.length, failed: 0, timedOut: 0, interrupted: 0, skipped: 0 },
      unquarantinedFailures: [], quarantinedFailures: 0, reporterErrors: [],
    }));
  };
  return { root, parent, files, discover: () => JSON.stringify(report), complete };
}

function readManifest(parent) {
  const dir = fs.readdirSync(parent).find((n) => n.startsWith('ctm-browser-selected-'));
  return JSON.parse(fs.readFileSync(path.join(parent, dir, 'manifest.json'), 'utf8'));
}

// Captures the module's OWN stdout and stderr diagnostics and restores both in a
// finally, so a refusal's diagnostic text can be asserted instead of leaking into
// the runner's output (and so a swallowed "ignored: ..." line is observable).
async function quiet(fn) {
  const origWrite = process.stdout.write;
  const origErrWrite = process.stderr.write;
  const lines = [];
  const stderrLines = [];
  process.stdout.write = function write(chunk, ...rest) {
    if (String(chunk).startsWith('[browser-selection]')) { lines.push(String(chunk)); return true; }
    return origWrite.call(process.stdout, chunk, ...rest);
  };
  process.stderr.write = function write(chunk, ...rest) {
    if (String(chunk).startsWith('[browser-selection]')) { stderrLines.push(String(chunk)); return true; }
    return origErrWrite.call(process.stderr, chunk, ...rest);
  };
  try { return { result: await fn(), lines: lines.join(''), stderrLines: stderrLines.join('') }; }
  finally { process.stdout.write = origWrite; process.stderr.write = origErrWrite; }
}

const slotOwners = (dir) => fs.readdirSync(dir)
  .filter((name) => /^\d+$/.test(name) && fs.existsSync(path.join(dir, name, 'owner.json')));

for (const name of ['transport.spec.js', 'one[1].spec.js', 'rerun[1].spec.js']) {
test(`pinned Playwright CLI ${name} discovery identities match actual quarantine reporter terminal observations`, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sel-real-playwright-')));
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sel-real-playwright-artifacts-')));
  tmpDirs.push(root, parent);
  const projectRoot = path.resolve(__dirname, '..', 'packages', 'ctm');
  const installed = require('playwright/package.json');
  assert.equal(typeof installed.version, 'string');
  assert.ok(installed.version.length > 0);
  fs.symlinkSync(path.resolve(__dirname, '..', 'node_modules'), path.join(root, 'node_modules')); // deps are hoisted to the workspace root
  fs.mkdirSync(path.join(root, 'tests', 'rendering'), { recursive: true });
  const selected = `tests/rendering/${name}`;
  const failsFirst = name === 'rerun[1].spec.js';
  const sentinel = 'actual first assertion receipt sentinel';
  fs.writeFileSync(path.join(root, selected), `const { test, expect } = require('@playwright/test');
test.describe('transport suite', () => {
  test('real terminal observation', () => {
    ${failsFirst ? `expect(/-sel-rerun$/.test(process.env.CTM_RENDER_RUN_ID || ''), ${JSON.stringify(sentinel)}).toBe(true);` : 'expect(2 + 2).toBe(4);'}
  });
});
`);
  const reporter = path.join(projectRoot, 'tests', 'rendering', 'helpers', 'quarantine-reporter.js');
  fs.writeFileSync(path.join(root, 'tests', 'rendering', 'playwright.config.js'), `const path = require('node:path');
module.exports = {
  testDir: '.', retries: 0, workers: 1,
  projects: [{ name: 'full' }],
  reporter: [[${JSON.stringify(reporter)}, {
    projectRoot: path.resolve(__dirname, '../..'), quarantineData: { entries: [] }, streaks: {},
    summaryFile: path.join(process.env.CTM_RENDER_OUTPUT_DIR, 'run-summary.json'),
  }]],
};
`);
  const ledger = path.join(parent, 'fixture-flake-events.jsonl');
  const savedLedger = process.env.CTM_TEST_FLAKY_LEDGER_PATH;
  const savedRerun = process.env.CTM_TEST_RERUN_FAILED_ONCE;
  process.env.CTM_TEST_FLAKY_LEDGER_PATH = ledger;
  process.env.CTM_TEST_RERUN_FAILED_ONCE = '1';
  let result;
  try {
    ({ result } = await quiet(() => runSelectedBrowser([selected], { projectRoot: root, artifactParent: parent })));
  } finally {
    if (savedLedger === undefined) delete process.env.CTM_TEST_FLAKY_LEDGER_PATH; else process.env.CTM_TEST_FLAKY_LEDGER_PATH = savedLedger;
    if (savedRerun === undefined) delete process.env.CTM_TEST_RERUN_FAILED_ONCE; else process.env.CTM_TEST_RERUN_FAILED_ONCE = savedRerun;
  }
  assert.equal(result, 0);
  const manifest = readManifest(parent);
  const discovery = JSON.parse(fs.readFileSync(manifest.artifacts.discovery, 'utf8'));
  assert.equal(manifest.discoveredCount, 1, 'the selected file must actually be discovered and executed');
  const summary = JSON.parse(fs.readFileSync(path.join(manifest.artifacts.playwrightOutput, 'run-summary.json'), 'utf8'));
  const spec = discovery.suites[0].suites[0].specs[0];
  assert.equal(discovery.config.rootDir, path.join(root, 'tests', 'rendering'));
  assert.deepEqual(summary.expectedCases, [{ id: `full:${spec.id}`, file: selected,
    name: `full › ${name} › transport suite › real terminal observation`, project: 'full' }]);
  assert.deepEqual(summary.observedCases, summary.expectedCases.map(row => ({ ...row, status: failsFirst ? 'failed' : 'passed', expectedStatus: 'passed', retry: 0 })));
  assert.equal(summary.observed, 1);
  assert.equal(manifest.shards[0].verdict, failsFirst ? 'fail' : 'pass');
  if (failsFirst) {
    assert.match(summary.unquarantinedFailures[0].error, new RegExp(sentinel));
    assert.equal(manifest.rerun.verdicts[selected], 'flaky');
    assert.equal(manifest.rerun.appended, true);
    const events = fs.readFileSync(ledger, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events.length, 1);
    assert.match(events[0].failureText, new RegExp(sentinel));
    assert.equal(events[0].file, selected);
    const rerunSummary = JSON.parse(fs.readFileSync(path.join(manifest.artifacts.playwrightOutput, 'rerun', 'run-summary.json'), 'utf8'));
    assert.deepEqual(rerunSummary.observedCases, summary.expectedCases.map(row => ({ ...row, status: 'passed', expectedStatus: 'passed', retry: 0 })));
    t.diagnostic(`actual original failure=${JSON.stringify(summary.unquarantinedFailures[0])}; private fixture ledger=${JSON.stringify(events)}`);
  }
  t.diagnostic(`Playwright ${installed.version}: ${summary.expectedCases[0].id}; observed=${summary.observed}`);
  t.diagnostic(`actual discovery=${JSON.stringify(discovery)}; actual reporter summary=${JSON.stringify(summary)}`);
});
}

test('saturated host: K=4, every extra admission is refused, all 4 shards run serially, nothing leaks', async () => {
  const dir = makeBrokerDir();
  const { encoded, held } = await inheritedReservation(dir, { capacity: 3, cpus: busyCpus() });
  // timing-keep reason below: the injected cpus stay busy forever, so every extra admission is refused whatever
  // the deadline; a shorter one only ends the refusal sooner and load can't make one succeed.
  const brokerOptions = { capacity: 3, cpus: busyCpus(), admissionTimeoutMs: 1500, memoryBudgetBytes: BUDGET }; /* timing-keep: one-sided refusal deadline against permanently busy injected cpus */
  const ownedByInherited = slotOwners(dir).length;
  // Shard 1 runs until the broker has answered all three extra admissions, so every refusal really happens.
  let answered = 0;
  let allAnswered; const answeredGate = new Promise((r) => { allAnswered = r; });
  const rawAcquire = provenanceAcquire(dir, brokerOptions);
  const acquire = (request) => rawAcquire(request)
    .finally(() => { answered += 1; if (answered === 3) allAnswered(); });
  const project = makeProject(['a.spec.js', 'b.spec.js', 'c.spec.js', 'd.spec.js']);
  const ran = [];
  const execute = async (cmd, args, opts) => {
    ran.push(opts.env.CTM_RENDER_RUN_ID);
    if (ran.length === 1) await answeredGate; else await new Promise((r) => setImmediate(r));
    project.complete(args, opts);
    return { code: 0, signal: null };
  };
  const saved = process.env.CTM_BROWSER_SHARDS;
  process.env.CTM_BROWSER_SHARDS = '4';
  let outcome;
  try {
    outcome = await quiet(() => runSelectedBrowser(project.files, {
      projectRoot: project.root, artifactParent: project.parent, discover: project.discover, execute, reservation: encoded, acquire,
    }));
  } finally {
    if (saved === undefined) delete process.env.CTM_BROWSER_SHARDS; else process.env.CTM_BROWSER_SHARDS = saved;
  }
  assert.equal(outcome.result, 0);
  assert.equal(ran.length, 4);
  assert.equal(new Set(ran).size, 4, 'no shard ran twice');
  const manifest = readManifest(project.parent);
  assert.equal(manifest.shards.length, 4);
  assert.ok(manifest.shards.every((s) => typeof s.lease === 'string' && s.runner === 1), 'every record has a lease; only runner 1 ran');
  assert.deepEqual(manifest.shards.map((s) => s.lease), ['inherited', 'serial', 'serial', 'serial']);
  assert.equal(manifest.admission.planned, 4);
  assert.equal(manifest.admission.concurrent, 1);
  assert.equal(manifest.admission.reservation, 'inherited');
  // Admission attempts end either by the broker refusing or by our abort once the queue emptied; neither leaks.
  assert.equal(manifest.admission.refused.length, 3);
  assert.ok(manifest.admission.refused.every((r) => r.code === 'TEST_RESOURCE_ADMISSION_TIMEOUT'));
  assert.match(outcome.lines, /shards: 4 planned, 1 concurrent, 3 serial/);
  assert.equal(slotOwners(dir).length, ownedByInherited, 'only the inherited reservation remains owned');
  const mine = readQueue(dir).requests.filter((row) => row.pid === process.pid && row.state === 'REQUESTED');
  assert.deepEqual(mine, [], 'no REQUESTED queue row survives');
  held.release();
});

test('completed extra native helper lease frees while inherited base sibling remains held', { timeout: 300_000 }, async () => {
  const dir = makeBrokerDir(); const common = { capacity: 5, cpus: idleCpus(), memoryBudgetBytes: BUDGET };
  const { encoded, held } = await inheritedReservation(dir, common);
  const project = makeProject(['a.spec.js', 'b.spec.js']);
  const children = []; let extraGrant; let admittedRegistry; let releaseBase; const baseReleased = new Promise(resolve => { releaseBase = resolve; });
  const acquireBase = provenanceAcquire(dir, common);
  // The descriptor is validated the moment it is issued: this shard's child exits as soon as it is
  // READY, so by the time a waitFor in the test body observes the grant its lease may already be
  // released, and validating then raced the release ("owner is unavailable").
  let extraDescriptorError;
  const acquire = async request => {
    admittedRegistry = request.processRegistry; const grant = await acquireBase(request);
    try { validateDescriptor(JSON.parse(grant.childDescriptor)); extraDescriptorError = null; } catch (error) { extraDescriptorError = error; }
    extraGrant = grant; return grant;
  };
  const execute = async (cmd, args, opts) => {
    let child; let ready;
    const readyPromise = new Promise(resolve => { ready = resolve; });
    const pending = spawnDetachedWithSignalForwarding(process.execPath, ['-e', 'process.stdout.write("READY\\n");process.stdin.resume()'], {
      stdio: ['pipe', 'pipe', 'ignore'], env: opts.env, timeoutMs: opts.timeoutMs, registry: opts.registry, registryEntry: opts.registryEntry,
      onSpawn(c) { child = c; c.stdout.once('data', () => ready()); opts.onSpawn?.(c); },
    });
    children.push({ child, pending }); await readyPromise;
    project.complete(args, opts);
    const registry = opts.registry.ownershipDescriptor();
    if (registry.path === admittedRegistry?.path && registry.generation === admittedRegistry?.generation) child.stdin.end();
    else { await baseReleased; child.stdin.end(); }
    return pending;
  };
  const saved = process.env.CTM_BROWSER_SHARDS; process.env.CTM_BROWSER_SHARDS = '2';
  try {
    const pending = quiet(() => runSelectedBrowser(project.files, { projectRoot: project.root, artifactParent: project.parent, discover: project.discover, execute, reservation: encoded, acquire }));
    await waitFor(() => !!extraGrant, { label: 'extra grant acquired' });
    assert.equal(extraDescriptorError, null, `the extra grant's descriptor validated at issue: ${extraDescriptorError?.message}`);
    await waitFor(() => extraGrant.records.every(({ slot }) => !fs.existsSync(path.join(dir, String(slot), 'owner.json'))), { label: 'completed extra lease released' });
    assert.ok(held.records.every(({ slot }) => fs.existsSync(path.join(dir, String(slot), 'owner.json'))), 'inherited base lease remains held');
    releaseBase();
    assert.equal((await pending).result, 0);
    const manifest = readManifest(project.parent);
    assert.ok(manifest.shards.some(row => row.lease === 'admitted' && row.runner === 2));
    assert.ok(manifest.shards.every(row => row.error === null));
  } finally {
    releaseBase?.();
    for (const { child } of children) try { child?.stdin?.end(); } catch {}
    for (const { pending } of children) try { await pending; } catch {}
    held.release(); if (saved === undefined) delete process.env.CTM_BROWSER_SHARDS; else process.env.CTM_BROWSER_SHARDS = saved;
  }
});

test('unknown extra native lifecycle retains its real grant until late close reconciles', { timeout: 300_000 }, async () => {
  const dir = makeBrokerDir(); const common = { capacity: 5, cpus: idleCpus(), memoryBudgetBytes: BUDGET };
  const { encoded, held } = await inheritedReservation(dir, common);
  const project = makeProject(['a.spec.js', 'b.spec.js']);
  let extraGrant; let admittedRegistry; let fakeChild; let releaseBase; const baseReleased = new Promise(resolve => { releaseBase = resolve; });
  const rawAcquire = provenanceAcquire(dir, common);
  const acquire = async request => { admittedRegistry = request.processRegistry; const grant = await rawAcquire(request); extraGrant = grant; assert.deepEqual(JSON.parse(grant.childDescriptor).reservationCoverage, grant.resource); return grant; };
  const execute = async (cmd, args, opts) => {
    project.complete(args, opts);
    const registry = opts.registry.ownershipDescriptor();
    const admitted = registry.path === admittedRegistry?.path && registry.generation === admittedRegistry?.generation;
    if (!admitted) {
      let child; let ready; const readyPromise = new Promise(resolve => { ready = resolve; });
      const pending = spawnDetachedWithSignalForwarding(process.execPath, ['-e', 'process.stdout.write("READY\\n");process.stdin.resume()'], { stdio: ['pipe', 'pipe', 'ignore'], env: opts.env, timeoutMs: opts.timeoutMs, registry: opts.registry, registryEntry: opts.registryEntry,
        onSpawn(c) { child = c; c.stdout.once('data', ready); opts.onSpawn?.(c); } });
      await readyPromise; await baseReleased; child.stdin.end(); return pending;
    }
    fakeChild = new EventEmitter(); fakeChild.pid = undefined;
    const jobs = [];
    const timers = { setTimeout(fn, ms) { const job = { fn, ms, active: true }; jobs.push(job); return job; }, clearTimeout(job) { job.active = false; } };
    /* fake-clock: injected timers only queue jobs; the test fires them itself, so these deadlines never elapse on their own */
    const pending = spawnDetachedWithSignalForwarding('fake', [], { spawnImpl: () => fakeChild, timers, timeoutMs: 1, cancelGraceMs: 1, closeGraceMs: 1,
      startOf: () => null, killTree: () => false, registry: opts.registry, registryEntry: opts.registryEntry, env: opts.env });
    for (const ms of [1, 1, 1]) { const job = jobs.find(item => item.active && item.ms === ms); job.active = false; job.fn(); }
    return pending;
  };
  const saved = process.env.CTM_BROWSER_SHARDS; process.env.CTM_BROWSER_SHARDS = '2';
  try {
    const pending = quiet(() => runSelectedBrowser(project.files, { projectRoot: project.root, artifactParent: project.parent, discover: project.discover, execute, reservation: encoded, acquire }));
    await waitFor(() => !!extraGrant && !!fakeChild && descendantState(admittedRegistry) === 'UNKNOWN', { label: 'unknown extra lifecycle settled' });
    releaseBase();
    assert.equal((await pending).result, 3);
    assert.ok(extraGrant.records.every(({ slot }) => fs.existsSync(path.join(dir, String(slot), 'owner.json'))), 'UNKNOWN keeps physical grant');
    fakeChild.emit('close', 0, null);
    assert.equal(descendantState(admittedRegistry), 'DEAD');
    assert.equal(extraGrant.release(), true);
    assert.ok(extraGrant.records.every(({ slot }) => !fs.existsSync(path.join(dir, String(slot), 'owner.json'))));
  } finally {
    releaseBase?.();
    try { fakeChild?.emit('close', 0, null); } catch {}
    try { extraGrant?.release(); } catch {}
    held.release(); if (saved === undefined) delete process.env.CTM_BROWSER_SHARDS; else process.env.CTM_BROWSER_SHARDS = saved;
  }
});

// A shard can PASS and still leave a physical grant held when the admitted lease's release
// reports incomplete. The verdict fold must not report 0 (or a PASS-with-FLAKY line) in that case:
// the run is INCONCLUSIVE, the grant stays owned, and nothing is rerun.
test('admitted lease cleanup failure is INCONCLUSIVE even when every shard passed', { timeout: 300_000 }, async () => {
  const dir = makeBrokerDir();
  const common = { capacity: 5, cpus: idleCpus(), memoryBudgetBytes: BUDGET };
  const { encoded, held } = await inheritedReservation(dir, common);
  const project = makeProject(['a.spec.js', 'b.spec.js']);
  let admittedGrant; let runnerTwoRan; const runnerTwoFinished = new Promise((resolve) => { runnerTwoRan = resolve; });
  let firstShardDone; const firstShardGate = new Promise((resolve) => { firstShardDone = resolve; });
  const rawAcquire = provenanceAcquire(dir, common);
  const acquire = async (request) => {
    const grant = await rawAcquire(request);
    admittedGrant = grant;
    // A retained lease: the release reports failure and leaves the real owner files in place.
    grant.originalRelease = grant.release;
    grant.release = () => false;
    return grant;
  };
  // Runner 1 holds its shard open until runner 2 (the admitted lease) has executed its own shard,
  // so the two shards really overlap: no sleep, an explicit deferred gate.
  const execute = async (cmd, args, opts) => {
    project.complete(args, opts);
    if (opts.env.CTM_RENDER_OUTPUT_DIR.endsWith('shard-1')) { await firstShardGate; return { code: 0, signal: null }; }
    runnerTwoRan();
    return { code: 0, signal: null };
  };
  const saved = process.env.CTM_BROWSER_SHARDS; process.env.CTM_BROWSER_SHARDS = '2';
  try {
    const pending = quiet(() => runSelectedBrowser(project.files, { projectRoot: project.root, artifactParent: project.parent, discover: project.discover, execute, reservation: encoded, acquire }));
    await runnerTwoFinished;
    assert.ok(admittedGrant, 'runner 2 executed its shard under the admitted lease');
    firstShardDone();
    const outcome = await pending;
    assert.equal(admittedGrant.release(), false, 'the retained grant release still reports incomplete');
    try {
      assert.equal(outcome.result, 3);
      const manifest = readManifest(project.parent);
      assert.deepEqual(manifest.shards.map((shard) => shard.verdict), ['pass', 'pass']);
      assert.deepEqual(manifest.execution, { code: 3, signal: null, error: null });
      assert.deepEqual(manifest.admission.cleanupFailures, [{ runner: 2, cleanupError: 'lease release did not complete', descendant: 'DEAD' }]);
      assert.ok(admittedGrant.records.every(({ slot }) => fs.existsSync(path.join(dir, String(slot), 'owner.json'))), 'the retained admitted grant still owns its real slots');
      assert.match(outcome.lines, /VERDICT: INCONCLUSIVE \(runner 2 cleanup: lease release did not complete; descendant DEAD; admitted lease retained\)/);
      assert.doesNotMatch(outcome.lines, /VERDICT: PASS/);
      assert.equal(manifest.rerun, undefined, 'no rerun evidence is created for a cleanup failure');
    } finally {
      assert.equal(admittedGrant.originalRelease(), true, 'the retained grant is released by its original valid release');
    }
  } finally {
    if (saved === undefined) delete process.env.CTM_BROWSER_SHARDS; else process.env.CTM_BROWSER_SHARDS = saved;
    held.release();
  }
});

test('render rerun proves original failed identities', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'render-rerun-identity-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = async (match) => {
    const out = path.join(root, match ? 'match' : 'unrelated'); fs.mkdirSync(out); const store = path.join(out, 'ledger.jsonl'); const calls = [];
    const first = { id: 'full:A', file: 'a.spec.js', name: 'A', project: 'full' };
    const second = match ? first : { id: 'full:B', file: 'b.spec.js', name: 'B', project: 'full' };
    const execute = async (_cmd, _args, opts) => {
      calls.push(opts); const rerun = calls.length === 2; const row = rerun ? second : first;
      fs.mkdirSync(opts.env.CTM_RENDER_OUTPUT_DIR, { recursive: true });
      fs.writeFileSync(path.join(opts.env.CTM_RENDER_OUTPUT_DIR, 'run-summary.json'), JSON.stringify({ schema: 1, runStatus: rerun ? 'passed' : 'failed', finalStatus: rerun ? 'passed' : 'failed', observed: 1, counts: { passed: rerun ? 1 : 0, failed: rerun ? 0 : 1, timedOut: 0, interrupted: 0, skipped: 0 }, expectedCases: [row], observedCases: [{ ...row, status: rerun ? 'passed' : 'failed', retry: 0 }], unquarantinedFailures: rerun ? [] : [{ ...row, status: 'failed' }], quarantinedFailures: 0, reporterErrors: [] }));
      if (!rerun) fs.writeFileSync(path.join(opts.env.CTM_RENDER_OUTPUT_DIR, '.last-run.json'), JSON.stringify({ status: 'failed', failedTests: [first.id] }));
      return { code: rerun ? 0 : 1, signal: null, lifecycle: 'closed' };
    };
    const code = await runRenderLane({ projectRoot: root, projects: ['full'], budgetMs: 240000, cli: 'fake', env: { PATH: process.env.PATH, CTM_RENDER_OUTPUT_DIR: out }, execute, storePath: store, write: () => {}, writeErr: () => {} });
    assert.equal(calls.length, 2); assert.ok(calls.every(call => call.timeoutMs === 360000));
    // A passing lane removes its lifecycle root; a non-passing lane keeps it as evidence.
    assert.equal(fs.existsSync(path.dirname(calls[0].registry.registryPath)), code !== 0);
    return { code, store };
  };
  const unrelated = await run(false); assert.equal(unrelated.code, 3); assert.equal(fs.existsSync(unrelated.store), false);
  const matched = await run(true); assert.equal(matched.code, 0); assert.equal(fs.readFileSync(matched.store, 'utf8').trim().length > 0, true);
});

test('render stale summary cleanup failure prevents child execution', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'render-stale-summary-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = path.join(root, 'out'); fs.mkdirSync(out); const stale = path.join(out, 'run-summary.json');
  const prior = { id: 'full:prior', file: 'prior.spec.js', name: 'prior pass', project: 'full' };
  const validPriorPass = { schema: 1, runStatus: 'passed', finalStatus: 'passed', observed: 1, counts: { passed: 1, failed: 0, timedOut: 0, interrupted: 0, skipped: 0 }, expectedCases: [prior], observedCases: [{ ...prior, status: 'passed', retry: 0 }], unquarantinedFailures: [], quarantinedFailures: 0, reporterErrors: [] };
  fs.writeFileSync(stale, JSON.stringify(validPriorPass));
  const originalRm = fs.rmSync; let executed = 0;
  fs.rmSync = function(target, options) { if (target === stale) { const error = new Error('controlled summary cleanup denied'); error.code = 'EACCES'; throw error; } return originalRm.call(this, target, options); };
  try {
    await assert.rejects(runRenderLane({ projectRoot: root, projects: ['full'], budgetMs: 240000, cli: 'fake', env: { PATH: process.env.PATH, CTM_RENDER_OUTPUT_DIR: out }, execute: async () => { executed += 1; return { code: 0 }; }, write: () => {}, writeErr: () => {} }), /summary cleanup denied/);
    assert.equal(executed, 0); assert.deepEqual(JSON.parse(fs.readFileSync(stale, 'utf8')), validPriorPass);
  } finally { fs.rmSync = originalRm; }
});

test('fairness: a shard admission does not jump a request another tenant queued first', async () => {
  const dir = makeBrokerDir();
  // A shard now claims BROWSER_SHARD_CPU_SLOTS (3), so capacity 5 = inherited 2 + filler 2 + 1 spare slot
  // leaves both later requests (other: 2, shard: 3) queued, and the shard fits only once the other tenant is done.
  const common = { capacity: 5, cpus: idleCpus(), memoryBudgetBytes: BUDGET };
  const { encoded, held } = await inheritedReservation(dir, common);
  // A third holder fills the remaining capacity so both later requests have to queue.
  const filler = await new HostSlotBroker({ dir, ...common, owner: owner('tenant-filler') }).acquire({ phase: 'sel-admission-filler', resource: RESOURCE });
  leases.push(filler);
  const otherBroker = new HostSlotBroker({ dir, ...common, owner: owner('tenant-other') });
  const grants = [];
  const otherPending = otherBroker.acquire({ phase: 'sel-admission-other', resource: RESOURCE }).then((lease) => { leases.push(lease); grants.push('other'); return lease; });
  const queued = (n) => () => readQueue(dir).requests.filter((row) => row.state === 'REQUESTED').length >= n;
  await waitFor(queued(1), { label: 'other tenant queued' });

  const shardBroker = new HostSlotBroker({ dir, ...common, owner: owner('tenant-gate') });
  const acquire = async (request) => { const lease = await shardBroker.acquire(request); leases.push(lease); grants.push('shard'); return lease; };
  const project = makeProject(['a.spec.js', 'b.spec.js']);
  const shardOne = (() => { let open; const gate = new Promise((r) => { open = r; }); return { gate, open }; })();
  let started = 0;
  const execute = async (cmd, args, opts) => {
    started += 1; if (started === 1) await shardOne.gate;
    project.complete(args, opts);
    return { code: 0, signal: null };
  };
  const pending = quiet(() => runSelectedBrowser(project.files, {
    projectRoot: project.root, artifactParent: project.parent, discover: project.discover, execute, reservation: encoded, acquire,
  }));
  await waitFor(queued(2), { label: 'shard admission queued behind the other tenant' });

  filler.release(); // capacity frees: the earlier request is served first
  const otherLease = await otherPending;
  assert.deepEqual(grants, ['other'], 'the shard admission was not granted ahead of the earlier request');
  otherLease.release(); // now the shard fits
  await waitFor(() => grants.includes('shard'), { label: 'shard admitted after the other tenant' });
  assert.deepEqual(grants, ['other', 'shard']);
  shardOne.open();
  const { result } = await pending;
  assert.equal(result, 0);
  const manifest = readManifest(project.parent);
  assert.deepEqual(manifest.shards.map((s) => s.lease).sort(), ['admitted', 'inherited']);
  held.release();
});

// Native receipt publisher (the push-failure evidence and browser
// contracts).
//
// These contracts describe tools/browser-phase-receipt.js ONLY: the reference-only
// manifest/receipt publisher for a browser phase's own native artifacts. They do
// not claim runner wiring, consumer adaptation or end-to-end push qualification --
// a separate landing contract owns those. Every refusal below asserts the native bytes are preserved.
// ---------------------------------------------------------------------------
const crypto = require('node:crypto');
const { spawnSync: makeNativeFixture } = require('node:child_process');
const {
  publishBrowserPhaseReceipt, HASH_WINDOW_BYTES, MAX_REFERENCES, BrowserPhaseReceiptError,
} = require('../tools/browser-phase-receipt');
const { descendantState: realDescendantState } = require('../tools/test-process-registry');

const NATIVE_NONCE = 'a'.repeat(64);
const NATIVE_TARGET = 'b'.repeat(40);
const NATIVE_TREE = 'c'.repeat(40);

function nativeReceiptWorld(t, { rootMode = 0o700, receiptsMode = 0o700 } = {}) {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'native-receipt-')));
  tmpDirs.push(parent);
  const receiptsDir = path.join(parent, 'receipts');
  fs.mkdirSync(receiptsDir, { mode: receiptsMode }); fs.chmodSync(receiptsDir, receiptsMode);
  const artifactRoot = path.join(parent, 'native');
  fs.mkdirSync(artifactRoot, { mode: rootMode }); fs.chmodSync(artifactRoot, rootMode);
  return { parent, receiptsDir, artifactRoot };
}

function writeNative(root, relative, bytes) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes, { mode: 0o600 }); fs.chmodSync(file, 0o600);
  return file;
}

function contextFor(world, over = {}) {
  return {
    runNonce: NATIVE_NONCE, phase: 'ctm-render-selected', targetOid: NATIVE_TARGET,
    targetTreeOid: NATIVE_TREE, sourceTreeOid: NATIVE_TREE,
    artifactParent: world.parent, receiptsDir: world.receiptsDir, ...over,
  };
}

// A REAL registry descriptor file whose recorded children are exactly `children`.
function writeRegistryDescriptor(world, children) {
  const file = path.join(world.parent, 'children.json');
  const descriptor = { path: file, generation: 'gen-1', ownerPid: process.pid, ownerStart: 'start-1' };
  fs.writeFileSync(file, JSON.stringify({ generation: 'gen-1', ownerPid: process.pid, ownerStart: 'start-1', children }), { mode: 0o600 });
  return descriptor;
}

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function modeOf(file) { return fs.statSync(file).mode & 0o777; }
function expectRefusal(fn, code) {
  let error = null;
  try { fn(); } catch (caught) { error = caught; }
  assert.ok(error instanceof BrowserPhaseReceiptError, `expected a refusal, got ${error}`);
  assert.equal(error.code, code);
  return error;
}

test('native receipt: publishes a reference-only manifest and receipt with exact bindings', (t) => {
  const world = nativeReceiptWorld(t);
  const reportBytes = Buffer.from(JSON.stringify({ native: 'selected report' }));
  const traceBytes = Buffer.from('native trace bytes');
  writeNative(world.artifactRoot, 'report.json', reportBytes);
  writeNative(world.artifactRoot, 'traces/one.zip', traceBytes);
  const descriptor = writeRegistryDescriptor(world, []);

  const result = publishBrowserPhaseReceipt({
    context: contextFor(world),
    artifactRoot: world.artifactRoot,
    nativeFormat: 'selected',
    nativeFiles: [{ role: 'report', path: 'report.json' }, { role: 'trace', path: 'traces/one.zip' }],
    registryDescriptor: descriptor,
    processResult: { lifecycle: 'closed', code: 0, signal: null },
  });

  assert.equal(result.manifestPath, path.join(world.artifactRoot, 'phase-manifest.json'));
  assert.equal(result.receiptPath, path.join(world.receiptsDir, 'ctm-render-selected.json'));
  const manifestBytes = fs.readFileSync(result.manifestPath);
  const receiptBytes = fs.readFileSync(result.receiptPath);
  assert.equal(result.manifestSha256, crypto.createHash('sha256').update(manifestBytes).digest('hex'));
  assert.equal(result.receiptSha256, crypto.createHash('sha256').update(receiptBytes).digest('hex'));
  assert.equal(modeOf(result.manifestPath), 0o600);
  assert.equal(modeOf(result.receiptPath), 0o600);

  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  assert.equal(manifest.schema, 2);
  assert.equal(manifest.kind, 'browser-phase-native-references');
  assert.equal(manifest.nativeFormat, 'selected');
  assert.equal(manifest.runNonce, NATIVE_NONCE);
  assert.equal(manifest.phase, 'ctm-render-selected');
  assert.equal(manifest.targetOid, NATIVE_TARGET);
  assert.equal(manifest.targetTreeOid, NATIVE_TREE);
  assert.equal(manifest.sourceTreeOid, NATIVE_TREE);
  assert.equal(manifest.nativeExit, 0);
  assert.deepEqual(manifest.registryDescriptor, descriptor);
  // Reference-only: no case rows, no statuses, no PASS claim anywhere in the record.
  assert.equal(Object.hasOwn(manifest, 'cases'), false);
  assert.equal(Object.hasOwn(manifest, 'discovery'), false);
  assert.equal(Object.hasOwn(manifest, 'verdict'), false);
  assert.deepEqual(manifest.nativeFiles, [
    { role: 'report', path: 'report.json', sha256: crypto.createHash('sha256').update(reportBytes).digest('hex'), bytes: reportBytes.length },
    { role: 'trace', path: 'traces/one.zip', sha256: crypto.createHash('sha256').update(traceBytes).digest('hex'), bytes: traceBytes.length },
  ]);
  assert.equal(/pass/i.test(JSON.stringify(manifest)), false, 'a reference manifest never claims PASS');

  const receipt = JSON.parse(receiptBytes.toString('utf8'));
  assert.equal(receipt.schema, 2);
  assert.equal(receipt.kind, 'gate-phase-artifact');
  assert.equal(receipt.runNonce, NATIVE_NONCE);
  assert.equal(receipt.phase, 'ctm-render-selected');
  assert.equal(receipt.targetOid, NATIVE_TARGET);
  assert.equal(receipt.targetTreeOid, NATIVE_TREE);
  assert.equal(receipt.sourceTreeOid, NATIVE_TREE);
  assert.equal(receipt.canonicalArtifactRoot, world.artifactRoot);
  assert.equal(receipt.manifestPath, 'phase-manifest.json');
  assert.equal(receipt.manifestSha256, result.manifestSha256);
  assert.equal(receipt.nativeExit, 0);
  assert.equal(receipt.reporter, 'selected');
  assert.equal(receipt.member, 'ctm-render-selected');
  assert.deepEqual(receipt.registryDescriptor, descriptor);
  const rootStat = fs.statSync(world.artifactRoot);
  assert.deepEqual(receipt.lifetimeDescriptor, { dev: rootStat.dev, ino: rootStat.ino });
  assert.equal(Object.hasOwn(receipt, 'cases'), false);

  // The native bytes are byte-for-byte untouched.
  assert.deepEqual(fs.readFileSync(path.join(world.artifactRoot, 'report.json')), reportBytes);
  assert.deepEqual(fs.readFileSync(path.join(world.artifactRoot, 'traces/one.zip')), traceBytes);
});

test('native receipt: preserves a nonzero native exit and never translates it to success', (t) => {
  const world = nativeReceiptWorld(t);
  writeNative(world.artifactRoot, 'report.json', 'failed run');
  const descriptor = writeRegistryDescriptor(world, []);

  const result = publishBrowserPhaseReceipt({
    context: contextFor(world, { phase: 'ctm-render-curated' }),
    artifactRoot: world.artifactRoot,
    nativeFormat: 'curated',
    nativeFiles: [{ role: 'report', path: 'report.json' }],
    registryDescriptor: descriptor,
    processResult: { lifecycle: 'closed', code: 23, signal: null },
  });

  assert.equal(readJson(result.manifestPath).nativeExit, 23);
  assert.equal(readJson(result.receiptPath).nativeExit, 23);
  assert.equal(readJson(result.receiptPath).reporter, 'curated');
  assert.equal(readJson(result.receiptPath).member, 'ctm-render-curated');
});

test('native receipt: refuses a not-DEAD closure and an unclosed process result', (t) => {
  const make = () => {
    const world = nativeReceiptWorld(t);
    writeNative(world.artifactRoot, 'report.json', 'native');
    return world;
  };
  const base = (world) => ({
    context: contextFor(world), artifactRoot: world.artifactRoot, nativeFormat: 'release',
    nativeFiles: [{ role: 'report', path: 'report.json' }],
    processResult: { lifecycle: 'closed', code: 0, signal: null },
  });

  // LIVE: a recorded running child at our own live pid.
  const liveWorld = make();
  expectRefusal(() => publishBrowserPhaseReceipt({ ...base(liveWorld), registryDescriptor: writeRegistryDescriptor(liveWorld, [{ pid: process.pid, state: 'running' }]) }), 'descendant-not-dead:pre-manifest:LIVE');
  assert.equal(fs.existsSync(path.join(liveWorld.artifactRoot, 'phase-manifest.json')), false);

  // UNKNOWN: an unproven child cannot stand for closure.
  const unknownWorld = make();
  expectRefusal(() => publishBrowserPhaseReceipt({ ...base(unknownWorld), registryDescriptor: writeRegistryDescriptor(unknownWorld, [{ pid: process.pid, state: 'unproven' }]) }), 'descendant-not-dead:pre-manifest:UNKNOWN');

  // Exit before close: the launcher reports 'unproven' until a real close arrives.
  const exitWorld = make();
  expectRefusal(() => publishBrowserPhaseReceipt({ ...base(exitWorld), registryDescriptor: writeRegistryDescriptor(exitWorld, []), processResult: { lifecycle: 'unproven', code: null, signal: null } }), 'process-result-not-closed:unproven');

  // A caller-supplied closure claim is never consulted as authority.
  const claimWorld = make();
  expectRefusal(() => publishBrowserPhaseReceipt({ ...base(claimWorld), closure: 'DEAD', registryDescriptor: { path: path.join(claimWorld.parent, 'absent.json'), generation: 'gen-1', ownerPid: process.pid, ownerStart: 'start-1' } }), 'descendant-not-dead:pre-manifest:UNKNOWN');

  for (const world of [liveWorld, unknownWorld, exitWorld, claimWorld]) {
    assert.equal(fs.existsSync(path.join(world.receiptsDir, 'ctm-render-selected.json')), false);
    assert.equal(fs.readFileSync(path.join(world.artifactRoot, 'report.json'), 'utf8'), 'native');
  }
});

test('native receipt: refuses mismatched nonce, source bindings and phase identifiers', (t) => {
  const world = nativeReceiptWorld(t);
  writeNative(world.artifactRoot, 'report.json', 'native');
  const descriptor = writeRegistryDescriptor(world, []);
  const base = (over) => ({
    context: contextFor(world, over), artifactRoot: world.artifactRoot, nativeFormat: 'selected',
    nativeFiles: [{ role: 'report', path: 'report.json' }], registryDescriptor: descriptor,
    processResult: { lifecycle: 'closed', code: 0, signal: null },
  });
  expectRefusal(() => publishBrowserPhaseReceipt(base({ runNonce: 'A'.repeat(64) })), 'context-nonce-invalid');
  expectRefusal(() => publishBrowserPhaseReceipt(base({ runNonce: 'a'.repeat(63) })), 'context-nonce-invalid');
  expectRefusal(() => publishBrowserPhaseReceipt(base({ targetOid: 'b'.repeat(39) })), 'context-target-invalid');
  expectRefusal(() => publishBrowserPhaseReceipt(base({ targetTreeOid: 'zzzz' })), 'context-target-tree-invalid');
  expectRefusal(() => publishBrowserPhaseReceipt(base({ sourceTreeOid: 'c'.repeat(39) })), 'context-source-invalid');
  expectRefusal(() => publishBrowserPhaseReceipt(base({ phase: '../../etc/passwd' })), 'context-phase-invalid');
  expectRefusal(() => publishBrowserPhaseReceipt({ ...base({}), nativeFormat: 'full' }), 'native-format-invalid');
  assert.equal(fs.existsSync(path.join(world.artifactRoot, 'phase-manifest.json')), false);
});

test('native receipt: refuses a symlinked, foreign or insecure artifact root and receipts dir', (t) => {
  // Symlinked root: the real directory exists, but the supplied path is a symlink.
  const world = nativeReceiptWorld(t);
  writeNative(world.artifactRoot, 'report.json', 'native');
  const descriptor = writeRegistryDescriptor(world, []);
  const call = (root, receipts) => publishBrowserPhaseReceipt({
    context: contextFor(world, { receiptsDir: receipts || world.receiptsDir }), artifactRoot: root,
    nativeFormat: 'selected', nativeFiles: [{ role: 'report', path: 'report.json' }],
    registryDescriptor: descriptor, processResult: { lifecycle: 'closed', code: 0, signal: null },
  });
  const link = path.join(world.parent, 'linked-native');
  fs.symlinkSync(world.artifactRoot, link);
  expectRefusal(() => call(link), 'artifact-root-not-a-directory');

  // Outside the approved parent: a sibling directory is not a strict descendant.
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'native-receipt-outside-')));
  tmpDirs.push(outside);
  fs.chmodSync(outside, 0o700);
  writeNative(outside, 'report.json', 'native');
  expectRefusal(() => call(outside), 'artifact-root-not-a-descendant');

  // Insecure modes are refused on both the root and the receipts directory.
  const world2 = nativeReceiptWorld(t, { rootMode: 0o755 });
  writeNative(world2.artifactRoot, 'report.json', 'native');
  expectRefusal(() => publishBrowserPhaseReceipt({
    context: contextFor(world2), artifactRoot: world2.artifactRoot, nativeFormat: 'selected',
    nativeFiles: [{ role: 'report', path: 'report.json' }], registryDescriptor: writeRegistryDescriptor(world2, []),
    processResult: { lifecycle: 'closed', code: 0, signal: null },
  }), 'artifact-root-not-private');
  const world3 = nativeReceiptWorld(t, { receiptsMode: 0o755 });
  writeNative(world3.artifactRoot, 'report.json', 'native');
  expectRefusal(() => publishBrowserPhaseReceipt({
    context: contextFor(world3), artifactRoot: world3.artifactRoot, nativeFormat: 'selected',
    nativeFiles: [{ role: 'report', path: 'report.json' }], registryDescriptor: writeRegistryDescriptor(world3, []),
    processResult: { lifecycle: 'closed', code: 0, signal: null },
  }), 'receipts-dir-not-private');
});

test('native receipt: refuses duplicate, insecure, traversal and symlinked native references', (t) => {
  const world = nativeReceiptWorld(t);
  writeNative(world.artifactRoot, 'report.json', 'native');
  writeNative(world.artifactRoot, 'traces/one.zip', 'trace');
  fs.writeFileSync(path.join(world.artifactRoot, 'loose.json'), 'loose', { mode: 0o644 }); fs.chmodSync(path.join(world.artifactRoot, 'loose.json'), 0o644);
  fs.symlinkSync(path.join(world.artifactRoot, 'report.json'), path.join(world.artifactRoot, 'alias.json'));
  const outsideDir = path.join(world.parent, 'outside-dir');
  fs.mkdirSync(outsideDir, { mode: 0o700 }); fs.chmodSync(outsideDir, 0o700);
  const outsideFile = path.join(outsideDir, 'steal.json');
  fs.writeFileSync(outsideFile, 'outside', { mode: 0o600 }); fs.chmodSync(outsideFile, 0o600);
  fs.symlinkSync(outsideFile, path.join(world.artifactRoot, 'escape.json'));
  // A symlinked DIRECTORY member: the leaf is inside the root, but its ancestor is not.
  fs.symlinkSync(outsideDir, path.join(world.artifactRoot, 'linkdir'));
  const descriptor = writeRegistryDescriptor(world, []);
  const call = (nativeFiles) => publishBrowserPhaseReceipt({
    context: contextFor(world), artifactRoot: world.artifactRoot, nativeFormat: 'selected',
    nativeFiles, registryDescriptor: descriptor, processResult: { lifecycle: 'closed', code: 0, signal: null },
  });

  expectRefusal(() => call([{ role: 'report', path: 'report.json' }, { role: 'report', path: 'traces/one.zip' }]), 'native-reference-role-duplicate:report');
  expectRefusal(() => call([{ role: 'report', path: 'report.json' }, { role: 'trace', path: 'report.json' }]), 'native-reference-path-duplicate:report.json');
  expectRefusal(() => call([{ role: 'report', path: '../outside.json' }]), 'native-reference-path-traversal:0');
  expectRefusal(() => call([{ role: 'report', path: '/etc/passwd' }]), 'native-reference-path-absolute:0');
  expectRefusal(() => call([{ role: 'report', path: 'a\\b.json' }]), 'native-reference-path-backslash:0');
  expectRefusal(() => call([{ role: 'bad role', path: 'report.json' }]), 'native-reference-role-invalid:0');
  expectRefusal(() => call([{ role: 'report', path: 'loose.json' }]), 'native-reference-not-private:report');
  expectRefusal(() => call([{ role: 'report', path: 'alias.json' }]), 'native-reference-symlink:report');
  expectRefusal(() => call([{ role: 'report', path: 'escape.json' }]), 'native-reference-symlink:report');
  expectRefusal(() => call([{ role: 'report', path: 'linkdir/steal.json' }]), 'native-reference-symlink-member:0');
  expectRefusal(() => call([{ role: 'report', path: 'traces/missing.zip' }]), 'native-reference-missing:report');
  // One reference over the bound is refused; nothing beyond the bound is ever opened.
  const tooMany = Array.from({ length: MAX_REFERENCES + 1 }, (_, index) => ({ role: `role${index}`, path: `f${index}.json` }));
  expectRefusal(() => call(tooMany), 'native-references-too-many');
  // Control characters are never a legal role or path token.
  expectRefusal(() => call([{ role: 're\u0001port', path: 'report.json' }]), 'native-reference-role-invalid:0');
  expectRefusal(() => call([{ role: 'report', path: 're\u0000port.json' }]), 'native-reference-path-control:0');
  // An empty list is never a valid publication.
  expectRefusal(() => call([]), 'native-references-empty');
  assert.equal(fs.existsSync(path.join(world.artifactRoot, 'phase-manifest.json')), false);
  assert.equal(fs.readFileSync(path.join(world.artifactRoot, 'report.json'), 'utf8'), 'native');
});

test('native receipt: hashes a 2 MiB file through a bounded read window', (t) => {
  const world = nativeReceiptWorld(t);
  const big = Buffer.alloc(2 * 1024 * 1024 + 13, 97);
  writeNative(world.artifactRoot, 'big.bin', big);
  const descriptor = writeRegistryDescriptor(world, []);

  const reads = [];
  const countingFs = {
    ...fs,
    readSync(fd, buffer, offset, length, position) {
      reads.push(length);
      return fs.readSync(fd, buffer, offset, length, position);
    },
  };
  assert.ok(HASH_WINDOW_BYTES <= 64 * 1024, `hash window must stay bounded, saw ${HASH_WINDOW_BYTES}`);
  const record = publishBrowserPhaseReceipt({
    context: contextFor(world), artifactRoot: world.artifactRoot, nativeFormat: 'release',
    nativeFiles: [{ role: 'archive', path: 'big.bin' }], registryDescriptor: descriptor,
    processResult: { lifecycle: 'closed', code: 0, signal: null },
  }, { fsImpl: countingFs });
  // Every read the module issued went through its own injected fs, one bounded window
  // at a time: allocation cannot scale with the file size. Measured directly, not timed.
  assert.ok(reads.length >= 33, `a 2 MiB file needs at least 33 windows, saw ${reads.length}`);
  assert.ok(reads.every((length) => length <= HASH_WINDOW_BYTES), `max read window ${Math.max(...reads)}`);
  const manifest = readJson(record.manifestPath);
  assert.equal(manifest.nativeFiles[0].bytes, big.length);
  assert.equal(manifest.nativeFiles[0].sha256, crypto.createHash('sha256').update(big).digest('hex'));
  assert.equal(fs.readFileSync(path.join(world.artifactRoot, 'big.bin')).length, big.length);
});

test('native receipt: refuses drift detected after an earlier file was hashed', (t) => {
  const world = nativeReceiptWorld(t);
  writeNative(world.artifactRoot, 'a.bin', 'aaaa');
  writeNative(world.artifactRoot, 'b.bin', 'bbbb');
  const descriptor = writeRegistryDescriptor(world, []);
  const target = path.join(world.artifactRoot, 'a.bin');
  const seen = new Set();
  const driftingFs = { ...fs, readSync(fd, buffer, offset, length, position) {
    const read = fs.readSync(fd, buffer, offset, length, position);
    // While the SECOND file is being hashed, mutate the FIRST one (already hashed), which
    // the per-file loop for b.bin cannot see: only the revalidation before the receipt can.
    if (read > 0 && !seen.has('first')) seen.add('first');
    else if (read > 0 && !seen.has('drifted')) { seen.add('drifted'); fs.appendFileSync(target, 'X'); fs.chmodSync(target, 0o600); }
    return read;
  } };
  expectRefusal(() => publishBrowserPhaseReceipt({
    context: contextFor(world), artifactRoot: world.artifactRoot, nativeFormat: 'selected',
    nativeFiles: [{ role: 'a', path: 'a.bin' }, { role: 'b', path: 'b.bin' }], registryDescriptor: descriptor,
    processResult: { lifecycle: 'closed', code: 0, signal: null },
  }, { fsImpl: driftingFs }), 'native-reference-identity-drift:a');
  // The drifted native file is retained exactly as found (never rewritten by the module),
  // and no receipt exists -- the revalidation between manifest and receipt refused.
  assert.equal(fs.readFileSync(target, 'utf8'), 'aaaaX');
  assert.equal(fs.existsSync(path.join(world.artifactRoot, 'phase-manifest.json')), true);
  assert.equal(fs.existsSync(path.join(world.receiptsDir, 'ctm-render-selected.json')), false);
});

test('native receipt: refuses an artifact-root identity change before the receipt', (t) => {
  const world = nativeReceiptWorld(t);
  writeNative(world.artifactRoot, 'report.json', 'native');
  const descriptor = writeRegistryDescriptor(world, []);
  const oldRoot = `${world.artifactRoot}-old`;
  let swapped = false;
  const swappingFs = { ...fs, fsyncSync(fd) {
    const result = fs.fsyncSync(fd);
    if (!swapped) {
      swapped = true;
      // Replace the root DIRECTORY with a fresh inode whose manifest is a HARDLINK to the
      // very same file, so the manifest's own identity check still passes: only the
      // directory identity re-check between manifest and receipt can catch this.
      fs.renameSync(world.artifactRoot, oldRoot);
      fs.mkdirSync(world.artifactRoot, { mode: 0o700 }); fs.chmodSync(world.artifactRoot, 0o700);
      fs.linkSync(path.join(oldRoot, 'phase-manifest.json'), path.join(world.artifactRoot, 'phase-manifest.json'));
    }
    return result;
  } };
  expectRefusal(() => publishBrowserPhaseReceipt({
    context: contextFor(world), artifactRoot: world.artifactRoot, nativeFormat: 'selected',
    nativeFiles: [{ role: 'report', path: 'report.json' }], registryDescriptor: descriptor,
    processResult: { lifecycle: 'closed', code: 0, signal: null },
  }, { fsImpl: swappingFs }), 'artifact-root-identity-drift');
  assert.equal(fs.existsSync(path.join(world.receiptsDir, 'ctm-render-selected.json')), false);
});

test('native receipt: refuses replacement of the captured receipt directory', (t) => {
  const world = nativeReceiptWorld(t);
  writeNative(world.artifactRoot, 'report.json', 'native');
  let swapped = false;
  const swappingFs = { ...fs, fsyncSync(fd) {
    fs.fsyncSync(fd);
    if (!swapped) {
      swapped = true;
      fs.renameSync(world.receiptsDir, `${world.receiptsDir}-held`);
      fs.mkdirSync(world.receiptsDir, { mode: 0o700 });
    }
  } };
  expectRefusal(() => publishBrowserPhaseReceipt({
    context: contextFor(world), artifactRoot: world.artifactRoot, nativeFormat: 'selected',
    nativeFiles: [{ role: 'report', path: 'report.json' }], registryDescriptor: writeRegistryDescriptor(world, []),
    processResult: { lifecycle: 'closed', code: 0, signal: null },
  }, { fsImpl: swappingFs }), 'receipts-dir-identity-drift');
  assert.equal(swapped, true);
  assert.equal(fs.existsSync(path.join(world.receiptsDir, 'ctm-render-selected.json')), false);
});

test('native receipt: verifies the metadata bytes actually published', (t) => {
  const world = nativeReceiptWorld(t);
  writeNative(world.artifactRoot, 'report.json', 'native');
  let corrupted = false;
  const corruptingFs = { ...fs, fsyncSync(fd) {
    if (!corrupted) {
      corrupted = true;
      fs.writeSync(fd, Buffer.from('X'), 0, 1, 0);
    }
    fs.fsyncSync(fd);
  } };
  expectRefusal(() => publishBrowserPhaseReceipt({
    context: contextFor(world), artifactRoot: world.artifactRoot, nativeFormat: 'selected',
    nativeFiles: [{ role: 'report', path: 'report.json' }], registryDescriptor: writeRegistryDescriptor(world, []),
    processResult: { lifecycle: 'closed', code: 0, signal: null },
  }, { fsImpl: corruptingFs }), 'manifest-content-drift');
  assert.equal(corrupted, true);
  assert.equal(fs.existsSync(path.join(world.receiptsDir, 'ctm-render-selected.json')), false);
});

test('native receipt: refuses a grown metadata file before reading its contents', (t) => {
  const world = nativeReceiptWorld(t);
  writeNative(world.artifactRoot, 'report.json', 'native');
  const manifest = path.join(world.artifactRoot, 'phase-manifest.json');
  let grown = false;
  let readsAfterGrowth = 0;
  const growingFs = { ...fs, openSync(file, flags, ...rest) {
    const fd = fs.openSync(file, flags, ...rest);
    if (!grown && file === manifest && (flags & fs.constants.O_WRONLY) === 0) {
      fs.appendFileSync(manifest, Buffer.alloc(64 * 1024 + 1));
      grown = true;
    }
    return fd;
  }, readSync(...args) {
    if (grown) readsAfterGrowth += 1;
    return fs.readSync(...args);
  } };
  expectRefusal(() => publishBrowserPhaseReceipt({
    context: contextFor(world), artifactRoot: world.artifactRoot, nativeFormat: 'selected',
    nativeFiles: [{ role: 'report', path: 'report.json' }], registryDescriptor: writeRegistryDescriptor(world, []),
    processResult: { lifecycle: 'closed', code: 0, signal: null },
  }, { fsImpl: growingFs }), 'manifest-identity-drift');
  assert.equal(grown, true);
  assert.equal(readsAfterGrowth, 0, 'oversized metadata must be refused from fstat before any read');
  assert.equal(fs.existsSync(path.join(world.receiptsDir, 'ctm-render-selected.json')), false);
});

test('native receipt: a regular native file replaced by a FIFO never blocks its open', (t) => {
  const world = nativeReceiptWorld(t);
  const report = writeNative(world.artifactRoot, 'report.json', 'native');
  let replaced = false;
  const replacingFs = { ...fs, openSync(file, flags, ...rest) {
    if (file === report && !replaced) {
      assert.notEqual(flags & fs.constants.O_NONBLOCK, 0, 'native reads must be nonblocking even after a type precheck');
      fs.unlinkSync(report);
      const made = makeNativeFixture('mkfifo', [report], { encoding: 'utf8' });
      assert.equal(made.error, undefined);
      assert.equal(made.status, 0, made.stderr);
      fs.chmodSync(report, 0o600);
      replaced = true;
    }
    return fs.openSync(file, flags, ...rest);
  } };
  expectRefusal(() => publishBrowserPhaseReceipt({
    context: contextFor(world), artifactRoot: world.artifactRoot, nativeFormat: 'selected',
    nativeFiles: [{ role: 'report', path: 'report.json' }], registryDescriptor: writeRegistryDescriptor(world, []),
    processResult: { lifecycle: 'closed', code: 0, signal: null },
  }, { fsImpl: replacingFs }), 'native-reference-not-a-regular-file:report');
  assert.equal(replaced, true, 'the actual FIFO replacement must occur');
  assert.equal(fs.statSync(report).isFIFO(), true);
  assert.equal(fs.existsSync(path.join(world.receiptsDir, 'ctm-render-selected.json')), false);
});

test('native receipt: refuses to replace an already-present receipt', (t) => {
  const world = nativeReceiptWorld(t);
  writeNative(world.artifactRoot, 'report.json', 'native');
  const descriptor = writeRegistryDescriptor(world, []);
  const existing = path.join(world.receiptsDir, 'ctm-render-selected.json');
  fs.writeFileSync(existing, JSON.stringify({ foreign: true }), { mode: 0o600 }); fs.chmodSync(existing, 0o600);
  expectRefusal(() => publishBrowserPhaseReceipt({
    context: contextFor(world), artifactRoot: world.artifactRoot, nativeFormat: 'selected',
    nativeFiles: [{ role: 'report', path: 'report.json' }], registryDescriptor: descriptor,
    processResult: { lifecycle: 'closed', code: 0, signal: null },
  }), 'receipt-already-present');
  assert.deepEqual(readJson(existing), { foreign: true });
  assert.equal(fs.existsSync(path.join(world.artifactRoot, 'phase-manifest.json')), false);
});

test('native receipt: a publication failure retains the original evidence and cleans only its scratch', (t) => {
  const world = nativeReceiptWorld(t);
  writeNative(world.artifactRoot, 'report.json', 'native');
  const descriptor = writeRegistryDescriptor(world, []);
  const receiptPath = path.join(world.receiptsDir, 'ctm-render-selected.json');
  const failingFs = { ...fs, openSync(target, ...rest) {
    if (target === receiptPath && (rest[0] & fs.constants.O_CREAT)) { const error = new Error('controlled receipt open denial'); error.code = 'EACCES'; throw error; }
    return fs.openSync(target, ...rest);
  } };
  expectRefusal(() => publishBrowserPhaseReceipt({
    context: contextFor(world), artifactRoot: world.artifactRoot, nativeFormat: 'selected',
    nativeFiles: [{ role: 'report', path: 'report.json' }], registryDescriptor: descriptor,
    processResult: { lifecycle: 'closed', code: 0, signal: null },
  }, { fsImpl: failingFs }), 'receipt-open-failed');
  // The manifest is durable evidence and the native bytes are untouched.
  const manifestPath = path.join(world.artifactRoot, 'phase-manifest.json');
  assert.equal(fs.existsSync(manifestPath), true);
  assert.equal(readJson(manifestPath).nativeFiles[0].sha256, crypto.createHash('sha256').update('native').digest('hex'));
  assert.equal(fs.readFileSync(path.join(world.artifactRoot, 'report.json'), 'utf8'), 'native');
  assert.equal(fs.existsSync(receiptPath), false);
  assert.deepEqual(fs.readdirSync(world.receiptsDir), [], 'no scratch file survives in the receipts directory');

  // A manifest write failure removes ONLY the incomplete scratch file this call created.
  const world2 = nativeReceiptWorld(t);
  writeNative(world2.artifactRoot, 'report.json', 'native');
  const brokenFs = { ...fs, writeFileSync(fd, bytes, options) {
    if (typeof fd === 'number') { const error = new Error('controlled manifest write denial'); error.code = 'ENOSPC'; throw error; }
    return fs.writeFileSync(fd, bytes, options);
  } };
  expectRefusal(() => publishBrowserPhaseReceipt({
    context: contextFor(world2), artifactRoot: world2.artifactRoot, nativeFormat: 'selected',
    nativeFiles: [{ role: 'report', path: 'report.json' }], registryDescriptor: writeRegistryDescriptor(world2, []),
    processResult: { lifecycle: 'closed', code: 0, signal: null },
  }, { fsImpl: brokenFs }), 'manifest-write-failed');
  assert.deepEqual(fs.readdirSync(world2.artifactRoot), ['report.json'], 'only the incomplete scratch manifest was removed');
});

test('native receipt: the closure probe is actually consumed before manifest and receipt', (t) => {
  const world = nativeReceiptWorld(t);
  writeNative(world.artifactRoot, 'report.json', 'native');
  const descriptor = writeRegistryDescriptor(world, []);
  const probes = [];
  const states = ['DEAD', 'DEAD'];
  const result = publishBrowserPhaseReceipt({
    context: contextFor(world), artifactRoot: world.artifactRoot, nativeFormat: 'selected',
    nativeFiles: [{ role: 'report', path: 'report.json' }], registryDescriptor: descriptor,
    processResult: { lifecycle: 'closed', code: 0, signal: null },
  }, { descendantState: (seen) => { probes.push(seen); return states[probes.length - 1]; } });
  assert.equal(probes.length, 2, 'closure is probed once before the manifest and once before the receipt');
  assert.deepEqual(probes[0], descriptor);
  assert.deepEqual(probes[1], descriptor);
  assert.equal(fs.existsSync(result.receiptPath), true);

  // The second probe is authoritative: DEAD then LIVE must refuse, leaving the manifest.
  const world2 = nativeReceiptWorld(t);
  writeNative(world2.artifactRoot, 'report.json', 'native');
  const drift = ['DEAD', 'LIVE'];
  let calls = 0;
  expectRefusal(() => publishBrowserPhaseReceipt({
    context: contextFor(world2), artifactRoot: world2.artifactRoot, nativeFormat: 'selected',
    nativeFiles: [{ role: 'report', path: 'report.json' }], registryDescriptor: writeRegistryDescriptor(world2, []),
    processResult: { lifecycle: 'closed', code: 0, signal: null },
  }, { descendantState: () => drift[calls++] }), 'descendant-not-dead:pre-receipt:LIVE');
  assert.equal(calls, 2);
  assert.equal(fs.existsSync(path.join(world2.artifactRoot, 'phase-manifest.json')), true);
  assert.equal(fs.existsSync(path.join(world2.receiptsDir, 'ctm-render-selected.json')), false);

  // The module's DEFAULT closure probe is the real registry descendantState.
  const world3 = nativeReceiptWorld(t);
  writeNative(world3.artifactRoot, 'report.json', 'native');
  const liveDescriptor = writeRegistryDescriptor(world3, [{ pid: process.pid, state: 'running' }]);
  assert.equal(realDescendantState(liveDescriptor), 'LIVE');
  expectRefusal(() => publishBrowserPhaseReceipt({
    context: contextFor(world3), artifactRoot: world3.artifactRoot, nativeFormat: 'release',
    nativeFiles: [{ role: 'report', path: 'report.json' }], registryDescriptor: liveDescriptor,
    processResult: { lifecycle: 'closed', code: 0, signal: null },
  }), 'descendant-not-dead:pre-manifest:LIVE');
});

test('native receipt: refuses a native artifact ancestor directory swapped before the hash', (t) => {
  const world = nativeReceiptWorld(t);
  writeNative(world.artifactRoot, 'traces/one.zip', 'native trace');
  const descriptor = writeRegistryDescriptor(world, []);
  const dir = path.join(world.artifactRoot, 'traces');
  let swapped = false;
  const swappingFs = { ...fs, openSync(target, ...rest) {
    // The leaf 'traces/one.zip' is itself a regular 0600 file, but its PARENT directory is
    // replaced by a fresh inode holding a HARDLINK to the same file: the leaf's own
    // identity still matches, so only the retained ancestor identity can catch it.
    if (!swapped && typeof target === 'string' && target.endsWith('one.zip')) {
      swapped = true;
      fs.renameSync(dir, `${dir}-held`);
      fs.mkdirSync(dir, { mode: 0o700 }); fs.chmodSync(dir, 0o700);
      fs.linkSync(path.join(`${dir}-held`, 'one.zip'), path.join(dir, 'one.zip'));
    }
    return fs.openSync(target, ...rest);
  } };
  expectRefusal(() => publishBrowserPhaseReceipt({
    context: contextFor(world), artifactRoot: world.artifactRoot, nativeFormat: 'selected',
    nativeFiles: [{ role: 'trace', path: 'traces/one.zip' }], registryDescriptor: descriptor,
    processResult: { lifecycle: 'closed', code: 0, signal: null },
  }, { fsImpl: swappingFs }), 'native-reference-ancestor-identity-drift:trace');
  assert.equal(swapped, true);
  assert.equal(fs.existsSync(path.join(world.artifactRoot, 'phase-manifest.json')), false);
  assert.equal(fs.existsSync(path.join(world.receiptsDir, 'ctm-render-selected.json')), false);
});

test('native receipt: refuses a symlink substituted for a native ancestor before the hash', (t) => {
  const world = nativeReceiptWorld(t);
  writeNative(world.artifactRoot, 'traces/one.zip', 'native trace');
  const outsideDir = path.join(world.parent, 'outside-traces');
  fs.mkdirSync(outsideDir, { mode: 0o700 }); fs.chmodSync(outsideDir, 0o700);
  fs.writeFileSync(path.join(outsideDir, 'one.zip'), 'native trace', { mode: 0o600 }); fs.chmodSync(path.join(outsideDir, 'one.zip'), 0o600);
  const descriptor = writeRegistryDescriptor(world, []);
  const dir = path.join(world.artifactRoot, 'traces');
  let swapped = false;
  const swappingFs = { ...fs, openSync(target, ...rest) {
    if (!swapped && typeof target === 'string' && target.endsWith('one.zip')) {
      swapped = true;
      fs.renameSync(dir, `${dir}-held`);
      fs.symlinkSync(outsideDir, dir);
    }
    return fs.openSync(target, ...rest);
  } };
  expectRefusal(() => publishBrowserPhaseReceipt({
    context: contextFor(world), artifactRoot: world.artifactRoot, nativeFormat: 'selected',
    nativeFiles: [{ role: 'trace', path: 'traces/one.zip' }], registryDescriptor: descriptor,
    processResult: { lifecycle: 'closed', code: 0, signal: null },
  }, { fsImpl: swappingFs }), 'native-reference-ancestor-symlink:trace');
  assert.equal(swapped, true);
  assert.equal(fs.existsSync(path.join(world.artifactRoot, 'phase-manifest.json')), false);
  assert.equal(fs.existsSync(path.join(world.receiptsDir, 'ctm-render-selected.json')), false);
});

// ---------------------------------------------------------------------------
// Logical browser admission (selection consumer): a SUPPLIED reservation the
// shared descriptor validator refuses must propagate as its actual typed refusal,
// never be downgraded to "absence". The fixture descriptor below is EARLY-INVALID
// but structurally shaped: its version is unsupported, so validation stops at the
// shape check BEFORE any root stamp / owner / broker work. It is deliberately not
// a valid physical grant and not proof that a real producer is wired -- the
// stamped-inheritance controls above cover that. Before the fix
// resolveInheritedReservation() caught the typed refusal and returned null, so an
// unrunnable supplied authority silently became one serial shard with no
// admission at all.
//
// Missing inheritance (no value at all) is unchanged: a normal serial fixture run
// with no additional broker admission. The render lane and the release operator
// CLIs have their own contracts in
// tests-integration/browser-release-operator-process.test.js.
// ---------------------------------------------------------------------------
const CODE_DELEGATION_PROTOCOL = 'TEST_RESOURCE_ADMISSION_DELEGATION_PROTOCOL';

// The real refusal the shared validator produces for a descriptor, or null when it
// (wrongly) accepts it. Tests compare against THIS error, never a copied literal.
function typedRefusal(descriptor) {
  try { validateDescriptor(descriptor); } catch (error) { return error; }
  return null;
}

// Runs `fn` with the inherited reservation variable removed, so an `undefined`
// reservation really means "nothing was supplied" even under the gate wrapper, and
// restores the previous value in a finally.
async function withEnvUnset(name, fn) {
  const saved = process.env[name];
  delete process.env[name];
  try { return await fn(); } finally { if (saved === undefined) delete process.env[name]; else process.env[name] = saved; }
}

// Structurally shaped but intentionally unusable: the version is unsupported, so
// the shared validator refuses at its shape check before reading any root stamp.
// Root and coverage agree (one cpu slot); nothing here describes a real grant.
function unsupportedReservation(dir) {
  const identity = { pid: process.pid, ppid: process.ppid, delegationNonce: 'a'.repeat(32), since: new Date().toISOString() };
  return {
    version: 99,
    dir,
    root: { issuer: identity, slots: [{ slot: 0, owner: identity, memoryBytes: RESOURCE.memoryBytes, delegationVersion: 2 }] },
    chain: [],
    reservationCoverage: { cpuSlots: 1, memoryBytes: RESOURCE.memoryBytes },
    exclusive: null,
  };
}

for (const form of ['object', 'encoded']) {
test(`logical browser admission: a supplied ${form} reservation is refused with the shared validator's own error, never ignored into serial fallback`, async () => {
  const project = makeProject(['admission.spec.js']);
  const descriptor = unsupportedReservation(makeBrokerDir());
  const expected = typedRefusal(descriptor);
  assert.ok(expected, 'the shared validator must refuse the fixture descriptor itself');
  const reservation = form === 'encoded' ? encodeDescriptor(descriptor) : descriptor;
  let discoveryCalls = 0; let executeCalls = 0; let acquireCalls = 0;
  const outcome = await quiet(async () => {
    try {
      return { code: await runSelectedBrowser(project.files, {
        projectRoot: project.root, artifactParent: project.parent, reservation,
        discover: (...args) => { discoveryCalls += 1; return project.discover(...args); },
        execute: async (cmd, args, options) => { executeCalls += 1; project.complete(args, options); return { code: 0, signal: null }; },
        acquire: async () => { acquireCalls += 1; throw new Error('no additional broker admission may be attempted'); },
      }) };
    } catch (error) { return { error }; }
  });
  assert.equal(discoveryCalls, 0, 'an unusable supplied authority must be refused before discovery');
  assert.equal(executeCalls, 0, 'an unusable supplied authority must be refused before any workload starts');
  assert.equal(acquireCalls, 0, 'an unusable supplied authority must be refused before any additional broker admission');
  assert.ok(outcome.result.error, `the refusal must propagate as a typed error, not resolve as a fallback run (code=${outcome.result.code})`);
  assert.equal(outcome.result.error.code, expected.code, 'the propagated error must be the shared validator\'s typed refusal');
  assert.equal(outcome.result.error.message, expected.message, 'the propagated message must be the shared validator\'s own text');
  assert.doesNotMatch(outcome.stderrLines, /inherited slot reservation ignored/, 'the invalid inherited authority must never be reported as ignored');
  assert.equal(outcome.lines, '', 'a refused run may not print an artifact/start line');
  // No serial (or physical) fallback run is recorded for the refused reservation.
  const fallbackManifests = fs.readdirSync(project.parent)
    .filter((name) => name.startsWith('ctm-browser-selected-'))
    .filter((name) => fs.existsSync(path.join(project.parent, name, 'manifest.json')));
  assert.deepEqual(fallbackManifests, [], 'the refused reservation must not produce a fallback manifest');
});
}

// Supplied scalars that are not a descriptor at all. These are the values the
// `if (!reservation) return null` bypass reads as absence: the shared validator
// refuses them, so a supplied false/0/NaN must refuse too, before discovery and
// before any additional admission. (Encoded string forms such as 'false' are the
// shared decoder's contract and are deliberately not asserted here.)
const SCALAR_CASES = [
  { label: 'false', reservation: false },
  { label: '0', reservation: 0 },
  { label: 'NaN', reservation: NaN },
];

for (const { label, reservation } of SCALAR_CASES) {
test(`logical browser admission: a supplied ${label} reservation is refused before discovery`, async () => {
  const project = makeProject(['scalar.spec.js']);
  const expected = typedRefusal(reservation);
  assert.ok(expected, 'the shared validator must refuse a non-descriptor scalar');
  assert.equal(expected.code, CODE_DELEGATION_PROTOCOL);
  let discoveryCalls = 0; let executeCalls = 0; let acquireCalls = 0;
  const outcome = await quiet(async () => {
    try {
      return { code: await runSelectedBrowser(project.files, {
        projectRoot: project.root, artifactParent: project.parent, reservation,
        discover: (...args) => { discoveryCalls += 1; return project.discover(...args); },
        execute: async (cmd, args, options) => { executeCalls += 1; project.complete(args, options); return { code: 0, signal: null }; },
        acquire: async () => { acquireCalls += 1; throw new Error('no additional broker admission may be attempted'); },
      }) };
    } catch (error) { return { error }; }
  });
  assert.equal(discoveryCalls, 0, 'a refused scalar must not reach discovery');
  assert.equal(executeCalls, 0, 'a refused scalar must not start a workload');
  assert.equal(acquireCalls, 0, 'a refused scalar must not request an additional admission');
  assert.ok(outcome.result.error, `the refusal must propagate, not resolve as a serial run (code=${outcome.result.code})`);
  assert.equal(outcome.result.error.code, expected.code, 'the propagated error must be the shared validator\'s typed refusal');
  assert.equal(outcome.result.error.message, expected.message, 'the propagated message must be the shared validator\'s own text');
  assert.equal(outcome.lines, '', 'a refused run may not print an artifact/start line');
  assert.doesNotMatch(outcome.stderrLines, /inherited slot reservation ignored/);
  const fallbackManifests = fs.readdirSync(project.parent)
    .filter((name) => name.startsWith('ctm-browser-selected-'))
    .filter((name) => fs.existsSync(path.join(project.parent, name, 'manifest.json')));
  assert.deepEqual(fallbackManifests, [], 'the refused scalar must not produce a fallback manifest');
});
}

// Established absence controls: null, the empty string and an unset variable stay
// ABSENCE (the shared decoder itself reads a falsy string as "no descriptor"), so
// they must remain a normal serial fixture run with no additional broker admission.
const ABSENCE_CASES = [
  { label: 'null', reservation: null },
  { label: 'the empty string', reservation: '' },
  { label: 'an unset variable (undefined)', reservation: undefined },
];

for (const { label, reservation } of ABSENCE_CASES) {
test(`logical browser admission: an absent reservation (${label}) still runs the normal single serial fixture with no additional broker admission`, async () => {
  const project = makeProject(['absent.spec.js']);
  let discoveryCalls = 0; let executeCalls = 0; let acquireCalls = 0;
  const outcome = await quiet(() => withEnvUnset(DESCRIPTOR_ENV, () => runSelectedBrowser(project.files, {
    projectRoot: project.root, artifactParent: project.parent, reservation,
    discover: (...args) => { discoveryCalls += 1; return project.discover(...args); },
    execute: async (cmd, args, options) => { executeCalls += 1; project.complete(args, options); return { code: 0, signal: null }; },
    acquire: async () => { acquireCalls += 1; throw new Error('absence is not an admission'); },
  })));
  // Absence is proven by the run itself: the normal serial fixture ran and the
  // injected admission seam was never consulted (no implicit HostSlotBroker).
  assert.equal(outcome.result, 0);
  assert.equal(discoveryCalls, 1);
  assert.equal(executeCalls, 1);
  assert.equal(acquireCalls, 0, 'absence is not an admission: no extra broker request may be made');
  assert.doesNotMatch(outcome.stderrLines, /inherited slot reservation ignored/);
  const manifest = readManifest(project.parent);
  assert.equal(manifest.admission.planned, 1);
  assert.equal(manifest.admission.concurrent, 1);
  assert.equal(manifest.admission.reservation, 'none: no inherited reservation');
  assert.deepEqual(manifest.admission.refused, []);
  assert.equal(manifest.shards.length, 1);
});
}
