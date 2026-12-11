'use strict';
// @test-inputs: ../packages/ctm/tests-integration/browser-use-adapter.chromium.test.js ../packages/ctm/tests-integration/browser-auth-handoff.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter, getEventListeners } = require('node:events');
const { execFile, spawn } = require('node:child_process');
const { TestProcessLauncher, ChildProcessRegistry, spawnDetachedWithSignalForwarding, parseTapRecords, classifyAttempt } = require('../tools/test-process-launcher');
const { TestResourceScheduler } = require('../tools/test-resource-scheduler');
const { HostSlotBroker } = require('../tools/test-slot-broker');
const { validateTestResult } = require('../tools/test-result-schema');
function inheritedProducerEnv() {
  return { PATH: process.env.PATH, ...Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => key.startsWith('CTM_TEST_BROKER_') || key === 'CTM_TEST_SLOT_RESERVATION')) };
}
function writeFixture(root, name, source) {
  const file = path.join(root, name);
  fs.writeFileSync(file, source);
  return file;
}
// Starvation-attributed verdicts. A fake child
// that never exits on its own -- always killed at the launcher's own ceiling --
// paired with an injected execFileImpl standing in for `ps`, so cpuSecondsAtKill
// is fully controlled without any real process/CPU timing.
function makeHangingChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  let closed = false;
  child.kill = (signal) => {
    if (!closed) {
      closed = true;
      process.nextTick(() => { child.signalCode = signal; child.emit('close', null, signal); });
    }
    return true;
  };
  return child;
}
// The launcher takes THREE kinds of idle
// sample now -- one per LEASE GRANT (sampleMs 200, memoised per launcher),
// one at the KILL (sampleMs 500 -- the corroborating half of the starved test:
// a low-CPU kill only counts as starvation if the host really was too busy),
// and one per iteration of the starved-rerun WAIT loop (sampleMs 500). This
// double splits them by argument and call order: every 200ms sample is a grant
// sample, the FIRST 500ms sample is the kill sample, and every later 500ms
// sample is answered from `waitSequence`. (A second killed attempt's kill
// sample therefore also reads from `waitSequence` -- noted where it matters.)
function makeIdleSampler({ grant = 9, atKill = 0.5, waitSequence = [99] } = {}) {
  const calls = { grant: 0, kill: 0, wait: 0 };
  const impl = async ({ sampleMs } = {}) => {
    if (sampleMs !== 500) { calls.grant += 1; return grant; }
    if (calls.kill === 0) { calls.kill += 1; return atKill; }
    const value = waitSequence[Math.min(calls.wait, waitSequence.length - 1)];
    calls.wait += 1;
    return value;
  };
  impl.calls = calls;
  return impl;
}
function makeCpuExecFile(cpuSecondsByPgid) {
  return (file, args, options, callback) => {
    const rows = Object.entries(cpuSecondsByPgid).map(([pgid, seconds]) => {
      const mins = Math.floor(seconds / 60);
      const secs = seconds - mins * 60;
      const time = `${mins}:${secs.toFixed(2).padStart(5, '0')}`;
      return `${pgid}  1  ${pgid}  ${time}  fake starved child`;
    });
    const table = ['PID  PPID PGID TIME     COMMAND', ...rows].join('\n');
    setImmediate(() => callback(null, table));
    return { on: () => {} };
  };
}
const EXPECTED_STARVED_WAIT_SAMPLES = 8;
// ---------------------------------------------------------------------------
// Final fix wave (whole-branch review findings 1, 3, 4, 9).
// ---------------------------------------------------------------------------

// A slotBroker double that only counts what it currently hands out, so a test
// can assert the HOST-WIDE slot went back (not just the in-process lease).
function makeCountingBroker() {
  let held = 0;
  return {
    async acquire() {
      held += 1;
      let released = false;
      return {
        slot: 0,
        ports: { start: 42000, end: 42063 },
        release: () => { if (released) return; released = true; held -= 1; },
      };
    },
    held: () => held,
  };
}
// For post-test-stall and terminal-exit-stall the kill
// budget is only the GRACE window, but cpuSecondsAtKill is the process group's
// CPU since spawn -- comparing a whole file's CPU against a fraction of a short
// grace made those two reasons essentially never starvable, and computed
// something the rule never asked for. The comparison is now the DELTA across the
// grace window (CPU at the kill minus CPU when the grace was armed).
function makeCpuSequenceExecFile(pgid, secondsSequence) {
  const calls = [];
  const rssQueries = [];
  const impl = (file, args, options, callback) => {
    // The launcher's usage sampler rides this same injected seam
    // now. Its RSS read is answered from the caller process's own row and is NOT
    // pushed onto `calls`: `secondsSequence` is the CPU probe's OWN sequence
    // (foreign census -> grace-arm sample -> kill sample), and an interleaved RSS
    // read must never shift it or inflate the exact CPU call count asserted below.
    if (Array.isArray(args) && args.join(' ') === '-axo pid=,ppid=,rss=') {
      rssQueries.push([...args]);
      setImmediate(() => callback(null, `PID PPID RSS\n${process.pid} 1 1024\n`));
      return { on: () => {} };
    }
    const seconds = secondsSequence[Math.min(calls.length, secondsSequence.length - 1)];
    calls.push(seconds);
    const mins = Math.floor(seconds / 60);
    const secs = seconds - mins * 60;
    const table = [
      'PID  PPID PGID TIME     COMMAND',
      `${pgid}  1  ${pgid}  ${mins}:${secs.toFixed(2).padStart(5, '0')}  fake stalled child`,
    ].join('\n');
    setImmediate(() => callback(null, table));
    return { on: () => {} };
  };
  impl.calls = calls;
  impl.rssQueries = rssQueries;
  return impl;
}
// Emits one TAP record and no plan, then goes silent -- the shape that arms the
// post-test-stall grace and is killed by it.
function makePostTestStallChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  let closed = false;
  child.kill = (signal) => {
    if (!closed) {
      closed = true;
      process.nextTick(() => { child.signalCode = signal; child.emit('close', null, signal); });
    }
    return true;
  };
  process.nextTick(() => child.stdout.emit('data', Buffer.from('TAP version 13\nok 1 - first\n')));
  return child;
}
async function runPostTestStall({ label, cpuSequence, idleCores }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `test-launcher-f9-${label}-`));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const file = writeFixture(root, 'stall.test.js', "require('node:test')('stalls', () => {});\n");
  const registry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') });
  // Call 1 is the lease-grant foreign-process census (same injected execFile),
  // call 2 is the grace-arm sample, call 3 is the kill sample.
  const execFileImpl = makeCpuSequenceExecFile(779_201, [0, ...cpuSequence]);
  const launcher = new TestProcessLauncher({
    scheduler: new TestResourceScheduler({ maxConcurrent: 1 }),
    registry,
    heartbeatIntervalMs: 5,
    postTestStallGraceMs: 1_000, /* timing-keep: one-sided; the stall child never exits, and the 1,000 ms budget is the subject */
    spawnImpl: () => makePostTestStallChild(779_201),
    execFileImpl,
    sampleIdleCoresImpl: async () => idleCores,
    loadavgImpl: () => [0, 0, 0], // The host load half of the starved test is injected too
  });
  try {
    const result = await launcher.runSuite({
      project: 'memda', rootDir: root, runRoot, lane: 'integration', mode: 'release',
      files: [{ file, resources: ['pure'] }], baseEnv: { PATH: process.env.PATH },
      tree: 'c'.repeat(40), artifactDigest: 'd'.repeat(64),
    });
    return { attempt: result.tests[0].attempts[0], calls: execFileImpl.calls, rssQueries: execFileImpl.rssQueries };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
// ---------------------------------------------------------------------------
// The file-event diet contract, "No-spawn on hit" / "Cross-worktree
// hit" / "Cache verdict semantics"): the green-result cache pre-check/post-record
// wired into _runFile.
// ---------------------------------------------------------------------------
const resultCacheLib = require('../tools/test-result-cache');
function publicationWorld(t, label, failing) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `launcher-publication-${label}-`)));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'world'); fs.mkdirSync(root);
  fs.mkdirSync(path.join(root, 'tests-integration'));
  const file = writeFixture(root, 'tests-integration/a-native.test.js', `require('node:test')('native publication identity', () => { ${failing ? "require('node:assert/strict').fail('native publication failure');" : ''} });\n`);
  const resultPath = path.join(base, 'source.json');
  return { base, root, file, resultPath, options: { project: 'root', rootDir: root, runRoot: path.join(base, 'run'), lane: 'integration', mode: 'development',
    files: [{ file, resources: ['pure'], attempts: 1, cache: { eligible: true, digest: 'a'.repeat(64) } }], baseEnv: inheritedProducerEnv(),
    tree: 'b'.repeat(40), artifactDigest: 'c'.repeat(64), resultPath } };
}
function assertPublicationNative(row, failing) {
  assert.equal(row.verdict, failing ? 'FAIL' : 'PASS');
  assert.equal(row.qualification, undefined);
  assert.equal(row.attempts.length, 1);
  const attempt = row.attempts[0];
  assert.equal(attempt.verdict, row.verdict);
  assert.equal(attempt.exitCode, failing ? 1 : 0);
  assert.equal(attempt.terminalSummaryComplete, true);
  assert.equal(attempt.outputTruncated, false);
  assert.equal(attempt.cleanup.ok, true);
  assert.equal(attempt.cleanup.terminal, true);
  assert.equal(attempt.cleanup.fixture.ok, true);
  assert.equal(attempt.cleanup.lease.ok, true);
  const output = fs.readFileSync(attempt.outputPath, 'utf8');
  assert.match(output, /^# tests 1$/m);
  assert.match(output, failing ? /^# fail 1$/m : /^# fail 0$/m);
  if (failing) assert.match(output, /native publication failure/);
}
function makeCacheDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'test-result-cache-'));
}
test('the starved rerun proceeds after starvedRerunWaitMs expires (idle stuck below the floor)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-starved-wait-bound-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const file = writeFixture(root, 'hang.test.js', "require('node:test')('hangs', async () => { await new Promise(() => {}); });\n");
  const registry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') });
  let attempt = 0;
  // Stuck at 0.5 idle cores forever: below starvedRerunIdleCores, and the
  // corroboration the starved classification itself now needs.
  const idleSampler = makeIdleSampler({ atKill: 0.5, waitSequence: [0.5] });
  // Fake clock for the wait loop: each poll sleep advances it by exactly the
  // requested ms, so the sample count below is arithmetic (300/50 = 6 polls),
  // not a host-load measurement (this used to read ~4 samples at load1 300).
  let fakeNowMs = 1_700_000_000_000;
  const launcher = new TestProcessLauncher({
    scheduler: new TestResourceScheduler({ maxConcurrent: 1 }),
    registry,
    heartbeatIntervalMs: 5,
    spawnImpl: () => {
      attempt += 1;
      return makeHangingChild(777_100 + attempt);
    },
    execFileImpl: makeCpuExecFile({ 777101: 0.01, 777102: 0.01 }),
    sampleIdleCoresImpl: idleSampler,
    loadavgImpl: () => [0, 0, 0], // The host load half of the starved test is injected too
    starvedRerunWaitMs: 300,
    starvedRerunPollMs: 50,
    now: () => new Date(fakeNowMs),
    sleepImpl: (ms) => { fakeNowMs += ms; },
  });
  try {
    const result = await launcher.runSuite({
      project: 'memda', rootDir: root, runRoot, lane: 'integration', mode: 'development',
      files: [{ file, resources: ['pure'], attempts: 2 }], baseEnv: { PATH: process.env.PATH },
      processTimeoutMs: 100, /* timing-keep: one-sided; the fake child hangs forever, so this kill budget is the subject */
      tree: 'c'.repeat(40), artifactDigest: 'd'.repeat(64),
    });
    assert.equal(result.tests[0].attempts[0].starved, true, 'sanity: attempt 1 must actually be starved for this to be a real proof');
    // Assert the sampler was actually polled to
    // the bound (~1 initial + ~300ms/50ms poll iterations = ~6-7 calls) instead
    // of asserting whole-run wall-clock elapsed, which also includes spawn/kill/
    // fixture overhead unrelated to the wait loop itself.
    // The wait loop's own samples: ~1 initial + ~300ms/50ms poll iterations.
    // Attempt 2 is killed too, and its kill-time corroboration sample lands in
    // the same bucket (the double only special-cases the FIRST kill), so the
    // upper bound allows for it.
    const deepSamples = idleSampler.calls.wait;
    assert.equal(deepSamples, EXPECTED_STARVED_WAIT_SAMPLES, `expected exactly ${EXPECTED_STARVED_WAIT_SAMPLES} idle samples on the fake clock (1 initial + 300ms/50ms = 6 polls + attempt 2's kill sample), got ${deepSamples}`);
    assert.equal(result.tests[0].attempts.length, 2, 'the rerun ran anyway once the bound expired');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
// The file-event diet. A fake-spawn harness -- no real
// `node --test` child process, just an EventEmitter that emits TAP output and
// closes after a simulated ~150ms live window -- so a short heartbeatIntervalMs
// fires the hot-path liveness tick many times per attempt without the cost/
// flakiness of real process spawn timing. Counts every fs.{mkdirSync,
// writeFileSync,renameSync,rmSync,readdirSync,copyFileSync} call the launcher
// itself makes (via the injected fsImpl) across a small bundle (one member
// fails and reruns as a single) + two standalone singles -- four real
// attempts total, the same mix of code paths the change targets.
//
// The BASELINE number below (771) is not recomputed here -- recomputing it
// would mean keeping a second copy of the older launcher alive forever.
// It was measured once, before this WP's edits, by running the identical
// scenario against the earlier version of tools/test-process-launcher.js with
// node:fs's own mkdirSync/writeFileSync/renameSync/rmSync/readdirSync/
// copyFileSync monkeypatched to count calls (that old code has no fsImpl seam
// of its own to inject into). The bar is >=80% fewer events; 155 is
// ceil(771 * 0.2).
test('file events for a bundle+rerun+2-singles scenario drop >=80% vs the earlier baseline (771 events)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-fs-diet-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const single1 = writeFixture(root, 'single1.test.js', "require('node:test')('s1', () => {});\n");
  const single2 = writeFixture(root, 'single2.test.js', "require('node:test')('s2', () => {});\n");

  const makeFakeChild = (tap) => {
    const child = new EventEmitter();
    child.pid = 10_000 + Math.floor(Math.random() * 1000);
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => true;
    const timer = setTimeout(() => {
      child.stdout.emit('data', tap);
      child.exitCode = 0;
      child.emit('close', 0, null);
    }, 150);
    timer.unref?.();
    return child;
  };
  const tapFor = (name) => `TAP version 13\n1..1\nok 1 - ${name}\n  ---\n  duration_ms: 1\n  ...\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1\n`;
  const bundleTap = [
    'TAP version 13',
    '# Subtest: member1.test.js',
    '    ok 1 - inner pass',
    '    1..1',
    'ok 1 - member1.test.js',
    '  ---',
    '  duration_ms: 1',
    '  type: suite',
    '  ...',
    '# Subtest: member2.test.js',
    '    not ok 1 - inner assertion',
    '    1..1',
    'not ok 2 - member2.test.js',
    '  ---',
    '  duration_ms: 1',
    '  type: suite',
    '  ...',
    '1..2',
    '# tests 2',
    '# suites 2',
    '# pass 1',
    '# fail 1',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '# duration_ms 2',
    '',
  ].join('\n');

  let fsEventCount = 0;
  const countedOps = ['mkdirSync', 'writeFileSync', 'renameSync', 'rmSync', 'readdirSync', 'copyFileSync'];
  const countingFs = {};
  for (const op of countedOps) countingFs[op] = (...args) => { fsEventCount += 1; return fs[op](...args); };
  for (const key of Object.getOwnPropertyNames(fs)) {
    if (!(key in countingFs) && typeof fs[key] === 'function') countingFs[key] = fs[key].bind(fs);
  }

  const registry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json'), fsImpl: countingFs });
  const launcher = new TestProcessLauncher({
    scheduler: new TestResourceScheduler({ maxConcurrent: 4 }),
    registry,
    fsImpl: countingFs,
    heartbeatIntervalMs: 5,
    spawnImpl(command, args) {
      const last = args[args.length - 1];
      if (last.includes('bundle-entry.js')) return makeFakeChild(bundleTap);
      if (last.includes('member2')) return makeFakeChild(tapFor('member2.test.js'));
      if (last.includes('single1')) return makeFakeChild(tapFor('single1.test.js'));
      if (last.includes('single2')) return makeFakeChild(tapFor('single2.test.js'));
      return makeFakeChild(tapFor('unknown'));
    },
  });

  try {
    const result = await launcher.runSuite({
      project: 'ctm',
      rootDir: root,
      runRoot,
      lane: 'unit',
      mode: 'development',
      files: [
        { bundle: { id: 'b1', files: ['member1.test.js', 'member2.test.js'] } },
        { file: single1, resources: ['pure'] },
        { file: single2, resources: ['pure'] },
      ],
      baseEnv: { PATH: process.env.PATH },
      tree: 'a'.repeat(40),
      artifactDigest: 'b'.repeat(64),
    });
    // Sanity: the scenario ran the mix the case claims to measure (a real rerun
    // happened, member2's FAIL synthetic attempt 1 triggered a second real
    // attempt through _runAttempt, same as a non-bundled retry).
    const member2Row = result.tests.find((row) => row.file === 'member2.test.js');
    assert.equal(member2Row.attempts.length, 2, 'member2 should have reran once');
    assert.equal(result.tests.length, 4, 'bundle(2 members) + 2 singles = 4 result rows');
    assert.ok(
      fsEventCount <= 155,
      `expected <=155 fs events (>=80% below the 771-event earlier baseline), got ${fsEventCount}`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
// Everything between the scheduler grant and the release
// used to sit outside any try -- persistDiagnosticReports' mkdirSync on the
// PERSISTENT reports path in particular runs after the last `finally`, so an
// ENOSPC/EROFS/ENOTDIR there propagated out of _runAttempt with the lease (and,
// in broker mode, its host-wide slot dir, still stamped with a LIVE pid) never
// released: host capacity permanently reduced for every other gate.
test('a throw on the diagnostic-reports path still releases the lease and the broker slot', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-f1-release-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const file = writeFixture(root, 'hang.test.js', "require('node:test')('hangs', async () => { await new Promise(() => {}); });\n");
  const persistentMarker = path.join('tests', '.results', 'reports');
  let mkdirThrows = 0;
  const throwingFs = Object.create(fs);
  throwingFs.mkdirSync = (target, ...rest) => {
    if (String(target).includes(persistentMarker)) {
      mkdirThrows += 1;
      const error = new Error('no space left on device');
      error.code = 'ENOSPC';
      throw error;
    }
    return fs.mkdirSync(target, ...rest);
  };
  // The child is a fake that never writes a real --report-on-signal file, so
  // stand one in: persistDiagnosticReports only builds the persistent path when
  // the temp reports dir has at least one .json in it.
  throwingFs.readdirSync = (target, ...rest) => {
    if (String(target).includes(path.join('run', 'reports'))) return ['report.1.json'];
    return fs.readdirSync(target, ...rest);
  };
  const broker = makeCountingBroker();
  const scheduler = new TestResourceScheduler({ maxConcurrent: 1, slotBroker: broker });
  const registry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') });
  const launcher = new TestProcessLauncher({
    scheduler,
    registry,
    fsImpl: throwingFs,
    heartbeatIntervalMs: 5,
    spawnImpl: () => makeHangingChild(779_001),
    execFileImpl: makeCpuExecFile({ 779001: 0.01 }),
    sampleIdleCoresImpl: async () => 0.5,
    loadavgImpl: () => [0, 0, 0], // The host load half of the starved test is injected too
  });
  try {
    await assert.rejects(
      launcher.runSuite({
        project: 'memda', rootDir: root, runRoot, lane: 'integration', mode: 'release',
        files: [{ file, resources: ['pure'] }], baseEnv: { PATH: process.env.PATH },
        processTimeoutMs: 200, /* timing-keep: one-sided; the fake first child hangs forever and every fake rerun closes on nextTick, before any timer */
        tree: 'c'.repeat(40), artifactDigest: 'd'.repeat(64),
      }),
      /ENOSPC|no space left/,
    );
    assert.equal(mkdirThrows, 1, 'the injected failure must have fired on the persistent reports path');
    assert.equal(scheduler.snapshot().active.length, 0, 'the scheduler lease must not stay active forever');
    assert.equal(broker.held(), 0, 'the host-wide broker slot must go back on ANY throw');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
// The per-attempt idle sample called the MODULE-level
// sampleIdleCores (ignoring the injected sampleIdleCoresImpl) and re-ran a real
// 200ms sample per attempt, inside the granted lease -- ~21s of pure sampling
// wall on a 1,185-file lane, with a host slot held idle for each 200ms. It now
// goes through this.sampleIdleCoresImpl and is memoised per launcher exactly
// like _cachedForeignTestProcs().
test('the per-attempt idle sample uses the injected sampler and is memoised per launcher', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-f3-idle-memo-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const files = ['a', 'b', 'c'].map((name) => writeFixture(root, `${name}.test.js`, `require('node:test')('${name}', () => {});\n`));
  const registry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') });
  const idleSamples = [];
  const launcher = new TestProcessLauncher({
    // maxConcurrent 1: the three attempts are strictly serial, so an
    // un-memoised real sampler would cost 3 x 200ms of wall on its own.
    scheduler: new TestResourceScheduler({ maxConcurrent: 1 }),
    registry,
    heartbeatIntervalMs: 5,
    spawnImpl: () => {
      const child = new EventEmitter();
      child.pid = 778_100 + idleSamples.length;
      child.exitCode = null;
      child.signalCode = null;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => true;
      process.nextTick(() => {
        child.stdout.emit('data', Buffer.from([
          'TAP version 13', 'ok 1 - a', '1..1', '# tests 1', '# suites 0', '# pass 1',
          '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 1.0', '',
        ].join('\n')));
        child.exitCode = 0;
        child.emit('close', 0, null);
      });
      return child;
    },
    execFileImpl: makeCpuExecFile({ 778100: 1 }),
    sampleIdleCoresImpl: async (opts) => { idleSamples.push(opts && opts.sampleMs); return 7; },
    loadavgImpl: () => [0, 0, 0], // The host load half of the starved test is injected too
  });
  try {
    const result = await launcher.runSuite({
      project: 'memda', rootDir: root, runRoot, lane: 'unit', mode: 'release',
      files: files.map((file) => ({ file, resources: ['pure'] })),
      baseEnv: { PATH: process.env.PATH },
      tree: 'c'.repeat(40), artifactDigest: 'd'.repeat(64),
    });
    assert.equal(result.verdict, 'PASS');
    assert.equal(result.tests.length, 3);
    assert.deepEqual(idleSamples, [200], 'ONE idle sample, taken through the INJECTED impl, shared by all three attempts');
    for (const row of result.tests) assert.equal(row.attempts[0].hostIdleCores, 7, 'the recorded sample is the injected one');
    // No wall-clock bound here: the single injected sample above already
    // proves no attempt paid a real 200 ms sample, and a 400 ms ceiling was
    // itself exceeded under host load in the pre-commit gate.
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
// `starved` used to be decided from CPU alone, so a
// process blocked on a lock / a never-resolving promise / a dead socket (~0
// CPU) was ALWAYS "starved" -- on a completely idle host -- and its FLAKY
// verdict was silently converted to PASS with a ledger row excluded from the
// recurrence report. It now requires corroborating host evidence: the idle
// sample taken at the kill must itself be below starvedRerunIdleCores.
test('a low-CPU kill on an IDLE host is NOT starved -- a plain timeout, FLAKY on a passing rerun', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-f4-idle-host-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const file = writeFixture(root, 'hang.test.js', "require('node:test')('hangs', async () => { await new Promise(() => {}); });\n");
  const registry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') });
  let attempt = 0;
  const launcher = new TestProcessLauncher({
    scheduler: new TestResourceScheduler({ maxConcurrent: 1 }),
    registry,
    heartbeatIntervalMs: 5,
    spawnImpl: () => {
      attempt += 1;
      if (attempt === 1) return makeHangingChild(779_101);
      const child = new EventEmitter();
      child.pid = 779_102;
      child.exitCode = null;
      child.signalCode = null;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => true;
      process.nextTick(() => {
        child.stdout.emit('data', Buffer.from([
          'TAP version 13', 'ok 1 - a', '1..1', '# tests 1', '# suites 0', '# pass 1',
          '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 1.0', '',
        ].join('\n')));
        child.exitCode = 0;
        child.emit('close', 0, null);
      });
      return child;
    },
    execFileImpl: makeCpuExecFile({ 779101: 0.1 }),
    // 8 idle cores at the kill: nothing was competing for the CPU this child
    // did not use, so this is a hang, not starvation.
    sampleIdleCoresImpl: async () => 8,
    loadavgImpl: () => [0, 0, 0], // The host load half of the starved test is injected too
  });
  try {
    const result = await launcher.runSuite({
      project: 'memda', rootDir: root, runRoot, lane: 'integration', mode: 'development',
      files: [{ file, resources: ['pure'], attempts: 2 }], baseEnv: { PATH: process.env.PATH },
      processTimeoutMs: 1_000, /* timing-keep: one-sided; the fake child hangs forever, so this kill budget is the subject */
      tree: 'c'.repeat(40), artifactDigest: 'd'.repeat(64),
    });
    const first = result.tests[0].attempts[0];
    assert.equal(first.timedOut, true, 'still a timeout, exactly as before');
    assert.equal(first.cpuSecondsAtKill, 0.1, 'sanity: the CPU half of the test alone WOULD have said starved');
    assert.equal(first.idleCoresAtKill, 8, 'the corroborating idle sample is recorded on the row');
    assert.equal(first.starved, false, 'an idle host means no starvation to attribute');
    assert.equal(result.tests[0].verdict, 'FLAKY', 'timeout-then-pass on an idle host stays FLAKY');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('a post-test-stall kill compares the CPU DELTA over the grace window -- 10.00s -> 10.05s of a 1,000ms grace is starved', async () => {
  const { attempt, calls, rssQueries } = await runPostTestStall({ label: 'delta-starved', cpuSequence: [10.0, 10.05], idleCores: 0.5 });
  assert.equal(attempt.postTestStall, true);
  assert.equal(attempt.budgetMs, 1_000, 'the budget that fired is the grace window');
  assert.equal(attempt.cpuSecondsAtGraceArm, 10.0, 'the CPU sample taken when the grace was armed is carried on the row');
  assert.equal(attempt.cpuSecondsAtKill, 10.05);
  assert.equal(attempt.starved, true, '0.05s of CPU across a 1,000ms grace, on a busy host, is starvation');
  assert.equal(calls.length, 4, 'one foreign census + one grace-arm sample + one kill CPU sample + one kill process-tree sample');
  // The usage sampler's own RSS read went through this SAME seam without being
  // counted in `calls`, so the exact CPU sequence above is untouched by it.
  assert.ok(rssQueries.length >= 1, `the RSS read rode this seam without consuming the CPU sequence: ${JSON.stringify(rssQueries)}`);
});
test('the same kill with 0.5s of CPU across the same 1,000ms grace is NOT starved', async () => {
  const { attempt } = await runPostTestStall({ label: 'delta-not-starved', cpuSequence: [10.0, 10.5], idleCores: 0.5 });
  assert.equal(attempt.postTestStall, true);
  assert.equal(attempt.cpuSecondsAtGraceArm, 10.0);
  assert.equal(attempt.cpuSecondsAtKill, 10.5);
  assert.equal(attempt.starved, false, '0.5s of CPU across a 1,000ms grace is half the window -- the child was running');
});
test('external result receipts retain output artifacts after runRoot cleanup', async () => {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'launcher-output-retain-')),runRoot=path.join(root,'run'),receiptDir=path.join(root,'receipts');fs.mkdirSync(runRoot);fs.mkdirSync(receiptDir);const file=writeFixture(root,'pass.test.js',"require('node:test')('passes',()=>console.log('durable-output'));\n");
 try { const result=await new TestProcessLauncher({scheduler:new TestResourceScheduler({maxConcurrent:1})}).runSuite({project:'ctm',rootDir:root,runRoot,lane:'unit',files:[{file,resources:['pure']}],baseEnv:{PATH:process.env.PATH},tree:'a'.repeat(40),artifactDigest:'b'.repeat(64),resultPath:path.join(receiptDir,'result.json')}); const a=result.tests[0].attempts[0];fs.rmSync(runRoot,{recursive:true,force:true});assert.ok(fs.existsSync(a.outputPath));assert.equal(fs.readFileSync(a.outputPath,'utf8').includes('durable-output'),true);assert.equal(require('node:crypto').createHash('sha256').update(fs.readFileSync(a.outputPath)).digest('hex'),a.outputDigest); } finally {fs.rmSync(root,{recursive:true,force:true});}
});
test('file lease descriptor lets a nested project runner complete without a second host reservation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-nested-reservation-'));
  const runRoot = path.join(root, 'run');
  const slotDir = path.join(root, 'slots');
  fs.mkdirSync(runRoot);
  const innerTests = path.join(root, 'inner-project', 'tests');
  fs.mkdirSync(innerTests, { recursive: true });
  fs.writeFileSync(path.join(innerTests, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(innerTests, 'quarantine.json'), JSON.stringify({ entries: [] }));
  fs.writeFileSync(path.join(innerTests, 'inner.test.js'), "require('node:test')('inner completes', () => {});\n");
  const adapter = path.join(__dirname, '..', 'tools', 'test-runner-adapter.js');
  const outer = writeFixture(root, 'outer.test.js', `
    const assert = require('node:assert/strict');
    const path = require('node:path');
    const test = require('node:test');
    const { runProjectTestFiles } = require(${JSON.stringify(adapter)});
    test('nested adapter uses the file reservation', async () => {
      const projectRoot = ${JSON.stringify(path.join(root, 'inner-project'))};
      const receipt = await runProjectTestFiles({
        project: 'ctm', projectRoot, repoRoot: projectRoot, files: ['tests/inner.test.js'], concurrency: 1,
        runRoot: path.join(projectRoot, 'run'), resultPath: path.join(projectRoot, 'result.json'), timingsPath: path.join(projectRoot, 'timings.json'),
        tree: 'a'.repeat(40), quiet: true, baseEnv: process.env,
      });
      assert.equal(receipt.exitCode, 0, JSON.stringify(receipt.result));
    });
  `);
  const broker = new HostSlotBroker({ dir: slotDir, capacity: 2, owner: { pid: process.pid, ppid: process.ppid, worktree: root, phase: 'outer-file' }, sampleMs: 1 });
  const scheduler = new TestResourceScheduler({ maxConcurrent: 1, slotBroker: broker });
  const launcher = new TestProcessLauncher({ scheduler, heartbeatIntervalMs: 5 });
  try {
    const result = await launcher.runSuite({
      project: 'ctm', rootDir: root, runRoot, lane: 'integration', mode: 'development',
      files: [{ file: outer, resources: ['pure'], resource: { cpuSlots: 2, memoryBytes: 1024 * 1024 * 1024 } }],
      baseEnv: { PATH: process.env.PATH },
      tree: 'a'.repeat(40), artifactDigest: 'b'.repeat(64),
    });
    assert.equal(result.verdict, 'PASS', JSON.stringify(result.tests[0], null, 2));
    assert.equal(HostSlotBroker.inspect(slotDir).filter((row) => row.alive).length, 0, 'physical slots released after nested completion');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('detached helper retains registry and signal forwarding through exit until close', async () => {
  const child = new EventEmitter(); child.pid = 4242;
  const calls = []; const registry = { register: (row) => calls.push(['register', row.id]), markSpawned: (id, pid) => calls.push(['spawned', id, pid]), finish: (id) => calls.push(['finish', id]) };
  const before = getEventListeners(process, 'SIGTERM').length;
  const pending = spawnDetachedWithSignalForwarding('fake', [], { spawnImpl: () => child, registry, registryEntry: { id: 'child' } });
  let settled = false; pending.then(() => { settled = true; });
  child.emit('exit', 0, null);
  await Promise.resolve();
  assert.equal(settled, false, 'exit alone must not release a descendant-output-owning reservation');
  assert.equal(calls.some((row) => row[0] === 'finish'), false);
  assert.equal(getEventListeners(process, 'SIGTERM').length, before + 1);
  child.emit('close', 0, null);
  await pending;
  assert.equal(settled, true);
  assert.deepEqual(calls.map((row) => row[0]), ['register', 'spawned', 'finish']);
  assert.equal(getEventListeners(process, 'SIGTERM').length, before);
});
test('detached helper defers error and mark failure completion until close', async () => {
  for (const mode of ['error', 'mark']) {
    const child = new EventEmitter(); child.pid = null;
    const calls = [];
    const registry = {
      register() {},
      markSpawned() { if (mode === 'mark') throw new Error('mark failed'); },
      finish() { calls.push('finish'); },
    };
    const pending = spawnDetachedWithSignalForwarding('fake', [], { spawnImpl: () => child, registry, registryEntry: { id: mode } });
    let settled = false; pending.then(() => { settled = true; });
    if (mode === 'error') child.emit('error', new Error('spawn event failed'));
    await Promise.resolve();
    assert.equal(settled, false, `${mode} must remain owned until close`);
    assert.deepEqual(calls, []);
    child.emit('close', null, null);
    const result = await pending;
    assert.ok(result.error, mode);
    assert.deepEqual(calls, ['finish']);
  }
});
test('private native file completion cannot publish an unsaved suite receipt', async (t) => {
  for (const failing of [false, true]) {
    const world = publicationWorld(t, 'private', failing); const records = [];
    const launcher = new TestProcessLauncher({ scheduler: new TestResourceScheduler({ maxConcurrent: 1 }), resultCache: { lookup: () => null, record: (...args) => records.push(args) } });
    const row = await launcher._runFile({ ...world.options, fileSpec: world.options.files[0], suiteId: 'private-publication-control', fileTimeoutMs: 300000 });
    assertPublicationNative(row, failing);
    assert.equal(fs.existsSync(world.resultPath), false);
    assert.deepEqual(records, [], 'private native completion owns no persisted suite source row');
  }
});
test('cache record follows native completion and reads the matching persisted source row', async (t) => {
  for (const failing of [false, true]) {
    for (const cacheWriteFault of [false, true]) {
      const world = publicationWorld(t, 'order', failing); const events = []; const observed = []; let completed;
      const launcher = new TestProcessLauncher({ scheduler: new TestResourceScheduler({ maxConcurrent: 1 }),
        onFileComplete(row) { events.push('native-complete'); completed = JSON.parse(JSON.stringify(row)); assert.equal(observed.length, 0, 'progress remains before cache publication'); },
        resultCache: { lookup: () => null, record(digest, cacheRow) {
          events.push('cache-record');
          try { observed.push({ digest, cacheRow, source: JSON.parse(fs.readFileSync(cacheRow.receiptPath, 'utf8')) }); }
          catch (error) { observed.push({ digest, cacheRow, sourceError: error.code || error.message }); }
          if (cacheWriteFault) throw Object.assign(new Error('controlled cache sink EIO'), { code: 'EIO' });
        } },
      });
      const result = await launcher.runSuite(world.options);
      assertPublicationNative(result.tests[0], failing);
      assert.deepEqual(events, ['native-complete', 'cache-record']);
      assert.equal(observed.length, 1);
      assert.equal(observed[0].sourceError, undefined);
      assert.equal(validateTestResult(observed[0].source).ok, true);
      assert.equal(observed[0].cacheRow.receiptPath, world.resultPath);
      assert.equal(observed[0].cacheRow.tree, observed[0].source.tree);
      assert.equal(observed[0].cacheRow.verdict, result.tests[0].verdict);
      assert.deepEqual(observed[0].source.tests, [completed]);
      assert.deepEqual(observed[0].source.tests, JSON.parse(JSON.stringify(result.tests)));
      assert.equal(result.verdict, failing ? 'FAIL' : 'PASS', 'cache sink errors remain diagnostic-only');
    }
  }
});
test('exact source write or rename EIO after qualified native PASS or FAIL publishes no cache row', async (t) => {
  const originalWrite = fs.writeFileSync; const originalRename = fs.renameSync;
  try {
    for (const failing of [false, true]) {
      for (const fault of ['write', 'rename']) {
        const world = publicationWorld(t, fault, failing); const records = []; let completed; let faultCount = 0; let sourceError;
        const tempPath = `${world.resultPath}.${process.pid}.tmp`;
        fs.writeFileSync = function(target, ...args) { if (fault === 'write' && target === tempPath) { faultCount += 1; throw Object.assign(new Error('controlled source write EIO'), { code: 'EIO' }); } return originalWrite.call(this, target, ...args); };
        fs.renameSync = function(from, to, ...args) { if (fault === 'rename' && from === tempPath && to === world.resultPath) { faultCount += 1; throw Object.assign(new Error('controlled source rename EIO'), { code: 'EIO' }); } return originalRename.call(this, from, to, ...args); };
        const launcher = new TestProcessLauncher({ scheduler: new TestResourceScheduler({ maxConcurrent: 1 }), onFileComplete(row) { completed = row; }, resultCache: { lookup: () => null, record: (...args) => records.push(args) } });
        await assert.rejects(launcher.runSuite(world.options), error => { sourceError = { code: error.code, message: error.message }; return error.code === 'EIO' && error.message === `controlled source ${fault} EIO`; });
        fs.writeFileSync = originalWrite; fs.renameSync = originalRename;
        assertPublicationNative(completed, failing);
        assert.equal(faultCount, 1);
        assert.equal(fs.existsSync(world.resultPath), false);
        if (fault === 'rename') assert.equal(JSON.parse(fs.readFileSync(tempPath, 'utf8')).tests[0].verdict, completed.verdict, 'complete temp bytes are not a published source receipt');
        assert.deepEqual(records, []);
      }
    }
  } finally { fs.writeFileSync = originalWrite; fs.renameSync = originalRename; }
});
test('throwing or semantic native progress callbacks cannot publish mismatching source rows', async (t) => {
  for (const failing of [false, true]) {
    const world = publicationWorld(t, 'callback', failing); const records = []; let completed; let failure;
    const sentinel = new Error('controlled native progress callback failure');
    const launcher = new TestProcessLauncher({ scheduler: new TestResourceScheduler({ maxConcurrent: 1 }), onFileComplete(row) { completed = row; throw sentinel; }, resultCache: { lookup: () => null, record: (...args) => records.push(args) } });
    await assert.rejects(launcher.runSuite(world.options), error => { failure = error; return error === sentinel; });
    assertPublicationNative(completed, failing);
    assert.equal(failure.receipt.harnessFailure.message, sentinel.message);
    // Supersession ("Internal launcher observer"): a genuinely
    // completed row is retained by the internal completion observer BEFORE the user
    // callback runs, so a THROWING progress callback can no longer erase the native
    // evidence from the partial receipt. The matching-native-semantic fingerprint /
    // cache restriction is preserved: a callback that threw still publishes nothing.
    assert.deepEqual(failure.receipt.tests, [completed], 'the retained completed row survives a throwing progress callback');
    const source = JSON.parse(fs.readFileSync(world.resultPath, 'utf8'));
    assert.deepEqual(source.tests, [completed], 'the durable partial receipt keeps the same retained row');
    assert.deepEqual(records, [], 'a throwing callback still publishes no cache row');
  }
  for (const failing of [false, true]) {
    for (const mutation of ['exit-code', 'attempt-verdict', 'attempt-exit-code', 'attempt-records', 'terminal-summary', 'output-digest', 'reasons', 'skips', 'quarantined', 'verdict', 'file', 'cleanup', 'metadata']) {
      const world = publicationWorld(t, `callback-${mutation}`, failing); const records = []; let native;
      const launcher = new TestProcessLauncher({ scheduler: new TestResourceScheduler({ maxConcurrent: 1 }),
        onFileComplete(row) {
          native = JSON.parse(JSON.stringify(row));
          if (mutation === 'exit-code') row.exitCode = failing ? 0 : 1;
          else if (mutation === 'attempt-verdict') row.attempts[0].verdict = failing ? 'PASS' : 'FAIL';
          else if (mutation === 'attempt-exit-code') row.attempts[0].exitCode = failing ? 0 : 1;
          else if (mutation === 'attempt-records') row.attempts[0].records[0].ok = failing;
          else if (mutation === 'terminal-summary') row.attempts[0].terminalSummaryComplete = false;
          else if (mutation === 'output-digest') row.attempts[0].outputDigest = 'f'.repeat(64);
          else if (mutation === 'reasons') row.reasons.push('callback changed native reason');
          else if (mutation === 'skips') row.skips.push({ id: 'callback-skip', test: 'callback skip' });
          else if (mutation === 'quarantined') row.quarantined.push({ file: row.file, test: 'callback quarantine' });
          else if (mutation === 'verdict') row.verdict = failing ? 'PASS' : 'FAIL';
          else if (mutation === 'file') row.file = 'tests-integration/different-file.test.js';
          else if (mutation === 'cleanup') row.attempts[0].cleanup.fixture.ok = false;
          else row.progressNote = 'nonsemantic progress metadata';
        },
        resultCache: { lookup: () => null, record(digest, cacheRow) { records.push({ digest, cacheRow, source: JSON.parse(fs.readFileSync(cacheRow.receiptPath, 'utf8')) }); } },
      });
      const result = await launcher.runSuite(world.options);
      assertPublicationNative(native, failing);
      const source = JSON.parse(fs.readFileSync(world.resultPath, 'utf8'));
      assert.deepEqual(source.tests, JSON.parse(JSON.stringify(result.tests)), 'callback outcome semantics are preserved');
      assert.equal(records.length, mutation === 'metadata' ? 1 : 0, 'only matching complete native semantic facts can publish; nonsemantic row metadata remains allowed');
      if (mutation === 'metadata') assert.equal(records[0].source.tests[0].progressNote, 'nonsemantic progress metadata');
    }
  }
});
test('complete native rows publish after truthful partial root, admission, and harness receipts', async (t) => {
  for (const failing of [false, true]) {
    for (const fault of ['root', 'admission', 'harness']) {
      const world = publicationWorld(t, `partial-${fault}`, failing); const observed = []; let complete;
      const second = writeFixture(world.root, 'tests-integration/b-never-qualified.test.js', "require('node:test')('never qualified', () => {});\n");
      let releaseFirst; const firstCompleted = new Promise(resolve => { releaseFirst = resolve; });
      const scheduler = new TestResourceScheduler({ maxConcurrent: 1 }); let acquireCount = 0;
      const sentinel = new Error(`controlled partial ${fault}`); if (fault === 'admission') sentinel.code = 'TEST_RESOURCE_ADMISSION_TIMEOUT';
      const controlledScheduler = { async acquire(options) { if (++acquireCount > 1) { await firstCompleted; if (fault !== 'root') throw sentinel; } return scheduler.acquire(options); }, snapshot: () => scheduler.snapshot(), inFlightCount: () => scheduler.inFlightCount() };
      const launcher = new TestProcessLauncher({ scheduler: controlledScheduler,
        onFileComplete(row) { complete = JSON.parse(JSON.stringify(row)); if (fault === 'root') fs.rmSync(world.root, { recursive: true, force: true }); releaseFirst(); },
        resultCache: { lookup: () => null, record(digest, cacheRow) { try { observed.push({ digest, cacheRow, source: JSON.parse(fs.readFileSync(cacheRow.receiptPath, 'utf8')) }); } catch (error) { observed.push({ digest, cacheRow, sourceError: error.code || error.message }); } } },
      });
      const options = { ...world.options, files: [...world.options.files, { file: second, resources: ['pure'], attempts: 1, cache: { eligible: true, digest: 'd'.repeat(64) } }] };
      let result;
      if (fault === 'root') result = await launcher.runSuite(options);
      else await assert.rejects(launcher.runSuite(options), error => { result = error.receipt; return error === sentinel; });
      assertPublicationNative(result.tests[0], failing);
      assert.equal(result.tests.length, 1);
      assert.deepEqual(result.tests, [complete]);
      if (fault === 'root') { assert.ok(result.infraFailure); assert.equal(result.verdict, failing ? 'FAIL' : 'INCONCLUSIVE'); }
      else assert.equal(result[fault === 'admission' ? 'admissionFailure' : 'harnessFailure'].message, sentinel.message);
      assert.equal(observed.length, 1, 'only the completed qualified native row can publish');
      assert.equal(observed[0].sourceError, undefined);
      assert.deepEqual(observed[0].source, JSON.parse(fs.readFileSync(world.resultPath, 'utf8')));
      assert.deepEqual(observed[0].source.tests, [complete]);
      assert.equal(observed[0].digest, 'a'.repeat(64));
    }
  }
});
test('a CHANGED file runs once, records PASS, and a second run against the same digest reports a CACHED row and spawns no child (meta-test counts spawns)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-cache-hit-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const counter = path.join(root, 'native-executions');
  const file = writeFixture(root, 'pass.test.js', "require('node:test')('passes', () => { require('node:fs').appendFileSync(" + JSON.stringify(counter) + ", 'execution\\n'); });\n");
  const cacheDir = makeCacheDir();
  const digest = 'a'.repeat(64);
  let spawnCount = 0;
  const realSpawn = require('node:child_process').spawn;
  try {
    // First run: no cache row yet -> spawns for real, records PASS.
    const registry1 = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children-1.json') });
    const launcher1 = new TestProcessLauncher({
      scheduler: new TestResourceScheduler({ maxConcurrent: 1 }),
      registry: registry1,
      spawnImpl(...args) { spawnCount += 1; return realSpawn(...args); },
      resultCache: {
        lookup: (d, options) => resultCacheLib.lookup(d, { ...options, dir: cacheDir }),
        record: (d, row) => resultCacheLib.record(d, row, { dir: cacheDir }),
      },
    });
    const result1 = await launcher1.runSuite({
      project: 'ctm', rootDir: root, runRoot, lane: 'unit', mode: 'development',
      files: [{ file, resources: ['pure'], attempts: 3, changedTest: true, cache: { eligible: true, digest } }],
      baseEnv: { PATH: process.env.PATH },
      tree: 'a'.repeat(40), artifactDigest: 'b'.repeat(64),
      resultPath: path.join(root, 'first-result.json'),
    });
    assert.equal(result1.verdict, 'PASS');
    assert.equal(spawnCount, 1);
    assert.equal(fs.readFileSync(counter, 'utf8'), 'execution\n');
    assert.equal(result1.tests[0].digest, digest);
    // A changed file's marker is attribution, not repetition: exactly one
    // execution, marked as the changed-test first-attempt validation.
    assert.equal(result1.tests[0].attempts.length, 1);
    assert.equal(result1.tests[0].attempts[0].changedTestValidation, true);
    assert.equal(result1.cachedCount, 0);
    assert.ok(resultCacheLib.lookup(digest, { dir: cacheDir }));

    // Second run: same digest -> cache hit, ZERO spawns, CACHED row.
    const registry2 = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children-2.json') });
    const launcher2 = new TestProcessLauncher({
      scheduler: new TestResourceScheduler({ maxConcurrent: 1 }),
      registry: registry2,
      spawnImpl(...args) { spawnCount += 1; return realSpawn(...args); },
      resultCache: {
        lookup: (d, options) => resultCacheLib.lookup(d, { ...options, dir: cacheDir }),
        record: (d, row) => resultCacheLib.record(d, row, { dir: cacheDir }),
      },
    });
    const result2 = await launcher2.runSuite({
      project: 'ctm', rootDir: root, runRoot, lane: 'unit', mode: 'development',
      files: [{ file, resources: ['pure'], attempts: 3, changedTest: true, cache: { eligible: true, digest } }],
      baseEnv: { PATH: process.env.PATH },
      tree: 'a'.repeat(40), artifactDigest: 'b'.repeat(64),
      resultPath: path.join(root, 'second-result.json'),
    });
    assert.equal(spawnCount, 1, 'the second run must spawn ZERO additional children');
    assert.equal(fs.readFileSync(counter, 'utf8'), 'execution\n', 'the native body did not execute again');
    assert.equal(result2.verdict, 'PASS');
    assert.equal(result2.cachedCount, 1);
    assert.equal(result2.tests[0].verdict, 'CACHED');
    assert.equal(result2.tests[0].cached, true);
    assert.equal(result2.tests[0].attempts.length, 1);
    assert.equal(result2.tests[0].attempts[0].verdict, 'CACHED');
    assert.equal(validateTestResult(result2).ok, true, JSON.stringify(validateTestResult(result2).errors));
    const { validateCachedResultEvidence } = require('../tools/test-result-schema');
    const snapshot = JSON.parse(fs.readFileSync(result2.tests[0].source, 'utf8'));
    assert.equal(snapshot.cacheEvidence.sourceReceiptPath, result1.resultPath);
    assert.equal(snapshot.cacheEvidence.consumerReceiptPath, result2.resultPath);
    assert.equal(snapshot.tests.length, 1);
    assert.equal(snapshot.tests[0].attempts[0].attempt, 1);
    assert.equal(snapshot.tests[0].attempts[0].exitCode, 0);
    assert.deepEqual(validateCachedResultEvidence(result2, { receiptPath: result2.resultPath }), { ok: true, errors: [] });
    fs.rmSync(result1.resultPath);
    fs.rmSync(result1.tests[0].attempts[0].outputPath);
    assert.deepEqual(validateCachedResultEvidence(result2, { receiptPath: result2.resultPath }), { ok: true, errors: [] },
      'the current proof survives deletion of the original producer');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});
test('cross-worktree evidence is owned; unavailable or legacy sources rerun and noCache still executes', async () => {
  const world = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-cache-crosswt-')));
  const producerRoot = path.join(world, 'producer'), consumerRoot = path.join(world, 'consumer');
  fs.mkdirSync(producerRoot); fs.mkdirSync(consumerRoot);
  const cacheDir = path.join(world, 'private-cache'), counter = path.join(world, 'native-executions');
  const digest = 'c'.repeat(64);
  const code = "require('node:test')('passes', () => { require('node:fs').appendFileSync(" + JSON.stringify(counter) + ", 'execution\\n'); });\n";
  const producerFile = writeFixture(producerRoot, 'pass.test.js', code);
  const consumerFile = writeFixture(consumerRoot, 'pass.test.js', code);
  const { validateCachedResultEvidence } = require('../tools/test-result-schema');
  let spawned = 0;
  const cache = {
    lookup: (d, options) => resultCacheLib.lookup(d, { ...options, dir: cacheDir }),
    record: (d, row) => resultCacheLib.record(d, row, { dir: cacheDir }),
  };
  const execute = async (root, file, label, noCache = false, resultDir = root) => {
    const runRoot = path.join(root, 'run-' + label);
    const launcher = new TestProcessLauncher({
      scheduler: new TestResourceScheduler({ maxConcurrent: 1 }),
      registry: new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') }),
      spawnImpl(...args) { spawned += 1; return spawn(...args); },
      resultCache: cache, noCache,
    });
    return launcher.runSuite({
      project: 'ctm', rootDir: root, runRoot, lane: 'unit', mode: 'development',
      files: [{ file, resources: ['pure'], attempts: 1, cache: { eligible: true, digest } }],
      baseEnv: { PATH: process.env.PATH },
      tree: 'a'.repeat(40), artifactDigest: 'b'.repeat(64), resultPath: path.join(resultDir, label + '.json'),
    });
  };
  try {
    // A PRIVATE durable-producer directory (mode 0700) OUTSIDE producerRoot. The launcher
    // derives the per-attempt outputRoot from dirname(resultPath), so both the receipt and
    // the raw output of the first producer land here and must outlive the producer checkout.
    const durableProducer = path.join(world, 'durable-producer');
    fs.mkdirSync(durableProducer, { mode: 0o700 });
    assert.equal(fs.statSync(durableProducer).mode & 0o777, 0o700, 'the durable producer root is a private 0700 directory');
    // The cache key is an explicit fixture input: this tests evidence lifetime,
    // not the separate input-discovery authority. Both bodies are REAL children.
    // The producer's receipt/output live in the durable directory, not its checkout.
    const producer = await execute(producerRoot, producerFile, 'source', false, durableProducer);
    assertPublicationNative(producer.tests[0], false);
    assert.equal(producer.tests[0].digest, digest);
    assert.equal(spawned, 1);
    assert.equal(fs.readFileSync(counter, 'utf8'), 'execution\n');
    // Durable-evidence control: the producer's receipt and raw bytes are external to
    // producerRoot and must be exactly the bytes its attempt row already claims.
    const producerReceiptBytes = fs.readFileSync(producer.resultPath);
    const producerRawBytes = fs.readFileSync(producer.tests[0].attempts[0].outputPath);
    assert.ok(producer.resultPath.startsWith(durableProducer + path.sep));
    assert.ok(producer.tests[0].attempts[0].outputPath.startsWith(durableProducer + path.sep));
    assert.equal(JSON.parse(producerReceiptBytes.toString('utf8')).verdict, 'PASS');
    assert.equal(producerRawBytes.length, producer.tests[0].attempts[0].outputBytes);
    assert.equal(crypto.createHash('sha256').update(producerRawBytes).digest('hex'), producer.tests[0].attempts[0].outputDigest);
    fs.rmSync(producerRoot, { recursive: true, force: true });
    assert.deepEqual(fs.readFileSync(producer.resultPath), producerReceiptBytes, 'the durable receipt survived removal of the producer checkout');
    assert.deepEqual(fs.readFileSync(producer.tests[0].attempts[0].outputPath), producerRawBytes, 'the durable raw output survived removal of the producer checkout');
    const consumer = await execute(consumerRoot, consumerFile, 'hit');
    assert.equal(consumer.tests[0].verdict, 'CACHED');
    assert.equal(consumer.tests[0].attempts[0].attempt, 0);
    assert.equal(spawned, 1, 'the different-root consumer reused verified evidence');
    assert.equal(fs.readFileSync(counter, 'utf8'), 'execution\n');
    const snapshot = JSON.parse(fs.readFileSync(consumer.tests[0].source, 'utf8'));
    assert.equal(snapshot.cacheEvidence.sourceReceiptPath, producer.resultPath);
    assert.equal(snapshot.cacheEvidence.consumerReceiptPath, consumer.resultPath);
    assert.notEqual(consumer.tests[0].source, producer.resultPath);
    assert.deepEqual(validateCachedResultEvidence(consumer, { receiptPath: consumer.resultPath }), { ok: true, errors: [] });

    fs.rmSync(producer.resultPath);
    fs.rmSync(producer.tests[0].attempts[0].outputPath);
    assert.deepEqual(validateCachedResultEvidence(consumer, { receiptPath: consumer.resultPath }), { ok: true, errors: [] },
      'the consuming proof survives original producer deletion');
    const missing = await execute(consumerRoot, consumerFile, 'missing-source');
    assertPublicationNative(missing.tests[0], false);
    assert.equal(spawned, 2, 'missing producer evidence removes the optimization, never coverage');
    assert.equal(fs.readFileSync(counter, 'utf8'), 'execution\nexecution\n');

    const metadataPath = resultCacheLib.cachePathFor(digest, cacheDir);
    const legacy = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
    delete legacy.version; delete legacy.inputDigest;
    fs.writeFileSync(metadataPath, JSON.stringify(legacy));
    const legacyMiss = await execute(consumerRoot, consumerFile, 'legacy-source');
    assertPublicationNative(legacyMiss.tests[0], false);
    assert.equal(spawned, 3, 'legacy metadata cannot skip a real child');
    assert.equal(JSON.parse(fs.readFileSync(metadataPath, 'utf8')).version, 2);
    const forced = await execute(consumerRoot, consumerFile, 'no-cache', true);
    assertPublicationNative(forced.tests[0], false);
    assert.equal(spawned, 4, 'noCache bypasses even verified v2 evidence');
    assert.equal(fs.readFileSync(counter, 'utf8'), 'execution\n'.repeat(4));
  } finally {
    fs.rmSync(world, { recursive: true, force: true });
  }
});
