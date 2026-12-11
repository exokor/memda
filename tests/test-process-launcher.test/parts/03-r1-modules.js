'use strict';
const S = require('../state');
const pfakeTimers = require('./01-fake-timers');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const CACHE_E_SNAPSHOT_LANE = 'cache-source-file-snapshot';
const W8_PARENT_PID = 987_654;
const W8_NODE_CHILD_PID = 987_653;
const W8_NON_NODE_PID = 987_652;
const W8_NODE_GRANDCHILD_PID = 987_650;
const W8_FOREIGN_PID = 987_651;
const DIAG_PID_BASE = 986_400;
const DIAG_TICK_MS = 50;
const DIAG_STALL_GRACE_MS = 100;
const DIAG_REPORT_GRACE_MS = 200;
const DIAG_CANCEL_GRACE_MS = 100;
const DIAG_TERMINAL_GRACE_MS = 100;
const DIAG_RSS_ARGS = '-axo pid=,ppid=,rss=';
const DIAG_CPU_ARGS = '-axo pid,ppid,pgid,time,command';
const DIAG_TREE_ARGS = '-A -o pid=,ppid=,pgid=,stat=,etime=,command=';
const DIAG_CLOCK_START_MS = 1_790_000_000_000;
const DIAG_SAMPLE_BYTES = 'modelled sample fixture\n';



// ---------------------------------------------------------------------------
// Launcher lifetime: capability and authority.
//
// The scheduler's minted release-wait capability (which resolves the EXISTING ReleaseReceipt
// object, never a boolean) and the launcher's one bounded post-close cleanup wait. Synthetic
// authority + in-memory registry double + injected `ps`/idle/sleep seams + mocked
// setTimeout/setInterval + the writable `performance.now` seam: no child process, host port,
// server or database, and no wall-clock threshold.
// ---------------------------------------------------------------------------

function r1Modules() {
  return {
    performance: require('node:perf_hooks').performance,
    fixture: require('../../helpers/delegated-release-fixture.js'),
    schedulerModule: require('../../../tools/test-resource-scheduler.js'),
    delegation: require('../../../tools/test-slot-delegation.js'),
  };
}

// A ledger over the MOCKED global timers: every timer the code under test arms must either fire
// or be cleared, so a cleanup timer that survived an unwind is a visible pending row.
function r1TrackTimers() {
  const mockedSetTimeout = globalThis.setTimeout;
  const mockedClearTimeout = globalThis.clearTimeout;
  const mockedSetInterval = globalThis.setInterval;
  const mockedClearInterval = globalThis.clearInterval;
  const rows = [];
  let sequence = 0;
  const find = (handle) => rows.find((entry) => entry.handle === handle);
  const allocate = (kind, ms) => {
    const entry = { id: (sequence += 1), kind, ms, fired: false, cleared: false, handle: null };
    rows.push(entry);
    return entry;
  };
  globalThis.setTimeout = (fn, ms, ...rest) => {
    const entry = allocate('timeout', ms);
    entry.handle = mockedSetTimeout((...args) => { entry.fired = true; if (typeof fn === 'function') fn(...args); }, ms, ...rest);
    return entry.handle;
  };
  globalThis.clearTimeout = (handle) => {
    const entry = find(handle);
    if (entry) entry.cleared = true;
    return mockedClearTimeout(handle);
  };
  globalThis.setInterval = (fn, ms, ...rest) => {
    const entry = allocate('interval', ms);
    entry.handle = mockedSetInterval((...args) => { entry.fired = true; if (typeof fn === 'function') fn(...args); }, ms, ...rest);
    return entry.handle;
  };
  globalThis.clearInterval = (handle) => {
    const entry = find(handle);
    if (entry) entry.cleared = true;
    return mockedClearInterval(handle);
  };
  return {
    rows,
 // Ownership, not firing, decides an interval: it stays pending until it is EXPLICITLY cleared.
 // A one-shot is spent by its own firing, so it stops being pending at that point.
    pending: () => rows
      .filter((entry) => entry.cleared === false && (entry.kind === 'interval' || entry.fired === false))
      .map((entry) => ({ kind: entry.kind, ms: entry.ms })),
    restore() {
      globalThis.setTimeout = mockedSetTimeout;
      globalThis.clearTimeout = mockedClearTimeout;
      globalThis.setInterval = mockedSetInterval;
      globalThis.clearInterval = mockedClearInterval;
    },
  };
}

// The launcher signals through the module-level `safeKillTree` (there is no per-instance kill
// seam on `TestProcessLauncher`), so the only sanctioned way to observe signalling without ever
// reaching a real process is to stub `process.kill`. Nothing is delivered: calls are recorded.
function r1StubProcessKill() {
  const original = process.kill;
  const calls = [];
  process.kill = (pid, signal) => { calls.push([pid, signal]); return true; };
  return { calls, restore() { process.kill = original; } };
}

// A fake child: an EventEmitter with the two stdio emitters the launcher attaches to plus explicit
// exit facts. `process.kill` is stubbed by the rig, so no real PID is ever signalled.
function r1FakeChild() {
  const child = new S.EventEmitter();
  child.pid = 4242;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new S.EventEmitter();
  child.stderr = new S.EventEmitter();
  child.killCalls = [];
  child.kill = (signal) => { child.killCalls.push(signal); return true; };
  return child;
}

function r1RegistryDouble() {
  const calls = { register: 0, markSpawned: 0, heartbeat: 0, finish: 0, snapshot: 0 };
  const rows = new Map();
  return {
    calls,
    register(entry) { calls.register += 1; rows.set(entry.id, { ...entry }); },
    markSpawned() { calls.markSpawned += 1; },
    heartbeat(id) { calls.heartbeat += 1; return rows.has(id); },
    finish() { calls.finish += 1; },
    snapshot() {
      calls.snapshot += 1;
      return { generation: 'r1-generation', ownerPid: process.pid, ownerStart: 'r1-owner-start', children: [] };
    },
  };
}

function r1LauncherCase(t, options = {}) {
  const { callerController = null, spawnThrow = null, blockFromTryRun = null, fsFault = false } = options;
 // EXACT forwarding: an omitted/undefined `processTimeoutMs` must reach the launcher's OWN
 // resolver as absent (which resolves it to `fileTimeoutMs + 250`), so no caller-side default may
 // silently substitute a different budget. Every other case names its delay explicitly.
  const processTimeoutProvided = Object.prototype.hasOwnProperty.call(options, 'processTimeoutMs');
  const processTimeoutMs = options.processTimeoutMs;
  const { performance, fixture } = r1Modules();
  const world = fixture.createDelegatedReleaseWorld(t, { maxConcurrent: 1 });
  const clock = { now: 0 };
  const mockedTimers = t.mock.timers;
  mockedTimers.enable({ apis: ['setTimeout', 'setInterval'] });
  t.mock.method(performance, 'now', () => clock.now);
  const timers = r1TrackTimers();
  const kill = r1StubProcessKill();
  const child = r1FakeChild();
  const registry = r1RegistryDouble();
  const calls = { spawns: 0, ps: 0, idle: 0, closeFaults: 0 };
  let releaseReady = null;
  const started = new Promise((resolve) => { releaseReady = resolve; });
  const releaseFailures = [];
  const runRoot = path.join(world.tempRoot, 'run');
  const fsImpl = fsFault ? Object.create(fs) : fs;
  const realCloseSync = fs.closeSync;
  let ownedOutputFd = null;
  if (fsFault) {
    fsImpl.openSync = (target, ...rest) => {
      const fd = fs.openSync(target, ...rest);
      if (typeof target === 'string' && target.includes(`${path.sep}output${path.sep}`)) ownedOutputFd = fd;
      return fd;
    };
    fsImpl.closeSync = (fd) => {
      calls.closeFaults += 1;
 // The known owned descriptor is closed FOR REAL before the fixed synthetic fault is raised,
 // so this control never leaks a descriptor (and a retry cannot double-close it).
      if (fd === ownedOutputFd) {
        ownedOutputFd = null;
        realCloseSync.call(fs, fd);
      }
      throw Object.assign(new Error('r1 synthetic output-artifact close fault'), { code: 'R1_CLOSE_FAULT' });
    };
  }
  const launcher = new S.TestProcessLauncher({
    scheduler: world.scheduler,
    registry,
    fsImpl,
    spawnImpl() {
      calls.spawns += 1;
      if (spawnThrow !== null) throw spawnThrow;
      return child;
    },
    execFileImpl(file, args, options, callback) {
      calls.ps += 1;
      setImmediate(() => callback(null, 'PID  PPID PGID TIME     COMMAND\n'));
      return { on() {} };
    },
    sampleIdleCoresImpl: async () => { calls.idle += 1; return 8; },
    loadavgImpl: () => [0, 0, 0],
    sleepImpl: () => Promise.resolve(),
    terminalExitGraceMs: 100,
    resultCache: { lookup: () => null, record: () => {} },
  });
  const outcome = { row: null, error: null, rowSettled: false };
  const runOptions = {
    mode: 'development',
    project: 'ctm',
    rootDir: world.tempRoot,
    runRoot,
    outputRoot: runRoot,
    lane: 'unit',
    baseEnv: { PATH: process.env.PATH },
    fileSpec: { file: 'tests/r1-logical-release.test.js', attempts: 1 },
    fileTimeoutMs: 60_000,
    processTimeoutMs,
    signal: callerController?.signal ?? null,
    quarantineIndex: null,
    suiteId: 'r1-logical-release',
    onReleaseFailure: () => { releaseFailures.push('release-failure'); },
    onStarted: () => {
      if (blockFromTryRun === null) world.blockReleases();
      releaseReady();
    },
  };
  if (!processTimeoutProvided) delete runOptions.processTimeoutMs;
  const rowPromise = launcher._runFile(runOptions).then(
    (row) => { outcome.row = row; outcome.rowSettled = true; return row; },
    (error) => { outcome.error = error; outcome.rowSettled = true; return null; },
  );
  if (blockFromTryRun !== null) world.behavior.blockFromTryRun = blockFromTryRun;
 // Registered BEFORE the world's own closure checks: heal the seam, close the fake child for
 // real, force any pending proof past its deadline, then restore the global timer/process seams.
 // Nothing here may hang the teardown, and no step signals a real process.
  world.addTeardownStep(async () => {
    try {
      world.heal();
      if (child.exitCode === null && child.signalCode === null) {
        child.exitCode = 0;
        child.signalCode = null;
        child.emit('close', 0, null);
      }
      callerController?.abort();
      for (let round = 0; round < 12 && !outcome.rowSettled; round += 1) {
        clock.now = 1e15;
        try { mockedTimers.tick(25); } catch { /* the mock may already be restored */ }
        await S.r1Flush();
      }
 // Required POSITIVE join: an unsettled attempt is unknown state, and unknown state must
 // throw so the fixture retains this private world instead of deleting live ownership.
      assert.equal(outcome.rowSettled, true,
        'the launcher attempt must settle (bounded drain) before this private world is removed');
      await rowPromise;
    } finally {
      kill.restore();
      timers.restore();
    }
  });
  return {
    world, clock, timers, child, registry, calls, kill, launcher, outcome, rowPromise, started, releaseFailures,
    async advance(ms, { step = 25 } = {}) {
      let remaining = ms;
      while (remaining > 0) {
        const slice = Math.min(step, remaining);
        clock.now += slice;
        mockedTimers.tick(slice);
        await S.r1Flush();
        remaining -= slice;
      }
    },
  };
}

// Signal readiness through the REAL onStarted callback, emit the complete TAP body only AFTER the
// synchronous arm of the original hard timer, then close the child for real. The summary lands
// while the child is still live, so the terminal-exit grace REARMS the process timer -- which the
// captured original deadline must survive.
async function r1DriveToClose(rig, { tap = pfakeTimers.completionTap(), exitCode = 0 } = {}) {
  await rig.started;
  rig.world.resetCounts();   // the acquisition's own guarded pass is not part of the cleanup story
  rig.child.stdout.emit('data', Buffer.from(tap));
  assert.equal(rig.child.exitCode, null, 'the TAP summary is emitted while the child is still live');
  rig.child.exitCode = exitCode;
  rig.child.signalCode = null;
  rig.child.emit('close', exitCode, null);
  await S.r1Flush();
}

// The report grace is a CAP, not a fixed wait. While it runs, the launcher polls the
// child's own --report-directory every 50 ms and terminates as soon as that child's report is
// completely written. Driven entirely by mocked timers and an injected fsImpl: no real child,
// no real signal, no wall-clock reading.
function m6ReportPollRig(t, { reportsByPoll }) {
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'm6-report-poll-')));
  const runRoot = path.join(tempRoot, 'run');
  const reportsRoot = path.join(runRoot, 'reports');
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const timers = r1TrackTimers();
  const kill = r1StubProcessKill();
  const child = r1FakeChild();
  const events = [];
  child.kill = (signal) => { child.killCalls.push(signal); events.push(`child.kill:${signal}`); return true; };
  const realKill = process.kill;
  process.kill = (pid, signal) => { events.push(`group:${pid}:${signal}`); return realKill(pid, signal); };
  const polls = { count: 0 };
 // Only reads of THIS child's report directory are faked; every other launcher write
 // (output spool, fixture, registry-free paths) goes to the real private temp dir.
  const isReportsPath = (target) => String(target).startsWith(reportsRoot + path.sep);
  const current = () => reportsByPoll[Math.min(polls.count, reportsByPoll.length) - 1] || {};
  const fsImpl = Object.create(fs);
  fsImpl.readdirSync = (target, ...rest) => {
    if (!isReportsPath(target)) return fs.readdirSync(target, ...rest);
    if (!terminated()) { polls.count += 1; events.push(`poll:${polls.count}`); }
    return Object.keys(current());
  };
  fsImpl.readFileSync = (target, ...rest) => {
    if (!isReportsPath(target)) return fs.readFileSync(target, ...rest);
    const content = current()[path.basename(target)];
    if (content === undefined) throw Object.assign(new Error('absent'), { code: 'ENOENT' });
    return content;
  };
 // persistDiagnosticReports copies "reports" the fake listing names; there is no real file.
  fsImpl.copyFileSync = (from, ...rest) => (isReportsPath(from) ? undefined : fs.copyFileSync(from, ...rest));
  const terminated = () => events.includes(`group:-${child.pid}:SIGTERM`);
  const lease = {
    leaseId: 'm6-lease', id: 'm6', resources: Object.freeze(['pure']), tokens: Object.freeze([]), ports: Object.freeze([]),
    acquiredAt: '2026-10-18T00:00:00.000Z', queueWaitMs: 0, resource: null, reservationDescriptor: null,
    release() { return { ok: true, alreadyReleased: false, leaseId: 'm6-lease' }; },
  };
  let releaseStarted = null;
  const started = new Promise((resolve) => { releaseStarted = resolve; });
  const launcher = new S.TestProcessLauncher({
    scheduler: {
      async acquire() { return lease; },
      snapshot: () => ({ active: [], queued: [] }),
      inFlightCount: () => 0,
      retryFailedAdmissions: () => ({ ok: true, pending: [] }),
      retryFailedReleases: () => ({ ok: true, pending: [] }),
    },
    registry: r1RegistryDouble(),
    fsImpl,
    spawnImpl: () => child,
    execFileImpl(file, args, options, callback) {
      setImmediate(() => callback(null, 'PID  PPID PGID TIME     COMMAND\n'));
      return { on() {} };
    },
    sampleIdleCoresImpl: async () => 8,
    loadavgImpl: () => [0, 0, 0],
    sleepImpl: () => Promise.resolve(),
    resultCache: { lookup: () => null, record: () => {} },
  });
  const outcome = { settled: false };
  const rowPromise = launcher._runAttempt({
    project: 'ctm', rootDir: tempRoot, runRoot, outputRoot: runRoot, lane: 'unit', mode: 'development',
    fileSpec: { file: 'tests/m6-report-poll.test.js' }, attempt: 1, fileTimeoutMs: 1_000, processTimeoutMs: 1_000,
    baseEnv: { PATH: process.env.PATH }, quarantineIndex: null, signal: null, suiteId: 'm6-report-poll',
    onStarted: () => releaseStarted(),
  }).finally(() => { outcome.settled = true; });
  t.after(async () => {
    try {
      if (child.exitCode === null && child.signalCode === null) { child.signalCode = 'SIGTERM'; child.emit('close', null, 'SIGTERM'); }
      for (let round = 0; round < 12 && !outcome.settled; round += 1) { t.mock.timers.tick(25); await S.r1Flush(); }
      await rowPromise.catch(() => { /* expected: the assertions above already decided this case */ });
    } finally {
      process.kill = realKill;
      kill.restore();
      timers.restore();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
  return {
    child, events, polls, timers, rowPromise, started, terminated,
    async tick(ms) { t.mock.timers.tick(ms); await S.r1Flush(); },
    async closeChild() { child.signalCode = 'SIGTERM'; child.emit('close', null, 'SIGTERM'); await S.r1Flush(); return rowPromise; },
  };
}

function cacheESha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function writeSyntheticCacheSource(root, { file, digest, tree }) {
  const producerRoot = path.join(root, 'cache-e-producer');
  const outputPath = path.join(producerRoot, `${digest.slice(0, 8)}-attempt-1.output`);
  const outputBytes = Buffer.from('TAP version 13\nok 1 - synthetic cache-hit fixture\n1..1\n');
  fs.mkdirSync(producerRoot, { recursive: true });
  fs.writeFileSync(outputPath, outputBytes);
  const nativeRow = {
    file,
    verdict: 'PASS',
    exitCode: 0,
    reasons: [],
    digest,
    skips: [],
    quarantined: [],
    attempts: [{
      attempt: 1,
      verdict: 'PASS',
      exitCode: 0,
      cached: false,
      signal: null,
      timedOut: false,
      cancelled: false,
      outputTruncated: false,
      terminalSummaryComplete: true,
      outputPath,
      outputDigest: cacheESha256(outputBytes),
      startedAt: '2026-10-18T00:00:00.000Z',
      finishedAt: '2026-10-18T00:00:01.000Z',
      durationMs: 1000,
      cleanup: { ok: true, terminal: true, fixture: { ok: true }, lease: { ok: true } },
      resources: {},
      records: [],
      failed: [],
      skips: [],
      quarantined: [],
    }],
  };
  const receipt = S.createTestResult({
    tree,
    artifactDigest: 'b'.repeat(64),
    lane: 'ctm/unit',
    phases: [{ id: file, startedAt: '2026-10-18T00:00:00.000Z', finishedAt: '2026-10-18T00:00:01.000Z', durationMs: 1000, verdict: 'PASS' }],
    tests: [nativeRow],
    skips: [],
    flaky: [],
    quarantined: [],
    resources: { usage: null, leases: [] },
    startedAt: '2026-10-18T00:00:00.000Z',
    finishedAt: '2026-10-18T00:00:01.000Z',
    verdict: 'PASS',
    planPath: null,
    cachedCount: 0,
  });
  const receiptPath = path.join(producerRoot, `${digest}.json`);
  fs.writeFileSync(receiptPath, JSON.stringify(receipt));
  const receiptBytes = fs.readFileSync(receiptPath);
  return {
    producerRoot,
    receiptPath,
    receiptBytes,
    outputPath,
    outputBytes,
    outputDigest: nativeRow.attempts[0].outputDigest,
    nativeRow,
 // The consuming run's OWN copy: a labeled file-scope snapshot plus the raw
 // output copied into a private capsule directly under the consumer's
 // evidence root (which may already be a run-scoped `.output/<suiteId>`).
    materialize(evidenceRoot, consumerReceiptPath) {
      const capsule = path.join(evidenceRoot, 'cache-source', digest.slice(0, 12));
      fs.mkdirSync(capsule, { recursive: true, mode: 0o700 });
      const copiedOutput = path.join(capsule, 'attempt-1.output');
      fs.copyFileSync(outputPath, copiedOutput);
      const copiedRow = JSON.parse(JSON.stringify(nativeRow));
      copiedRow.attempts[0].outputPath = copiedOutput;
      const snapshotPath = path.join(capsule, 'source-snapshot.json');
      const snapshot = S.createTestResult({
        tree,
        artifactDigest: digest,
        lane: CACHE_E_SNAPSHOT_LANE,
        phases: [{
          id: file, startedAt: nativeRow.attempts[0].startedAt, finishedAt: nativeRow.attempts[0].finishedAt,
          durationMs: nativeRow.attempts[0].durationMs, verdict: 'PASS',
        }],
        tests: [copiedRow],
        skips: [],
        flaky: [],
        quarantined: [],
        resources: { usage: null, leases: [] },
        startedAt: nativeRow.attempts[0].startedAt,
        finishedAt: nativeRow.attempts[0].finishedAt,
        verdict: 'PASS',
        planPath: null,
        cachedCount: 0,
      });
      snapshot.cacheEvidence = {
        version: 1,
        kind: 'first-attempt-source-file-snapshot',
        inputDigest: digest,
        consumerReceiptPath,
        sourceReceiptPath: receiptPath,
        sourceReceiptDigest: cacheESha256(receiptBytes),
        sourceLane: 'ctm/unit',
        sourceVerdict: 'PASS',
        sourcePlanPath: null,
      };
      fs.writeFileSync(snapshotPath, JSON.stringify(snapshot));
      return { capsule, snapshotPath, copiedOutput, snapshot };
    },
  };
}

// A cache double that behaves like the verified lookup: with
// consumer options it only ever answers with evidence it has REALLY written
// under the consumer's own evidence root, and the returned metadata's
// `receiptPath` is the OWNED snapshot. It records the options it was handed so
// a case can prove the launcher asked for owned evidence at all.
function ownedCacheLookup(calls, source, { file, digest, tree }) {
  return (lookedUpDigest, options = {}) => {
    calls.push({ digest: lookedUpDigest, options });
    if (!options || typeof options !== 'object' || !options.evidenceRoot) return null;
    if (lookedUpDigest !== digest || options.file !== file) return null;
    const owned = source.materialize(options.evidenceRoot, options.consumerReceiptPath);
    return {
      version: 2,
      inputDigest: digest,
      verdict: 'PASS',
      file,
      tree,
      receiptPath: owned.snapshotPath,
      recordedAt: '2026-10-18T00:00:00.000Z',
      hostId: 'cache-e-fixture',
    };
  };
}

// ---------------------------------------------------------------------------
// The gate seams. Completion and final consumption each
// validate every cached-marked row against the current declared evidence root,
// so a forged fresh PASS cannot bypass the cache contract.
// ---------------------------------------------------------------------------

function cachedGateFixture(t, { digest = 'a'.repeat(64), file = 'tests/cached-gate.test.js', tree = 'f'.repeat(40) } = {}) {
  const fixture = S.gateEvidenceFixture(t, {
    dispositions: [{ file, project: 'root', disposition: 'run' }],
  });
  S.gateEvidenceFile(fixture.repoRoot, file);
  const worldRoot = path.join(fixture.root, 'cache-e-consumer');
  fs.mkdirSync(worldRoot, { recursive: true });
  const source = writeSyntheticCacheSource(worldRoot, { file, digest, tree });
  const directory = path.join(fixture.gateRoot, 'cached');
  const { prepareGateInvocation, startGateInvocation } = require('../../../tools/test-gate-coverage');
  prepareGateInvocation(directory, { phase: 'root-tests', repoRoot: fixture.repoRoot, tree, planPath: fixture.planPath });
  const handle = startGateInvocation(directory, {
    repoRoot: fixture.repoRoot, projectRoot: fixture.repoRoot, tree, planPath: fixture.planPath, files: [file],
  });
  return {
    ...fixture, tree, file, digest, source, directory, handle, worldRoot,
    cacheEvidenceRoot: path.join(worldRoot, 'owned-evidence'),
    receiptPath: path.join(fixture.root, 'cached-gate-receipt.json'),
  };
} // a Node process OUTSIDE this attempt's group

// One `ps -A -o pid=,ppid=,pgid=,stat=,etime=,command=` table, exactly the shape
// `sampleProcessGroupTree` parses. The child's own row uses the absolute
// `process.execPath`; the parent's uses the bare `node` basename -- both spellings
// of "this is Node" the rule has to accept. Four ways to be excluded are modelled
// here: the parent itself, a non-Node direct child, a Node GRANDCHILD (only
// DIRECT children are notified -- a grandchild may have been spawned with
// a scrubbed environment and so has no report handler armed), and a Node process
// in another process group.
function w8ProcessTreeSample() {
  return [
    `${W8_PARENT_PID} 1 ${W8_PARENT_PID} S 00:20 node --test --test-concurrency=1 tests/wp8-stall.test.js`,
    `${W8_NODE_CHILD_PID} ${W8_PARENT_PID} ${W8_PARENT_PID} S 00:19 ${process.execPath} tests/wp8-stall.test.js`,
    `${W8_NON_NODE_PID} ${W8_PARENT_PID} ${W8_PARENT_PID} S 00:19 /bin/sleep 100`,
    `${W8_NODE_GRANDCHILD_PID} ${W8_NODE_CHILD_PID} ${W8_PARENT_PID} S 00:18 ${process.execPath} tools/spawned-by-the-test-file.js`,
    `${W8_FOREIGN_PID} 1 ${W8_FOREIGN_PID} S 00:30 node --test tests/unrelated.test.js`,
    '',
  ].join('\n');
}

// The verdict/timing facts the test compares against the untouched baseline: the
// fields that describe WHAT the attempt was judged to be, never when it ran
// (durationMs/startedAt/finishedAt are wall-clock facts and are excluded).
function w8OutcomeFields(attempt, timeline) {
  return {
    verdict: attempt.verdict,
    cause: attempt.cause,
    timedOut: attempt.timedOut,
    postTestStall: attempt.postTestStall,
    terminalExitStall: attempt.terminalExitStall,
    exitHang: attempt.exitHang,
    starved: attempt.starved,
    signal: attempt.signal,
 // Normalized: the fixture's own absolute world path is a per-case fact, not an
 // outcome. Everything else about the cleanup receipt is compared verbatim.
    cleanup: {
      ok: attempt.cleanup.ok,
      terminal: attempt.cleanup.terminal,
      lease: attempt.cleanup.lease,
      fixture: {
        ok: attempt.cleanup.fixture.ok,
        removed: attempt.cleanup.fixture.removed,
        alreadyClean: attempt.cleanup.fixture.alreadyClean,
      },
    },
 // The one timing ORDER this change could plausibly disturb: the diagnostic
 // grace must still end in the SAME TERM -> KILL escalation.
    escalation: timeline.filter((entry) => entry === 'parent:SIGTERM' || entry === 'parent:SIGKILL'),
  };
}

// One launcher attempt against a modelled `node --test` parent, with the ps
// process-tree sample, the per-pid signal sender and the real host samplers all
// injected. Nothing here signals, spawns or touches a real process.
async function w8FakeAttempt({
  reason, treeSample = w8ProcessTreeSample(), treeFailure = false, signalPidThrows = false,
}) {
  const world = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-wp8-'));
  const runRoot = path.join(world, 'run');
  fs.mkdirSync(path.join(world, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(world, 'tests', 'wp8-stall.test.js'), '// fixture: the injected spawnImpl produces the modelled child\n');
  const timeline = [];
  const signalCalls = [];
  const groupSignals = [];
  let treeScans = 0;
  const child = new S.EventEmitter();
  child.pid = W8_PARENT_PID;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new S.EventEmitter();
  child.stderr = new S.EventEmitter();
  child.kill = (signal) => {
    timeline.push(`parent:${signal}`);
    if (signal === 'SIGKILL') {
 // Retire the modelled child only on the launcher's OWN TERM -> KILL
 // escalation, exactly as a real child would.
      child.signalCode = 'SIGKILL';
      process.nextTick(() => child.emit('close', null, 'SIGKILL'));
    }
    return true;
  };
 // safeKillTree reaches the REAL process.kill for a positive pid (the process-tree
 // sample is only taken for one), so this stub answers ESRCH for every group
 // broadcast: nothing outside this fixture is signalled, and the launcher's own
 // child.kill fallback records the escalation above. Saved and restored by hand,
 // exactly like r1StubProcessKill above -- a `t.mock.method` on a GLOBAL here would
 // outlive this subtest and blind the real-process case that follows.
  const realProcessKill = process.kill;
  process.kill = (pid) => {
    groupSignals.push(pid);
    throw Object.assign(new Error(`kill ESRCH ${pid}`), { code: 'ESRCH' });
  };
  const launcher = new S.TestProcessLauncher({
    scheduler: new S.TestResourceScheduler({ maxConcurrent: 1 }),
    registry: r1RegistryDouble(),
    noCache: true,
    postTestStallGraceMs: 100,
    reportGraceMs: 200,
    cancelGraceMs: 100,
    terminalExitGraceMs: 100,
    sampleIdleCoresImpl: async () => 8, // never read the real host's idle level
    loadavgImpl: () => [0, 0, 0],
    signalPidImpl: (pid, signal) => {
      timeline.push(`pid:${pid}:${signal}`);
      signalCalls.push([pid, signal]);
      if (signalPidThrows) throw new Error('controlled per-pid signal failure');
      return true;
    },
    spawnImpl() {
      if (reason === 'post-test-stall') {
 // The recorded incident shape: one real record, then silence -- the file
 // keeps its handle and never prints a plan.
        process.nextTick(() => child.stdout.emit('data', Buffer.from('TAP version 13\n# Subtest: wp8-stall.test.js\nok 1 - passes, then the file never exits\n')));
      }
      return child;
    },
    execFileImpl(file, args, options, callback) {
      const tree = Array.isArray(args) && args.includes('pid=,ppid=,pgid=,stat=,etime=,command=');
      if (tree) {
        treeScans += 1;
        setImmediate(() => {
          if (treeFailure) { callback(Object.assign(new Error('ps refused'), { code: 'EPERM' }), ''); return; }
          callback(null, treeSample);
        });
        return { on() { /* not a ChildProcess */ } };
      }
      setImmediate(() => callback(null, `PID  PPID PGID TIME     COMMAND\n${W8_PARENT_PID} 1 ${W8_PARENT_PID} 1:00:00.00 node --test\n`));
      return { on() { /* not a ChildProcess */ } };
    },
  });
  try {
    const result = await launcher.runSuite({
      project: 'ctm',
      rootDir: world,
      runRoot,
      lane: 'unit',
      mode: 'development',
      files: [{ file: 'tests/wp8-stall.test.js', resources: ['pure'], attempts: 1 }],
      baseEnv: { PATH: process.env.PATH },
      fileTimeoutMs: 30_000,
      processTimeoutMs: reason === 'timeout' ? 300 : 30_000,
      tree: 'a'.repeat(40),
      artifactDigest: 'b'.repeat(64),
    });
    const attempt = result.tests[0].attempts[0];
    return { attempt, timeline, signalCalls, groupSignals, treeScans, child, world, result };
  } finally {
    process.kill = realProcessKill;
    fs.rmSync(world, { recursive: true, force: true });
  }
}
// Which modelled query an execFile call is: by `file` first, then by the exact argv,
// so an unexpected shape is `unknown` rather than an accidental CPU row.
function diagQueryKind(file, args) {
  if (file !== 'ps') return `exec:${file}`;
  const joined = (Array.isArray(args) ? args : []).join(' ');
  if (joined === DIAG_RSS_ARGS) return 'rss';
  if (joined === DIAG_CPU_ARGS) return 'cpu';
  if (joined === DIAG_TREE_ARGS) return 'tree';
  return 'unknown';
}

// One modelled suite world: a private temp root, one modelled child per real spawn,
// the deterministic clock/signal fakes above, and one wrapped process.kill that
// routes a modelled GROUP's TERM/KILL into that child's own close transition.
function diagOwnerRig(t, { fsOverrides = null, bundleBehaviour = 'tap', bundleTap = S.DIAG_BUNDLE_TAP, closeOnTerm = true, rssError = null } = {}) {
  const world = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-diag-owner-')));
  const runRoot = path.join(world, 'run');
 // The explicit result lives OUTSIDE runRoot, so the owner this rig proves is the
 // result's own and never the disposable run root.
  const resultPath = path.join(world, 'results', 'result.json');
  fs.mkdirSync(path.join(world, 'tests'), { recursive: true });
  for (const name of S.DIAG_FILES) {
    fs.writeFileSync(path.join(world, 'tests', name), '// modelled file: the injected spawnImpl supplies the modelled child\n');
  }
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const timers = r1TrackTimers();
 // The signal stub installs a no-op recorder in place of process.kill; the wrapper
 // below calls THAT (never the OS), so a modelled group signal is a recorded call
 // this model resolves against its own children.
  const kill = r1StubProcessKill();
  const recordedKill = process.kill;
  const state = {
    children: [], spawns: [], childSignals: [], groupSignals: [], mkdirs: [], copies: [],
    psTables: [], rssQueries: [], otherQueries: [], activeChild: null,
  };
 // This restoration hook is registered BEFORE the filesystem overrides and the
 // constructor below -- both of which can throw after the globals above are patched
 // -- and its body is a structured finally, so `process.kill` and every mocked timer
 // come back on ANY exit path, even if a modelled child's own close transition
 // throws. `kill.restore()` reinstates the ORIGINAL process.kill: the wrapper
 // installed below is never the callee of a real OS signal.
  t.after(() => {
    try {
      for (const child of state.children) child.closeFrom('teardown', 'SIGTERM');
    } finally {
      try {
        kill.restore();
      } finally {
        timers.restore();
        fs.rmSync(world, { recursive: true, force: true });
      }
    }
  });
 // The rig's ONE clock: a monotonic counter the drive loop advances in step with
 // each mocked tick, handed to the launcher's existing `now` seam. Date itself is
 // never globally mocked and no production clock policy changes.
  let diagNow = DIAG_CLOCK_START_MS;
  const fsImpl = Object.create(fs);
  fsImpl.mkdirSync = (target, ...rest) => { state.mkdirs.push(String(target)); return fs.mkdirSync(target, ...rest); };
  fsImpl.createReadStream = S.modelledReadStream; // the bundle completion read, modelled (helpers/launcher-rig-io.js)
  const writeArtifacts = (reportsDir, pid) => {
    fsImpl.mkdirSync(reportsDir, { recursive: true });
    fsImpl.writeFileSync(path.join(reportsDir, S.diagReportName(pid)),
      JSON.stringify({ header: { processId: pid, trigger: 'Signal' }, libuv: [{ type: 'timer', is_active: true }] }));
    fsImpl.writeFileSync(path.join(reportsDir, `sample.${pid}.txt`), DIAG_SAMPLE_BYTES);
  };
 // `bundleBehaviour` applies to the bundle entry child alone: a member rerun is an
 // ordinary single, so it always stalls here (the case under test is its custody).
  const spawnChild = ({ isBundle = false } = {}) => {
    const child = new S.EventEmitter();
    child.pid = DIAG_PID_BASE + (state.children.length + 1) * 3;
    child.exitCode = null;
    child.signalCode = null;
    child.closedBy = null;
    child.reportDir = null;
    child.stdout = new S.EventEmitter();
    child.stderr = new S.EventEmitter();
    child.closeFrom = (source, signal) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.signalCode = signal;
      child.closedBy = `${source}:${signal}`;
      child.emit('close', null, signal);
    };
 // Production notifies THIS known Node child with child.kill('SIGUSR2'); the model
 // answers by writing both artifacts a real stall leaves behind. It is the ONLY
 // child.kill production reaches in this rig: the teardown below is a group
 // broadcast, which the wrapper intercepts.
    child.kill = (signal) => {
      state.childSignals.push({ pid: child.pid, signal });
      if (signal === 'SIGUSR2') writeArtifacts(child.reportDir, child.pid);
      return true;
    };
    process.nextTick(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (isBundle && bundleBehaviour === 'tap') {
        child.stdout.emit('data', Buffer.from(bundleTap));
        child.exitCode = 0;
        child.emit('close', 0, null);
        return;
      }
 // The recorded incident shape: one real record, then silence -- the file keeps
 // a handle and never prints its plan, so the POST-TEST STALL (never the process
 // budget) is what asks for the diagnostic. Deterministic: the mocked clock below
 // is what fires it, and neither a single nor a bundle member rerun sits out a
 // real tier budget.
      child.stdout.emit('data', Buffer.from(`TAP version 13\n# Subtest: ${child.pid}.test.js\nok 1 - passes, then the file keeps a handle alive\n`));
    });
    state.children.push(child);
    state.activeChild = child;
    return child;
  };
  process.kill = (pid, signal) => {
    const result = recordedKill(pid, signal);
    const numeric = Number(pid);
    if (Number.isInteger(numeric) && numeric < 0) {
      const target = state.children.find((child) => child.pid === -numeric);
      if (target) {
        state.groupSignals.push({ pid: target.pid, signal });
        if (signal === 'SIGKILL' || (signal === 'SIGTERM' && closeOnTerm)) target.closeFrom('group', signal);
      }
    }
    return result;
  };
  if (typeof fsOverrides === 'function') fsOverrides(fsImpl, state);
  const launcher = new S.TestProcessLauncher({
    scheduler: new S.TestResourceScheduler({ maxConcurrent: 1 }),
    registry: r1RegistryDouble(),
    fsImpl,
    noCache: true,
 // The launcher's existing `now` seam, coupled to the mocked ticks the drive
 // loop below performs. No global Date mock and no production clock change.
    now: () => diagNow,
    postTestStallGraceMs: DIAG_STALL_GRACE_MS,
    reportGraceMs: DIAG_REPORT_GRACE_MS,
    cancelGraceMs: DIAG_CANCEL_GRACE_MS,
    terminalExitGraceMs: DIAG_TERMINAL_GRACE_MS,
    sampleIdleCoresImpl: async () => 8, // never read the real host's idle level
    loadavgImpl: () => [0, 0, 0],
    sleepImpl: () => Promise.resolve(), // the starved-rerun pacing seam, never a real timer
    signalPidImpl: () => true, // the tree-notification seam; the GROUP teardown goes through process.kill above
    execFileImpl(file, args, options, callback) {
 // routed by the EXACT argv, never by "is it the tree scan?". The
 // process-tree table stays EMPTY -- this control is about the diagnostic OWNER,
 // not about which descendants get notified, so the launcher's
 // own child is the only process it ever asks for a report. The CPU row names the
 // MODELLED child being sampled right now, so a retry is never credited with the
 // first attempt's pid. The RSS row answers the usage sampler production now wires
 // through this same seam, and an unrecognised shape is recorded as `unknown`
 // (asserted on), never silently served as a CPU row.
      const kind = diagQueryKind(file, args);
      const sampled = state.activeChild;
      const sampledPid = sampled ? sampled.pid : null;
      if (kind === 'rss') {
        state.rssQueries.push({ args: [...(args || [])], failed: rssError !== null, sampledPid });
        if (rssError !== null) {
          setImmediate(() => callback(rssError, '', ''));
          return { on() { /* not a ChildProcess */ } };
        }
        setImmediate(() => callback(null, S.DIAG_RSS_TABLE));
        return { on() { /* not a ChildProcess */ } };
      }
      if (kind !== 'cpu' && kind !== 'tree') state.otherQueries.push({ kind, args: [...(args || [])], sampledPid });
      const table = kind === 'tree'
        ? 'PID  PPID PGID STAT ETIME COMMAND\n'
        : `PID  PPID PGID TIME     COMMAND\n${sampled ? `${sampled.pid} 1 ${sampled.pid} 0:00:00.00 node --test\n` : ''}`;
      state.psTables.push({ kind, args: [...(args || [])], tree: kind === 'tree', table, sampledPid });
      setImmediate(() => callback(null, table));
      return { on() { /* not a ChildProcess */ } };
    },
    spawnImpl(command, args, options) {
      const reportDir = /--report-directory=(\S+)/.exec(options?.env?.NODE_OPTIONS || '')?.[1] ?? null;
      const target = String(args?.[args.length - 1] || '');
      const isBundle = target.endsWith('bundle-entry.js');
      const child = spawnChild({ isBundle });
      child.reportDir = reportDir;
      state.spawns.push({ command, args: [...(args || [])], target, reportDir, isBundle, child });
      return child;
    },
  });
 // A bundle's member rows carry no diagnosticReports, so the bundle's own FIRST
 // attempt is only reachable on the raw attempt receipt. This observation is
 // TRANSPARENT: the options are forwarded unchanged and the SAME promise (and
 // result) is returned, so production behaviour is untouched.
  const observed = [];
  const realRunAttempt = launcher._runAttempt.bind(launcher);
  launcher._runAttempt = (options) => {
    const promise = realRunAttempt(options);
    observed.push({ options, promise });
    return promise;
  };
 // Advance the MOCKED clock (and the rig's own monotonic `now` with it) and let each
 // setImmediate/microtask turn complete. No real sleep, no real-clock read and no
 // wall-budget assertion: the launcher's own stall/report/escalation timers are what
 // end each attempt. If the bounded mocked steps run out, this FAILS with the
 // model's own state instead of returning a promise that could only hang until a wall
 // timeout -- a hung rig is a rig bug, and it must say so.
  const drive = async (promise, { rounds = 64, stepMs = DIAG_TICK_MS } = {}) => {
    let settled = false;
    const tracked = promise.then((value) => { settled = true; return value; }, (error) => { settled = true; throw error; });
    tracked.catch(() => { /* the caller's own await decides the outcome */ });
    let round = 0;
    for (; round < rounds && !settled; round += 1) {
      diagNow += stepMs;
      t.mock.timers.tick(stepMs);
      await S.r1Flush();
    }
 // Two bounded, tick-free drain turns, so a settle that only needs one more real
 // macrotask is never misreported as a hang (it never advances the mocked clock).
    for (let drain = 0; drain < 2 && !settled; drain += 1) await S.r1Flush();
    if (!settled) {
      throw new Error(`model rig: the modelled suite did not settle in ${round} mocked rounds of ${stepMs} ms `
        + `(mocked now=${diagNow}, spawns=${state.spawns.length}, `
        + `lastChild=${JSON.stringify({ pid: state.activeChild?.pid ?? null, closedBy: state.activeChild?.closedBy ?? null })}, `
        + `pendingTimers=${JSON.stringify(timers.pending())}) -- the rig, not the launcher, is what needs fixing here`);
    }
    return tracked;
  };
  return { world, runRoot, resultPath, launcher, state, timers, observed, drive };
}
exports.r1Modules = r1Modules;
exports.r1TrackTimers = r1TrackTimers;
exports.r1StubProcessKill = r1StubProcessKill;
exports.r1FakeChild = r1FakeChild;
exports.r1RegistryDouble = r1RegistryDouble;
exports.r1LauncherCase = r1LauncherCase;
exports.r1DriveToClose = r1DriveToClose;
exports.m6ReportPollRig = m6ReportPollRig;
exports.cacheESha256 = cacheESha256;
exports.writeSyntheticCacheSource = writeSyntheticCacheSource;
exports.ownedCacheLookup = ownedCacheLookup;
exports.cachedGateFixture = cachedGateFixture;
exports.w8ProcessTreeSample = w8ProcessTreeSample;
exports.w8OutcomeFields = w8OutcomeFields;
exports.w8FakeAttempt = w8FakeAttempt;
exports.diagQueryKind = diagQueryKind;
exports.diagOwnerRig = diagOwnerRig;
