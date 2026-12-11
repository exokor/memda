'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const CLEANUP_SECRET_SENTINEL = 'SYNTHETIC-CLEANUP-EXCEPTION-SENTINEL-7f3c1a';
const RELEASE_EXIT_OBSERVATION_TAG = 'L2_SCHEDULER_RELEASE_EXIT_OBSERVATION';
const RELEASE_EXIT_TAG = '[failed-release]';
const ADMISSION_EXIT_TAG = '[failed-admission]';
const EXIT_REENTRY_OBSERVATION_TAG = 'L2_SCHEDULER_EXIT_REENTRY_OBSERVATION';



// Records every path argument (and every string result) the guard hands the
// injected filesystem, so a canonicalization claim is observable, not assumed.
function recordingFs(observed) {
  const impl = { ...fs };
  for (const name of ['realpathSync', 'statSync', 'lstatSync', 'readFileSync', 'readdirSync', 'mkdirSync', 'rmSync', 'unlinkSync', 'renameSync', 'existsSync', 'openSync', 'writeFileSync', 'mkdtempSync', 'accessSync']) {
    if (typeof fs[name] !== 'function') continue;
    const original = fs[name];
    impl[name] = (...args) => {
      for (const arg of args) if (typeof arg === 'string') observed.paths.push(arg);
      const value = original.apply(fs, args);
      if (typeof value === 'string') observed.paths.push(value);
      return value;
    };
  }
  if (fs.realpathSync && typeof fs.realpathSync.native === 'function') {
    impl.realpathSync.native = (...args) => {
      for (const arg of args) if (typeof arg === 'string') observed.paths.push(arg);
      const value = fs.realpathSync.native.apply(fs, args);
      if (typeof value === 'string') observed.paths.push(value);
      return value;
    };
  }
  return impl;
}

function logicalGuardHolderChildSource({ poolDir, heldPath, donePath }) {
  return `'use strict';
const { createLogicalMutationGuard } = require(${JSON.stringify(S.LOGICAL_GUARD_MODULE_PATH)});
const fs = require('node:fs');
const guard = createLogicalMutationGuard({ poolDir: ${JSON.stringify(poolDir)} });
const result = guard.tryRun((token) => {
  guard.assertCurrent(token);
  // writeFileSync needs no event-loop turn: this proof lands on disk while the
  // write transaction is still open and this process is blocked on the read below.
  fs.writeFileSync(${JSON.stringify(heldPath)}, JSON.stringify({ pid: process.pid, snapshot: guard.snapshot() }));
  const buffer = new Uint8Array(1);
  const bytes = fs.readSync(0, buffer, 0, 1, null);
  return { bytes, released: buffer[0], active: guard.snapshot().active };
});
fs.writeFileSync(${JSON.stringify(donePath)}, JSON.stringify({ result, snapshot: guard.snapshot(), close: guard.close() }));
`;
}

function runLogicalGuardHolderChild(t, { poolDir }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logical-guard-holder-'));
  const scriptPath = path.join(dir, 'logical-guard-holder.cjs');
  const heldPath = path.join(dir, 'held.json');
  const donePath = path.join(dir, 'done.json');
  const stderrPath = path.join(dir, 'stderr.txt');
  fs.writeFileSync(scriptPath, logicalGuardHolderChildSource({ poolDir, heldPath, donePath }));
  const stderrFd = fs.openSync(stderrPath, 'w');
  const child = S.spawn(process.execPath, [scriptPath], {
    stdio: ['pipe', 'ignore', stderrFd],
    env: { PATH: process.env.PATH },
    cwd: dir,
  });
  // A closed stdin is the EXPECTED shape of a cooperative release, so it is recorded as a
  // fixture diagnostic instead of becoming an unhandled 'error' event on the pipe. It is a
  // diagnostic only: never evidence that the child or the guard behaved correctly.
  const diagnostics = { stdinError: null };
  child.stdin.on('error', (error) => {
    if (!diagnostics.stdinError) diagnostics.stdinError = { code: error && error.code, message: error && error.message };
  });
  const exited = new Promise((resolve) => {
    let code = null;
    let signal = null;
    let spawnError = null;
    child.on('error', (error) => { spawnError = error; });
    child.on('exit', (exitCode, exitSignal) => { code = exitCode; signal = exitSignal; });
    child.on('close', () => {
      // stderr is read HERE, while the child directory still exists; the descriptor is closed
      // exactly once, in the same callback.
      const stderr = fs.readFileSync(stderrPath, 'utf8');
      try { fs.closeSync(stderrFd); } catch { /* fixture cleanup only */ }
      resolve({ code, signal, spawnError, stderr });
    });
  });
  // ONE cached join, and ONE combined teardown hook: release the child cooperatively (EOF on its
  // stdin), await the real exit/close callback (stderr read included), and only then remove the
  // child directory. Repeated calls resolve the same promise, so there is no second directory
  // removal, no write after end and no read of a closed descriptor, and no unawaited kill.
  let released = false;
  let join = null;
  function releaseAndJoin() {
    if (join !== null) return join;
    if (!released) {
      released = true;
      try { child.stdin.end(); } catch { /* already released */ }
    }
    join = exited.then((result) => {
      fs.rmSync(dir, { recursive: true, force: true });
      return result;
    });
    return join;
  }
  t.after(() => releaseAndJoin());
  return { child, dir, heldPath, donePath, stderrPath, diagnostics, exited, releaseAndJoin };
}

function logicalOwnerExitChildSource({ initialExit, stderrMode }) {
  return `
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DelegatedSlotBroker, borrowReservation, markerPath } = require(${JSON.stringify(S.TEST_SLOT_DELEGATION_PATH)});
const { createPureLogicalMutationGuard } = require(${JSON.stringify(path.join(S.INTEGRATION_REPO_ROOT, 'tests', 'helpers', 'logical-mutation-guard.js'))});

const observations = {
  syncFd2: 0, asyncStderr: 0, diagnostic: null, exitCodeAtWrite: 'unset',
  borrowError: null, held: null, guardPending: null, pendingBeforeExit: null, claimedCanonical: null,
};
const realWriteSync = fs.writeSync;
fs.writeSync = function (fd, ...rest) {
  if (fd === 2) {
    observations.syncFd2 += 1;
    observations.exitCodeAtWrite = process.exitCode === undefined ? 'undefined' : String(process.exitCode);
    const first = rest[0];
    const payload = typeof first === 'string' ? first : (Buffer.isBuffer(first) ? first.toString('utf8') : '');
    if (observations.diagnostic === null && payload) observations.diagnostic = payload;
    if (${JSON.stringify(stderrMode)} === 'throw') {
      // Synthetic refusal: the fd itself is healthy, the wrapper refuses the write.
      throw Object.assign(new Error('SECRET-FD2-REFUSED'), { code: 'EBADF' });
    }
    // Otherwise (including the genuinely closed case) the real write is exercised.
  }
  return realWriteSync.apply(fs, [fd, ...rest]);
};
const realStderrWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = function (...args) { observations.asyncStderr += 1; return realStderrWrite(...args); };

// The world lives BENEATH the directory the parent created and will remove after close.
// Canonicalize it FIRST: the owner resolves its broker directory through realpath, so a
// /var -> /private/var alias would leave this fixture comparing lexical marker paths against
// canonical ones and the injected refusal would never fire.
const worldRootLexical = process.env.OWNER_EXIT_WORLD;
fs.mkdirSync(worldRootLexical, { recursive: true });
const worldRoot = fs.realpathSync(worldRootLexical);
const dir = path.join(worldRoot, 'slots');
const since = new Date().toISOString();
const record = { pid: 100, ppid: 1, delegationNonce: 'a'.repeat(32), since, resource: { memoryBytes: 512 }, delegationVersion: 2 };
for (const slot of [0, 1]) {
  const slotDir = path.join(dir, String(slot));
  fs.mkdirSync(slotDir, { recursive: true });
  fs.writeFileSync(path.join(slotDir, 'owner.json'), JSON.stringify(record));
}
const descriptor = {
  version: 2,
  dir,
  root: { issuer: record, slots: [0, 1].map((slot) => ({ slot, owner: record, memoryBytes: 512, delegationVersion: 2 })) },
  chain: [],
  reservationCoverage: { cpuSlots: 2, memoryBytes: 1024 },
};
const owner = { pid: process.pid, ppid: process.ppid };
const kill = () => {};
const parentOf = (pid) => (pid === process.pid ? 100 : null);
const failedMarker = markerPath(dir, record, 1);
const shim = {
  ...fs,
  rmSync(target, ...args) {
    if (String(target) === failedMarker) throw Object.assign(new Error('SECRET-FS-REFUSAL'), { code: 'EACCES' });
    return fs.rmSync(target, ...args);
  },
};
// Slot 0 stays occupied by an unrelated valid claim, so an exact two-slot borrow is partial.
const foreignDir = markerPath(dir, record, 0);
fs.mkdirSync(foreignDir, { recursive: true });
fs.writeFileSync(path.join(foreignDir, 'owner.json'), JSON.stringify({ ...record, pid: 55555, ppid: 100, delegationNonce: 'b'.repeat(32) }));
const broker = new DelegatedSlotBroker({
  descriptor, owner, fsImpl: shim, kill, parentOf,
  mutationGuardFactory: ({ poolDir }) => createPureLogicalMutationGuard({ poolDir }),
});
try {
  borrowReservation(descriptor, { max: 2, exact: true, owner, recoveryOwner: broker, fsImpl: shim, kill, parentOf });
} catch (error) {
  observations.borrowError = { name: error && error.name ? error.name : null, code: error && error.code ? error.code : null };
}
observations.held = broker.held();
observations.guardPending = broker.snapshotRecovery().guardPending;
// Proof that a REAL claim is retained (not an alias artifact) before the process exits.
observations.pendingBeforeExit = broker.snapshotRecovery().pending.length;
observations.claimedCanonical = fs.existsSync(failedMarker);
if (${JSON.stringify(stderrMode)} === 'closed') {
  // Genuinely close fd 2 so the production diagnostic meets a real EBADF.
  try { fs.closeSync(2); } catch { observations.closeFd2Failed = true; }
}
process.exitCode = ${JSON.stringify(initialExit)};
// Registered AFTER the owner exists, so the production exit listener runs first.
process.on('exit', () => {
  try { fs.writeSync(1, JSON.stringify(observations) + '\\n'); } catch { /* observation is best effort */ }
});
`;
}

function runLogicalOwnerExitChild({ initialExit, stderrMode }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `owner-exit-${stderrMode}-${initialExit}-`));
  const scriptPath = path.join(dir, 'owner-exit-child.cjs');
  fs.writeFileSync(scriptPath, logicalOwnerExitChildSource({ initialExit, stderrMode }));
  const stdoutPath = path.join(dir, 'stdout.txt');
  const stderrPath = path.join(dir, 'stderr.txt');
  const stdoutFd = fs.openSync(stdoutPath, 'w');
  const stderrFd = fs.openSync(stderrPath, 'w');
  const child = S.spawn(process.execPath, [scriptPath], {
    stdio: ['ignore', stdoutFd, stderrFd],
    env: { PATH: process.env.PATH, OWNER_EXIT_WORLD: path.join(dir, 'world') },
    cwd: dir,
  });
  return new Promise((resolve) => {
    let code = null;
    let signal = null;
    let spawnError = null;
    child.on('error', (error) => { spawnError = error; });
    child.on('exit', (exitCode, exitSignal) => { code = exitCode; signal = exitSignal; });
    child.on('close', () => {
      fs.closeSync(stdoutFd);
      fs.closeSync(stderrFd);
      const stdout = fs.readFileSync(stdoutPath, 'utf8');
      const stderr = fs.readFileSync(stderrPath, 'utf8');
      resolve({ dir, code, signal, spawnError, stdout, stderr });
    });
  });
}

// ---------------------------------------------------------------------------
// L2-A successful logical LOAN exit ownership (tests-only): a release the caller REQUESTED
// and that a real filesystem refusal could not complete must keep the loan (and exactly one
// temporary exit listener) while it is unfinished, and that listener must perform ONE
// bounded recovery at REAL process exit -- never a synthetic process.emit('exit'). The child
// builds two real loans with the ACTUAL production owner and its DEFAULT guard (the real
// native node:sqlite seam) inside a private os.tmpdir() world beneath the directory the
// parent removes only after the real close: no db.initDb, no account state, no host port.
// ---------------------------------------------------------------------------

function logicalOwnerLoanExitChildSource({ initialExit, stderrMode, healBeforeExit }) {
  return `
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DelegatedSlotBroker, markerPath } = require(${JSON.stringify(S.TEST_SLOT_DELEGATION_PATH)});

// The ONE fixed production diagnostic tag. Classification is by PAYLOAD, never by fd alone:
// SQLite's own ExperimentalWarning also reaches fd 2 through fs.writeSync, and a write-first spy
// would otherwise capture that warning as the production diagnostic and mask the real witness.
const OWNER_DIAGNOSTIC_TAG = '[logical-owner]';

const observations = {
  syncFd2: 0, syncFd2Raw: 0, asyncStderrWrites: 0, asyncStderrTagged: 0, diagnostic: null, exitCodeAtWrite: 'unset', closeFd2Failed: false,
  releaseResult: null, snapshotOk: null, snapshotPending: null, guardPending: null,
  heldBeforeExit: null, requestedMarkerBeforeExit: null, siblingMarkerBeforeExit: null, siblingSlot: null,
  heldAfterOwnerListener: null, requestedMarkerAfter: null, siblingMarkerAfter: null,
};
const realWriteSync = fs.writeSync;
fs.writeSync = function (fd, ...rest) {
  if (fd === 2) {
    const first = rest[0];
    const payload = typeof first === 'string' ? first : (Buffer.isBuffer(first) ? first.toString('utf8') : '');
    // Untagged fd-2 writes (the runtime's own warning, anything else) are delegated UNCHANGED and
    // counted separately, so the tagged counters below stay a witness of production behaviour only.
    if (!payload.includes(OWNER_DIAGNOSTIC_TAG)) {
      observations.syncFd2Raw += 1;
      return realWriteSync.apply(fs, [fd, ...rest]);
    }
    observations.syncFd2 += 1;
    observations.exitCodeAtWrite = process.exitCode === undefined ? 'undefined' : String(process.exitCode);
    if (observations.diagnostic === null && payload) observations.diagnostic = payload;
    if (${JSON.stringify(stderrMode)} === 'throw') {
      // Synthetic refusal: the fd itself is healthy, the wrapper refuses ONLY the tagged diagnostic.
      throw Object.assign(new Error('SECRET-FD2-REFUSED'), { code: 'EBADF' });
    }
  }
  return realWriteSync.apply(fs, [fd, ...rest]);
};
// The ASYNC stderr path is counted, and separately counted for the fixed exit-diagnostic tag:
// the native node:sqlite ExperimentalWarning legitimately writes ONCE through this path, so the
// assertion is on the diagnostic payload, never on the raw count.
const realStderrWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = function (...args) {
  observations.asyncStderrWrites += 1;
  const first = args[0];
  const payload = typeof first === 'string' ? first : (Buffer.isBuffer(first) ? first.toString('utf8') : '');
  if (payload.includes(OWNER_DIAGNOSTIC_TAG)) observations.asyncStderrTagged += 1;
  return realStderrWrite(...args);
};

// The world lives BENEATH the directory the parent created and removes only after the real
// close. Canonicalize it FIRST: the owner resolves its broker directory through realpath, so a
// /var -> /private/var alias would leave the injected refusal comparing a lexical path against
// a canonical one and the refusal would never fire.
const worldRootLexical = process.env.OWNER_EXIT_WORLD;
fs.mkdirSync(worldRootLexical, { recursive: true });
const worldRoot = fs.realpathSync(worldRootLexical);
const dir = path.join(worldRoot, 'slots');
const since = new Date().toISOString();
const record = { pid: 100, ppid: 1, delegationNonce: 'a'.repeat(32), since, resource: { memoryBytes: 512 }, delegationVersion: 2 };
for (const slot of [0, 1]) {
  const slotDir = path.join(dir, String(slot));
  fs.mkdirSync(slotDir, { recursive: true });
  fs.writeFileSync(path.join(slotDir, 'owner.json'), JSON.stringify(record));
}
const descriptor = {
  version: 2,
  dir,
  root: { issuer: record, slots: [0, 1].map((slot) => ({ slot, owner: record, memoryBytes: 512, delegationVersion: 2 })) },
  chain: [],
  reservationCoverage: { cpuSlots: 2, memoryBytes: 1024 },
};
const owner = { pid: process.pid, ppid: process.ppid };
const kill = () => {};
const parentOf = (pid) => (pid === process.pid ? 100 : null);
const requestedMarker = markerPath(dir, record, 0);
const siblingMarker = markerPath(dir, record, 1);
const refusal = { armed: true };
const shim = {
  ...fs,
  rmSync(target, ...args) {
    // The injected refusal carries a synthetic secret: neither this child's output nor the
    // production diagnostic may ever echo it.
    if (refusal.armed && String(target) === requestedMarker) {
      throw Object.assign(new Error('SECRET-FS-REFUSAL'), { code: 'EACCES' });
    }
    return fs.rmSync(target, ...args);
  },
};
// The ACTUAL production owner with its DEFAULT guard: nothing is injected for the guard.
const broker = new DelegatedSlotBroker({ descriptor, owner, fsImpl: shim, kill, parentOf });
const requested = broker.borrowUpTo({ max: 1 });
const sibling = broker.borrowUpTo({ max: 1 });
observations.siblingSlot = sibling.slots[0];
observations.releaseResult = requested.release();
const snapshot = broker.snapshotRecovery();
observations.snapshotOk = snapshot.ok === true;
observations.snapshotPending = snapshot.pending.length;
observations.guardPending = snapshot.guardPending === true;
observations.heldBeforeExit = broker.held();
observations.requestedMarkerBeforeExit = fs.existsSync(requestedMarker);
observations.siblingMarkerBeforeExit = fs.existsSync(siblingMarker);
if (${JSON.stringify(healBeforeExit)}) refusal.armed = false;
if (${JSON.stringify(stderrMode)} === 'closed') {
  // Genuinely close fd 2 so the production diagnostic meets a real EBADF.
  try { fs.closeSync(2); } catch { observations.closeFd2Failed = true; }
}
process.exitCode = ${JSON.stringify(initialExit)};
// Registered AFTER the production listener exists, so it reports the REAL post-recovery state.
process.on('exit', () => {
  observations.heldAfterOwnerListener = broker.held();
  observations.requestedMarkerAfter = fs.existsSync(requestedMarker);
  observations.siblingMarkerAfter = fs.existsSync(siblingMarker);
  try { fs.writeSync(1, JSON.stringify(observations) + '\\n'); } catch { /* observation is best effort */ }
});
`;
}

function runLogicalOwnerLoanExitChild({ initialExit, stderrMode, healBeforeExit }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `owner-loan-exit-${stderrMode}-${initialExit}-`));
  const scriptPath = path.join(dir, 'owner-loan-exit-child.cjs');
  fs.writeFileSync(scriptPath, logicalOwnerLoanExitChildSource({ initialExit, stderrMode, healBeforeExit }));
  const stdoutPath = path.join(dir, 'stdout.txt');
  const stderrPath = path.join(dir, 'stderr.txt');
  const stdoutFd = fs.openSync(stdoutPath, 'w');
  const stderrFd = fs.openSync(stderrPath, 'w');
  const child = S.spawn(process.execPath, [scriptPath], {
    stdio: ['ignore', stdoutFd, stderrFd],
    env: { PATH: process.env.PATH, OWNER_EXIT_WORLD: path.join(dir, 'world') },
    cwd: dir,
  });
  return new Promise((resolve) => {
    let code = null;
    let signal = null;
    let spawnError = null;
    child.on('error', (error) => { spawnError = error; });
    child.on('exit', (exitCode, exitSignal) => { code = exitCode; signal = exitSignal; });
    // The real close is joined HERE: both output descriptors are closed and read only now, and
    // the caller removes the child's private world only after this promise resolves.
    child.on('close', () => {
      fs.closeSync(stdoutFd);
      fs.closeSync(stderrFd);
      resolve({
        dir, code, signal, spawnError,
        stdout: fs.readFileSync(stdoutPath, 'utf8'),
        stderr: fs.readFileSync(stderrPath, 'utf8'),
      });
    });
  });
}

// `releaseFault` is the raw broker release behaviour for the HANDED-OFF loan ('refuse' |
// 'throw'); `admissionFault` adds a post-grant admission failure for the SAME scheduler;
// `healBeforeExit` restores the handed-off loan's release before the natural exit, so the
// exit pass has something real to reconcile; `healAdmissionBeforeExit` is its inverse and
// restores only the faulted ADMISSION's release, so the exit pass heals one collection while
// the other keeps failing. `stderrMode` ('normal' | 'throw' | 'closed') keeps the existing
// refusing-fd-2 and closed-fd-2 shapes.
function schedulerReleaseExitChildSource({ releaseFault, healBeforeExit = false, healAdmissionBeforeExit = false, admissionFault = false, initialExit = 0, stderrMode = 'normal' }) {
  return `'use strict';
const { TestResourceScheduler } = require(${JSON.stringify(S.SCHEDULER_MODULE_PATH)});
const fs = require('node:fs');

const RELEASE_FAULT = ${JSON.stringify(releaseFault)};
const HEAL_BEFORE_EXIT = ${JSON.stringify(healBeforeExit === true)};
const HEAL_ADMISSION_BEFORE_EXIT = ${JSON.stringify(healAdmissionBeforeExit === true)};
const ADMISSION_FAULT = ${JSON.stringify(admissionFault === true)};
const INITIAL_EXIT = ${JSON.stringify(initialExit)};
const STDERR_MODE = ${JSON.stringify(stderrMode)};
const SECRET = ${JSON.stringify(CLEANUP_SECRET_SENTINEL)};
const OBSERVATION_TAG = ${JSON.stringify(RELEASE_EXIT_OBSERVATION_TAG)};
const RELEASE_TAG = ${JSON.stringify(RELEASE_EXIT_TAG)};
const ADMISSION_TAG = ${JSON.stringify(ADMISSION_EXIT_TAG)};
const ORIGINAL = new Error('synthetic post-grant admission failure');
const CLEANUP = Object.freeze(new Error(SECRET));

// Measured before anything installs a listener, so every exit-listener count below is a
// delta and never a guess about Node's own internals.
const baselineExitListeners = process.listenerCount('exit');
const observations = {
  firstReceipt: null, firstReleaseThrew: null, outcomesBeforeRelease: null,
  listenerCountDuringFirstRelease: null, listenersBeforeObserver: null,
  failedReleasesAfterRequest: null, failedAdmissionsAfterRequest: null, activeAfterRequest: null,
  acquireCalls: null, releaseCalls: null, heldAtExit: null, outcomes: null,
  queuedStarted: false, activeCount: null, queuedCount: null, heldPortsCount: null,
  resourceCounts: null, failedReleases: null, failedAdmissions: null, syncFd2: 0,
  exitCodeAtWrite: 'unset', diagnostic: null, tagged: [], closeFd2Failed: false,
};

// Narrow fd-2 interception: only a write carrying one of the two fixed production tags is
// matched (anything else, including a runtime warning, is forwarded unchanged), so the
// counters below are a witness of production behaviour and nothing else.
const realWriteSync = fs.writeSync;
fs.writeSync = function (fd, ...rest) {
  if (fd === 2) {
    const first = rest[0];
    const payload = typeof first === 'string' ? first : (Buffer.isBuffer(first) ? first.toString('utf8') : '');
    if (payload.includes(RELEASE_TAG) || payload.includes(ADMISSION_TAG)) {
      observations.syncFd2 += 1;
      observations.exitCodeAtWrite = process.exitCode === undefined ? 'undefined' : String(process.exitCode);
      if (observations.diagnostic === null) observations.diagnostic = payload;
      observations.tagged.push(payload);
      if (STDERR_MODE === 'throw') throw Object.assign(new Error(SECRET), { code: 'EBADF' });
    }
  }
  return realWriteSync.apply(fs, [fd, ...rest]);
};

// A private broker with its own per-lease claim, release counter and post-grant fault. The
// descriptor fault is recorded from the request id, so it is armed BEFORE _finalize reads
// the descriptor (a genuine post-grant admission failure), while every other lease is
// handed off normally.
// Two independent per-category faults: the handed-off loan and the faulted admission. A
// healed cell flips exactly one of them, so the exit pass can heal one collection while the
// other keeps failing.
const state = { handedRelease: RELEASE_FAULT, admissionRelease: 'refuse', held: [], releaseCalls: [], acquireCalls: 0, faulted: new Set(), sawFirstRelease: false };
const broker = {
  excludedPorts: [],
  async acquire(request) {
    const index = state.acquireCalls;
    state.acquireCalls += 1;
    state.held[index] = true;
    state.releaseCalls[index] = 0;
    if (String(request.phase).includes('admission-fault')) state.faulted.add(index);
    return {
      ports: { start: 45000 + index * 64, end: 45063 + index * 64 },
      resource: { synthetic: true, index },
      exclusive: null,
      release() {
        state.releaseCalls[index] += 1;
        if (!state.sawFirstRelease) {
          // The production backstop must already exist BEFORE the first raw cleanup call.
          state.sawFirstRelease = true;
          observations.listenerCountDuringFirstRelease = process.listenerCount('exit');
        }
        const behavior = state.faulted.has(index) ? state.admissionRelease : state.handedRelease;
        if (behavior === 'throw') throw CLEANUP;
        if (behavior === 'refuse') return false;
        state.held[index] = false;
        return true;
      },
      get descriptor() {
        if (state.faulted.has(index)) throw ORIGINAL;
        return null;
      },
    };
  },
};

const scheduler = new TestResourceScheduler({ maxConcurrent: 3, slotBroker: broker, resourceLimits: { 'local-server': 3 } });
const outcomes = { handed: 'pending', sibling: 'pending', admission: ADMISSION_FAULT ? 'pending' : 'skipped', queued: 'pending' };
let handedLease = null;
// Readiness is the ACTUAL acquisition promises, never a fixed scheduling turn: the three
// intended handoffs are joined below, and the queued request is deliberately NOT joined --
// it must stay queued, and an unresolved promise keeps node alive for nothing.
const handoff = scheduler.acquire({ id: 'release-child-handoff', resources: ['local-server', 'sqlite-writer:l2-hand.db'], portCount: 1 }).then(
  (lease) => { outcomes.handed = 'resolved'; handedLease = lease; },
  (error) => { outcomes.handed = error === ORIGINAL ? 'rejected-original' : 'rejected-other'; },
);
const siblingHandoff = scheduler.acquire({ id: 'release-child-untouched', resources: ['local-server', 'sqlite-writer:l2-other.db'], portCount: 1 }).then(
  () => { outcomes.sibling = 'resolved'; },
  () => { outcomes.sibling = 'rejected'; },
);
const admissionHandoff = ADMISSION_FAULT
  ? scheduler.acquire({ id: 'release-child-admission-fault', resources: ['local-server', 'sqlite-writer:l2-adm.db'], portCount: 1 }).then(
    () => { outcomes.admission = 'resolved'; },
    (error) => { outcomes.admission = error === ORIGINAL ? 'rejected-original' : 'rejected-other'; },
  )
  : Promise.resolve();
// Blocked by exactly one thing: the handed-off loan's own token. A pass that both healed
// that loan AND drained the queue would start this request.
scheduler.acquire({ id: 'release-child-queued', resources: ['local-server', 'sqlite-writer:l2-hand.db'], portCount: 1 }).then(
  () => { outcomes.queued = 'admitted'; },
  () => { outcomes.queued = 'rejected'; },
);

(async () => {
  await Promise.all([handoff, siblingHandoff, admissionHandoff]);
  // The intended handoffs, recorded from the safe outcome labels BEFORE the release is
  // observed: a wrong admission must fail as a handoff mismatch, not as a release mismatch.
  observations.outcomesBeforeRelease = { ...outcomes };
  observations.firstReleaseThrew = false;
  try {
    observations.firstReceipt = handedLease.release();
  } catch {
    // OLD source: a THROW from the raw cleanup escapes this public call. Recording it as a
    // boolean (never the raw error, value or message) keeps the observation and the natural
    // exit alive, so the run reports a causal RED instead of a missing observation.
    observations.firstReleaseThrew = true;
    observations.firstReceipt = null;
  }
  const afterRequest = scheduler.snapshot();
  observations.failedReleasesAfterRequest = afterRequest.failedReleases === undefined ? null : afterRequest.failedReleases;
  observations.failedAdmissionsAfterRequest = afterRequest.failedAdmissions === undefined ? null : afterRequest.failedAdmissions;
  observations.activeAfterRequest = afterRequest.active.length;
  if (HEAL_BEFORE_EXIT) state.handedRelease = 'success';
  if (HEAL_ADMISSION_BEFORE_EXIT) state.admissionRelease = 'success';
  // Exactly the production-owned listeners, measured BEFORE this child adds its observer --
  // so the count can never include the observer itself.
  observations.listenersBeforeObserver = process.listenerCount('exit');
  process.on('exit', () => {
    const snapshot = scheduler.snapshot();
    observations.acquireCalls = state.acquireCalls;
    observations.releaseCalls = state.releaseCalls.slice();
    observations.heldAtExit = state.held.slice();
    observations.outcomes = outcomes;
    observations.queuedStarted = outcomes.queued === 'admitted';
    observations.activeCount = snapshot.active.length;
    observations.queuedCount = snapshot.queued.length;
    observations.heldPortsCount = snapshot.heldPorts.length;
    observations.resourceCounts = snapshot.resourceCounts;
    observations.failedReleases = snapshot.failedReleases === undefined ? null : snapshot.failedReleases;
    observations.failedAdmissions = snapshot.failedAdmissions === undefined ? null : snapshot.failedAdmissions;
    observations.baselineExitListeners = baselineExitListeners;
    try { fs.writeSync(1, OBSERVATION_TAG + ' ' + JSON.stringify(observations) + '\\n'); } catch { /* observation is best effort */ }
  });
  if (STDERR_MODE === 'closed') { try { fs.closeSync(2); } catch { observations.closeFd2Failed = true; } }
  process.exitCode = INITIAL_EXIT;
})();
`;
}

function runSchedulerReleaseExitChild(t, scenario) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `l2-release-exit-${scenario.releaseFault}-${scenario.initialExit}-`));
  // The child's private world is removed only here, after the awaited real close below.
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scriptPath = path.join(dir, 'scheduler-release-exit-child.cjs');
  fs.writeFileSync(scriptPath, schedulerReleaseExitChildSource(scenario));
  const stdoutPath = path.join(dir, 'stdout.txt');
  const stderrPath = path.join(dir, 'stderr.txt');
  const stdoutFd = fs.openSync(stdoutPath, 'w');
  const stderrFd = fs.openSync(stderrPath, 'w');
  const child = S.spawn(process.execPath, [scriptPath], {
    stdio: ['ignore', stdoutFd, stderrFd],
    env: { PATH: process.env.PATH },
    cwd: dir,
  });
  return new Promise((resolve) => {
    let code = null;
    let signal = null;
    let spawnError = null;
    // Captured immediately, before any await: the native code/null signal is the contract
    // under test, not an inferred state.
    child.on('error', (error) => { spawnError = error; });
    child.on('exit', (exitCode, exitSignal) => { code = exitCode; signal = exitSignal; });
    // The real close is joined HERE: both descriptors are closed and read only now.
    child.on('close', () => {
      fs.closeSync(stdoutFd);
      fs.closeSync(stderrFd);
      const stdout = fs.readFileSync(stdoutPath, 'utf8');
      const stderr = fs.readFileSync(stderrPath, 'utf8');
      const line = stdout.split('\n').find((row) => row.startsWith(RELEASE_EXIT_OBSERVATION_TAG));
      resolve({
        dir, code, signal, spawnError, stdout, stderr,
        observation: line ? JSON.parse(line.slice(RELEASE_EXIT_OBSERVATION_TAG.length + 1)) : null,
      });
    });
  });
}

function requireReleaseExitObservation(run) {
  assert.equal(run.spawnError, null, `the child must start: ${run.stdout} ${run.stderr}`);
  assert.ok(run.observation, `the child must report its exit observation (${RELEASE_EXIT_OBSERVATION_TAG}): ${run.stdout} ${run.stderr}`);
  return run.observation;
}

function schedulerExitReentryChildSource() {
  return `'use strict';
const { TestResourceScheduler } = require(${JSON.stringify(S.SCHEDULER_MODULE_PATH)});
const fs = require('node:fs');

const OBSERVATION_TAG = ${JSON.stringify(EXIT_REENTRY_OBSERVATION_TAG)};
const RELEASE_TAG = ${JSON.stringify(RELEASE_EXIT_TAG)};
// Measured before anything installs a listener, so every count below is a delta.
const baselineExitListeners = process.listenerCount('exit');
const observations = {
  acquires: null, rawCalls: null, held: null, nested: null, queuedStarted: false, queuedCount: null,
  activeCount: null, failedReleases: null, syncFd2: 0, exitCodeAtWrite: 'unset', diagnostic: null,
  listenersBeforeObserver: null, baselineExitListeners,
};

// Narrow fd-2 capture: only the one fixed production tag is matched.
const realWriteSync = fs.writeSync;
fs.writeSync = function (fd, ...rest) {
  if (fd === 2) {
    const first = rest[0];
    const payload = typeof first === 'string' ? first : (Buffer.isBuffer(first) ? first.toString('utf8') : '');
    if (payload.includes(RELEASE_TAG)) {
      observations.syncFd2 += 1;
      observations.exitCodeAtWrite = process.exitCode === undefined ? 'undefined' : String(process.exitCode);
      if (observations.diagnostic === null) observations.diagnostic = payload;
    }
  }
  return realWriteSync.apply(fs, [fd, ...rest]);
};

// Two handed-off loans that BOTH refuse their first release, plus ONE queued request blocked by the
// second loan's own token. The first claim's raw release re-enters the public API during the exit
// pass; the second claim is healable only inside that pass.
const state = { exitPass: false, healed: false, acquires: 0, raw: [], nested: null, queued: 'pending' };
const broker = { excludedPorts: [], async acquire() {
  const index = state.acquires;
  state.acquires += 1;
  const claim = { index, held: true, calls: 0, resource: { cpuSlots: 1 }, release() {
    claim.calls += 1;
    if (state.exitPass && index === 0) state.nested = scheduler.retryFailedReleases();
    if (!state.healed && (!state.exitPass || index === 0)) return false;
    claim.held = false;
    return true;
  } };
  state.raw.push(claim);
  return claim;
} };

const scheduler = new TestResourceScheduler({ maxConcurrent: 3, slotBroker: broker });
const first = scheduler.acquire({ id: 'exit-reentry-first', resources: ['sqlite-writer:one.db'] });
const second = scheduler.acquire({ id: 'exit-reentry-second', resources: ['sqlite-writer:two.db'] });
// Deliberately NOT joined: this request must stay queued, and an unresolved promise does not keep
// node alive for anything.
scheduler.acquire({ id: 'exit-reentry-queued', resources: ['sqlite-writer:two.db'] }).then(
  () => { state.queued = 'admitted'; },
  () => { state.queued = 'rejected'; },
);

(async () => {
  const handed = await Promise.all([first, second]);
  handed[0].release();
  handed[1].release();
  state.exitPass = true;
  // Exactly the production-owned listeners, measured BEFORE this witness is registered.
  observations.listenersBeforeObserver = process.listenerCount('exit');
  process.on('exit', () => {
    const snapshot = scheduler.snapshot();
    observations.acquires = state.acquires;
    observations.rawCalls = state.raw.map((row) => row.calls);
    observations.held = state.raw.map((row) => row.held);
    observations.nested = state.nested === null ? null : { ok: state.nested.ok, pending: state.nested.pending };
    observations.queuedStarted = state.queued === 'admitted';
    observations.queuedCount = snapshot.queued.length;
    observations.activeCount = snapshot.active.length;
    observations.failedReleases = snapshot.failedReleases === undefined ? null : snapshot.failedReleases;
    try { fs.writeSync(1, OBSERVATION_TAG + ' ' + JSON.stringify(observations) + '\\n'); } catch { /* observation is best effort */ }
  });
  process.exitCode = 0;
})();
`;
}

function runExitReentryChild(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2-exit-reentry-'));
  // The child's private world is removed only here, after the awaited real close below.
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scriptPath = path.join(dir, 'exit-reentry-child.cjs');
  fs.writeFileSync(scriptPath, schedulerExitReentryChildSource());
  const stdoutPath = path.join(dir, 'stdout.txt');
  const stderrPath = path.join(dir, 'stderr.txt');
  const stdoutFd = fs.openSync(stdoutPath, 'w');
  const stderrFd = fs.openSync(stderrPath, 'w');
  const child = S.spawn(process.execPath, [scriptPath], {
    stdio: ['ignore', stdoutFd, stderrFd],
    env: { PATH: process.env.PATH },
    cwd: dir,
  });
  return new Promise((resolve) => {
    let code = null;
    let signal = null;
    let spawnError = null;
    // Captured immediately, before any await: the native code/null signal is the contract.
    child.on('error', (error) => { spawnError = error; });
    child.on('exit', (exitCode, exitSignal) => { code = exitCode; signal = exitSignal; });
    // The real close is joined HERE: both descriptors are closed and read only now.
    child.on('close', () => {
      fs.closeSync(stdoutFd);
      fs.closeSync(stderrFd);
      const stdout = fs.readFileSync(stdoutPath, 'utf8');
      const stderr = fs.readFileSync(stderrPath, 'utf8');
      const line = stdout.split('\n').find((row) => row.startsWith(EXIT_REENTRY_OBSERVATION_TAG));
      resolve({
        dir, code, signal, spawnError, stdout, stderr,
        observation: line ? JSON.parse(line.slice(EXIT_REENTRY_OBSERVATION_TAG.length + 1)) : null,
      });
    });
  });
}
exports.recordingFs = recordingFs;
exports.logicalGuardHolderChildSource = logicalGuardHolderChildSource;
exports.runLogicalGuardHolderChild = runLogicalGuardHolderChild;
exports.logicalOwnerExitChildSource = logicalOwnerExitChildSource;
exports.runLogicalOwnerExitChild = runLogicalOwnerExitChild;
exports.logicalOwnerLoanExitChildSource = logicalOwnerLoanExitChildSource;
exports.runLogicalOwnerLoanExitChild = runLogicalOwnerLoanExitChild;
exports.schedulerReleaseExitChildSource = schedulerReleaseExitChildSource;
exports.runSchedulerReleaseExitChild = runSchedulerReleaseExitChild;
exports.requireReleaseExitObservation = requireReleaseExitObservation;
exports.schedulerExitReentryChildSource = schedulerExitReentryChildSource;
exports.runExitReentryChild = runExitReentryChild;
