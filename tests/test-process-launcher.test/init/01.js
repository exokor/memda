'use strict';
const S = require('../state');
const pfakeTimers = require('../parts/01-fake-timers');
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');






{ const __split_t = require('node:events'); S.EventEmitter = __split_t.EventEmitter; S.getEventListeners = __split_t.getEventListeners; }

{ const __split_t = require('../../../tools/test-process-launcher'); S.AttemptOutputSpool = __split_t.AttemptOutputSpool; S.orderFilesLongestFirst = __split_t.orderFilesLongestFirst; S.medianOf = __split_t.medianOf; S.retainCleanOutput = __split_t.retainCleanOutput; S.parseTapRecords = __split_t.parseTapRecords; S.classifyHarnessAttribution = __split_t.classifyHarnessAttribution; S.classifyAttempt = __split_t.classifyAttempt; S.TestProcessLauncher = __split_t.TestProcessLauncher; S.spawnDetachedWithSignalForwarding = __split_t.spawnDetachedWithSignalForwarding; S.ChildProcessRegistry = __split_t.ChildProcessRegistry; }
{ const __split_t = require('../../../tools/test-process-supervision'); S.prepareChildSupervision = __split_t.prepareChildSupervision; }



// The Memda project directory as THIS tree spells it (packages/agent/ here, renamed in the OSS export): fixture repo maps use it, never a literal.
S.MEMDA_PROJECT_DIR = require('../../../tools/lib-repo-layout').projectDirs(path.resolve(S.__dirname, '..'))['memda'];
{ const __split_t = require('../../helpers/launcher-rig-io'); S.r1Flush = __split_t.r1Flush; S.modelledReadStream = __split_t.modelledReadStream; }
{ const __split_t = require('../../helpers/gate-evidence'); S.gateEvidenceFixture = __split_t.gateEvidenceFixture; S.gateEvidenceFile = __split_t.gateEvidenceFile; S.gateEvidenceReceipt = __split_t.gateEvidenceReceipt; S.expectGateEvidenceError = __split_t.expectGateEvidenceError; S.gateCachedRow = __split_t.gateCachedRow; S.writeGateCachedReceipt = __split_t.writeGateCachedReceipt; }

S.quarantineLib = require('../../../tools/quarantine-lib');
{ const __split_t = require('../../../tools/test-runner-adapter'); S.shadowCompareAttemptVerdict = __split_t.shadowCompareAttemptVerdict; }
{ const __split_t = require('../../../tools/test-gate-progress'); S.parseArgs = __split_t.parseArgs; S.observeGroup = __split_t.observeGroup; S.watchStopFile = __split_t.watchStopFile; }
{ const __split_t = require('../../../tools/test-resource-scheduler'); S.TestResourceScheduler = __split_t.TestResourceScheduler; }
{ const __split_t = require('../../../tools/test-result-schema'); S.createTestResult = __split_t.createTestResult; S.writeTestResultAtomic = __split_t.writeTestResultAtomic; }

test('parent-link retirement removes only an exact closed child delegate', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-retire-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const parent = new S.ChildProcessRegistry({ registryPath: path.join(dir, 'parent.json') });
  const child = new S.ChildProcessRegistry({ registryPath: path.join(dir, 'child.json'), parentRegistries: [parent.ownershipDescriptor()] });
  const link = path.join(`${parent.ownershipDescriptor().path}.delegates`, `${child.generation}.json`);
  assert.equal(fs.existsSync(link), true);
  assert.equal(child.retireParentLinks(), true);
  assert.equal(fs.existsSync(link), false);
});

test('parent-link retirement retains unknown child ownership and never removes altered delegates', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-retain-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const parent = new S.ChildProcessRegistry({ registryPath: path.join(dir, 'parent.json') });
  const child = new S.ChildProcessRegistry({ registryPath: path.join(dir, 'child.json'), parentRegistries: [parent.ownershipDescriptor()] });
  const link = path.join(`${parent.ownershipDescriptor().path}.delegates`, `${child.generation}.json`);
  child.register({ id: 'unknown' }); child.recordUnproven('unknown');
  assert.equal(child.retireParentLinks(), false);
  assert.equal(fs.existsSync(link), true);
  fs.unlinkSync(link); fs.symlinkSync(child.registryPath, link);
  assert.equal(child.retireParentLinks(), false);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
});

test('parent-link retirement refuses a symlinked parent delegate directory', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-parent-link-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const parent = new S.ChildProcessRegistry({ registryPath: path.join(dir, 'parent.json') });
  const child = new S.ChildProcessRegistry({ registryPath: path.join(dir, 'child.json'), parentRegistries: [parent.ownershipDescriptor()] });
  const delegates = `${parent.ownershipDescriptor().path}.delegates`;
  const replacement = path.join(dir, 'replacement'); fs.mkdirSync(replacement);
  fs.rmSync(delegates, { recursive: true, force: true }); fs.symlinkSync(replacement, delegates);
  assert.equal(child.retireParentLinks(), false);
});

test('supervised detached helper escalates only its born child and settles unproven without leaking listeners', async () => {
  const child = new S.EventEmitter(); child.pid = 4444;
  const timers = pfakeTimers.fakeTimers(); const signals = []; const registry = { register() {}, markSpawned() {}, recordUnproven() { signals.push('unproven'); }, finish() { signals.push('finish'); } };
  const before = S.getEventListeners(process, 'SIGTERM').length;
  const pending = S.spawnDetachedWithSignalForwarding('fake', [], { spawnImpl: () => child, registry, registryEntry: { id: 'owned' }, timeoutMs: 10, cancelGraceMs: 2, closeGraceMs: 3, timers,
    startOf: pid => pid === 4444 ? 'birth-a' : null, killProbe: () => { const error = new Error('gone'); error.code = 'ESRCH'; throw error; }, killTree: (_child, signal) => { signals.push(signal); return true; } });
  timers.run(10); timers.run(2); timers.run(3);
  const result = await pending;
  assert.equal(result.lifecycle, 'unproven'); assert.equal(result.timedOut, true); assert.equal(result.terminationReason, 'deadline');
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL', 'unproven']);
  assert.equal(timers.active().length, 0); assert.equal(S.getEventListeners(process, 'SIGTERM').length, before);
  child.emit('close', 0, null);
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL', 'unproven', 'finish'], 'late close reconciles registry without changing result');
});

test('supervised detached helper refuses invalid timer durations before spawning', async () => {
  for (const timeoutMs of [-1, 1.5, 0x80000000]) {
    let spawned = false;
    assert.throws(() => S.spawnDetachedWithSignalForwarding('fake', [], { timeoutMs, spawnImpl: () => { spawned = true; } }), /timeoutMs/);
    assert.equal(spawned, false);
  }
});

test('supervised helper clears timers when injected TERM closes synchronously', async () => {
  const child = new S.EventEmitter(); child.pid = 4999; const timers = pfakeTimers.fakeTimers();
  const pending = S.spawnDetachedWithSignalForwarding('fake', [], { spawnImpl: () => child, timeoutMs: 1, timers,
    startOf: () => 'birth', killProbe: () => { const error = new Error('gone'); error.code = 'ESRCH'; throw error; }, killTree: () => { child.emit('close', 0, null); return true; } });
  timers.run(1);
  const result = await pending;
  assert.equal(result.timedOut, true); assert.equal(result.lifecycle, 'closed'); assert.equal(timers.active().length, 0);
});

test('supervised detached helper leaves a no-budget child timer-free and forwards SIGINT before escalation', async () => {
  const child = new S.EventEmitter(); child.pid = 4555;
  const timers = pfakeTimers.fakeTimers(); const signals = [];
  const pending = S.spawnDetachedWithSignalForwarding('fake', [], { spawnImpl: () => child, timers, startOf: () => 'birth', killProbe: () => { const error = new Error('gone'); error.code = 'ESRCH'; throw error; }, killTree: (_child, signal) => { signals.push(signal); return true; } });
  assert.equal(timers.active().length, 0, 'timeoutMs=0 adds no deadline');
  process.emit('SIGINT');
  assert.deepEqual(signals, ['SIGINT']);
  timers.run(2000); timers.run(5000);
  const result = await pending;
  assert.equal(result.lifecycle, 'unproven');
  assert.deepEqual(signals, ['SIGINT', 'SIGKILL']);
});

test('supervised helper keeps a live descendant group eligible after leader exit and refuses a reused leader identity', async () => {
  const timers = pfakeTimers.fakeTimers(); const child = new S.EventEmitter(); child.pid = 4777;
  const signals = [];
  const pending = S.spawnDetachedWithSignalForwarding('fake', [], { spawnImpl: () => child, timeoutMs: 1, cancelGraceMs: 2, closeGraceMs: 3, timers,
    startOf: () => 'born', killProbe: () => { const error = new Error('gone'); error.code = 'ESRCH'; throw error; }, killTree: (_child, signal) => { signals.push(signal); return true; } });
  child.emit('exit', 0, null); timers.run(1); timers.run(2); timers.run(3);
  await pending;
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'], 'an exited, unreused leader still permits its recorded process-group cancellation');

  const reused = new S.EventEmitter(); reused.pid = process.pid;
  const reusedTimers = pfakeTimers.fakeTimers(); const reusedSignals = [];
  const reusedPending = S.spawnDetachedWithSignalForwarding('fake', [], { spawnImpl: () => reused, timeoutMs: 1, cancelGraceMs: 2, closeGraceMs: 3, timers: reusedTimers,
    startOf: () => 'same-birth', killProbe: () => true, killTree: (_child, signal) => { reusedSignals.push(signal); return true; } });
  reused.emit('exit', 0, null); reusedTimers.run(1); reusedTimers.run(2); reusedTimers.run(3);
  await reusedPending;
  assert.deepEqual(reusedSignals, [], 'a live PID after the recorded leader exit is a reused stranger');
});

test('supervised helper treats an initial birth probe failure as unknown without leaking its child', async () => {
  const child = new S.EventEmitter(); child.pid = 4888; const timers = pfakeTimers.fakeTimers();
  const pending = S.spawnDetachedWithSignalForwarding('fake', [], { spawnImpl: () => child, timeoutMs: 1, cancelGraceMs: 2, closeGraceMs: 3, timers,
    startOf: () => { throw new Error('probe unavailable'); }, killProbe: () => assert.fail('unknown identity must not be signalled'), killTree: () => assert.fail('unknown identity must not be signalled') });
  timers.run(1); timers.run(2); timers.run(3);
  const result = await pending;
  assert.equal(result.lifecycle, 'unproven');
});

test('progress observer rejects duplicate and traversal arguments and has mock-clock cadence', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-args-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(S.parseArgs(['--group', 'G2', '--gate-tmp', dir, '--group', 'other', '--phase', 'x']), null);
  assert.equal(S.parseArgs(['--group', '../G2', '--gate-tmp', dir, '--phase', 'x']), null);
  let now = 0; const seen = []; t.mock.timers.enable({ apis: ['setInterval'] }); const observer = S.observeGroup({ group: 'G2', gateTmp: dir, phases: [{ name: 'quiet', logFile: path.join(dir, 'quiet.log'), rcFile: path.join(dir, 'quiet.rc') }], out: { write: line => seen.push(line) }, now: () => now, intervalMs: 10 });
  observer.sample(); now = 10_000; t.mock.timers.tick(10); assert.equal(seen.length, 2); observer.stop(); t.mock.timers.tick(10); assert.equal(seen.length, 2); observer.stop();
  assert.match(seen[0], /elapsed=0s bytes=UNKNOWN/); assert.match(seen[1], /elapsed=10s bytes=UNKNOWN/);
});

test('progress stop channel polls after a watcher silently loses the publication event', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-lost-event-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stopFile = path.join(dir, 'G2.progress.stop');
  const watcher = new S.EventEmitter();
  let closed = 0, stopped = 0;
  watcher.close = () => { closed += 1; };
  const fsImpl = Object.create(fs);
  fsImpl.watch = () => watcher;
  t.mock.timers.enable({ apis: ['setInterval'] });
  const channel = S.watchStopFile({ stopFile, fsImpl, intervalMs: 10, onStop() { stopped += 1; } });
  fs.writeFileSync(stopFile, 'stop\n');
  t.mock.timers.tick(10);
  assert.equal(stopped, 1);
  assert.equal(closed, 1);
  channel.stop();
  t.mock.timers.tick(10);
  assert.equal(stopped, 1);
});

test('file qualification requires explicit cleanup proof and stops diagnostic bodies (controlled attempt receipts)', async () => {
  const trapping = {};
  Object.defineProperty(trapping, 'ok', { get() { throw new Error('unreadable proof'); } });
  for (const mode of ['development', 'release']) {
    for (const cleanup of [undefined, {}, false, trapping,
      { ...pfakeTimers.controlledCleanupProof(), ok: false }, { ...pfakeTimers.controlledCleanupProof(), terminal: false },
      { ...pfakeTimers.controlledCleanupProof(), fixture: { ok: false } }, { ...pfakeTimers.controlledCleanupProof(), lease: {} }]) {
      for (const changedTest of [false, true]) {
        const records = [];
        let executions = 0;
        const launcher = new S.TestProcessLauncher({ scheduler: pfakeTimers.makeStubScheduler(), resultCache: { lookup: () => null, record: (...args) => records.push(args) } });
        launcher._runAttempt = async () => ({ attempt: ++executions, verdict: 'PASS', cause: null, cleanup,
          records: [{ name: 'native pass', ok: true }], failed: [], quarantined: [], skips: [], exitCode: 0 });
        const row = await launcher._runFile({ mode, rootDir: '/controlled', fileSpec: { file: 'tests/a.test.js', attempts: 3, changedTest, cache: { eligible: true, digest: 'a'.repeat(64) } }, fileTimeoutMs: 60000 });
        assert.equal(row.verdict, 'INCONCLUSIVE', `${mode}/${changedTest}: native PASS requires cleanup proof`);
        assert.equal(row.exitCode, 3);
        assert.equal(executions, 1, 'unverified cleanup stops changed repeats and retries');
        assert.equal(row.attempts[0].verdict, 'PASS', 'native fact remains PASS');
        assert.equal(row.attempts[0].exitCode, 0);
        assert.equal(row.qualification.ok, false);
        assert.match(row.reasons.join(' '), /cleanup.*unverified/i);
        assert.deepEqual(records, [], 'unverified execution cannot poison the cache');
      }
    }
  }
});

test('unverified failure, quarantine, skip and starvation retain facts without rerun/cache credit (controlled receipts)', async () => {
  for (const native of ['FAIL', 'QUARANTINED', 'SKIPPED']) {
    for (const starved of [false, true]) {
      let executions = 0;
      const records = [];
      const launcher = new S.TestProcessLauncher({ scheduler: pfakeTimers.makeStubScheduler(), resultCache: { lookup: () => null, record: (...args) => records.push(args) } });
      launcher._waitForStarvedRerun = async () => assert.fail('cleanup uncertainty must not enter starvation wait');
      launcher._runAttempt = async () => ({ attempt: ++executions, verdict: native, cause: starved ? 'starved' : (native === 'FAIL' ? 'assertion' : null), starved,
        cleanup: { ...pfakeTimers.controlledCleanupProof(), fixture: { ok: false } }, records: [{ name: 'observed', ok: native !== 'FAIL' }],
        failed: native === 'FAIL' ? [{ test: 'observed' }] : [], quarantined: native === 'QUARANTINED' ? [{ test: 'observed' }] : [], skips: native === 'SKIPPED' ? [{ id: 'observed' }] : [], exitCode: native === 'FAIL' ? 1 : 0 });
      const row = await launcher._runFile({ mode: 'development', rootDir: '/controlled', fileSpec: { file: 'tests/a.test.js', attempts: 3, cache: { eligible: true, digest: 'b'.repeat(64) } }, fileTimeoutMs: 60000 });
      assert.equal(row.verdict, native === 'FAIL' ? 'FAIL' : 'INCONCLUSIVE');
      assert.equal(executions, 1);
      assert.equal(row.attempts[0].verdict, native);
      assert.equal(row.qualification.ok, false);
      assert.deepEqual(records, []);
    }
  }
});

test('shared unverified bundle proof prevents salvage and keeps observed failures and unfinished membership (controlled receipts)', async () => {
  for (const valid of [true, false]) {
    const launcher = new S.TestProcessLauncher({ scheduler: pfakeTimers.makeStubScheduler() });
    let executions = 0;
    launcher._waitForStarvedRerun = async () => assert.fail('unverified bundle must not wait for rerun');
    launcher._runAttempt = async () => {
      assert.equal(++executions, 1, 'no singleton requeue or retry after unverified bundle cleanup');
      return { attempt: 1, verdict: null, bundlePlanValid: valid, bundleMembers: [
        { name: 'tests/a.test.js', ok: true, blockText: 'native pass block', failed: [] },
        { name: 'tests/b.test.js', ok: false, blockText: 'native failure block', failed: [{ test: 'native assertion' }] },
      ], cleanup: undefined, starved: true, records: [], skips: [], failed: [], quarantined: [], exitCode: 1 };
    };
    const rows = await launcher._runBundleFile({ rootDir: '/controlled', mode: 'development', fileTimeoutMs: 60000, bundleSpec: { id: 'controlled', files: ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js'] } });
    assert.deepEqual(rows.map(row => row.verdict), ['INCONCLUSIVE', 'FAIL', 'INCONCLUSIVE']);
    assert.equal(executions, 1);
    assert.equal(rows[0].attempts[0].stdout, 'native pass block');
    assert.equal(rows[1].attempts[0].stdout, 'native failure block');
    assert.deepEqual(rows[1].attempts[0].failed, [{ file: undefined, test: 'native assertion' }]);
    for (const row of rows) {
      assert.equal(row.qualification.ok, false);
      assert.deepEqual(row.qualification.unfinishedMembers, ['tests/c.test.js']);
      assert.equal(row.attempts.length, 1);
    }
  }
  const launcher = new S.TestProcessLauncher({ scheduler: pfakeTimers.makeStubScheduler() });
  let executions = 0;
  launcher._runAttempt = async () => {
    executions += 1;
    if (executions === 1) return { attempt: 1, verdict: null, bundlePlanValid: true,
      bundleMembers: [{ name: 'tests/failing.test.js', ok: false, blockText: 'native failing member', failed: [{ test: 'original bundle failure' }] }],
      cleanup: pfakeTimers.controlledCleanupProof(), records: [], skips: [], failed: [], quarantined: [], exitCode: 1 };
    assert.equal(executions, 2);
    return { attempt: 2, verdict: 'PASS', cause: null, cleanup: undefined, records: [{ name: 'passing retry', ok: true }], skips: [], failed: [], quarantined: [], exitCode: 0 };
  };
  const [retryRow] = await launcher._runBundleFile({ rootDir: '/controlled', mode: 'development', fileTimeoutMs: 60000, bundleSpec: { id: 'clean-first', files: ['tests/failing.test.js'] } });
  assert.equal(executions, 2);
  assert.equal(retryRow.verdict, 'FAIL', 'unverified passing singleton retry cannot forgive observed bundle failure');
  assert.deepEqual(retryRow.attempts.map(attempt => attempt.verdict), ['FAIL', 'PASS']);
  assert.deepEqual(retryRow.attempts[0].failed, [{ file: undefined, test: 'original bundle failure' }]);
  assert.equal(retryRow.qualification.ok, false);
});

test('a completed bundle member keeps member verdict authority when the parent output limit is reached', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-bundle-output-cap-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests', 'member.test.js'), "require('node:test')('completed member', () => {});\n");
  let spawns = 0;
  try {
 // beforeExit in a test body does not mean Node's parent reporter has flushed
 // the member rollup. Control the real stdout producer instead: pipe ordering
 // guarantees the completed TAP record reaches the spool before trailing noise,
 // even when both writes arrive in one chunk. Supervision and disk proof stay real.
    const producer = [
      "process.stdout.write('TAP version 13\\n# Subtest: tests/member.test.js\\n    # Subtest: completed member\\n    ok 1 - completed member\\n    1..1\\nok 1 - tests/member.test.js\\n', () => {",
      "  process.stdout.write('z'.repeat(4096));",
      "});",
    ].join('\n');
    const launcher = new S.TestProcessLauncher({ maxOutputBytes: 1024,
      spawnImpl(command, _args, options) {
        spawns += 1;
        return require('node:child_process').spawn(command, ['-e', producer], options);
      },
    });
    const [row] = await launcher._runBundleFile({
      project: 'ctm', rootDir: root, runRoot, outputRoot: runRoot, lane: 'unit', mode: 'development',
      baseEnv: process.env, fileTimeoutMs: 60000,
      bundleSpec: { id: 'output-cap', files: ['tests/member.test.js'] },
    }, { firstDone() {} }, () => {});
    assert.equal(spawns, 1, 'the completed member needs no second child');
    assert.equal(row.attempts.length, 1, 'a disk verified member is not sent through an unnecessary singleton retry');
    const attempt = row.attempts[0];
    assert.equal(row.verdict, 'PASS');
    assert.equal(attempt.bundleMemberOutputComplete, true);
    assert.equal(attempt.outputTruncated, false, 'a completed member must not inherit the parent output-limit flag');
    assert.equal(attempt.bundleOutputTruncated, true, 'the parent output-limit provenance remains visible');
    assert.equal(attempt.outputBytes > 1024, true);
    assert.equal(fs.statSync(attempt.outputPath).size, attempt.outputBytes);
    assert.equal(attempt.outputDigest.length, 64);
    assert.deepEqual(S.shadowCompareAttemptVerdict(attempt), { ok: true, explicit: 'PASS', legacy: 'PASS' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('disk authority abandons an overlong unterminated line with bounded stream consumption', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-bundle-long-line-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests', 'member.test.js'), "require('node:test')('member', () => {});\n");
  const streamProof = { reads: 0, destroyCalls: 0, finalized: 0 };
  const fsImpl = new Proxy(fs, {
    get(target, property) {
      if (property === 'createReadStream') return () => ({
        [Symbol.asyncIterator]() { return this; },
        async next() {
          streamProof.reads += 1;
          if (streamProof.reads > 20) return { done: true };
          return { done: false, value: Buffer.from('x'.repeat(16 * 1024)) };
        },
        destroy() { streamProof.destroyCalls += 1; },
        async return() { streamProof.finalized += 1; return { done: true }; },
      });
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  try {
    const launcher = new S.TestProcessLauncher({ fsImpl });
    const [row] = await launcher._runBundleFile({
      project: 'ctm', rootDir: root, runRoot, outputRoot: runRoot, lane: 'unit', mode: 'development',
      baseEnv: process.env, fileTimeoutMs: 60000,
      bundleSpec: { id: 'long-line', files: ['tests/member.test.js'] },
    }, { firstDone() {} }, () => {});
    assert.ok(row.verdict !== 'PASS');
    assert.equal(row.attempts.some((attempt) => attempt.bundleMemberOutputComplete === true), false);
    assert.equal(streamProof.reads, 5, 'five 16 KiB chunks cross the 64 KiB carry limit');
    assert.equal(streamProof.destroyCalls, 1);
    assert.equal(streamProof.finalized, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an output-limited member with no completed TAP record cannot pass', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-bundle-incomplete-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests', 'member.test.js'), [
    "const test = require('node:test');",
    "test('unfinished member', async () => { process.stdout.write('z'.repeat(4096)); await new Promise(() => {}); });",
    '',
  ].join('\n'));
  try {
    const launcher = new S.TestProcessLauncher({ maxOutputBytes: 1024 });
    const [row] = await launcher._runBundleFile({
      project: 'ctm', rootDir: root, runRoot, outputRoot: runRoot, lane: 'unit', mode: 'development',
      baseEnv: process.env, fileTimeoutMs: 60000,
      bundleSpec: { id: 'incomplete-output-cap', files: ['tests/member.test.js'] },
    }, { firstDone() {} }, () => {});
    assert.equal(row.verdict, 'INCONCLUSIVE');
    assert.equal(row.attempts.length, 1);
    assert.ok(row.attempts.every((attempt) => attempt.verdict !== 'PASS'));
    assert.equal(row.attempts.some((attempt) => attempt.bundleMemberOutputComplete === true), false);
    assert.equal(row.attempts[0].outputTruncated, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an unverified retry keeps the earlier native failure and release policy violations remain failures (controlled receipts)', async () => {
  let executions = 0;
  const recorded = [];
  const launcher = new S.TestProcessLauncher({ scheduler: pfakeTimers.makeStubScheduler(), resultCache: { lookup: () => null, record: (...args) => recorded.push(args) } });
  launcher._runAttempt = async () => ({ attempt: ++executions, verdict: executions === 1 ? 'FAIL' : 'PASS', cause: executions === 1 ? 'assertion' : null,
    cleanup: executions === 1 ? pfakeTimers.controlledCleanupProof() : undefined,
    records: [{ name: 'original native failure', ok: executions !== 1 }], failed: executions === 1 ? [{ test: 'original native failure' }] : [],
    quarantined: [], skips: [], exitCode: executions === 1 ? 1 : 0 });
  const row = await launcher._runFile({ mode: 'development', rootDir: '/controlled', fileSpec: { file: 'tests/a.test.js', attempts: 3, cache: { eligible: true, digest: 'c'.repeat(64) } }, fileTimeoutMs: 60000 });
  assert.equal(executions, 2);
  assert.equal(row.verdict, 'FAIL');
  assert.equal(row.exitCode, 1);
  assert.deepEqual(row.attempts.map(attempt => attempt.verdict), ['FAIL', 'PASS']);
  assert.deepEqual(row.attempts[0].failed, [{ test: 'original native failure' }]);
  assert.deepEqual(recorded, []);
  for (const native of ['QUARANTINED', 'SKIPPED']) {
    launcher._runAttempt = async () => ({ attempt: 1, verdict: native, cause: null, cleanup: undefined, failed: [], records: [],
      quarantined: native === 'QUARANTINED' ? [{ test: 'known quarantine' }] : [], skips: native === 'SKIPPED' ? [{ id: 'unexpected skip' }] : [], exitCode: 0 });
    const policy = await launcher._runFile({ mode: 'release', rootDir: '/controlled', fileSpec: { file: 'tests/a.test.js', attempts: 3 }, fileTimeoutMs: 60000 });
    assert.equal(policy.verdict, 'FAIL');
    assert.equal(policy.qualification.ok, false);
  }
});

S.completeSingle = pfakeTimers.completionTap();
for (const [name, output] of [
  ['no plan or footer', 'TAP version 13\nok 1 - observed\n'],
  ['plan without footer', 'TAP version 13\nok 1 - observed\n1..1\n'],
  ['missing duration', S.completeSingle.replace('# duration_ms 1.0\n', '')],
  ['missing suites', S.completeSingle.replace('# suites 0\n', '')],
  ['duplicate plan', S.completeSingle.replace('1..1\n', '1..1\n1..1\n')],
  ['mismatched plan', S.completeSingle.replace('1..1\n', '1..2\n')],
  ['duplicate root ID', pfakeTimers.completionTap({ body: 'ok 1 - a\nok 1 - b', plan: 2, tests: 2, pass: 2 })],
  ['out-of-order root IDs', pfakeTimers.completionTap({ body: 'ok 2 - a\nok 1 - b', plan: 2, tests: 2, pass: 2 })],
  ['missing root ID', pfakeTimers.completionTap({ body: 'ok 1 - a\nok 3 - b', plan: 2, tests: 2, pass: 2 })],
  ['duplicate footer field', S.completeSingle.replace('# pass 1\n', '# pass 1\n# pass 1\n')],
  ['malformed footer field', S.completeSingle.replace('# suites 0', '# suites unknown')],
  ['negative counter', S.completeSingle.replace('# skipped 0', '# skipped -1')],
  ['unsafe counter', S.completeSingle.replace('# tests 1', '# tests 9007199254740992')],
  ['inconsistent counters', S.completeSingle.replace('# tests 1', '# tests 2')],
  ['unattributed fail count', pfakeTimers.completionTap({ pass: 0, fail: 1 })],
  ['unattributed cancelled count', pfakeTimers.completionTap({ pass: 0, cancelled: 1 })],
  ['unattributed nested failure', pfakeTimers.completionTap({ body: '# Subtest: suite\n    ok 1 - child\n    1..1\nok 1 - suite', suites: 1, pass: 0, fail: 1 })],
  ['footer before final record', S.completeSingle + 'ok 2 - later\n'],
  ['root plan between root records', pfakeTimers.completionTap({ body: 'ok 1 - a\nok 2 - b', plan: 2, tests: 2, pass: 2 }).replace('ok 2 - b\n1..2', '1..2\nok 2 - b')],
  ['TODO rollup cannot explain fail count', pfakeTimers.completionTap({ body: 'not ok 1 - future # TODO later', pass: 0, fail: 1 })],
  ['SKIP rollup cannot explain cancelled count', pfakeTimers.completionTap({ body: 'not ok 1 - unused # SKIP later', pass: 0, cancelled: 1 })],
]) {
  test(`final Node completion refuses exit0 with ${name}`, () => {
    const result = S.classifyAttempt({ mode: 'development', output, exitCode: 0, error: null, timedOut: false, file: 'tests/fixture.test.js', rootDir: '.' });
    assert.equal(result.verdict, 'FAIL');
    assert.notEqual(S.classifyHarnessAttribution(output), null, 'final attribution must name the integrity defect');
  });
}

test('valid nested Node summary counts non-suite tests independently of its root plan', () => {
  const nested = Array.from({ length: 123 }, (_, i) => `    ok ${i + 1} - child ${i + 1}`).join('\n');
  const output = pfakeTimers.completionTap({ body: `# Subtest: suite\n${nested}\n    1..123\nok 1 - suite`, tests: 123, suites: 1, pass: 123 });
  assert.equal(S.classifyHarnessAttribution(output), null);
  assert.equal(S.classifyAttempt({ mode: 'development', output, exitCode: 0, file: 'tests/fixture.test.js', rootDir: '.' }).verdict, 'PASS');
});

test('complete SKIP and TODO records keep existing attributed skip semantics', () => {
  const output = pfakeTimers.completionTap({ body: 'ok 1 - skipped # SKIP reason\nnot ok 2 - future # TODO reason', plan: 2, tests: 2, pass: 0, skipped: 1, todo: 1 });
  const result = S.classifyAttempt({ mode: 'development', output, exitCode: 0, file: 'tests/fixture.test.js', rootDir: '.' });
  assert.equal(result.verdict, 'SKIPPED');
  assert.equal(S.classifyHarnessAttribution(output), null);
});

test('registry descendant traversal accepts identical DAG joins and rejects cycles/conflicting identity', () => {
  const {descendantState}=require('../../../tools/test-process-registry');
  const descriptor=name=>({path:`/${name}`,generation:name,ownerPid:100,ownerStart:'birth'});
  const root=descriptor('root'),a=descriptor('a'),b=descriptor('b'),leaf=descriptor('leaf');
  const snapshots=new Map([root,a,b,leaf].map(d=>[d.path,{...d,children:[]}]));
  const links=new Map([[root.path,[a,b]],[a.path,[leaf]],[b.path,[leaf]]]);
  const fsImpl={readFileSync(file){if(snapshots.has(file))return JSON.stringify(snapshots.get(file));for(const [owner,children] of links)for(const d of children)if(file===`${owner}.delegates/${d.generation}.json`)return JSON.stringify(d);throw Object.assign(Error('absent'),{code:'ENOENT'});},readdirSync(dir){const owner=dir.replace(/\.delegates$/,'');if(!links.has(owner))throw Object.assign(Error('absent'),{code:'ENOENT'});return links.get(owner).map(d=>`${d.generation}.json`);}};
  assert.equal(descendantState(root,{fsImpl}),'DEAD');
  links.set(leaf.path,[root]);assert.equal(descendantState(root,{fsImpl}),'UNKNOWN');links.delete(leaf.path);
  links.set(b.path,[{...leaf,ownerStart:'different-birth'}]);assert.equal(descendantState(root,{fsImpl}),'UNKNOWN');
});
S.startTable = (entries) => { const starts = new Map(entries); return (pid) => starts.get(pid); };

test('childProcessState: identity matrix — no-pid ESRCH EPERM unreadable missing-birth mismatch match', () => {
  const { childProcessState } = require('../../../tools/test-process-registry');
  const starts = S.startTable([[100, 'Mon Oct 27 10:00:00 2026']]);
  const live = pfakeTimers.injectedKill({ alive: new Set([100]) });
  const esrch = pfakeTimers.injectedKill();
  const eperm = pfakeTimers.injectedKill({ denied: new Set([100]) });
  const child = (extra = {}) => ({ state: 'running', pid: 100, birth: 'Mon Oct 27 10:00:00 2026', ...extra });

  assert.equal(childProcessState(undefined, { kill: live, startOf: starts }), 'DEAD', 'no row has no live process');
  assert.equal(childProcessState(null, { kill: live, startOf: starts }), 'DEAD');
  assert.equal(childProcessState(child({ pid: null }), { kill: live, startOf: starts }), 'DEAD', 'no pid');
  assert.equal(childProcessState(child({ pid: 0 }), { kill: live, startOf: starts }), 'DEAD', 'non-positive pid');
  assert.equal(childProcessState(child({ pid: '100' }), { kill: live, startOf: starts }), 'DEAD', 'non-integer pid');
  assert.equal(childProcessState(child(), { kill: esrch, startOf: starts }), 'DEAD', 'ESRCH = the process is gone');
  assert.equal(childProcessState(child(), { kill: eperm, startOf: starts }), 'UNKNOWN', 'EPERM fails closed');
  assert.equal(childProcessState(child(), { kill: live, startOf: () => undefined }), 'UNKNOWN', 'unreadable start fails closed');
  assert.equal(childProcessState(child({ birth: undefined }), { kill: live, startOf: starts }), 'REUSED', 'legacy row: no recorded birth');
  assert.equal(childProcessState(child({ birth: '' }), { kill: live, startOf: starts }), 'REUSED', 'empty birth is not an identity');
  assert.equal(childProcessState(child({ birth: 'Mon Oct 27 09:00:00 2026' }), { kill: live, startOf: starts }), 'REUSED', 'a later start is a reused pid');
  assert.equal(childProcessState(child(), { kill: live, startOf: starts }), 'LIVE', 'matching start = the recorded process');
});

test('linkOwnerState: resolves a dangling link by its own owner identity, without the target snapshot', () => {
  const { linkOwnerState } = require('../../../tools/test-process-registry');
  const starts = S.startTable([[300, 'Mon Oct 27 10:00:00 2026']]);
  const linked = { path: '/leaf', generation: 'leaf', ownerPid: 300, ownerStart: 'Mon Oct 27 10:00:00 2026' };

  assert.equal(linkOwnerState(null, { kill: pfakeTimers.injectedKill(), startOf: starts }), 'UNKNOWN', 'not a link');
  assert.equal(linkOwnerState({ ...linked, ownerStart: undefined }, { kill: pfakeTimers.injectedKill({ alive: new Set([300]) }), startOf: starts }), 'UNKNOWN', 'no owner identity');
  assert.equal(linkOwnerState(linked, { kill: pfakeTimers.injectedKill(), startOf: starts }), 'DEAD', 'ESRCH = dead link owner');
  assert.equal(linkOwnerState(linked, { kill: pfakeTimers.injectedKill({ denied: new Set([300]) }), startOf: starts }), 'UNKNOWN', 'EPERM fails closed');
  assert.equal(linkOwnerState(linked, { kill: pfakeTimers.injectedKill({ alive: new Set([300]) }), startOf: () => undefined }), 'UNKNOWN', 'unreadable start fails closed');
  assert.equal(linkOwnerState(linked, { kill: pfakeTimers.injectedKill({ alive: new Set([300]) }), startOf: starts }), 'LIVE', 'matching live owner');
  assert.equal(linkOwnerState({ ...linked, ownerStart: 'different-birth' }, { kill: pfakeTimers.injectedKill({ alive: new Set([300]) }), startOf: starts }), 'DEAD', 'start mismatch = dead link owner');
});

test('descendantState({ownerDead:true}): a live pid with a mismatched start resolves to residue', () => {
  const { descendantState } = require('../../../tools/test-process-registry');
  const root = { path: '/root', generation: 'root', ownerPid: 100, ownerStart: 'root-birth' };
  const { snapshots, fsImpl } = pfakeTimers.registryFixture();
  const live = pfakeTimers.injectedKill({ alive: new Set([200]) });

  snapshots.set('/root', { ...root, children: [{ state: 'running', pid: 200, birth: 'child-birth' }] });
  assert.equal(descendantState(root, { fsImpl, kill: live, ownerDead: true, startOf: S.startTable([[200, 'later-daemon-birth']]) }), 'DEAD',
    'pid reused by a stranger is residue, not a live descendant');
  assert.equal(descendantState(root, { fsImpl, kill: live, ownerDead: true, startOf: S.startTable([[200, 'child-birth']]) }), 'LIVE',
    'matching start is the recorded process');
});

test('descendantState({ownerDead:true}): rows with no usable identity are residue', () => {
  const { descendantState } = require('../../../tools/test-process-registry');
  const root = { path: '/root', generation: 'root', ownerPid: 100, ownerStart: 'root-birth' };
  const { snapshots, fsImpl } = pfakeTimers.registryFixture();
  const live = pfakeTimers.injectedKill({ alive: new Set([200]) });
  const startOf = S.startTable([[200, 'child-birth']]);

  snapshots.set('/root', { ...root, children: [{ state: 'running', pid: null }] });
  assert.equal(descendantState(root, { fsImpl, kill: live, ownerDead: true, startOf }), 'DEAD', 'ownerDead ⇒ a pid-less row is residue');
  assert.equal(descendantState(root, { fsImpl, kill: live, startOf }), 'UNKNOWN', 'default path is unchanged');

  snapshots.set('/root', { ...root, children: [{ state: 'unproven', pid: null }] });
  assert.equal(descendantState(root, { fsImpl, kill: live, ownerDead: true, startOf }), 'DEAD', 'ownerDead ⇒ an unproven row is residue');
  assert.equal(descendantState(root, { fsImpl, kill: live, startOf }), 'UNKNOWN', 'default path is unchanged');
});

test('descendantState({ownerDead:true}): a link whose target registry file is gone resolves via linkOwnerState', () => {
  const { descendantState } = require('../../../tools/test-process-registry');
  const root = { path: '/root', generation: 'root', ownerPid: 100, ownerStart: 'root-birth' };
  const linked = { path: '/leaf', generation: 'leaf', ownerPid: 300, ownerStart: 'leaf-birth' };
  const { snapshots, dirs, linkFiles, fsImpl } = pfakeTimers.registryFixture();
  snapshots.set('/root', { ...root, children: [] });
  dirs.set('/root.delegates', ['leaf.json']);
  linkFiles.set('/root.delegates/leaf.json', linked);   // target /leaf is deliberately NOT in snapshots

  const startOf = S.startTable([[300, 'leaf-birth']]);
  assert.equal(descendantState(root, { fsImpl, kill: pfakeTimers.injectedKill(), ownerDead: true, startOf }), 'DEAD', 'dead link owner ⇒ residue');
  assert.equal(descendantState(root, { fsImpl, kill: pfakeTimers.injectedKill({ alive: new Set([300]) }), ownerDead: true, startOf }), 'LIVE', 'live matching link owner ⇒ LIVE');
  assert.equal(descendantState(root, { fsImpl, kill: pfakeTimers.injectedKill({ alive: new Set([300]) }), ownerDead: true, startOf: () => undefined }), 'UNKNOWN', 'unreadable start fails closed');
  assert.equal(descendantState(root, { fsImpl, kill: pfakeTimers.injectedKill({ alive: new Set([300]) }), startOf }), 'UNKNOWN', 'default path: the vanished target is still UNKNOWN');
});

test('descendantState({ownerDead:true}): a vanished link file is residue; a readable live link is LIVE', () => {
  const { descendantState } = require('../../../tools/test-process-registry');
  const root = { path: '/root', generation: 'root', ownerPid: 100, ownerStart: 'root-birth' };
  const live = pfakeTimers.injectedKill({ alive: new Set([401]) });

  const vanished = pfakeTimers.registryFixture();
  vanished.snapshots.set('/root', { ...root, children: [] });
  vanished.dirs.set('/root.delegates', ['ghost.json']);   // listed, but its file is gone
  assert.equal(descendantState(root, { fsImpl: vanished.fsImpl, kill: live, ownerDead: true, startOf: () => undefined }), 'DEAD',
    'a link that vanished during the walk is residue');
  assert.equal(descendantState(root, { fsImpl: vanished.fsImpl, kill: live, startOf: () => undefined }), 'UNKNOWN',
    'default path is unchanged');

  const readable = pfakeTimers.registryFixture();
  readable.snapshots.set('/root', { ...root, children: [] });
  readable.dirs.set('/root.delegates', ['live.json']);
  readable.linkFiles.set('/root.delegates/live.json', { path: '/live', generation: 'live', ownerPid: 400, ownerStart: 'live-birth' });
  readable.snapshots.set('/live', { generation: 'live', ownerPid: 400, ownerStart: 'live-birth', children: [{ state: 'running', pid: 401, birth: 'live-child-birth' }] });
  assert.equal(descendantState(root, { fsImpl: readable.fsImpl, kill: live, ownerDead: true, startOf: S.startTable([[401, 'live-child-birth']]) }), 'LIVE',
    'a readable link with a live target is LIVE');
});

test('descendantState: the same fixtures with ownerDead omitted reproduce today\'s pid-only answers', () => {
  const { descendantState } = require('../../../tools/test-process-registry');
  const root = { path: '/root', generation: 'root', ownerPid: 100, ownerStart: 'root-birth' };
  const { snapshots, fsImpl } = pfakeTimers.registryFixture();
  const live = pfakeTimers.injectedKill({ alive: new Set([200]) });
  const starts = S.startTable([[200, 'later-daemon-birth']]);

 // The pid-only probe is what today calls LIVE; the residual reuse hole is tracked separately.
  snapshots.set('/root', { ...root, children: [{ state: 'running', pid: 200, birth: 'child-birth' }] });
  assert.equal(descendantState(root, { fsImpl, kill: live }), 'LIVE', 'a live pid reads LIVE with ownerDead omitted');
  snapshots.set('/root', { ...root, children: [{ state: 'running', pid: 200, birth: 'child-birth' }] });
  assert.equal(descendantState(root, { fsImpl, kill: live, startOf: starts }), 'LIVE', 'startOf is not consulted on the default path');

  snapshots.set('/root', { ...root, children: [{ state: 'running', pid: 200 }] });
  assert.equal(descendantState(root, { fsImpl, kill: pfakeTimers.injectedKill() }), 'DEAD', 'a dead pid still falls through to the group probe and continues');
  assert.equal(descendantState(root, { fsImpl, kill: pfakeTimers.injectedKill({ denied: new Set([200]) }) }), 'UNKNOWN', 'EPERM still fails closed');
});

// `birth: null` is the launcher's "start time could NOT be read" sentinel
// (test-process-launcher.js markSpawned writes `row.birth = row.pid ? this.startOf(row.pid) || null: null`),
// NOT a malformed row. Treating it as malformed made read() drop the whole registry and pinned the slot
// at 'UNKNOWN' — strictly worse than the leak. A null birth must stay readable.
test('validChild keeps a null birth readable: the registry is not dropped over the "start unknown" sentinel', () => {
  const { descendantState } = require('../../../tools/test-process-registry');
  const root = { path: '/root', generation: 'root', ownerPid: 100, ownerStart: 'root-birth' };
  const { snapshots, fsImpl } = pfakeTimers.registryFixture();
  const live = pfakeTimers.injectedKill({ alive: new Set([200]) });

 // The row a launcher writes when ps cannot be read: pid known, birth unknown (null).
  snapshots.set('/root', { ...root, children: [{ state: 'running', pid: 200, birth: null }] });
  assert.equal(descendantState(root, { fsImpl, kill: live }), 'LIVE',
    'the registry must stay readable — a null birth is not a malformed row');
  assert.equal(descendantState(root, { fsImpl, kill: pfakeTimers.injectedKill() }), 'DEAD');
  assert.equal(descendantState(root, { fsImpl, kill: pfakeTimers.injectedKill({ denied: new Set([200]) }) }), 'UNKNOWN');

 // A malformed birth is still rejected: the registry reads as unreadable, so the walk fails closed.
  snapshots.set('/root', { ...root, children: [{ state: 'running', pid: 200, birth: '' }] });
  assert.equal(descendantState(root, { fsImpl, kill: live }), 'UNKNOWN', 'an empty birth is still malformed');
  snapshots.set('/root', { ...root, children: [{ state: 'running', pid: 200, birth: 42 }] });
  assert.equal(descendantState(root, { fsImpl, kill: live }), 'UNKNOWN', 'a non-string birth is still malformed');
});

test('descendantState({ownerDead:true}): a null birth resolves by identity like any other row', () => {
  const { descendantState } = require('../../../tools/test-process-registry');
  const root = { path: '/root', generation: 'root', ownerPid: 100, ownerStart: 'root-birth' };
  const { snapshots, fsImpl } = pfakeTimers.registryFixture();
  const live = pfakeTimers.injectedKill({ alive: new Set([200]) });
  const startOf = S.startTable([[200, 'daemon-birth']]);

 // A live pid whose row records no birth cannot be proven to be the recorded process ⇒ residue.
  snapshots.set('/root', { ...root, children: [{ state: 'running', pid: 200, birth: null }] });
  assert.equal(descendantState(root, { fsImpl, kill: live, ownerDead: true, startOf }), 'DEAD',
    'REUSED ⇒ residue, matching childProcessState');
  assert.equal(descendantState(root, { fsImpl, kill: live, startOf }), 'LIVE', 'default path unchanged');

 // No pid at all ⇒ residue under ownerDead, UNKNOWN on the default path.
  snapshots.set('/root', { ...root, children: [{ state: 'running', pid: null, birth: null }] });
  assert.equal(descendantState(root, { fsImpl, kill: live, ownerDead: true, startOf }), 'DEAD', 'no pid ⇒ residue');
  assert.equal(descendantState(root, { fsImpl, kill: live, startOf }), 'UNKNOWN', 'default path unchanged');

 // The null-birth row must not itself produce 'UNKNOWN' under ownerDead (that would pin the slot).
  const { childProcessState } = require('../../../tools/test-process-registry');
  assert.equal(childProcessState({ state: 'running', pid: 200, birth: null }, { kill: live, startOf }), 'REUSED',
    'childProcessState: a null birth is the "start unknown" sentinel, never LIVE');
});

test('medianOf: odd/even counts and the empty case', () => {
  assert.equal(S.medianOf([]), undefined);
  assert.equal(S.medianOf([5]), 5);
  assert.equal(S.medianOf([1, 3, 5]), 3);
  assert.equal(S.medianOf([1, 2, 3, 4]), 2.5);
 // Order of the input must not matter.
  assert.equal(S.medianOf([5, 1, 3]), 3);
});

// A file with NO recorded duration sorts at the TIER MEDIAN of this
// call's own recorded durations (computed once per call), not at +Infinity (which
// front-loaded every unmeasured file onto the worker pool at once).
test('orderFilesLongestFirst: an unmeasured file sorts at the median of recorded durations', () => {
  const rootDir = '/repo';
  const files = ['tests/a.test.js', 'tests/unmeasured.test.js', 'tests/c.test.js'];
  const durationsByFile = {
    'tests/a.test.js': 1000,
    'tests/c.test.js': 3000,
 // 'tests/unmeasured.test.js' has no entry -> should sort at median(1000, 3000) = 2000
  };
  const ordered = S.orderFilesLongestFirst(files, rootDir, durationsByFile);
  assert.deepEqual(ordered, ['tests/c.test.js', 'tests/unmeasured.test.js', 'tests/a.test.js']);
});

test('orderFilesLongestFirst: unknownMs option overrides the median default', () => {
  const rootDir = '/repo';
  const files = ['tests/a.test.js', 'tests/unmeasured.test.js', 'tests/c.test.js'];
  const durationsByFile = {
    'tests/a.test.js': 1000,
    'tests/c.test.js': 3000,
  };
 // Explicit unknownMs below every recorded duration -> the unmeasured file sorts last.
  const orderedLow = S.orderFilesLongestFirst(files, rootDir, durationsByFile, { unknownMs: 0 });
  assert.deepEqual(orderedLow, ['tests/c.test.js', 'tests/a.test.js', 'tests/unmeasured.test.js']);

 // Explicit unknownMs above every recorded duration -> the unmeasured file sorts first.
  const orderedHigh = S.orderFilesLongestFirst(files, rootDir, durationsByFile, { unknownMs: 10_000 });
  assert.deepEqual(orderedHigh, ['tests/unmeasured.test.js', 'tests/c.test.js', 'tests/a.test.js']);
});

test('orderFilesLongestFirst: with nothing recorded at all, falls back to alphabetical', () => {
  const rootDir = '/repo';
  const files = ['tests/b.test.js', 'tests/a.test.js'];
  const ordered = S.orderFilesLongestFirst(files, rootDir, undefined);
  assert.deepEqual(ordered, ['tests/a.test.js', 'tests/b.test.js']);
});


test('AttemptOutputSpool streams verbose output to one artifact while retaining bounded tails', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'output-spool-'));
  try {
    const spool = new S.AttemptOutputSpool({ runRoot: root, childId: 'verbose', tailBytes: 16, parseBytes: 32 });
    spool.append('stdout', Buffer.from('a'.repeat(40)));
    spool.append('stderr', Buffer.from('failure-block'));
    const result = spool.close();
    assert.equal(result.outputBytes, 53);
    assert.equal(result.stdout, 'a'.repeat(16));
    assert.equal(result.stderr, 'failure-block');
    assert.equal(result.parseTruncated, true);
    assert.equal(fs.readFileSync(result.outputPath, 'utf8'), `${'a'.repeat(40)}failure-block`);
    assert.match(result.outputDigest, /^[a-f0-9]{64}$/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


test('AttemptOutputSpool decodes a split UTF-8 code point once across chunks', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'output-spool-utf8-'));
  try {
    const spool = new S.AttemptOutputSpool({ runRoot: root, childId: 'utf8', tailBytes: 32, parseBytes: 32 });
    const bytes = Buffer.from('before € after');
    spool.append('stdout', bytes.subarray(0, 8));
    spool.append('stdout', bytes.subarray(8));
    const result = spool.close();
    assert.equal(result.stdout, 'before € after');
    assert.equal(result.parseText, 'before € after');
    assert.equal(fs.readFileSync(result.outputPath, 'utf8'), 'before € after');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('AttemptOutputSpool retries short filesystem writes until every byte is persisted', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'output-spool-short-write-'));
  try {
    let calls = 0;
    const fsImpl = { ...fs, writeSync(fd, value, offset, length) {
      calls += 1;
      return fs.writeSync(fd, value, offset, Math.min(2, length));
    } };
    const spool = new S.AttemptOutputSpool({ runRoot: root, childId: 'short', fsImpl });
    spool.append('stdout', Buffer.from('abcdef'));
    const result = spool.close();
    assert.equal(calls, 3);
    assert.equal(fs.readFileSync(result.outputPath, 'utf8'), 'abcdef');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('AttemptOutputSpool retains an early TAP failure for attribution after its stdout tail rolls over', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'output-spool-failure-'));
  try {
    const spool = new S.AttemptOutputSpool({ runRoot: root, childId: 'failure', tailBytes: 24, parseBytes: 1024 });
    spool.append('stdout', Buffer.from('not ok 1 - early failure\n  ---\n  error: preserved\n  ...\n'));
    spool.append('stdout', Buffer.from('late chatter '.repeat(20)));
    const result = spool.close();
    assert.doesNotMatch(result.stdout, /early failure/);
    assert.match(result.parseText, /not ok 1 - early failure/);
    assert.match(result.parseText, /error: preserved/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('AttemptOutputSpool leaves close retryable after a transient close error', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'output-spool-close-'));
  try {
    let failures = 1;
    const fsImpl = { ...fs, closeSync(fd) {
      if (failures) { failures -= 1; throw new Error('transient close failure'); }
      return fs.closeSync(fd);
    } };
    const spool = new S.AttemptOutputSpool({ runRoot: root, childId: 'close', fsImpl });
    spool.append('stdout', 'durable');
    assert.throws(() => spool.close(), /transient close failure/);
    const result = spool.close();
    assert.equal(result.stdout, 'durable');
    assert.equal(fs.readFileSync(result.outputPath, 'utf8'), 'durable');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('parseTapRecords: a nested-suite depth-1 Subtest line is not counted as a depth-0 record', () => {
  const output = pfakeTimers.sTapFixture();
  const records = S.parseTapRecords(output);
 // Exactly 47 depth-0 records (46 filler + the rollup) -- NOT 49 (which is
 // what the old `^\s*` regex produced by also matching the two indented depth-1
 // lines belonging to the rollup's own nested suite).
  assert.equal(records.length, 47);
  assert.ok(!records.some((r) => r.name === 'pooled session host preserves seed and suppression parity with dedicated host'),
    'a depth-1 nested Subtest name must never appear as a depth-0 record');
  const rollup = records.find((r) => r.name === 'shared pool: read-only pooled host scenarios reuse one pool fork');
  assert.ok(rollup && !rollup.ok, 'the suite rollup line is still parsed as its own not-ok record');
});

test('classifyHarnessAttribution: a nested-suite file plan matches its depth-0-only parsed count', () => {
 // Before the fix this returned 'tap-unattributed' for ANY file with a nested
 // describe()/subtest suite, pass or fail -- declared 1..47 vs parsedCount 49.
  assert.equal(S.classifyHarnessAttribution(pfakeTimers.sTapFixture()), null);
  assert.equal(S.classifyHarnessAttribution(pfakeTimers.sTapFixture({ nestedFails: false })), null);
});

test('classifyAttempt: a quarantined suite rollup is QUARANTINED, not FAIL, even though its own nested subtest failed', () => {
  const quarantineIndex = S.quarantineLib.buildQuarantineIndex([{
    file: 'tests-integration/session-host-manager.test.js',
    test: 'shared pool: read-only pooled host scenarios reuse one pool fork',
    owner: 'example',
    evidence: 'example deflake log 4/5 pass',
  }]);
  const result = S.classifyAttempt({
    mode: 'development',
    output: pfakeTimers.sTapFixture(),
    exitCode: 1,
    error: null,
    timedOut: false,
    file: 'tests-integration/session-host-manager.test.js',
    rootDir: '.',
    quarantineIndex,
  });
 // Before the fix: the depth-1 nested `not ok 2` line leaked into `failed` under
 // its own (non-quarantined) name, forcing verdict FAIL ahead of the quarantine
 // check regardless of the depth-0 rollup already matching quarantine.json.
  assert.deepEqual(result.failed, []);
  assert.equal(result.quarantined.length, 1);
  assert.equal(result.quarantined[0].test, 'shared pool: read-only pooled host scenarios reuse one pool fork');
  assert.equal(result.verdict, 'QUARANTINED');
});

test('classifyAttempt: a quarantine entry naming the failing MEMBER (not the rollup) is honored -- both names recorded QUARANTINED', () => {
  const quarantineIndex = S.quarantineLib.buildQuarantineIndex([{
    file: 'tests-e2e/model-proxy-load.test.js',
    test: 'member one',
    owner: 'example',
    evidence: 'example deflake log 4/5 pass',
  }]);
  const result = S.classifyAttempt({
    mode: 'development',
    output: pfakeTimers.memberTapFixture({ member1Fails: true, member2Fails: false }),
    exitCode: 1,
    error: null,
    timedOut: false,
    file: 'tests-e2e/model-proxy-load.test.js',
    rootDir: '.',
    quarantineIndex,
  });
  assert.deepEqual(result.failed, []);
  const quarantinedNames = result.quarantined.map((q) => q.test).sort();
  assert.deepEqual(quarantinedNames, ['member one', 'rollup suite']);
  assert.equal(result.verdict, 'QUARANTINED');
});

test('classifyAttempt: a failing MEMBER with no quarantine entry at all is FAIL, naming the member not the rollup', () => {
  const result = S.classifyAttempt({
    mode: 'development',
    output: pfakeTimers.memberTapFixture({ member1Fails: true, member2Fails: false }),
    exitCode: 1,
    error: null,
    timedOut: false,
    file: 'tests-e2e/model-proxy-load.test.js',
    rootDir: '.',
    quarantineIndex: S.quarantineLib.buildQuarantineIndex([]),
  });
  assert.deepEqual(result.quarantined, []);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].test, 'member one');
  assert.notEqual(result.failed[0].test, 'rollup suite');
  assert.equal(result.verdict, 'FAIL');
});

test('classifyAttempt: two failing members, one quarantined and one not -- FAIL, naming only the unquarantined member', () => {
  const quarantineIndex = S.quarantineLib.buildQuarantineIndex([{
    file: 'tests-e2e/model-proxy-load.test.js',
    test: 'member one',
    owner: 'example',
    evidence: 'example deflake log 4/5 pass',
  }]);
  const result = S.classifyAttempt({
    mode: 'development',
    output: pfakeTimers.memberTapFixture({ member1Fails: true, member2Fails: true }),
    exitCode: 1,
    error: null,
    timedOut: false,
    file: 'tests-e2e/model-proxy-load.test.js',
    rootDir: '.',
    quarantineIndex,
  });
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].test, 'member two');
  assert.deepEqual(result.quarantined, []);
});

test('classifyAttempt: a quarantine entry naming the ROLLUP still works when the rollup itself has failing members', () => {
 // Distinct from the pre-existing rollup test above: this uses the
 // two-member fixture so rollup-name matching is proven on the SAME fixture
 // shape as the new member-name tests, not just the rollup's.
  const quarantineIndex = S.quarantineLib.buildQuarantineIndex([{
    file: 'tests-e2e/model-proxy-load.test.js',
    test: 'rollup suite',
    owner: 'example',
    evidence: 'example deflake log 4/5 pass',
  }]);
  const result = S.classifyAttempt({
    mode: 'development',
    output: pfakeTimers.memberTapFixture({ member1Fails: true, member2Fails: true }),
    exitCode: 1,
    error: null,
    timedOut: false,
    file: 'tests-e2e/model-proxy-load.test.js',
    rootDir: '.',
    quarantineIndex,
  });
  assert.deepEqual(result.failed, []);
  assert.equal(result.quarantined.length, 1);
  assert.equal(result.quarantined[0].test, 'rollup suite');
  assert.equal(result.verdict, 'QUARANTINED');
});

// A `(file)` ledger entry names the FILE, whatever `not ok` rows a run printed, so it excuses
// every failing row --
// the writer's own meaning (lib/landing/never-block.js falls back to `(file)` when it
// cannot attribute a case) and the SHARED contract implemented by
// the export layout suite's runner#quarantineExcuseFor.
// Before this fix, a `(file)` entry only excused a case-less failure (crash/hang);
// a named `not ok` record went straight to `failed` and the run was FAIL.
const WILDCARD_FILE = 'tests/plugin-command.test.js';
const WILDCARD_NAME = 'the shipped bin stays at its frozen line count';
const wildcardEntry = (file = WILDCARD_FILE, test = '(file)') => ({
  file, test, owner: 'maintainer', evidence: 'fix-request <id>', created: '2026-11-21', expires: '2026-11-28',
});

test('classifyAttempt: a `(file)` entry excuses a NAMED not-ok record -- dev QUARANTINED, excusedBy `(file)`', () => {
  const result = S.classifyAttempt({
    mode: 'development',
    output: pfakeTimers.completionTap({ body: `not ok 1 - ${WILDCARD_NAME}`, plan: 1, tests: 1, pass: 0, fail: 1 }),
    exitCode: 1,
    error: null,
    timedOut: false,
    file: WILDCARD_FILE,
    rootDir: '.',
    quarantineIndex: S.quarantineLib.buildQuarantineIndex([wildcardEntry()]),
  });
  assert.deepEqual(result.failed, []);
  assert.equal(result.verdict, 'QUARANTINED');
  assert.equal(result.quarantined.length, 1);
  assert.equal(result.quarantined[0].test, WILDCARD_NAME);
  assert.equal(result.quarantined[0].owner, 'maintainer');
  assert.equal(result.quarantined[0].evidence, 'fix-request <id>');
  assert.equal(result.quarantined[0].excusedBy, '(file)');
});

test('classifyAttempt: the same `(file)` entry is FAIL in release mode (QUARANTINED is not a release pass)', () => {
  const result = S.classifyAttempt({
    mode: 'release',
    output: pfakeTimers.completionTap({ body: `not ok 1 - ${WILDCARD_NAME}`, plan: 1, tests: 1, pass: 0, fail: 1 }),
    exitCode: 1,
    error: null,
    timedOut: false,
    file: WILDCARD_FILE,
    rootDir: '.',
    quarantineIndex: S.quarantineLib.buildQuarantineIndex([wildcardEntry()]),
  });
  assert.deepEqual(result.failed, []);
  assert.equal(result.verdict, 'FAIL');
});

test('classifyAttempt: a `(file)` entry for a DIFFERENT file does not excuse this one', () => {
  const result = S.classifyAttempt({
    mode: 'development',
    output: pfakeTimers.completionTap({ body: `not ok 1 - ${WILDCARD_NAME}`, plan: 1, tests: 1, pass: 0, fail: 1 }),
    exitCode: 1,
    error: null,
    timedOut: false,
    file: WILDCARD_FILE,
    rootDir: '.',
    quarantineIndex: S.quarantineLib.buildQuarantineIndex([wildcardEntry('tests/other-file.test.js')]),
  });
  assert.equal(result.verdict, 'FAIL');
  assert.deepEqual(result.quarantined, []);
  assert.deepEqual(result.failed, [{ file: WILDCARD_FILE, test: WILDCARD_NAME }]);
});

test('classifyAttempt: a NAMED entry still quarantines exactly as before -- no excusedBy marker', () => {
  const result = S.classifyAttempt({
    mode: 'development',
    output: pfakeTimers.completionTap({ body: `not ok 1 - ${WILDCARD_NAME}`, plan: 1, tests: 1, pass: 0, fail: 1 }),
    exitCode: 1,
    error: null,
    timedOut: false,
    file: WILDCARD_FILE,
    rootDir: '.',
    quarantineIndex: S.quarantineLib.buildQuarantineIndex([wildcardEntry(WILDCARD_FILE, WILDCARD_NAME)]),
  });
  assert.deepEqual(result.failed, []);
  assert.equal(result.verdict, 'QUARANTINED');
  assert.equal(result.quarantined.length, 1);
  assert.equal(result.quarantined[0].test, WILDCARD_NAME);
  assert.equal(result.quarantined[0].excusedBy, undefined);
});

test('classifyAttempt: an `(exit-hang)` entry does NOT excuse a named failure -- the wildcard is `(file)` only', () => {
  const result = S.classifyAttempt({
    mode: 'development',
    output: pfakeTimers.completionTap({ body: `not ok 1 - ${WILDCARD_NAME}`, plan: 1, tests: 1, pass: 0, fail: 1 }),
    exitCode: 1,
    error: null,
    timedOut: false,
    file: WILDCARD_FILE,
    rootDir: '.',
    quarantineIndex: S.quarantineLib.buildQuarantineIndex([wildcardEntry(WILDCARD_FILE, '(exit-hang)')]),
  });
  assert.equal(result.verdict, 'FAIL');
  assert.deepEqual(result.quarantined, []);
  assert.deepEqual(result.failed, [{ file: WILDCARD_FILE, test: WILDCARD_NAME }]);
});

test('classifyAttempt: a `(file)` entry excuses a describe() wrapper whose members failed -- QUARANTINED', () => {
  const result = S.classifyAttempt({
    mode: 'development',
    output: pfakeTimers.memberTapFixture({ member1Fails: true, member2Fails: true }),
    exitCode: 1,
    error: null,
    timedOut: false,
    file: 'tests-e2e/model-proxy-load.test.js',
    rootDir: '.',
    quarantineIndex: S.quarantineLib.buildQuarantineIndex([wildcardEntry('tests-e2e/model-proxy-load.test.js')]),
  });
  assert.deepEqual(result.failed, []);
  assert.equal(result.verdict, 'QUARANTINED');
  assert.equal(result.quarantined.length, 2);
  assert.deepEqual(result.quarantined.map((row) => row.test).sort(), ['member one', 'member two']);
  assert.ok(result.quarantined.every((row) => row.excusedBy === '(file)'));
});

test('clean PASS output retention keeps newest 20 and preserves invalid, active, failed, and symlink directories', () => {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'output-retention-')), parent=path.join(root,'.output'), now=Date.parse('2026-09-19T00:00:00Z');fs.mkdirSync(parent,{recursive:true});
 const make=(name,meta)=>{const d=path.join(parent,name);fs.mkdirSync(d);if(meta)fs.writeFileSync(path.join(d,'completion.json'),JSON.stringify(meta));return d;};
 try { for(let i=0;i<22;i++) make(`pass-${i}`,{verdict:'PASS',completedAt:new Date(now-(8+i)*86400000).toISOString()}); const invalid=make('invalid',null), active=make('active',{verdict:'PASS',completedAt:'nope'}), failed=make('failed',{verdict:'FAIL',completedAt:new Date(now-20*86400000).toISOString()}), current=make('current',null); fs.symlinkSync(invalid,path.join(parent,'linked')); S.retainCleanOutput(current,'PASS',fs,now); const passes=fs.readdirSync(parent).filter(n=>n.startsWith('pass-'));assert.equal(passes.length,19);assert.ok(fs.existsSync(invalid));assert.ok(fs.existsSync(active));assert.ok(fs.existsSync(failed));assert.ok(fs.lstatSync(path.join(parent,'linked')).isSymbolicLink()); } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test('a coded admission error carries error.details into admissionFailure.details', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-admission-'));
  try {
    const runRoot = path.join(root, 'run');
    const details = {
      waitedMs: 1234, admissionMs: 1000, polls: 7, lockMisses: 0, tenantCapDeferrals: 0,
      idleGated: 0, capacity: 14, usedCpu: 3, rows: 5, tenantRows: null, stalePids: 0,
      lastWhy: 'last attempt: deferred to abcd1234/pid 42 selected for 2s',
    };
    const admissionError = new Error('HostSlotBroker: admission exceeded 120000ms waiting for CPU, memory, or capacity');
    admissionError.code = 'TEST_RESOURCE_ADMISSION_TIMEOUT';
    Object.defineProperty(admissionError, 'details', { value: details });
    const launcher = new S.TestProcessLauncher({ scheduler: pfakeTimers.makeStubScheduler(async () => { throw admissionError; }) });
    const error = await launcher.runSuite({
      project: 'ctm', rootDir: root, runRoot, lane: 'unit', files: ['fixture.test.js'],
    }).catch((e) => e);
    assert.equal(error, admissionError);
    assert.ok(error.receipt, 'the partial receipt must be attached to the thrown error');
    assert.ok(error.receipt.admissionFailure, 'a coded admission error must land in admissionFailure');
    assert.equal(error.receipt.harnessFailure, undefined);
    assert.deepEqual(error.receipt.admissionFailure.details, details);
    assert.equal(error.receipt.admissionFailure.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a non-coded harness error still lands in harnessFailure with no details key added', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-harness-'));
  try {
    const runRoot = path.join(root, 'run');
    const harnessError = new Error('spawn failed: ENOENT');
    const launcher = new S.TestProcessLauncher({ scheduler: pfakeTimers.makeStubScheduler(async () => { throw harnessError; }) });
    const error = await launcher.runSuite({
      project: 'ctm', rootDir: root, runRoot, lane: 'unit', files: ['fixture.test.js'],
    }).catch((e) => e);
    assert.equal(error, harnessError);
    assert.ok(error.receipt.harnessFailure, 'a non-coded error must land in harnessFailure');
    assert.equal(error.receipt.admissionFailure, undefined);
    assert.equal('details' in error.receipt.harnessFailure, false, 'harnessFailure must not gain a details key');
    assert.equal(error.receipt.harnessFailure.message, 'spawn failed: ENOENT');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});