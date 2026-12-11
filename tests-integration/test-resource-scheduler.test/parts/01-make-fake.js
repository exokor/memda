'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const CLEANUP_SECRET_SENTINEL = 'SYNTHETIC-CLEANUP-EXCEPTION-SENTINEL-7f3c1a';
const CHILD_OBSERVATION_TAG = 'AS_EXIT_CHILD_OBSERVATION';
const LOGICAL_GUARD_ANCHOR_NAME = '.logical-mutation.sqlite';
const LOGICAL_GUARD_LOAD_LABEL = 'logical guard module failed to load';



// `slotBroker`, when set, gates lease resolution
// on the broker's own acquire() and sources local-server ports from the granted
// slot's block -- exercised here with an in-memory fake broker (a real
// HostSlotBroker is exercised end-to-end by tests-integration/test-slot-broker.test.js).
function makeFakeBroker({ capacity = 2 } = {}) {
  const free = new Set(Array.from({ length: capacity }, (_, i) => i));
  const waiters = [];
  const tokens = new Map(); // name -> resolve queue
  function grant() {
    while (waiters.length && free.size) {
      const slot = free.values().next().value;
      free.delete(slot);
      const { resolve, exclusive } = waiters.shift();
      resolve({ slot, exclusive });
    }
  }
  return {
    calls: [],
    async acquire({ phase, exclusive, resource }) {
      // Recorded so a test can assert the derived
      // `resource.ports` the scheduler actually sent the broker, alongside
      // the pre-existing `exclusive` assertions above.
      this.calls.push({ phase, exclusive, resource });
      if (exclusive) {
        await new Promise((resolve) => {
          const queue = tokens.get(exclusive) || [];
          queue.push(resolve);
          tokens.set(exclusive, queue);
          if (queue.length === 1) resolve();
        });
      }
      const { slot } = await new Promise((resolve) => {
        waiters.push({ resolve, exclusive });
        grant();
      });
      let released = false;
      return {
        slot,
        ports: { start: 42000 + 64 * slot, end: 42000 + 64 * slot + 63 },
        release: () => {
          if (released) return;
          released = true;
          free.add(slot);
          grant();
          if (exclusive) {
            const queue = tokens.get(exclusive) || [];
            queue.shift();
            if (queue.length) queue[0]();
          }
        },
      };
    },
  };
}

// `behavior`:
//   'refuse'  -> the post-grant cleanup returns false and is never restored
//   'throw'   -> it throws a distinct Error whose message IS the sentinel
//   'restore' -> it refuses first, then succeeds before this child exits
// The child's own public acquire plus the ORIGINAL private `_finalize` observer
// keep an unmodified source's escaped rejection measured rather than unhandled.
// `closedStderr` removes fd 2 before the natural exit, so the exit-time report
// write has no stream left to write to.
function exitContractChildSource({ behavior, initialExit, closedStderr = false }) {
  return `'use strict';
const { TestResourceScheduler } = require(${JSON.stringify(S.SCHEDULER_MODULE_PATH)});
const fs = require('node:fs');
const { setImmediate: nextMacrotask } = require('node:timers/promises');
const BEHAVIOR = ${JSON.stringify(behavior)};
const INITIAL_EXIT = ${JSON.stringify(initialExit)};
const CLOSED_STDERR = ${JSON.stringify(closedStderr === true)};
const SENTINEL = ${JSON.stringify(CLEANUP_SECRET_SENTINEL)};
const OBSERVATION_TAG = ${JSON.stringify(CHILD_OBSERVATION_TAG)};
const ORIGINAL = new Error('synthetic post-grant admission failure');
const CLEANUP = new Error(SENTINEL);
// Measured before anything else installs a listener, so the exit-time count is
// asserted as a delta instead of a guess about Node's own internals.
const baselineExitListeners = process.listenerCount('exit');
const state = { behavior: BEHAVIOR === 'restore' ? 'refuse' : BEHAVIOR, held: false, releaseCalls: 0 };
const broker = {
  excludedPorts: [],
  async acquire() {
    state.held = true;
    return {
      ports: { start: 45000, end: 45063 },
      resource: { synthetic: true },
      exclusive: null,
      release() {
        state.releaseCalls += 1;
        if (state.behavior === 'throw') throw CLEANUP;
        if (state.behavior === 'refuse') return false;
        state.held = false;
        return true;
      },
      get descriptor() { throw ORIGINAL; },
    };
  },
};
const scheduler = new TestResourceScheduler({ maxConcurrent: 1, slotBroker: broker, resourceLimits: { 'local-server': 1 } });
const originalFinalize = scheduler._finalize;
let escapedPrivateRejection = null;
scheduler._finalize = function observedFinalize(request, record) {
  const task = originalFinalize.call(this, request, record);
  task.catch((error) => { if (escapedPrivateRejection === null) escapedPrivateRejection = error; });
  return task;
};
const publicOutcome = { state: 'pending', error: null };
scheduler.acquire({ id: 'child-fault', resources: ['local-server', 'sqlite-writer:child.db'], portCount: 1 }).then(
  (lease) => { publicOutcome.state = 'resolved'; publicOutcome.lease = lease; },
  (error) => { publicOutcome.state = 'rejected'; publicOutcome.error = error; },
);
const queued = { started: false };
scheduler.acquire({ id: 'child-queued', resources: ['local-server'], portCount: 1 }).then(
  () => { queued.started = true; },
  () => { queued.started = true; },
);
(async () => {
  await nextMacrotask();
  if (BEHAVIOR === 'restore') state.behavior = 'success';
  // Registered AFTER the fault, so this observer runs after any scheduler-owned
  // exit backstop and reports the post-cleanup state of the SAME process.
  process.on('exit', () => {
    const snapshot = scheduler.snapshot();
    fs.writeSync(1, OBSERVATION_TAG + ' ' + JSON.stringify({
      behavior: BEHAVIOR,
      publicState: publicOutcome.state,
      publicRejectsOriginal: publicOutcome.error === ORIGINAL,
      escapedPrivateRejection: escapedPrivateRejection !== null,
      brokerHeld: state.held,
      releaseCalls: state.releaseCalls,
      queuedStarted: queued.started,
      activeCount: snapshot.active.length,
      queuedCount: snapshot.queued.length,
      heldPortsCount: snapshot.heldPorts.length,
      resourceCounts: snapshot.resourceCounts,
      baselineExitListeners,
      exitListenerCount: process.listenerCount('exit'),
      pendingSummary: snapshot.failedAdmissions === undefined ? null : snapshot.failedAdmissions,
    }) + '\\n');
  });
  if (CLOSED_STDERR) fs.closeSync(2);
  process.exitCode = INITIAL_EXIT;
})();
`;
}

function runExitContractChild(t, { behavior, initialExit, closedStderr = false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `as-exit-${behavior}-${initialExit}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scriptPath = path.join(dir, 'exit-contract-child.cjs');
  fs.writeFileSync(scriptPath, exitContractChildSource({ behavior, initialExit, closedStderr }));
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
    // Captured immediately, before any await: the native code/null signal is the
    // contract under test, not an inferred state.
    child.on('error', (error) => { spawnError = error; });
    child.on('exit', (exitCode, exitSignal) => { code = exitCode; signal = exitSignal; });
    child.on('close', () => {
      // These two fds are opened once above and closed exactly once here, by this
      // single 'close' handler -- so there is no second close to tolerate, and a
      // close failure is a real error rather than an expected race.
      fs.closeSync(stdoutFd);
      fs.closeSync(stderrFd);
      resolve({
        code,
        signal,
        spawnError,
        stdout: fs.readFileSync(stdoutPath, 'utf8'),
        stderr: fs.readFileSync(stderrPath, 'utf8'),
      });
    });
  });
}

function parseChildObservation(stdout) {
  const line = stdout.split('\n').find((row) => row.startsWith(CHILD_OBSERVATION_TAG));
  assert.ok(line, `the child must report its exit-time observation (${CHILD_OBSERVATION_TAG})`);
  return JSON.parse(line.slice(CHILD_OBSERVATION_TAG.length + 1));
}

// ---------------------------------------------------------------------------
// The launcher's fallback
// `[test-result] ` reference write is caught SYNCHRONOUSLY, but a write whose
// READER is gone fails ASYNCHRONOUSLY ('error' / EPIPE after the write call
// returns) on Node 25.2.1, which a synchronous try/catch cannot see.
//
// The child's OWN fd 1 stays untouched (closing a libuv-owned fd aborts the
// process, which would confound a write error with handle invalidation). The
// PARENT closes its read end of the pipe instead, fenced over IPC so the reader
// is provably gone before the child writes: child sends 'ready', the parent waits
// for its own readable 'close' and then tells the child 'reader-closed', and only
// then does the child run the real launcher with a FROZEN admission error and
// record its observation in its OWN temp file (never stdout). No timers, no
// process.exit, no PID kill. Stub scheduler only; no host slot, broker, server,
// DB or primary job.
// ---------------------------------------------------------------------------

function closedReaderLauncherChildSource({ observationPath }) {
  return `'use strict';
const { TestProcessLauncher } = require(${JSON.stringify(S.LAUNCHER_MODULE_PATH)});
const fs = require('node:fs');
const path = require('node:path');
const OBSERVATION_PATH = ${JSON.stringify(observationPath)};
// The child keeps ownership of its own stdout object AND fd: only the parent's
// READER is closed, so any failure below is a real broken pipe rather than a
// closed libuv-owned handle.
const out = process.stdout;
const ORIGINAL = new Error('synthetic frozen admission failure');
ORIGINAL.code = 'TEST_RESOURCE_ADMISSION_TIMEOUT';
Object.freeze(ORIGINAL);
const rootDir = path.join(path.dirname(OBSERVATION_PATH), 'root');
const runRoot = path.join(path.dirname(OBSERVATION_PATH), 'run');
fs.mkdirSync(rootDir, { recursive: true });
fs.mkdirSync(runRoot, { recursive: true });
// The launcher runs only after the parent confirms its READER is gone, so the
// fallback write cannot be racing the closure (no timers, no polling).
process.once('message', async (message) => {
  if (!message || message.type !== 'reader-closed') return;
  const launcher = new TestProcessLauncher({
    scheduler: {
      acquire: async () => { throw ORIGINAL; },
      snapshot: () => ({}),
      inFlightCount: () => 0,
    },
    sampleIdleCoresImpl: async () => 8,
    loadavgImpl: () => [0, 0, 0],
  });
  const thrown = await launcher.runSuite({
    project: 'ctm', rootDir, runRoot, lane: 'unit', files: ['fixture.test.js'],
  }).then(() => null, (error) => error);
  const resultPath = path.join(runRoot, 'results', 'ctm-unit-result.json');
  const receipt = fs.existsSync(resultPath) ? JSON.parse(fs.readFileSync(resultPath, 'utf8')) : null;
  fs.writeFileSync(OBSERVATION_PATH, JSON.stringify({
    ownsStdout: out === process.stdout,
    throwsOriginal: thrown === ORIGINAL,
    receiptPersisted: receipt !== null,
    receiptVerdict: receipt ? receipt.verdict : null,
    receiptAdmissionCode: receipt && receipt.admissionFailure ? receipt.admissionFailure.code : null,
  }) + '\\n');
  process.disconnect();
});
process.send({ type: 'ready' });
`;
}

function runClosedReaderLauncherChild(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'as-closed-reader-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scriptPath = path.join(dir, 'closed-reader-child.cjs');
  const observationPath = path.join(dir, 'observation.json');
  fs.writeFileSync(scriptPath, closedReaderLauncherChildSource({ observationPath }));
  const stderrPath = path.join(dir, 'stderr.txt');
  const stderrFd = fs.openSync(stderrPath, 'w');
  // stdout is a PIPE (an ASYNC stream -- a file-backed write would throw where
  // the real defect does not); stderr is file-backed for diagnostics.
  const child = S.spawn(process.execPath, [scriptPath], {
    stdio: ['ignore', 'pipe', stderrFd, 'ipc'],
    env: { PATH: process.env.PATH },
    cwd: dir,
  });
  return new Promise((resolve) => {
    let code = null;
    let signal = null;
    let spawnError = null;
    // Captured immediately, before any await, exactly like the exit helper above.
    child.on('error', (error) => { spawnError = error; });
    child.on('exit', (exitCode, exitSignal) => { code = exitCode; signal = exitSignal; });
    child.on('message', (message) => {
      if (!message || message.type !== 'ready') return;
      // Fence: close the parent's read end, and only tell the child once that
      // close has actually happened.
      child.stdout.once('close', () => child.send({ type: 'reader-closed' }));
      // This reader is closed on purpose, so a late ECONNRESET/EPIPE on this side
      // is expected noise of the fixture, never the signal under test.
      child.stdout.on('error', () => {});
      child.stdout.destroy();
    });
    child.on('close', () => {
      fs.closeSync(stderrFd);
      resolve({
        code,
        signal,
        spawnError,
        observation: fs.existsSync(observationPath) ? JSON.parse(fs.readFileSync(observationPath, 'utf8')) : null,
        stderr: fs.readFileSync(stderrPath, 'utf8'),
      });
    });
  });
}
function nodeSqlite() {
  if (!S.nodeSqliteModule) S.nodeSqliteModule = require('node:sqlite');
  return S.nodeSqliteModule;
}

function nativeGuardApi() {
  assert.equal(
    S.logicalGuardLoadError,
    null,
    `${LOGICAL_GUARD_LOAD_LABEL} (${S.logicalGuardLoadError ? `${S.logicalGuardLoadError.code}: ${S.logicalGuardLoadError.message}` : 'module loaded'})`,
  );
  assert.equal(typeof S.logicalGuardModule.createLogicalMutationGuard, 'function', `${LOGICAL_GUARD_LOAD_LABEL}: createLogicalMutationGuard must be exported`);
  assert.equal(typeof S.logicalGuardModule.isLogicalAdmissionError, 'function', `${LOGICAL_GUARD_LOAD_LABEL}: isLogicalAdmissionError must be exported`);
  return S.logicalGuardModule;
}

// The two exact shapes the contract names, projected field by field so an
// additive field on a candidate's result object is not itself a failure.
function projectSnapshot(snapshot) {
  return { active: snapshot.active, transactionPending: snapshot.transactionPending, closePending: snapshot.closePending, closed: snapshot.closed };
}

function projectTeardown(result) {
  return { ok: result.ok, transactionPending: result.transactionPending, closePending: result.closePending };
}

// Fault-injection cleanup that does NOT depend on teardown-hook ordering: every
// injected fault is cleared, the exact guards are repaired/closed, and any handle
// the guard still reports open is closed directly -- so a failing assertion can
// never leave a live refused connection behind for the world teardown to trip over.
function releaseFaults(faults, guards = [], handles = [], hooks = null) {
  for (const key of ['open', 'begin', 'create', 'rollback', 'close', 'execGetter', 'rollbackNoop', 'closeNoop', 'isOpenFault', 'isTransactionFault']) faults[key] = null;
  if (hooks) for (const key of Object.keys(hooks)) hooks[key] = null;
  for (const guard of guards) {
    if (!guard) continue;
    try { guard.retryTeardown(); } catch { /* fixture cleanup only */ }
    try { guard.close(); } catch { /* fixture cleanup only */ }
  }
  for (const handle of handles) {
    try { if (handle.isOpen !== false) handle.close(); } catch { /* fixture cleanup only */ }
  }
}

function makeLogicalPool(t) {
  // Canonicalized immediately: on macOS os.tmpdir() spells the root /var/... while
  // realpathSync (and therefore the guard's own canonical anchor) spells it
  // /private/var/..., so an un-canonicalized fixture path would make findAnchors
  // compare a non-canonical path against the canonical anchor.
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'logical-guard-')));
  // ONE teardown hook for the whole fixture: every guard a pool's tests create is
  // registered in `guards` and repaired/closed BEFORE the tree is removed. If a
  // close is still refused, this RETAINS the world and surfaces the leak instead of
  // deleting a directory an open anchor may still be holding; every positive path
  // must have closed its guards first.
  const guards = [];
  t.after(() => {
    const unresolved = [];
    for (const guard of guards) {
      try { guard.retryTeardown(); } catch (error) { unresolved.push(error); }
      try {
        const closed = guard.close();
        if (!closed || closed.ok !== true) unresolved.push(closed);
      } catch (error) { unresolved.push(error); }
    }
    if (unresolved.length) throw new Error(`logical-guard fixture: ${unresolved.length} guard teardown(s) were not proven closed; retaining ${base} instead of deleting an anchor an open connection may hold`);
    fs.rmSync(base, { recursive: true, force: true });
  });
  const poolDir = path.join(base, 'delegations', `100-${'a'.repeat(32)}`);
  fs.mkdirSync(poolDir, { recursive: true });
  return { base, poolDir, anchorPath: path.join(poolDir, LOGICAL_GUARD_ANCHOR_NAME), guards };
}

function openSqlite(file) {
  const { DatabaseSync } = nodeSqlite();
  return new DatabaseSync(file, { timeout: 0, allowExtension: false });
}

// A pre-existing protocol table in the shape an OLDER protocol would have left:
// same table name, same id/version columns, no `CHECK (version = 2)` and not
// STRICT -- so the guard's own `CREATE TABLE IF NOT EXISTS` is a no-op and its row
// read is the only thing that can refuse.
function createProtocolAnchor(file, version) {
  assert.ok(Number.isInteger(version), 'the fixture protocol version must be an integer');
  const db = openSqlite(file);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS logical_mutation_protocol (id INTEGER PRIMARY KEY, version INTEGER NOT NULL)');
    db.exec(`INSERT INTO logical_mutation_protocol (id, version) VALUES (1, ${version})`);
  } finally { db.close(); }
}

function readProtocolRows(file) {
  const db = openSqlite(file);
  try {
    return db.prepare('SELECT id, version FROM logical_mutation_protocol ORDER BY id').all()
      .map((row) => ({ id: Number(row.id), version: Number(row.version) }));
  } finally { db.close(); }
}

function statIdentityOf(file) {
  try {
    const stats = fs.statSync(file, { bigint: true });
    return { dev: stats.dev.toString(), ino: stats.ino.toString() };
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

// Proves a rollback really happened: a second connection with timeout 0 can open
// its own write transaction only while no other connection holds one.
function beginImmediateSucceeds(file) {
  const db = openSqlite(file);
  let entered = false;
  try { db.exec('BEGIN IMMEDIATE'); entered = true; } catch { entered = false; }
  try { if (entered) db.exec('ROLLBACK'); } catch { /* fixture teardown only */ }
  try { db.close(); } catch { /* fixture teardown only */ }
  return entered;
}

function findAnchors(root) {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name === LOGICAL_GUARD_ANCHOR_NAME) found.push(full);
    }
  };
  walk(root);
  return found.sort();
}

function attempt(fn) {
  try { return { value: fn(), error: null }; } catch (error) { return { value: null, error }; }
}

function sqliteRefusal(message, errcode) {
  const error = new Error(message);
  error.code = 'ERR_SQLITE_ERROR';
  if (errcode !== undefined) error.errcode = errcode;
  return error;
}

// Wraps the REAL DatabaseSync so the guard owns a genuine native connection while
// one chosen call is refused. The ROLLBACK refusal deliberately carries SQLite's
// BUSY errcode 5: contention is a BOUNDARY rule (before callback entry), so a
// code-5 failure inside teardown must never be mistaken for a clean BUSY admission.
// `applyObservationFault` models an UNTRUSTWORTHY observation, never a real one:
// the caller has already recorded the driver's genuine value, so a test can show
// that "not true" (or "threw") is not evidence that a connection is closed or a
// transaction is gone. Normal mode returns the genuine value unchanged.
function applyObservationFault(fault, actual, label) {
  if (fault === 'undefined') return undefined;
  if (fault === 'nonboolean') return actual ? `${label}-reported-open` : `${label}-reported-closed`;
  if (fault === 'throw') throw new Error(`injected ${label} observation failure`);
  return actual;
}

// A genuine, un-faulted observation of a driver handle: `null` when the handle is no
// longer readable (already closed), which is never treated as "in a transaction".
function readNativeTransaction(native) {
  try { return native.isTransaction; } catch { return null; }
}

// The one fault seam used by every native case in this section. The guard owns a
// REAL driver handle (`state.native`), while the object it receives delegates every
// call to that handle and exposes faultable `isOpen`/`isTransaction` observations
// plus a faultable `exec` getter. Delegation is explicit on purpose: it keeps the
// fault semantics identical no matter where the driver defines its accessors, and
// `state.actualIsOpen` / `state.actualIsTransaction` always hold the last genuine
// value the driver reported.
function faultyGuardDatabaseFactory({ faults = {}, hooks = {} } = {}) {
  const state = {
    open: 0, begin: 0, create: 0, rollback: 0, close: 0,
    noopRollbacks: 0, noopCloses: 0, options: null,
    handles: [], native: [], actualIsOpen: null, actualIsTransaction: null,
  };
  const factory = (anchorPath, options) => {
    state.open += 1;
    state.options = options ?? null;
    if (faults.open) throw faults.open;
    const { DatabaseSync } = nodeSqlite();
    const native = new DatabaseSync(anchorPath, options);
    const exec = (sql, ...rest) => {
      if (/^\s*BEGIN/i.test(sql)) {
        state.begin += 1;
        if (hooks.onBegin) hooks.onBegin(sql);
        if (faults.begin) throw faults.begin;
      }
      if (/^\s*CREATE\s+TABLE/i.test(sql)) {
        state.create += 1;
        if (hooks.onCreate) hooks.onCreate(sql);
        if (faults.create) throw faults.create;
      }
      if (/^\s*ROLLBACK/i.test(sql)) {
        state.rollback += 1;
        if (hooks.onRollback) hooks.onRollback(sql);
        if (faults.rollback) throw faults.rollback;
        if (faults.rollbackNoop) { state.noopRollbacks += 1; return undefined; }
      }
      return native.exec(sql, ...rest);
    };
    const exposed = {
      get exec() {
        if (faults.execGetter) throw faults.execGetter;
        return exec;
      },
      prepare: (sql, ...rest) => native.prepare(sql, ...rest),
      get isOpen() {
        const actual = native.isOpen;
        state.actualIsOpen = actual;
        return applyObservationFault(faults.isOpenFault, actual, 'isOpen');
      },
      get isTransaction() {
        const actual = native.isTransaction;
        state.actualIsTransaction = actual;
        return applyObservationFault(faults.isTransactionFault, actual, 'isTransaction');
      },
      close: (...rest) => {
        state.close += 1;
        if (hooks.onClose) hooks.onClose();
        if (faults.close) throw faults.close;
        if (faults.closeNoop) { state.noopCloses += 1; return undefined; }
        return native.close(...rest);
      },
    };
    state.native.push(native);
    state.handles.push(exposed);
    return exposed;
  };
  return { factory, state, faults, hooks };
}
exports.makeFakeBroker = makeFakeBroker;
exports.exitContractChildSource = exitContractChildSource;
exports.runExitContractChild = runExitContractChild;
exports.parseChildObservation = parseChildObservation;
exports.closedReaderLauncherChildSource = closedReaderLauncherChildSource;
exports.runClosedReaderLauncherChild = runClosedReaderLauncherChild;
exports.nodeSqlite = nodeSqlite;
exports.nativeGuardApi = nativeGuardApi;
exports.projectSnapshot = projectSnapshot;
exports.projectTeardown = projectTeardown;
exports.releaseFaults = releaseFaults;
exports.makeLogicalPool = makeLogicalPool;
exports.openSqlite = openSqlite;
exports.createProtocolAnchor = createProtocolAnchor;
exports.readProtocolRows = readProtocolRows;
exports.statIdentityOf = statIdentityOf;
exports.beginImmediateSucceeds = beginImmediateSucceeds;
exports.findAnchors = findAnchors;
exports.attempt = attempt;
exports.sqliteRefusal = sqliteRefusal;
exports.applyObservationFault = applyObservationFault;
exports.readNativeTransaction = readNativeTransaction;
exports.faultyGuardDatabaseFactory = faultyGuardDatabaseFactory;
