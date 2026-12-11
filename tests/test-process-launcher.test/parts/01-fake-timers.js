'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ADMISSION_FAULT_TEXT = 'synthetic post-grant original failure';
const CLEANUP_FAULT_TEXT = 'synthetic cleanup refusal sentinel';
const FAULT_PORT_BLOCK_START = 45000;
const FAULT_PORT_BLOCK_SIZE = 64;
const TEST_RESULT_REFERENCE_PREFIX = '[test-result] ';
const LOGICAL_FINALIZATION_CODE = 'TEST_RESOURCE_ADMISSION_LOGICAL_FINALIZATION';
const LOGICAL_FINALIZATION_MESSAGE = 'logical reservation finalization is unverified';
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CONTROLLED_NATIVE_STARTED_AT = '2026-10-15T00:00:00.000Z';
const CONTROLLED_NATIVE_FINISHED_AT = '2026-10-15T00:00:01.250Z';
const CONTROLLED_NATIVE_DURATION_MS = 1250;



function fakeTimers() {
  const jobs = [];
  return {
    setTimeout(fn, ms) { const job = { fn, ms, active: true }; jobs.push(job); return job; },
    clearTimeout(job) { job.active = false; },
    run(ms) { for (const job of [...jobs]) if (job.active && job.ms === ms) { job.active = false; job.fn(); } },
    active() { return jobs.filter(job => job.active); },
  };
}

function controlledCleanupProof() {
  return { ok: true, terminal: true, fixture: { ok: true }, lease: { ok: true } };
}

function completionTap({ body = 'ok 1 - observed', plan = 1, tests = 1, suites = 0, pass = 1, fail = 0, cancelled = 0, skipped = 0, todo = 0 } = {}) {
  return ['TAP version 13', body, `1..${plan}`, `# tests ${tests}`, `# suites ${suites}`, `# pass ${pass}`, `# fail ${fail}`,
    `# cancelled ${cancelled}`, `# skipped ${skipped}`, `# todo ${todo}`, '# duration_ms 1.0', ''].join('\n');
}

// ─── start-time identity primitives ───────────────────────
// No case here spawns a process: every one injects kill/startOf/fsImpl.

// A pid is not an identity. kill(pid,0) says "some process holds this pid";
// startOf(pid) === child.birth says "it is the recorded process".
function injectedKill({ alive = new Set(), denied = new Set() } = {}) {
  return (pid) => {
    const target = pid < 0 ? -pid : pid;
    if (denied.has(target)) throw Object.assign(new Error(`EPERM ${target}`), { code: 'EPERM' });
    if (!alive.has(target)) throw Object.assign(new Error(`ESRCH ${target}`), { code: 'ESRCH' });
  };
}

// In-memory registry filesystem: `snapshots` are registry files, `dirs` are
// .delegates directory listings, `linkFiles` are the link files themselves.
// Anything absent throws ENOENT, exactly as the real fs does.
function registryFixture() {
  const snapshots = new Map(), dirs = new Map(), linkFiles = new Map();
  const fsImpl = {
    readFileSync(file) {
      if (snapshots.has(file)) return JSON.stringify(snapshots.get(file));
      if (linkFiles.has(file)) return JSON.stringify(linkFiles.get(file));
      throw Object.assign(new Error(`ENOENT ${file}`), { code: 'ENOENT' });
    },
    readdirSync(dir) {
      if (dirs.has(dir)) return dirs.get(dir);
      throw Object.assign(new Error(`ENOENT ${dir}`), { code: 'ENOENT' });
    },
  };
  return { snapshots, dirs, linkFiles, fsImpl };
}

// Root-cause fixture: a describe()-style suite with its own nested `# Subtest` block. SYNTHETIC: it
// reproduces the TAP shape a run produces -- clean depth-0 records, then the suite's OWN nested
// depth-1 members (one `not ok`), then its depth-0 rollup line (`not ok 47`), then the file's
// declared `1..47` plan.
function sTapFixture({ nestedFails = true } = {}) {
  const depth0Before = Array.from({ length: 46 }, (_, i) => `ok ${i + 1} - filler test ${i + 1}`).join('\n');
  const nested = [
    '    # Subtest: pooled session host owns multiple PTYs without per-session fork on the primary',
    '    ok 1 - pooled session host owns multiple PTYs without per-session fork on the primary',
    '    # Subtest: pooled session host preserves seed and suppression parity with dedicated host',
    `    ${nestedFails ? 'not ok' : 'ok'} 2 - pooled session host preserves seed and suppression parity with dedicated host`,
    '    1..2',
  ].join('\n');
  return [
    'TAP version 13',
    depth0Before,
    '# Subtest: shared pool: read-only pooled host scenarios reuse one pool fork',
    nested,
    `${nestedFails ? 'not ok' : 'ok'} 47 - shared pool: read-only pooled host scenarios reuse one pool fork`,
    '1..47',
    '# tests 48',
    '# suites 1',
    `# pass ${nestedFails ? 47 : 48}`,
    `# fail ${nestedFails ? 1 : 0}`,
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '# duration_ms 1.0',
    '',
  ].join('\n');
}

// Root-cause fix: a nested member is quarantined by ITS OWN name in quarantine.json (the shape
// tools/deflake.sh produces), never by the describe() rollup's name. This fixture is the same
// depth-0-rollup / depth-1-member shape as sTapFixture, but with TWO nested
// members so the mixed (one quarantined, one not) case is representable.
function memberTapFixture({ member1Fails = true, member2Fails = true } = {}) {
  const depth0Before = Array.from({ length: 10 }, (_, i) => `ok ${i + 1} - filler test ${i + 1}`).join('\n');
  const rollupFails = member1Fails || member2Fails;
  const nested = [
    '    # Subtest: member one',
    `    ${member1Fails ? 'not ok' : 'ok'} 1 - member one`,
    '    # Subtest: member two',
    `    ${member2Fails ? 'not ok' : 'ok'} 2 - member two`,
    '    1..2',
  ].join('\n');
  return [
    'TAP version 13',
    depth0Before,
    '# Subtest: rollup suite',
    nested,
    `${rollupFails ? 'not ok' : 'ok'} 11 - rollup suite`,
    '1..11',
    '# tests 12',
    '# suites 1',
    `# pass ${12 - Number(member1Fails) - Number(member2Fails)}`,
    `# fail ${Number(member1Fails) + Number(member2Fails)}`,
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '# duration_ms 1.0',
    '',
  ].join('\n');
}

// The launcher's partial receipt must carry the
// broker's structured evidence through verbatim -- a truthful admission
// abort deserves more than an anonymous exit 1 on disk too. A non-coded
// (ordinary harness) error must land in `harnessFailure` unchanged, with no
// `details` key invented for it.
function makeStubScheduler(acquireImpl) {
  return { acquire: acquireImpl, snapshot: () => ({}), inFlightCount: () => 0 };
}

function runProgressReporter(t, { mode, intervalMs }) {
  const { spawn } = require('node:child_process');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'progress-stop-'))); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stopFile = path.join(dir, 'G0.progress.stop');
  const preload = path.join(dir, 'preload.cjs');
  const watchingFile = path.join(dir, 'watching');
  fs.writeFileSync(preload, `
const fs = require('node:fs'); const { EventEmitter } = require('node:events');
const realWatch = fs.watch, realSetInterval = global.setInterval; let closes = 0;
const MODE = ${JSON.stringify(mode)}, INTERVAL = ${Number(intervalMs)}, WATCHING = ${JSON.stringify(watchingFile)};
global.setInterval = (fn, ms, ...rest) => realSetInterval(fn, ms === 2000 ? INTERVAL : ms, ...rest);
// The watch call is the reporter's stop-channel setup: its poll timer and first check follow in the same tick.
if (MODE !== 'real') fs.watch = (_dir, cb) => { fs.writeFileSync(WATCHING, ''); const w = new EventEmitter(); w.close = () => { closes += 1; };
  if (MODE === 'both') setTimeout(() => { for (let i = 0; i < 3; i += 1) cb('rename', 'G0.progress.stop'); }, 150);
  return w; };
else fs.watch = (...args) => { fs.writeFileSync(WATCHING, ''); return realWatch(...args); };
process.on('exit', () => process.stderr.write('closes=' + closes + '\\n'));
`);
  const child = spawn(process.execPath, ['-r', preload, path.join(S.__dirname, '..', 'tools', 'test-gate-progress.js'), '--group', 'G0', '--gate-tmp', dir, '--stop-file', stopFile, '--phase', 'p0'], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* expected: already exited */ } });
  let stderr = ''; child.stderr.on('data', d => { stderr += d; });
  const exited = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal, stderr })));
 // Barrier: the stop channel is set up and its first check has run, so only the poll or the watch can see the stop file.
  const watching = () => S.l2SuiteWaitFor(() => fs.existsSync(watchingFile), { label: 'progress reporter set up its stop channel' });
  return { child, stopFile, exited, watching };
}

function startupOwnershipHarness(stage, { onSpawn } = {}) {
  const child = new S.EventEmitter();
  child.pid = 6050 + S.STARTUP_OWNERSHIP_STAGES.indexOf(stage);
  const timers = fakeTimers();
  const owned = [];
  const registryEvents = [];
  let handled = null;
  let lookups = 0;
 // Saved, never asserted inside the callout that consumes it: an assertion
 // thrown from within spawnImpl/markSpawned/startOf would be swallowed by the
 // helper's own callout boundary and read as an invisible failure.
  const emitStartupSignal = () => { handled = process.emit('SIGTERM'); };
  const registry = {
    register: () => { registryEvents.push('register'); if (stage === 'register') emitStartupSignal(); },
    markSpawned: () => { registryEvents.push('markSpawned'); if (stage === 'markSpawned') emitStartupSignal(); },
    recordExit: () => registryEvents.push('recordExit'),
    recordUnproven: () => registryEvents.push('recordUnproven'),
    heartbeat: () => registryEvents.push('heartbeat'),
    finish: () => registryEvents.push('finish'),
  };
  const pending = S.spawnDetachedWithSignalForwarding('fake', [], {
    spawnImpl: () => { if (stage === 'spawnImpl') emitStartupSignal(); return child; },
    registry, registryEntry: { id: 'startup-owned' },
    cancelGraceMs: 2, closeGraceMs: 3, timers,
    ...(onSpawn ? { onSpawn } : {}),
 // Only the FIRST birth lookup is a pause seam; the identity recheck inside
 // the cancellation path must stay a plain probe.
    startOf: () => { lookups += 1; if (stage === 'startOf' && lookups === 1) emitStartupSignal(); return 'birth'; },
    killProbe: () => { const error = new Error('gone'); error.code = 'ESRCH'; throw error; },
    killTree: (_child, signal) => { owned.push(signal); return true; },
  });
  return { child, timers, owned, registryEvents, pending, handled: () => handled };
}

// ---------------------------------------------------------------------------
// Startup ownership: prepared-phase reentrancy and state
// misuse. When `activate()` replays retained facts, a retained native close is
// ALREADY known -- so a reentrant cancel/close issued from the replayed
// callbacks must not signal the observed-closed child, re-publish it, or arm a
// timer; and the prepare/attach/activate/abandon sequence must refuse misuse
// without an identity probe or a leaked child listener. Fake timers and a fake
// EventEmitter child only: no real signal, no real PID probe.
// ---------------------------------------------------------------------------
function preparedOwnerHarness({ onExit, onTimedOut, startOf } = {}) {
  const child = new S.EventEmitter();
  child.pid = 6501;
  const timers = fakeTimers();
  const kills = [];
  const closes = [];
  const lateCloses = [];
  const probes = [];
  const sigtermBefore = S.getEventListeners(process, 'SIGTERM').length;
  const owner = S.prepareChildSupervision({
    timeoutMs: 5, cancelGraceMs: 2, closeGraceMs: 3, timers,
    startOf: (pid) => { probes.push(pid); return startOf ? startOf(pid) : 'birth'; },
    killProbe: () => { const error = new Error('gone'); error.code = 'ESRCH'; throw error; },
    killTree: (_child, signal) => { kills.push(signal); return true; },
    onClose: (fact) => closes.push(fact),
    onLateClose: (fact) => lateCloses.push(fact),
    ...(onExit ? { onExit } : {}),
    ...(onTimedOut ? { onTimedOut } : {}),
  });
  return { child, timers, kills, closes, lateCloses, probes, owner, sigtermBefore };
}

// `releaseBehavior`:
// 'success' -> release() returns true and frees the synthetic claim
// 'legacy' -> release() returns undefined and frees it (the pre-existing
// convention: only an explicit `false` is a refusal)
// 'refuse' -> release() returns false; the claim stays held
// 'throw' -> release() throws the distinct cleanup Error
// `state.descriptorFault` (default true) is the post-grant fault switch: while it
// is set, the lease `descriptor` getter throws the FROZEN ORIGINAL error, and
// `_finalize` reads it AFTER it has recorded this lease's ports -- a genuine
// post-grant throw. A test that needs later HEALTHY leases (queued work that
// must actually be handed off) clears it before acquiring them.
// Every lease keeps its own identity, claim flag and release counter in
// `state.leases`; `state.held` is only the aggregate view, so no single release
// can ever clear another lease's claim.
function makeFaultedSchedulerBroker({ releaseBehavior = 'refuse' } = {}) {
  const originalError = Object.freeze(new Error(ADMISSION_FAULT_TEXT));
  const cleanupError = new Error(CLEANUP_FAULT_TEXT);
  const state = {
    releaseBehavior, preGrant: false, descriptorFault: true,
    acquireCalls: 0, releaseCalls: 0, scheduler: null, reentrant: null,
    leases: [],
  };
  Object.defineProperty(state, 'held', { get: () => state.leases.some((lease) => lease.held), enumerable: true });
  const broker = {
 // Read by the scheduler constructor (`slotBroker?.excludedPorts`).
    excludedPorts: [],
    async acquire() {
      state.acquireCalls += 1;
      if (state.preGrant) throw originalError;
      const index = state.leases.length;
 // One distinct 64-wide block per lease, exactly like a real broker slot.
      const blockStart = FAULT_PORT_BLOCK_START + index * FAULT_PORT_BLOCK_SIZE;
      const lease = {
        index,
        held: true,
        releaseCalls: 0,
        ports: { start: blockStart, end: blockStart + FAULT_PORT_BLOCK_SIZE - 1 },
        resource: { synthetic: true, index },
        exclusive: null,
        release() {
          lease.releaseCalls += 1;
          state.releaseCalls += 1;
 // Two optional per-lease seams, so one case can give individual leases
 // different outcomes (and start a nested pass) without disturbing the
 // global behaviour every other case relies on:
 // state.onRelease(lease) -- runs BEFORE this release decides
 // state.releaseBehaviorFor(lease) -- per-lease behaviour override
          if (typeof state.onRelease === 'function') state.onRelease(lease);
 // Deliberate re-entry seam: a nested pass started from inside cleanup
 // must report this entry busy instead of double-releasing it.
          if (state.reentrant && state.scheduler) state.reentrant.push(state.scheduler.retryFailedAdmissions());
          const behavior = typeof state.releaseBehaviorFor === 'function'
            ? state.releaseBehaviorFor(lease)
            : state.releaseBehavior;
          if (behavior === 'throw') throw cleanupError;
          if (behavior === 'refuse') return false;
          lease.held = false;
          return behavior === 'success' ? true : undefined;
        },
        get descriptor() {
          if (state.descriptorFault) throw originalError;
          return null;
        },
      };
      state.leases.push(lease);
      return lease;
    },
  };
  return { broker, state, originalError, cleanupError };
}

// Observation ONLY: the wrapper calls the ORIGINAL bound `_finalize` with
// unchanged arguments, records the task it returned, and immediately attaches a
// rejection handler so an escaped private rejection is captured rather than
// surfacing as an unhandled rejection. The scheduler's own behaviour is not
// altered, and the public promise is never awaited (on unchanged source it may
// never settle at all).
function observeSchedulerFinalizer(scheduler) {
  const originalFinalize = scheduler._finalize;
  const tasks = [];
  const escaped = [];
  const leases = [];
  scheduler._finalize = function observedFinalize(...args) {
    const task = originalFinalize.apply(this, args);
    tasks.push(task);
    task.catch((error) => escaped.push(error));
    return task;
  };
  return {
    tasks,
    escaped,
 // Every lease actually handed to a caller (never a failed admission's).
    leases,
    acquire(request) {
      const outcome = { state: 'pending', error: null, lease: null };
      const promise = scheduler.acquire(request);
      promise.then(
        (lease) => { outcome.state = 'resolved'; outcome.lease = lease; leases.push(lease); },
        (error) => { outcome.state = 'rejected'; outcome.error = error; },
      );
      return { outcome, promise };
    },
 // Await the private task(s) already handed to `_drain`, then exactly one
 // microtask turn so the public promise's handlers have run. Never a sleep,
 // never a time bound, never a race.
    async settled() {
      for (const task of [...tasks]) {
        try { await task; } catch { /* recorded in `escaped` */ }
      }
      await Promise.resolve();
    },
  };
}

// Teardown: cancel every owned queued request FIRST, let the observed finalizer
// tasks settle, then restore a succeeding release and reconcile ONCE, then hand
// back every ordinary lease the observer saw handed off. A single pass is enough
// for a restored owner, so a failing case can never strand a queue entry or a
// process exit backstop for the rest of the bundle. Never fakes a process exit
// event, and every public rejection is already handled by the observer.
async function releaseFaultedScheduler(scheduler, state, observer, controllers = []) {
  state.reentrant = null;
  state.onRelease = null;
  state.releaseBehaviorFor = null;
  for (const controller of controllers) controller.abort();
  await observer.settled();
  state.releaseBehavior = 'success';
  scheduler.retryFailedAdmissions?.();
 // Teardown releases are NOT swallowed: with cleanup restored a release that
 // throws is a real defect worth failing on, not something to hide.
  for (const lease of observer.leases) lease.release();
  await observer.settled();
}

// Teardown proof shared by the release cases: after the restored fault has been
// reconciled by the EXISTING releaseFaultedScheduler helper (unmodified) this fixture's own
// scheduler must be genuinely empty -- nothing active, nothing queued, and no pending debt
// in either collection. A leaked fixture fails its own case here instead of quietly
// polluting a later one, and the proof is the scheduler's own public view, never a
// hand-stripped backstop.
function assertSchedulerFixtureDrained(scheduler) {
  const snapshot = scheduler.snapshot();
  assert.equal(snapshot.active.length, 0, 'teardown proof: no lease may stay active');
  assert.equal(snapshot.queued.length, 0, 'teardown proof: no request may stay queued');
  assert.equal(snapshot.failedAdmissions, undefined, 'teardown proof: no failed admission may stay pending');
  assert.equal(snapshot.failedReleases, undefined, 'teardown proof: no failed release may stay pending');
}

// Shared seam over BOTH ways that reference can be written -- the
// process.stdout/stderr.write methods AND the fs.writeSync(fd, text) form (fd 1
// or 2) -- so a case keeps working whichever one the launcher uses. `onReference`
// decides what happens to a matched write (record it, or throw a synthetic
// diagnostic). Streams and fs.writeSync are all restored by the caller's finally.
function interceptTestResultReference(onReference) {
  const originalStdoutWrite = process.stdout.write;
  const originalStderrWrite = process.stderr.write;
  const originalWriteSync = fs.writeSync;
  const hits = [];
  const referenceOf = (chunk) => {
    const text = typeof chunk === 'string'
      ? chunk
      : (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
    return text.startsWith(TEST_RESULT_REFERENCE_PREFIX) ? text : null;
  };
  const record = (text) => { hits.push(text); onReference(text); };
  const wrapStream = (stream, original) => {
    const forward = original.bind(stream);
    return (chunk, encoding, callback) => {
      const text = referenceOf(chunk);
      if (text === null) return forward(chunk, encoding, callback);
      record(text);
      const done = typeof encoding === 'function' ? encoding : callback;
      if (typeof done === 'function') done();
      return true;
    };
  };
  process.stdout.write = wrapStream(process.stdout, originalStdoutWrite);
  process.stderr.write = wrapStream(process.stderr, originalStderrWrite);
  fs.writeSync = (fd, chunk, ...rest) => {
 // Narrow: the reference can only ever be written to a standard fd, so any
 // other fd is forwarded untouched.
    const text = (fd === 1 || fd === 2) ? referenceOf(chunk) : null;
    if (text === null) return originalWriteSync(fd, chunk, ...rest);
    record(text);
    return Buffer.byteLength(text);
  };
  return {
    hits,
    text: () => hits.join(''),
    restore() {
      process.stdout.write = originalStdoutWrite;
      process.stderr.write = originalStderrWrite;
      fs.writeSync = originalWriteSync;
    },
  };
}

// Captures the launcher's reference line (either seam) and forwards every other
// write unchanged, so no harness/TAP output (including a preceding test's TAP
// record) is ever swallowed while runSuite is awaited.
function captureProcessOutput() {
  const interceptor = interceptTestResultReference(() => {});
  return { text: interceptor.text, restore: interceptor.restore };
}

// Narrow fault seam: a matched reference write throws a synthetic
// diagnostic Error (either seam); every other write is forwarded unchanged.
// `hits()` is the interceptor's own count, so a case can prove the write was
// really attempted rather than asserting the absence of something that never ran.
function throwOnTestResultReference() {
  const diagnosticError = new Error('synthetic test-result reference write failure');
  const interceptor = interceptTestResultReference(() => { throw diagnosticError; });
  return {
    diagnosticError,
    hits: () => interceptor.hits.length,
    restore: interceptor.restore,
  };
}

function admissionTimeoutError() {
  const error = new Error('HostSlotBroker: admission exceeded 120000ms waiting for CPU, memory, or capacity');
  error.code = 'TEST_RESOURCE_ADMISSION_TIMEOUT';
  return error;
}

function logicalFinalizationEvidence() {
  return { code: LOGICAL_FINALIZATION_CODE, message: LOGICAL_FINALIZATION_MESSAGE, details: null };
}

// One private, owned world per sub-scenario, removed even when a case's first
// assertion fails. Nothing here is ever the repository, the real run root or the
// real result cache. The controlled inputs are REAL tiny files under this world,
// so runSuite's own digestFiles() hashes real input instead of its '<missing>'
// placeholder -- a missing input must never stand in for the boundary under test.
function logicalPublicationWorld(t, files = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-logical-publication-'));
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); });
  for (const relFile of files) {
    const target = path.join(root, relFile);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `'use strict';\n// controlled logical-publication input: ${relFile}\n`);
  }
  const runRoot = path.join(root, 'run');
 // The launcher's own default receipt path for this project/lane, so every case
 // reads the receipt that was really persisted (never a path it invented).
  return { root, runRoot, resultPath: path.join(runRoot, ...S.CTM_UNIT_RESULT_RELATIVE_PATH) };
}

function readSuiteReceipt(resultPath) {
  return JSON.parse(fs.readFileSync(resultPath, 'utf8'));
}

// A private completion fence: a case proves "the completed row really finished
// first" with real ordering rather than a forced sequence. It settles once, and
// every case force-completes it in a finally so a failing assertion can never
// leave a pending promise (or a hung sibling) behind.
function completionFence() {
  let settleResolve;
  let settleReject;
  let settled = false;
  const promise = new Promise((resolve, reject) => { settleResolve = resolve; settleReject = reject; });
  return {
    promise,
    complete(value) { if (!settled) { settled = true; settleResolve(value); } },
    fail(error) { if (!settled) { settled = true; settleReject(error); } },
  };
}

// Receipt phases are derived from the native attempts' own timing fields; a
// controlled attempt that omits them would silently produce undefined/NaN values
// here, so every case that reads a receipt can assert the phases are REAL.
function assertNativePhases(receipt, expectedFiles) {
  assert.deepEqual(receipt.phases.map((phase) => phase.id), expectedFiles, 'every planned file owns exactly one phase');
  for (const phase of receipt.phases) {
    assert.equal(ISO_INSTANT.test(String(phase.startedAt)), true, `phase ${phase.id} must carry a real startedAt`);
    assert.equal(ISO_INSTANT.test(String(phase.finishedAt)), true, `phase ${phase.id} must carry a real finishedAt`);
    assert.equal(Number.isFinite(phase.durationMs), true, `phase ${phase.id} must carry a finite durationMs`);
    assert.equal(phase.durationMs >= 0, true, `phase ${phase.id} must not carry a negative durationMs`);
  }
}
function controlledNativePass() {
  return {
    attempt: 1,
    verdict: 'PASS',
    cause: null,
    startedAt: CONTROLLED_NATIVE_STARTED_AT,
    finishedAt: CONTROLLED_NATIVE_FINISHED_AT,
    durationMs: CONTROLLED_NATIVE_DURATION_MS,
    fileTimeoutMs: 60000,
    processTimeoutMs: 60250,
    exitCode: 0,
    signal: null,
    timedOut: false,
    cancelled: false,
    outputBytes: 0,
    outputPath: null,
    outputDigest: null,
    outputTruncated: false,
    stdout: '',
    stderr: '',
    cleanup: controlledCleanupProof(),
    records: [{ name: 'native pass', ok: true }],
    failed: [],
    quarantined: [],
    skips: [],
    resources: {},
  };
}

// Launcher-side double: records the scheduler's failed-admission reconciliation
// and turns the pending-cache sink into an observation instead of a write. No host
// slot, no child, no broker client and no real cache directory is ever involved.
function controlledPublicationLauncher({ cacheLookup, ...launcherOptions } = {}) {
  const ops = [];
  const records = [];
  const launcher = new S.LogicalPublicationLauncher({
    ...launcherOptions,
    scheduler: {
      acquire: async () => { throw new Error('the controlled native attempt must never acquire a host slot'); },
      snapshot: () => ({}),
      inFlightCount: () => 0,
      retryFailedAdmissions: () => { ops.push('retry'); return { ok: true, pending: [] }; },
    },
    resultCache: {
      lookup: cacheLookup || (() => null),
      record: (...args) => { ops.push('publish'); records.push(args); },
    },
  });
  return { launcher, ops, records };
}

// Installs the "the completed row really finished first" ordering on a controlled
// launcher: the rejected sibling waits on a private completion fence -- which the
// completed path REJECTS if it fails, so a sibling can never hang -- and then runs
// the SAME real _runFile pipeline, whose _runAttempt delegates to the real
// scheduler rejection. The completed file's native attempt is the controlled
// double. Nothing here prebuilds a row or bypasses runSuite/_runFileAttempts.
function orderedRejectionFence(launcher, { rejectedFile, nativeAttempt, runAttempt, ops }) {
  const runFile = S.LogicalPublicationLauncher.prototype._runFile.bind(launcher);
  const fence = completionFence();
  launcher._runFile = async (options) => {
    if (options.fileSpec.file === rejectedFile) {
      await fence.promise;
      return runFile(options);
    }
    try {
      const row = await runFile(options);
      fence.complete(row);
      return row;
    } catch (error) {
      fence.fail(error);
      throw error;
    }
  };
  launcher._runAttempt = async (options) => {
    if (options.fileSpec.file === rejectedFile) return runAttempt(options);
    ops.push('attempt');
    return nativeAttempt;
  };
  return { fence, nativeSnapshot: structuredClone(nativeAttempt) };
}
exports.fakeTimers = fakeTimers;
exports.controlledCleanupProof = controlledCleanupProof;
exports.completionTap = completionTap;
exports.injectedKill = injectedKill;
exports.registryFixture = registryFixture;
exports.sTapFixture = sTapFixture;
exports.memberTapFixture = memberTapFixture;
exports.makeStubScheduler = makeStubScheduler;
exports.runProgressReporter = runProgressReporter;
exports.startupOwnershipHarness = startupOwnershipHarness;
exports.preparedOwnerHarness = preparedOwnerHarness;
exports.makeFaultedSchedulerBroker = makeFaultedSchedulerBroker;
exports.observeSchedulerFinalizer = observeSchedulerFinalizer;
exports.releaseFaultedScheduler = releaseFaultedScheduler;
exports.assertSchedulerFixtureDrained = assertSchedulerFixtureDrained;
exports.interceptTestResultReference = interceptTestResultReference;
exports.captureProcessOutput = captureProcessOutput;
exports.throwOnTestResultReference = throwOnTestResultReference;
exports.admissionTimeoutError = admissionTimeoutError;
exports.logicalFinalizationEvidence = logicalFinalizationEvidence;
exports.logicalPublicationWorld = logicalPublicationWorld;
exports.readSuiteReceipt = readSuiteReceipt;
exports.completionFence = completionFence;
exports.assertNativePhases = assertNativePhases;
exports.controlledNativePass = controlledNativePass;
exports.controlledPublicationLauncher = controlledPublicationLauncher;
exports.orderedRejectionFence = orderedRejectionFence;
