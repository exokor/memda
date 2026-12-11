'use strict';
// @test-inputs: ../packages/ctm/tests-integration/browser-use-adapter.chromium.test.js ../packages/ctm/tests-integration/browser-auth-handoff.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFile, spawn } = require('node:child_process');
const { TestProcessLauncher, ChildProcessRegistry, spawnDetachedWithSignalForwarding, parseTapRecords, classifyAttempt } = require('../tools/test-process-launcher');
const { TestResourceScheduler } = require('../tools/test-resource-scheduler');
const { ReleaseCompletionReporter } = require('../packages/ctm/tests/rendering/helpers/release-completion-reporter');
const { runBrowserRelease } = require('../tools/test-browser-release');
const { waitFor, hangGuardMsFor } = require('../tools/wait-for');
// The EXISTING test-only native control carrier (tests/helpers/native-control-pipes.js). This owner
// consumes it for its own explicitly owned `node --test` file programs: it never rewrites a
// production command, and the marker-bearing `node -e` form that file also supports is not used here.
const { controlSource, createNativeControlSession } = require('../tests/helpers/native-control-pipes');
function writeFixture(root, name, source) {
  const file = path.join(root, name);
  fs.writeFileSync(file, source);
  return file;
}
// ---------------------------------------------------------------------------
// The green-result cache pre-check/post-record wired into _runFile: a cache hit
// spawns nothing (including across worktrees), and its recorded verdict decides.
// ---------------------------------------------------------------------------
const resultCacheLib = require('../tools/test-result-cache');
function makeCacheDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'test-result-cache-'));
}
function releaseReporterContext(root, outputFile) {
  return {
    runId: 'release-run',
    binId: 'bin-0',
    testRoot: root,
    sourceTree: 'a'.repeat(40),
    inventoryDigest: 'b'.repeat(64),
    outputFile,
  };
}
function releaseReporterCase(id = 'case-1') {
  return { id, parent: { project: () => ({ name: 'full' }) } };
}
function beginReleaseReporter(reporter, root, testCase) {
  reporter.onBegin({ rootDir: root }, { allTests: () => [testCase] });
}
function ownedTemporaryNames(directory, outputFile) {
  const prefix = `.${path.basename(outputFile)}.`;
  return fs.readdirSync(directory).filter((name) => name.startsWith(prefix) && name.endsWith('.tmp'));
}
function browserReport(root, ids) {
  return { config: { rootDir: root }, errors: [], suites: [{ specs: ids.map((id, index) => ({
    id, file: `${id}.spec.js`, title: id, line: index + 1, column: 1,
    tests: [{ projectName: 'full', projectId: 'full', expectedStatus: 'passed', results: [{ status: 'passed', retry: 0, errors: [] }] }],
  })), suites: [] }] };
}
// A failed first attempt is rerun alone, after every first attempt.
function tailRerunSuite(root, files, extra = {}) {
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot, { recursive: true });
  const launcher = new TestProcessLauncher({
    scheduler: new TestResourceScheduler({ maxConcurrent: 4 }),
    registry: new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') }),
  });
  return launcher.runSuite({
    project: 'ctm', rootDir: root, runRoot, lane: 'unit', mode: 'development', files,
    baseEnv: { PATH: process.env.PATH },
    tree: 'a'.repeat(40), artifactDigest: 'b'.repeat(64),
    ...extra,
  });
}
// ---------------------------------------------------------------------------
// Startup ownership: a real SIGTERM
// delivered to the controller process while it is inside each startup callout --
// the spawn call, registry marking, or the FIRST birth lookup -- must be retained
// by the shared helper and forwarded to the real spawned helper, so the
// controller drains naturally with the mapped 128+SIGTERM (143) instead of dying
// from the raw signal.
//
// The controller requires the ACTUAL repo helper module (never a copy). The fake
// registry and the injected spawnImpl/startOf are deterministic pause seams: a
// finite blocker run through execFileSync publishes a BOUNDARY record and returns
// only once the driver has written CONTINUE, so the native signal lands inside the
// named callout instead of at an elapsed-time guess. The driver signals ONLY its
// own direct controller ChildProcess; its finally releases CONTINUE/STOP and
// proves every recorded owned identity retired (or reports UNKNOWN, never dead)
// before it removes its own world. Every runtime file lives under os.tmpdir().
// ---------------------------------------------------------------------------
const { processStart } = require('../tools/test-broker-context');
const NATIVE_STARTUP_STAGES = ['spawn-call', 'registry-mark', 'first-birth'];
const NATIVE_FIXTURE_SAFETY_MS = 30_000;
const NATIVE_BOUNDARY_WAIT_MS = 15_000;
const NATIVE_CLOSE_WAIT_MS = 20_000;
const NATIVE_RETIRE_WAIT_MS = 15_000;
const REPO_BIN_DIR = require('../packages/shared/repo-root').resolveBinDir(__dirname);

const NATIVE_CONTROLLER_SOURCE = `
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const { execFileSync, spawn } = require('node:child_process');
const config = JSON.parse(process.argv[2]);
const { spawnDetachedWithSignalForwarding } = require(config.helperModule);
const { processStart } = require(config.brokerContextModule);

function readRecord() { try { return JSON.parse(fs.readFileSync(config.recordFile, 'utf8')); } catch { return {}; } }
function record(patch) { fs.writeFileSync(config.recordFile, JSON.stringify({ ...readRecord(), ...patch })); }

// Finite and synchronous: the driver observes BOUNDARY while this process is
// still inside the named startup callout, and releases it with CONTINUE.
function boundary() {
  execFileSync(process.execPath, [config.blockerScript, JSON.stringify(config)], { stdio: 'ignore' });
  record({ boundaryReturned: true });
}

record({ stage: config.stage, controller: { pid: process.pid, processStart: processStart(process.pid) } });

let lookups = 0;
const startOf = (pid) => {
  lookups += 1;
  if (config.stage === 'first-birth' && lookups === 1) boundary();
  return processStart(pid);
};
const spawnImpl = (command, args, options) => {
  if (config.stage === 'spawn-call') boundary();
  const child = spawn(command, args, options);
  record({ helper: { pid: child.pid, processStart: processStart(child.pid) } });
  return child;
};
const registry = {
  register: () => {},
  markSpawned: () => { if (config.stage === 'registry-mark') boundary(); },
  recordExit: () => {},
  recordUnproven: () => {},
  heartbeat: () => {},
  finish: () => {},
};

spawnDetachedWithSignalForwarding(process.execPath, [config.helperScript, JSON.stringify(config)], {
  stdio: 'ignore', registry, registryEntry: { id: 'native-' + config.stage }, startOf, spawnImpl,
}).then((result) => {
  const signum = result.signal ? os.constants.signals[result.signal] : null;
  const exitCode = result.signal ? 128 + (signum || 0) : (result.code === null || result.code === undefined ? 1 : result.code);
  record({ result: {
    code: result.code === undefined ? null : result.code,
    signal: result.signal === undefined ? null : result.signal,
    lifecycle: result.lifecycle === undefined ? null : result.lifecycle,
    error: Boolean(result.error),
    terminationReason: result.terminationReason === undefined ? null : result.terminationReason,
    timedOut: Boolean(result.timedOut),
  }, exitCode });
  process.exitCode = exitCode;
}, (error) => {
  record({ fatal: String((error && error.message) || error) });
  process.exitCode = 1;
});
`;
const NATIVE_HELPER_SOURCE = `
'use strict';
const fs = require('node:fs');
const config = JSON.parse(process.argv[2]);
const { waitFor } = require(config.waitForModule);

// No SIGTERM handler: the forwarded signal must terminate this process by its
// default disposition, exactly like a real test-runner child. The requested STOP
// token (and the finite diagnostic bound) keep the fixture from outliving the case.
waitFor(() => fs.existsSync(config.stopFile), { timeoutMs: config.safetyMs, intervalMs: 20, label: 'STOP' })
  .then(() => process.exit(0), () => process.exit(77));
`;
const NATIVE_BLOCKER_SOURCE = `
'use strict';
const fs = require('node:fs');
const config = JSON.parse(process.argv[2]);
const { waitFor } = require(config.waitForModule);
const { processStart } = require(config.brokerContextModule);

fs.writeFileSync(config.boundaryFile, JSON.stringify({ token: 'BOUNDARY', pid: process.pid, processStart: processStart(process.pid) }));
waitFor(() => fs.existsSync(config.continueFile), { timeoutMs: config.safetyMs, intervalMs: 20, label: 'CONTINUE' })
  .then(() => process.exit(0), () => process.exit(77));
`;
// Owned-identity oracle: ESRCH or a DIFFERENT positive birth is retired; an
// unreadable state is UNKNOWN and never counted as dead.
function ownedIdentityState(identity) {
  if (!identity || !Number.isInteger(identity.pid) || identity.pid <= 1 || !identity.processStart) return 'UNKNOWN';
  try { process.kill(identity.pid, 0); }
  catch (error) { return error?.code === 'ESRCH' ? 'RETIRED' : 'UNKNOWN'; }
  const current = processStart(identity.pid);
  if (!current) return 'UNKNOWN';
  return current === identity.processStart ? 'LIVE' : 'RETIRED';
}
function readJsonOrNull(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
async function runNativeStartupCase(stage) {
  const world = fs.mkdtempSync(path.join(os.tmpdir(), `startup-native-${stage}-`));
  const files = {
    controller: path.join(world, 'controller.js'), helper: path.join(world, 'helper.js'), blocker: path.join(world, 'blocker.js'),
    record: path.join(world, 'record.json'), boundary: path.join(world, 'BOUNDARY'), continue: path.join(world, 'CONTINUE'), stop: path.join(world, 'STOP'),
  };
  const config = {
    stage, safetyMs: NATIVE_FIXTURE_SAFETY_MS,
    helperModule: path.join(REPO_BIN_DIR, 'test-process-launcher.js'),
    waitForModule: path.join(REPO_BIN_DIR, 'wait-for.js'),
    brokerContextModule: path.join(REPO_BIN_DIR, 'test-broker-context.js'),
    helperScript: files.helper, blockerScript: files.blocker,
    recordFile: files.record, boundaryFile: files.boundary, continueFile: files.continue, stopFile: files.stop,
  };
  fs.writeFileSync(files.controller, NATIVE_CONTROLLER_SOURCE);
  fs.writeFileSync(files.helper, NATIVE_HELPER_SOURCE);
  fs.writeFileSync(files.blocker, NATIVE_BLOCKER_SOURCE);

  // The controller's stderr is piped so a failing case can quote its own
  // diagnosis; the helper and the blocker are both stdio:'ignore', so nothing
  // else can hold this pipe open and delay the controller's close event.
  const controller = spawn(process.execPath, [files.controller, JSON.stringify(config)], { stdio: ['ignore', 'ignore', 'pipe'], cwd: world });
  let exitFact = null;
  let controllerError = null;
  let controllerStderr = '';
  // Observers are attached immediately, BEFORE any identity lookup, so neither an
  // error nor a fast close can become an unhandled event or be missed.
  controller.once('error', (error) => { controllerError = error; });
  controller.once('close', (code, signal) => { exitFact = { code, signal }; });
  controller.stderr.on('data', (chunk) => { controllerStderr += String(chunk); });
  const controllerIdentity = { pid: controller.pid, processStart: processStart(controller.pid) };
  const problems = [];
  const releaseBlocker = () => {
    try { fs.writeFileSync(files.continue, 'CONTINUE\n'); } catch { /* best effort fixture release */ }
  };
  const releaseOrphanFallback = () => {
    // STOP is a teardown-only fallback. It must never be written on the positive
    // path: that would race the helper's natural exit-0 STOP path against the
    // cancellation the owner is expected to forward.
    try { fs.writeFileSync(files.stop, 'STOP\n'); } catch { /* best effort fixture release */ }
  };
  const retirementProblem = async (label, identity) => {
    if (!identity || !Number.isInteger(identity.pid) || !identity.processStart) return `${label} identity was never recorded`;
    try {
      await waitFor(() => ownedIdentityState(identity) === 'RETIRED', { timeoutMs: NATIVE_RETIRE_WAIT_MS, intervalMs: 25, label: `${stage}: ${label} identity retirement` });
      return null;
    } catch { return `${stage}: ${label} identity is ${ownedIdentityState(identity)}, not retired`; }
  };
  try {
    const boundary = await waitFor(() => readJsonOrNull(files.boundary), { timeoutMs: NATIVE_BOUNDARY_WAIT_MS, intervalMs: 25, label: `${stage}: blocker BOUNDARY record` });
    assert.equal(boundary.token, 'BOUNDARY', `${stage}: the blocker published an explicit BOUNDARY token`);
    assert.equal(ownedIdentityState({ pid: boundary.pid, processStart: boundary.processStart }), 'LIVE', `${stage}: the cooperative boundary blocker is still live when the driver signals`);
    assert.notEqual(readJsonOrNull(files.record)?.boundaryReturned, true, `${stage}: the controller is genuinely still inside the boundary, not past a safety exit`);
    assert.equal(ownedIdentityState(controllerIdentity), 'LIVE', `${stage}: the driver's own direct controller handle is live before it is signalled`);
    assert.equal(controller.kill('SIGTERM'), true, `${stage}: the driver signalled its own live controller handle`);
    releaseBlocker();
    await waitFor(() => exitFact, { timeoutMs: NATIVE_CLOSE_WAIT_MS, intervalMs: 25, label: `${stage}: native controller close` });
    assert.equal(exitFact.code, 143, `${stage}: the controller must map 128+SIGTERM; got code=${exitFact.code} signal=${exitFact.signal}`);
    assert.equal(exitFact.signal, null, `${stage}: the controller must drain naturally instead of dying from the raw signal`);
    const record = readJsonOrNull(files.record) || {};
    assert.equal(record.result?.signal, 'SIGTERM', `${stage}: the retained startup cancellation reached the real owned helper`);
    assert.equal(record.result?.lifecycle, 'closed', `${stage}: the helper close is the terminal observation`);
    assert.equal(record.result?.code, null, `${stage}: a signalled helper publishes no exit code`);
    assert.equal(record.result?.error, false, `${stage}: the helper result carries no error`);
    assert.equal(record.result?.terminationReason, 'signal', `${stage}: the cancellation was the user's SIGTERM, not a deadline or a fixture fault`);
    assert.equal(record.result?.timedOut, false, `${stage}: no deadline fired`);
    assert.equal(record.boundaryReturned, true, `${stage}: the controller resumed past the boundary after the retained signal`);
    assert.ok(Number.isInteger(record.helper?.pid) && record.helper.pid > 1, `${stage}: the real helper pid+birth record exists`);
  } catch (error) {
    problems.push(error.message);
  } finally {
    releaseBlocker();
    releaseOrphanFallback();
    try { await waitFor(() => exitFact, { timeoutMs: NATIVE_RETIRE_WAIT_MS, intervalMs: 25, label: `${stage}: controller close during teardown` }); }
    catch { problems.push(`${stage}: the direct controller never closed`); }
    const record = readJsonOrNull(files.record) || {};
    const boundaryRecord = readJsonOrNull(files.boundary) || {};
    for (const [label, identity] of [['controller', controllerIdentity], ['helper', record.helper], ['blocker', boundaryRecord.token === 'BOUNDARY' ? boundaryRecord : null]]) {
      const problem = await retirementProblem(label, identity);
      if (problem) problems.push(problem);
    }
  }
  if (problems.length) {
    // An unproven retirement is never faked: keep the world for inspection. The
    // controller's own error/stderr are quoted only here, as failure diagnostics.
    const unproven = problems.some((row) => row.includes('not retired') || row.includes('never recorded') || row.includes('never closed'));
    const diagnostic = [
      controllerError ? `controllerError=${controllerError.message}` : null,
      controllerStderr.trim() ? `controllerStderr=${controllerStderr.trim().slice(0, 2000)}` : null,
    ].filter(Boolean).join(' | ');
    throw new Error(`native startup ${stage} failed: ${problems.join(' | ')}${diagnostic ? ` | ${diagnostic}` : ''}${unproven ? ` (world preserved at ${world})` : ''}`);
  }
  fs.rmSync(world, { recursive: true, force: true });
}
test('A rerun-PASS (FLAKY) is never recorded; a FAIL row is stored but never yields a hit', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-cache-flaky-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const cacheDir = makeCacheDir();
  const attemptCounters = {};
  const flakyFile = writeFixture(root, 'flaky.test.js', `
    const test = require('node:test');
    const fs = require('node:fs');
    const marker = ${JSON.stringify(path.join(root, 'flaky-marker'))};
    test('flakes once', () => {
      if (!fs.existsSync(marker)) { fs.writeFileSync(marker, '1'); process.exit(1); }
    });
  `);
  const failFile = writeFixture(root, 'fail.test.js', "require('node:test')('fails', () => { throw new Error('nope'); });\n");
  try {
    const registry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') });
    const launcher = new TestProcessLauncher({
      scheduler: new TestResourceScheduler({ maxConcurrent: 2 }),
      registry,
      resultCache: {
        lookup: (d, options) => resultCacheLib.lookup(d, { ...options, dir: cacheDir }),
        record: (d, row) => resultCacheLib.record(d, row, { dir: cacheDir }),
      },
    });
    const flakyDigest = 'd'.repeat(64);
    const failDigest = 'e'.repeat(64);
    const result = await launcher.runSuite({
      project: 'ctm', rootDir: root, runRoot, lane: 'unit', mode: 'development',
      files: [
        { file: flakyFile, resources: ['pure'], attempts: 2, cache: { eligible: true, digest: flakyDigest } },
        { file: failFile, resources: ['pure'], attempts: 1, cache: { eligible: true, digest: failDigest } },
      ],
      baseEnv: { PATH: process.env.PATH },
      tree: 'a'.repeat(40), artifactDigest: 'b'.repeat(64),
    });
    const flakyRow = result.tests.find((row) => row.file.endsWith('flaky.test.js'));
    const failRow = result.tests.find((row) => row.file.endsWith('fail.test.js'));
    assert.equal(flakyRow.verdict, 'FLAKY');
    assert.equal(failRow.verdict, 'FAIL');
    // A rerun-pass is never cached at all (no PASS or FAIL row for its digest).
    assert.equal(resultCacheLib.lookup(flakyDigest, { dir: cacheDir }), null);
    // A FAIL row IS stored (red attribution reads it) but lookup() only
    // ever returns it for the caller to inspect -- the pre-check above only
    // ever treats `hit.verdict === 'PASS'` as a skip-the-spawn hit, so a FAIL
    // row can never itself produce a CACHED row.
    const failHit = resultCacheLib.lookup(failDigest, { dir: cacheDir });
    assert.ok(failHit);
    assert.equal(failHit.verdict, 'FAIL');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});
test('R11d reporter default writer claims a private output and atomically records public lifecycle evidence', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-reporter-default-'));
  const artifactDir = path.join(root, 'artifacts');
  const outputFile = path.join(artifactDir, 'sidecar.json');
  fs.mkdirSync(artifactDir, { mode: 0o700 });
  try {
    const reporter = new ReleaseCompletionReporter(releaseReporterContext(root, outputFile));
    assert.equal(fs.statSync(outputFile).mode & 0o777, 0o600);
    const testCase = releaseReporterCase();
    beginReleaseReporter(reporter, root, testCase);
    reporter.onTestEnd(testCase, { status: 'passed', retry: 0 });
    assert.equal(reporter.onEnd({ status: 'passed' }), undefined);
    reporter.onExit();

    const snapshot = JSON.parse(fs.readFileSync(outputFile, 'utf8'));
    assert.deepEqual(snapshot.expectedCaseIds, ['full:case-1']);
    assert.deepEqual(snapshot.attempts, [{ id: 'full:case-1', status: 'passed', retry: 0 }]);
    assert.equal(snapshot.root, root);
    assert.equal(snapshot.beginSeen, true);
    assert.equal(snapshot.endSeen, true);
    assert.equal(snapshot.exitSeen, true);
    assert.equal(snapshot.fullResultStatus, 'passed');
    assert.deepEqual(ownedTemporaryNames(artifactDir, outputFile), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('R11d reporter default writer rejects an existing output without modifying its sentinel', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-reporter-collision-'));
  const outputFile = path.join(root, 'sidecar.json');
  fs.writeFileSync(outputFile, 'sentinel\n', { mode: 0o600 });
  try {
    assert.throws(
      () => new ReleaseCompletionReporter(releaseReporterContext(root, outputFile)),
      (error) => error.code === 'EEXIST',
    );
    assert.equal(fs.readFileSync(outputFile, 'utf8'), 'sentinel\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('R11d reporter default writer does not create a missing parent directory', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-reporter-parent-'));
  const missingParent = path.join(root, 'not-precreated');
  try {
    assert.throws(
      () => new ReleaseCompletionReporter(releaseReporterContext(root, path.join(missingParent, 'sidecar.json'))),
      (error) => error.code === 'ENOENT',
    );
    assert.equal(fs.existsSync(missingParent), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('R11d reporter preserves a rename failure as sticky evidence after an owned-target recovery', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-reporter-rename-'));
  const artifactDir = path.join(root, 'artifacts');
  const outputFile = path.join(artifactDir, 'sidecar.json');
  fs.mkdirSync(artifactDir, { mode: 0o700 });
  try {
    const reporter = new ReleaseCompletionReporter(releaseReporterContext(root, outputFile));
    const testCase = releaseReporterCase();
    beginReleaseReporter(reporter, root, testCase);
    fs.rmSync(outputFile);
    fs.mkdirSync(outputFile);
    reporter.onTestEnd(testCase, { status: 'passed', retry: 0 });
    assert.deepEqual(ownedTemporaryNames(artifactDir, outputFile), []);
    fs.rmdirSync(outputFile);
    reporter.onEnd({ status: 'passed' });
    reporter.onExit();

    const snapshot = JSON.parse(fs.readFileSync(outputFile, 'utf8'));
    assert.match(snapshot.writeError, /EISDIR|directory/i);
    assert.equal(snapshot.endSeen, true);
    assert.equal(snapshot.exitSeen, true);
    assert.deepEqual(snapshot.attempts, [{ id: 'full:case-1', status: 'passed', retry: 0 }]);
    assert.deepEqual(ownedTemporaryNames(artifactDir, outputFile), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('R11d operator uses unfiltered full argv and writes an exact successful union from owned artifacts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-release-operator-'));
  const artifactRoot = path.join(os.tmpdir(), `browser-release-artifacts-${crypto.randomUUID()}`);
  const identity = { repoRoot: root, projectRoot: root, testRoot: root, sourceTree: 'a'.repeat(40), headTree: 'b'.repeat(40), cli: path.join(root, 'cli.js'), config: path.join(root, 'config.js'), cliHash: 'c', configHash: 'd', node: process.execPath };
  fs.writeFileSync(identity.cli, '');
  const calls = [];
  const execute = async (_command, args, options) => {
    assert.ok(Array.isArray(args));
    assert.equal(args.some((arg) => typeof arg !== 'string'), false, JSON.stringify(args));
    calls.push({ args, options });
    const list = args.includes('--list');
    // Both files fit in this one bin. Regex filtering itself is covered by the
    // two-bin and actual installed-Playwright fixtures below.
    const ids = ['id-a', 'id-b'];
    fs.writeFileSync(options.outputFile, JSON.stringify(browserReport(root, ids)));
    if (!list) {
      const context = JSON.parse(options.env.CTM_BROWSER_RELEASE_REPORTER_CONTEXT);
      fs.writeFileSync(context.outputFile, JSON.stringify({ schema: 1, identity: { runId: context.runId, binId: context.binId, sourceTree: context.sourceTree, inventoryDigest: context.inventoryDigest }, context: { testRoot: context.testRoot, outputFile: context.outputFile }, root, beginSeen: true, endSeen: true, exitSeen: true, fullResultStatus: 'passed', expectedCaseIds: ids.map((id) => `full:${id}`), attempts: ids.map((id) => ({ id: `full:${id}`, status: 'passed', retry: 0 })), globalErrors: [], evidenceErrors: [] }));
    }
    return { error: null, signal: null, code: 0 };
  };
  try {
    const result = await runBrowserRelease({ artifactRoot, reservation: { processRegistries: [] }, inspectSource: () => ({ ...identity }), execute });
    assert.equal(result.ok, true, JSON.stringify(result, null, 2));
    assert.deepEqual(result.passed, ['full:id-a', 'full:id-b']);
    assert.equal(result.failed.length + result.unverified.length + result.unrun.length, 0);
    assert.equal(calls.length, 3, 'one discovery, one exact rediscovery, one execution');
    for (const call of calls) {
      assert.ok(call.args.includes('--project=full'));
      assert.ok(call.args.includes('--retries=0'));
      assert.equal(call.args.some((arg) => arg.includes('grep-invert')), false);
      assert.equal(call.options.env.PLAYWRIGHT_JSON_OUTPUT_FILE, call.options.outputFile);
    }
    assert.ok(fs.existsSync(result.manifestPath));
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(artifactRoot, { recursive: true, force: true }); }
});
test('R11d operator retains the discovered inventory as unrun when execution evidence is missing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-release-missing-evidence-'));
  const identity = { repoRoot: root, projectRoot: root, testRoot: root, sourceTree: 'a'.repeat(40), headTree: 'b'.repeat(40), cli: path.join(root, 'cli.js'), config: path.join(root, 'config.js'), cliHash: 'c', configHash: 'd', node: process.execPath };
  fs.writeFileSync(identity.cli, '');
  const execute = async (_command, args, options) => { if (args.includes('--list')) fs.writeFileSync(options.outputFile, JSON.stringify(browserReport(root, ['id-a']))); return { error: null, signal: null, code: 0 }; };
  try {
    const artifactRoot = path.join(os.tmpdir(), `browser-release-artifacts-${crypto.randomUUID()}`);
    const result = await runBrowserRelease({ artifactRoot, reservation: { processRegistries: [] }, inspectSource: () => ({ ...identity }), execute });
    assert.equal(result.ok, false);
    assert.deepEqual(result.unrun, ['full:id-a']);
    assert.equal(result.passed.length, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('R11d operator scrubs inherited Git overrides and abandons discovered coverage when source inspection drifts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-release-drift-'));
  const artifactRoot = path.join(os.tmpdir(), `browser-release-artifacts-${crypto.randomUUID()}`);
  const identity = { repoRoot: root, projectRoot: root, testRoot: root, sourceTree: 'a'.repeat(40), headOid: 'b'.repeat(40), cli: path.join(root, 'cli.js'), config: path.join(root, 'config.js'), cliHash: 'c', configHash: 'd', packageJsonHash: 'e', playwrightVersion: '1', node: process.execPath, nodeVersion: process.version };
  fs.writeFileSync(identity.cli, ''); let inspections = 0; let executions = 0;
  const execute = async (_command, args, options) => {
    executions += 1;
    assert.equal(options.env.GIT_DIR, undefined); assert.equal(options.env.GIT_WORK_TREE, undefined); assert.equal(options.env.AGENTSGIT_FAKE, undefined);
    if (args.includes('--list')) fs.writeFileSync(options.outputFile, JSON.stringify(browserReport(root, ['id-a'])));
    return { error: null, signal: null, code: 0 };
  };
  try {
    const result = await runBrowserRelease({ artifactRoot, reservation: { processRegistries: [] }, env: { GIT_DIR: '/foreign', GIT_WORK_TREE: '/foreign', AGENTSGIT_FAKE: '1' }, inspectSource: () => (++inspections > 1 ? { ...identity, sourceTree: 'f'.repeat(40) } : { ...identity }), execute });
    assert.equal(result.ok, false); assert.deepEqual(result.unrun, ['full:id-a']); assert.equal(executions, 1, 'drift after discovery prevents rediscovery/execution');
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(artifactRoot, { recursive: true, force: true }); }
});
test('R11d operator rejects existing and in-repository artifact roots without mutation', async () => {
  // Canonical paths: os.tmpdir() is a symlink on macOS, and the containment check canonicalizes the artifact parent.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'browser-release-containment-')));
  const existing = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'browser-release-existing-')));
  const identity = { repoRoot: root, projectRoot: root, testRoot: root, sourceTree: 'a'.repeat(40), headOid: 'b'.repeat(40), cli: path.join(root, 'cli.js'), config: path.join(root, 'config.js'), cliHash: 'c', configHash: 'd', packageJsonHash: 'e', playwrightVersion: '1', node: process.execPath, nodeVersion: process.version };
  fs.writeFileSync(identity.cli, ''); const inside = path.join(root, '..artifacts'); fs.mkdirSync(inside); fs.writeFileSync(path.join(inside, 'sentinel'), 'keep');
  fs.writeFileSync(path.join(existing, 'sentinel'), 'keep');
  const run = (artifactRoot) => runBrowserRelease({ artifactRoot, reservation: { processRegistries: [] }, inspectSource: () => ({ ...identity }) });
  try {
    await assert.rejects(run(existing), /must not already exist/);
    assert.equal(fs.readFileSync(path.join(existing, 'sentinel'), 'utf8'), 'keep');
    await assert.rejects(run(inside), /outside/);
    assert.equal(fs.readFileSync(path.join(inside, 'sentinel'), 'utf8'), 'keep');
    await assert.rejects(run(path.join(root, 'new-artifacts')), /outside/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(existing, { recursive: true, force: true }); }
});
test('R11d operator interruption during first-bin rediscovery launches no execution and leaves both bins unrun', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-release-interrupt-')); const artifactRoot = path.join(os.tmpdir(), `browser-release-artifacts-${crypto.randomUUID()}`);
  const ids = Array.from({ length: 51 }, (_, index) => `case-${index}`); const identity = { repoRoot: root, projectRoot: root, testRoot: root, sourceTree: 'a'.repeat(40), headOid: 'b'.repeat(40), cli: path.join(root, 'cli.js'), config: path.join(root, 'config.js'), cliHash: 'c', configHash: 'd', packageJsonHash: 'e', playwrightVersion: '1', node: process.execPath, nodeVersion: process.version }; fs.writeFileSync(identity.cli, ''); let calls = 0;
  const execute = async (_command, args, options) => { calls += 1; fs.writeFileSync(options.outputFile, JSON.stringify(browserReport(root, ids))); return args.includes('--list') && calls === 2 ? { error: null, signal: 'SIGTERM', code: null } : { error: null, signal: null, code: 0 }; };
  try { const result = await runBrowserRelease({ artifactRoot, reservation: { processRegistries: [] }, inspectSource: () => ({ ...identity }), execute }); assert.equal(calls, 2); assert.deepEqual(result.unrun, ids.map((id) => `full:${id}`).sort()); }
  finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(artifactRoot, { recursive: true, force: true }); }
});
test('R11d operator source drift before bin two downgrades prior evidence and leaves only the remaining bin unrun', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-release-bin-drift-')); const artifactRoot = path.join(os.tmpdir(), `browser-release-artifacts-${crypto.randomUUID()}`);
  const ids = Array.from({ length: 51 }, (_, index) => `case-${index}`); const fullReport = browserReport(root, ids); const identity = { repoRoot: root, projectRoot: root, testRoot: root, sourceTree: 'a'.repeat(40), headOid: 'b'.repeat(40), cli: path.join(root, 'cli.js'), config: path.join(root, 'config.js'), cliHash: 'c', configHash: 'd', packageJsonHash: 'e', playwrightVersion: '1', node: process.execPath, nodeVersion: process.version }; fs.writeFileSync(identity.cli, ''); let inspections = 0; let calls = 0;
  const execute = async (_command, args, options) => {
    calls += 1; const specs = calls === 1 ? fullReport.suites[0].specs : fullReport.suites[0].specs.filter((spec) => args.some((arg) => arg.startsWith('^') && new RegExp(arg).test(path.join(root, spec.file)))); const selected = specs.map((spec) => spec.id);
    fs.writeFileSync(options.outputFile, JSON.stringify({ ...fullReport, suites: [{ ...fullReport.suites[0], specs }] }));
    if (!args.includes('--list')) { const context = JSON.parse(options.env.CTM_BROWSER_RELEASE_REPORTER_CONTEXT); fs.writeFileSync(context.outputFile, JSON.stringify({ schema: 1, identity: { runId: context.runId, binId: context.binId, sourceTree: context.sourceTree, inventoryDigest: context.inventoryDigest }, context: { testRoot: context.testRoot, outputFile: context.outputFile }, root, beginSeen: true, endSeen: true, exitSeen: true, fullResultStatus: 'passed', expectedCaseIds: selected.map((id) => `full:${id}`), attempts: selected.map((id) => ({ id: `full:${id}`, status: 'passed', retry: 0 })), globalErrors: [], evidenceErrors: [] })); }
    return { error: null, signal: null, code: 0 };
  };
  try { const result = await runBrowserRelease({ artifactRoot, reservation: { processRegistries: [] }, inspectSource: () => (++inspections >= 6 ? { ...identity, sourceTree: 'f'.repeat(40) } : { ...identity }), execute }); assert.equal(calls, 3, 'second-bin rediscovery/execution never launches'); assert.equal(result.passed.length, 0); assert.equal(result.unverified.length, 50); assert.deepEqual(result.unrun, ['full:case-9']); assert.equal(result.ok, false); }
  finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(artifactRoot, { recursive: true, force: true }); }
});
test('R11d operator parent SIGTERM during rediscovery prevents execution and marks all bins unrun', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-release-parent-signal-')); const artifactRoot = path.join(os.tmpdir(), `browser-release-artifacts-${crypto.randomUUID()}`); const ids = Array.from({ length: 51 }, (_, index) => `case-${index}`);
  const identity = { repoRoot: root, projectRoot: root, testRoot: root, sourceTree: 'a'.repeat(40), headOid: 'b'.repeat(40), cli: path.join(root, 'cli.js'), config: path.join(root, 'config.js'), cliHash: 'c', configHash: 'd', packageJsonHash: 'e', playwrightVersion: '1', node: process.execPath, nodeVersion: process.version }; fs.writeFileSync(identity.cli, ''); let calls = 0;
  const execute = async (_command, args, options) => { calls += 1; fs.writeFileSync(options.outputFile, JSON.stringify(browserReport(root, ids))); if (calls === 2) process.emit('SIGTERM'); return { error: null, signal: null, code: 0 }; };
  try { const result = await runBrowserRelease({ artifactRoot, reservation: { processRegistries: [] }, inspectSource: () => ({ ...identity }), execute }); assert.equal(calls, 2); assert.equal(result.passed.length, 0); assert.deepEqual(result.unrun, ids.map((id) => `full:${id}`).sort()); }
  finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(artifactRoot, { recursive: true, force: true }); }
});
test('R11d operator refuses an in-repository default TMPDIR before allocating artifacts or launching discovery', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-release-tmpdir-')); const previous = process.env.TMPDIR; let calls = 0;
  const canonicalRoot = fs.realpathSync(root); const identity = { repoRoot: canonicalRoot, projectRoot: canonicalRoot, testRoot: canonicalRoot, sourceTree: 'a'.repeat(40), headOid: 'b'.repeat(40), cli: path.join(root, 'cli.js'), config: path.join(root, 'config.js'), cliHash: 'c', configHash: 'd', packageJsonHash: 'e', playwrightVersion: '1', node: process.execPath, nodeVersion: process.version }; fs.writeFileSync(identity.cli, '');
  try { process.env.TMPDIR = root; await assert.rejects(runBrowserRelease({ reservation: { processRegistries: [] }, inspectSource: () => ({ ...identity }), execute: async () => { calls += 1; return { code: 0, error: null, signal: null }; } }), /outside/); assert.equal(calls, 0); assert.deepEqual(fs.readdirSync(root).sort(), ['cli.js']); }
  finally { if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous; fs.rmSync(root, { recursive: true, force: true }); }
});
test('R11d operator initial discovery descriptor-close failure stops before bins and leaves inventory unrun', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-release-close-')); const artifactRoot = path.join(os.tmpdir(), `browser-release-artifacts-${crypto.randomUUID()}`); let calls = 0; let closes = 0;
  const identity = { repoRoot: fs.realpathSync(root), projectRoot: fs.realpathSync(root), testRoot: fs.realpathSync(root), sourceTree: 'a'.repeat(40), headOid: 'b'.repeat(40), cli: path.join(root, 'cli.js'), config: path.join(root, 'config.js'), cliHash: 'c', configHash: 'd', packageJsonHash: 'e', playwrightVersion: '1', node: process.execPath, nodeVersion: process.version }; fs.writeFileSync(identity.cli, '');
  const execute = async (_command, _args, options) => { calls += 1; fs.writeFileSync(options.outputFile, JSON.stringify(browserReport(identity.testRoot, ['id-a']))); return { code: 0, error: null, signal: null }; };
  const closeSync = (fd) => { closes += 1; fs.closeSync(fd); if (closes === 1) throw new Error('controlled close failure'); };
  try { const result = await runBrowserRelease({ artifactRoot, reservation: { processRegistries: [] }, inspectSource: () => ({ ...identity }), execute, closeSync }); assert.equal(calls, 1); assert.equal(closes, 2); assert.deepEqual(result.unrun, ['full:id-a']); assert.equal(result.passed.length, 0); }
  finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(artifactRoot, { recursive: true, force: true }); }
});
test('R11d operator rejects a canonical foreign render server root before allocating artifacts or executing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-release-foreign-server-root-'));
  const foreignServerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-release-foreign-server-'));
  const artifactRoot = path.join(os.tmpdir(), `browser-release-foreign-server-artifacts-${crypto.randomUUID()}`);
  const canonicalRoot = fs.realpathSync(root);
  const canonicalForeignServerRoot = fs.realpathSync(foreignServerRoot);
  const identity = { repoRoot: canonicalRoot, projectRoot: canonicalRoot, testRoot: canonicalRoot, sourceTree: 'a'.repeat(40), headOid: 'b'.repeat(40), cli: path.join(canonicalRoot, 'cli.js'), config: path.join(canonicalRoot, 'config.js'), cliHash: 'c', configHash: 'd', packageJsonHash: 'e', playwrightVersion: '1', node: process.execPath, nodeVersion: process.version };
  let executions = 0;
  fs.writeFileSync(identity.cli, '');
  try {
    await assert.rejects(
      runBrowserRelease({
        artifactRoot,
        reservation: { processRegistries: [] },
        env: { CTM_RENDER_SERVER_ROOT: canonicalForeignServerRoot },
        inspectSource: () => ({ ...identity }),
        execute: async () => { executions += 1; return { code: 0, error: null, signal: null }; },
      }),
      (error) => error?.message === 'browser release does not support an alternate CTM_RENDER_SERVER_ROOT',
    );
    assert.equal(executions, 0);
    assert.equal(fs.existsSync(artifactRoot), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(foreignServerRoot, { recursive: true, force: true });
    fs.rmSync(artifactRoot, { recursive: true, force: true });
  }
});
test('R11d operator replaces inherited render port and log paths with distinct owned stage bindings', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-release-owned-runtime-'));
  const foreignRuntimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-release-foreign-runtime-'));
  const artifactRoot = path.join(os.tmpdir(), `browser-release-owned-runtime-artifacts-${crypto.randomUUID()}`);
  const canonicalRoot = fs.realpathSync(root);
  const foreignPortFile = path.join(foreignRuntimeRoot, 'foreign.port');
  const foreignLogFile = path.join(foreignRuntimeRoot, 'foreign.log');
  const foreignPortSentinel = 'foreign-port-sentinel\n';
  const foreignLogSentinel = 'foreign-log-sentinel\n';
  fs.writeFileSync(foreignPortFile, foreignPortSentinel);
  fs.writeFileSync(foreignLogFile, foreignLogSentinel);
  const identity = { repoRoot: canonicalRoot, projectRoot: canonicalRoot, testRoot: canonicalRoot, sourceTree: 'a'.repeat(40), headOid: 'b'.repeat(40), cli: path.join(canonicalRoot, 'cli.js'), config: path.join(canonicalRoot, 'config.js'), cliHash: 'c', configHash: 'd', packageJsonHash: 'e', playwrightVersion: '1', node: process.execPath, nodeVersion: process.version };
  fs.writeFileSync(identity.cli, '');
  const calls = [];
  const execute = async (_command, args, options) => {
    calls.push({ args, options });
    fs.writeFileSync(options.outputFile, JSON.stringify(browserReport(canonicalRoot, ['id-a'])));
    if (!args.includes('--list')) {
      const reporter = new ReleaseCompletionReporter(JSON.parse(options.env.CTM_BROWSER_RELEASE_REPORTER_CONTEXT));
      const testCase = releaseReporterCase('id-a');
      beginReleaseReporter(reporter, canonicalRoot, testCase);
      reporter.onTestEnd(testCase, { status: 'passed', retry: 0 });
      assert.equal(reporter.onEnd({ status: 'passed' }), undefined);
      reporter.onExit();
    }
    return { code: 0, error: null, signal: null };
  };
  try {
    const result = await runBrowserRelease({
      artifactRoot,
      reservation: { processRegistries: [] },
      env: {
        CTM_RENDER_SERVER_ROOT: canonicalRoot,
        CTM_RENDER_PORT_FILE: foreignPortFile,
        CTM_RENDER_LOG_FILE: foreignLogFile,
      },
      inspectSource: () => ({ ...identity }),
      execute,
    });
    assert.equal(result.ok, true, JSON.stringify(result, null, 2));
    assert.deepEqual(result.passed, ['full:id-a']);
    assert.equal(result.failed.length + result.unverified.length + result.unrun.length, 0);
    assert.equal(calls.length, 3);
    assert.equal(result.manifest.stages.length, 3);
    const bindings = result.manifest.stages.map((stage, index) => {
      const runtime = stage.runtimeBindings;
      const childEnv = calls[index].options.env;
      assert.equal(calls[index].options.cwd, canonicalRoot);
      assert.equal(runtime.CTM_RENDER_SERVER_ROOT, canonicalRoot);
      assert.equal(childEnv.CTM_RENDER_SERVER_ROOT, runtime.CTM_RENDER_SERVER_ROOT);
      assert.equal(childEnv.CTM_RENDER_PORT_FILE, runtime.CTM_RENDER_PORT_FILE);
      assert.equal(childEnv.CTM_RENDER_LOG_FILE, runtime.CTM_RENDER_LOG_FILE);
      assert.equal(path.dirname(runtime.CTM_RENDER_PORT_FILE), artifactRoot);
      assert.equal(path.dirname(runtime.CTM_RENDER_LOG_FILE), artifactRoot);
      return runtime;
    });
    assert.equal(new Set(bindings.map((runtime) => runtime.CTM_RENDER_PORT_FILE)).size, 3);
    assert.equal(new Set(bindings.map((runtime) => runtime.CTM_RENDER_LOG_FILE)).size, 3);
    assert.equal(bindings.some((runtime) => runtime.CTM_RENDER_PORT_FILE === foreignPortFile || runtime.CTM_RENDER_LOG_FILE === foreignLogFile), false);
    assert.equal(fs.readFileSync(foreignPortFile, 'utf8'), foreignPortSentinel);
    assert.equal(fs.readFileSync(foreignLogFile, 'utf8'), foreignLogSentinel);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(foreignRuntimeRoot, { recursive: true, force: true });
    fs.rmSync(artifactRoot, { recursive: true, force: true });
  }
});
test('20 files, 3 fail attempt 1 -> every first attempt finishes before any attempt 2 starts, and attempt 2s never overlap', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-tail-'));
  try {
    const files = [];
    for (let i = 0; i < 20; i += 1) {
      const failOnce = i < 3;
      files.push({
        file: writeFixture(root, `f${String(i).padStart(2, '0')}.test.js`, `
          const test = require('node:test');
          const fs = require('node:fs');
          test('t', () => {
            const marker = ${JSON.stringify(path.join(root, `marker-${i}`))};
            if (${failOnce} && !fs.existsSync(marker)) { fs.writeFileSync(marker, '1'); throw new Error('first attempt fails'); }
          });
        `),
        resources: ['pure'],
        attempts: 2,
      });
    }
    const result = await tailRerunSuite(root, files);
    assert.equal(result.tests.length, 20);
    const flaky = result.tests.filter((row) => row.verdict === 'FLAKY');
    assert.equal(flaky.length, 3, JSON.stringify(result.tests.map((row) => [row.file, row.verdict])));
    const firstEnds = result.tests.map((row) => Date.parse(row.attempts[0].finishedAt));
    const seconds = flaky.map((row) => row.attempts[1]).map((a) => [Date.parse(a.startedAt), Date.parse(a.finishedAt)]).sort((x, y) => x[0] - y[0]);
    assert.equal(seconds.length, 3);
    assert.ok(Math.max(...firstEnds) <= seconds[0][0], 'no attempt 2 starts before the last first attempt finishes');
    for (let i = 1; i < seconds.length; i += 1) {
      assert.ok(seconds[i - 1][1] <= seconds[i][0], 'attempt-2 intervals do not overlap');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('A file that fails only while a concurrent sibling runs is FLAKY, not FAIL', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-tail-sibling-'));
  try {
    const marker = path.join(root, 'sibling-running');
    const failed = path.join(root, 'victim-failed');
    // The sibling holds `marker` until the victim has recorded its failure, so the
    // victim's first attempt deterministically overlaps it.
    const sibling = writeFixture(root, 'a-sibling.test.js', `
      const test = require('node:test');
      const fs = require('node:fs');
      const { waitFor } = require(${JSON.stringify(path.resolve(__dirname, '..', 'tools', 'wait-for'))});
      test('holds the marker', async () => {
        fs.writeFileSync(${JSON.stringify(marker)}, '1');
        try { await waitFor(() => fs.existsSync(${JSON.stringify(failed)}), { timeoutMs: 8000 }); }
        finally { fs.rmSync(${JSON.stringify(marker)}, { force: true }); }
      });
    `);
    const victim = writeFixture(root, 'b-victim.test.js', `
      const test = require('node:test');
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const { waitFor } = require(${JSON.stringify(path.resolve(__dirname, '..', 'tools', 'wait-for'))});
      test('fails only beside the sibling', async () => {
        if (!fs.existsSync(${JSON.stringify(failed)})) {
          await waitFor(() => fs.existsSync(${JSON.stringify(marker)}), { timeoutMs: 8000 });
          fs.writeFileSync(${JSON.stringify(failed)}, '1');
          assert.fail('sibling is running');
        }
        assert.equal(fs.existsSync(${JSON.stringify(marker)}), false, 'sibling must be gone');
      });
    `);
    const result = await tailRerunSuite(root, [
      { file: sibling, resources: ['pure'], attempts: 2 },
      { file: victim, resources: ['pure'], attempts: 2 },
    ]);
    const victimRow = result.tests.find((row) => row.file.endsWith('b-victim.test.js'));
    const siblingRow = result.tests.find((row) => row.file.endsWith('a-sibling.test.js'));
    assert.equal(victimRow.verdict, 'FLAKY', JSON.stringify(victimRow.attempts.map((a) => [a.verdict, a.cause])));
    assert.equal(siblingRow.verdict, 'PASS');
    assert.ok(Date.parse(siblingRow.attempts[0].finishedAt) <= Date.parse(victimRow.attempts[1].startedAt));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('Release mode makes one attempt', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-tail-release-'));
  try {
    const marker = path.join(root, 'marker');
    const file = writeFixture(root, 'once.test.js', `
      const test = require('node:test');
      const fs = require('node:fs');
      test('fails first', () => {
        if (!fs.existsSync(${JSON.stringify(marker)})) { fs.writeFileSync(${JSON.stringify(marker)}, '1'); throw new Error('boom'); }
      });
    `);
    const result = await tailRerunSuite(root, [{ file, resources: ['pure'], attempts: 3 }], { mode: 'release' });
    assert.equal(result.tests[0].attempts.length, 1);
    assert.equal(result.tests[0].verdict, 'FAIL');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('onSpawn receives the live child; a throwing onSpawn is reported without affecting the child', async () => {
  const seen = [];
  const ok = await spawnDetachedWithSignalForwarding(process.execPath, ['-e', 'process.exit(0)'], {
    stdio: 'ignore', signals: [], onSpawn: (child) => seen.push(child.pid),
  });
  assert.equal(seen.length, 1);
  assert.equal(typeof seen[0], 'number');
  assert.equal(ok.code, 0);
  assert.equal('onSpawnError' in ok, false);
  const thrown = await spawnDetachedWithSignalForwarding(process.execPath, ['-e', 'process.exit(7)'], {
    stdio: 'ignore', signals: [], onSpawn: () => { throw new Error('sampler boom'); },
  });
  assert.equal(thrown.code, 7);
  assert.equal(thrown.error, null);
  assert.equal(thrown.onSpawnError, 'sampler boom');
});
test('startup ownership (native): a real SIGTERM inside each startup callout is retained and mapped to 128+SIGTERM', { timeout: 300_000 }, async () => {
  const failures = [];
  for (const stage of NATIVE_STARTUP_STAGES) {
    try { await runNativeStartupCase(stage); }
    catch (error) { failures.push(error.message); }
  }
  assert.deepEqual(failures, [], 'every startup window (spawn call, registry mark, first birth lookup) must retain the native cancellation and drain with the mapped exit code');
});
// Section A: the control carrier's marker write is EXACTLY the caller's own bytes.
// The default is the 'go' every existing carrier call site already wrote; an owner
// whose fixtures originally published '1'/'GO' passes those original bytes. The
// duplicate latch behaviour is unchanged: a repeat writes the same bytes again and
// re-delivers nothing. No child, timer or shared state: real files under os.tmpdir().
test('L2 control carrier: the marker write keeps the caller\'s exact bytes and the existing duplicate latch', async (t) => {
  const world = fs.mkdtempSync(path.join(os.tmpdir(), 'l2-control-marker-'));
  t.after(() => fs.rmSync(world, { recursive: true, force: true }));
  const controls = createNativeControlSession();
  const defaultFile = path.join(world, 'GO_DEFAULT');
  const oneFile = path.join(world, 'GO_ONE');
  const upperFile = path.join(world, 'GO_UPPER');
  assert.equal(controls.signal(defaultFile), true, 'the first publication of a file really latches it');
  assert.equal(fs.readFileSync(defaultFile, 'utf8'), 'go', 'the default marker bytes are unchanged');
  assert.equal(controls.signal(oneFile, '1'), true);
  assert.equal(fs.readFileSync(oneFile, 'utf8'), '1', 'an explicit marker is written verbatim, never coerced');
  assert.equal(controls.signal(upperFile, 'GO'), true);
  assert.equal(fs.readFileSync(upperFile, 'utf8'), 'GO', 'the original upper-case bytes survive unchanged');
  // Duplicate publication: the same bytes are written again, but nothing is re-latched
  // and no release frame is re-delivered (there is no attached peer at all here).
  assert.equal(controls.signal(upperFile, 'GO'), false, 'a duplicate publication never re-latches');
  assert.equal(fs.readFileSync(upperFile, 'utf8'), 'GO', 'and it re-writes the same marker bytes');
  assert.deepEqual([...controls.latchedFiles()].sort(), [defaultFile, oneFile, upperFile].sort());
  assert.equal(controls.facts.markerWrites.length, 4, 'exactly one recorded write per signal() call');
  assert.equal(controls.facts.deliveries.length, 0, 'no peer was attached, so no release frame exists');
});
