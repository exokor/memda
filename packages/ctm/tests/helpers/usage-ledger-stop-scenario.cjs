'use strict';

// Scenario fixture for the usage-ledger client's PHYSICAL shutdown ownership.
// `tests-integration/usage-ledger-worker.test.js` drives this file as a CLI child
// (`process.execPath <this file> <mode>`) so the client always faces a REAL worker
// thread -- never a fake Worker, a constructor factory, a data: URL or a VM.
//
// TWO ROLES IN ONE FILE, branched on the native `isMainThread`:
//
//   worker role (isMainThread === false)
//     Registers its parentPort 'message' listener BEFORE posting {type:'ready'} (so the
//     hints the client posts on 'ready' can never race the listener), then IGNORES
//     'shutdown' forever. The only way this thread dies is a real native exit: the main
//     role's native worker_threads termination, or the {'__ulSelfExit'} request below,
//     which is a genuine `process.exit()` of the worker thread -- not a synthetic
//     'exit' emit and not a closed protocol.
//
//   main role (isMainThread === true)
//     Imports the ACTUAL `lib/usage-ledger/client.js`, starts it against this same file
//     as `workerPath`, captures the exact native Worker handle the client acquired,
//     injects the mode's fault at THAT handle, and records raw observations. It decides
//     nothing: stdout carries exactly one JSON line and the parent test asserts on it. A
//     fixture-level problem (never-ready worker, an unexpected rejection, an acquisition
//     or a closure that cannot be proven) exits non-zero and RETAINS the temp roots
//     rather than deleting resources it cannot prove are gone. The child never
//     force-exits: it sets `process.exitCode` and lets the event loop drain, so a hidden
//     live handle cannot be masked.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isMainThread, parentPort, Worker } = require('node:worker_threads');
const { currentUsageLedger, startUsageLedger } = require('../../lib/usage-ledger/client');

// The grace stop() waits before it terminates; the fixture ticks exactly this much so the
// mocked clock keeps "the same unchanged grace" and never a different number.
const STOP_GRACE_MS = 5000;
// A hang bound, not a performance assertion: no fixture wait may run forever, so a broken
// base still reports its observations instead of burning the parent's file budget.
const HANG_BOUND_MS = 20000;
// Captured before any node:test timer mocking can replace them.
const REAL_SET_TIMEOUT = setTimeout;
const REAL_CLEAR_TIMEOUT = clearTimeout;
const ORIGINAL_WORKER_PROTOTYPE_ON = Worker.prototype.on;
const ORIGINAL_WORKER_PROTOTYPE_TERMINATE = Worker.prototype.terminate;
const ORIGINAL_WORKER_PROTOTYPE_POST_MESSAGE = Worker.prototype.postMessage;

// ---------------------------------------------------------------------------------------------
// Injected faults. Real Error objects, so IDENTITY (===) is what gets asserted, never a
// description of an error that merely looks similar.

function sentinel(code, message) {
  const error = new Error(message);
  error.code = code;
  error.ulInjectedSentinel = true;
  return error;
}

const SENTINELS = {
  mode1Terminate: sentinel('ULN_MODE1_TERMINATE_REJECTED', 'injected: terminate() rejected while the worker was still live'),
  mode2ShutdownPost: sentinel('ULN_MODE2_SHUTDOWN_POST_THROW', 'injected: shutdown postMessage threw synchronously'),
  mode2Terminate: sentinel('ULN_MODE2_TERMINATE_THROW', 'injected: terminate() threw synchronously'),
  mode3Terminate: sentinel('ULN_MODE3_TERMINATE_REJECTED', 'injected: terminate() rejected; worker stayed live'),
  mode4Terminate: sentinel('ULN_MODE4_TERMINATE_REJECTED', 'injected: terminate() rejected for the retired instance'),
  mode5Late: sentinel('ULN_MODE5_LATE_TERMINATE_REJECTION', 'injected: terminate() rejected after the real exit'),
};
// The rejection observer is scoped to THESE objects, never to an arbitrary marker property:
// an unrelated failure must not be mistaken for injected evidence.
const SENTINEL_OBJECTS = new Set(Object.values(SENTINELS));

function isInjectedSentinel(value) {
  return SENTINEL_OBJECTS.has(value);
}

function describeError(value) {
  if (!value || typeof value !== 'object') return { type: value === null ? 'null' : typeof value, value: String(value).slice(0, 120) };
  return {
    constructor: value.constructor && value.constructor.name,
    name: value.name,
    code: value.code === undefined ? null : value.code,
    message: String(value.message === undefined ? '' : value.message).slice(0, 200),
  };
}

function bounded(value) {
  if (value === null || value === undefined || typeof value !== 'object') return value === undefined ? null : value;
  const out = {};
  for (const key of Object.keys(value).slice(0, 12)) {
    const item = value[key];
    out[key] = (item && typeof item === 'object') ? describeError(item) : (item === undefined ? null : item);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Worker role.

if (!isMainThread) {
  const seen = [];
  // Installed BEFORE the ready post: the client posts its first hints synchronously on
  // 'ready', and a listener registered after that would miss them.
  parentPort.on('message', (message) => {
    if (!message || typeof message !== 'object') return;
    if (seen.length < 32) seen.push(message.type);
    if (message.type === '__ulSelfExit') process.exit(Number(message.code) || 0);
    // Every other message -- including the protocol's 'shutdown' -- is deliberately
    // ignored: this worker leaves only through a real native exit.
  });
  parentPort.postMessage({ type: 'ready' });
}
// The main-role invocation lives at the BOTTOM of this file, after every const/function/mode
// table is initialized: an async main() runs synchronously up to its first await, so invoking it
// here would hit the module's own TDZ (const MODES) before any worker was ever acquired.

// ---------------------------------------------------------------------------------------------
// Fixture.

async function barriers(turns = 4) {
  // Explicit microtask/setImmediate barriers -- never a sleep. Only setTimeout is mocked in
  // this process, so these turns are real.
  for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function hangBound(promise, label, ms = HANG_BOUND_MS) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = REAL_SET_TIMEOUT(() => {
      if (done) return;
      done = true;
      reject(new Error(`hang bound reached: ${label} did not settle within ${ms}ms`));
    }, ms);
    timer.unref?.();
    promise.then(
      (value) => { if (done) return; done = true; REAL_CLEAR_TIMEOUT(timer); resolve(value); },
      (error) => { if (done) return; done = true; REAL_CLEAR_TIMEOUT(timer); reject(error); },
    );
  });
}

function createFixture(mode) {
  const observations = { mode };
  const records = [];
  const roots = [];
  const sentinelRejections = [];
  const unexpectedRejections = [];
  const fixtureErrors = [];
  let sequence = 0;

  function mark(name) {
    sequence += 1;
    if (!observations.marks) observations.marks = [];
    observations.marks.push({ at: sequence, name });
    return sequence;
  }

  // Observe a settlement WITHOUT awaiting it: an intentionally broken pending promise has to
  // stay observable, never waited on.
  function observeSettlement(promise, label) {
    const view = { settled: false, status: null, value: null, reason: null, reasonRef: null };
    promise.then(
      (value) => { view.settled = true; view.status = 'fulfilled'; view.value = bounded(value); mark(`stop-settled${label ? `:${label}` : ''}`); },
      (reason) => {
        view.settled = true;
        view.status = 'rejected';
        view.reason = describeError(reason);
        view.reasonRef = reason;
        mark(`stop-rejected${label ? `:${label}` : ''}`);
      },
    );
    view.promise = promise;
    return view;
  }

  // ---- preregistered resources: the record and the root exist BEFORE acquisition ----
  function root(label) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ul-stop-${mode.replace(/[^a-z0-9]/gi, '')}-${label}-`));
    roots.push(dir); // registered before anything can be started inside it
    return dir;
  }

  function preregister(label) {
    const record = {
      label,
      acquired: false,
      client: null,
      handle: null,
      dataDir: null,
      exited: false,
      exitCode: null,
      exitMark: null,
      readySeen: false,
      readyMark: null,
      errorSeen: null,
      nativeErrors: [],
      retryTerminateCalled: false,
      terminateAttempts: 0,
      shutdownPosts: 0,
      stopCalls: 0,
      patched: [],
      lateRejectionProducedMark: null,
      resolveReady: null,
      resolveExit: null,
      readyPromise: null,
      exitPromise: null,
    };
    record.readyPromise = new Promise((resolve) => { record.resolveReady = resolve; });
    record.exitPromise = new Promise((resolve) => { record.resolveExit = resolve; });
    records.push(record); // preregistered: cleanup can find it even if acquisition half-fails
    return record;
  }

  // Explicit synthetic roots + testHooks:false: this actor never needs crash permission and
  // never implies real DB, corpus or network access.
  function options(label) {
    const dir = root(label);
    return {
      dataDir: dir,
      corpusRoots: {
        claudeProjectsDir: path.join(dir, 'corpus', 'claude'),
        codexSessionsDir: path.join(dir, 'corpus', 'codex'),
      },
      testHooks: false,
      autoBackfill: false,
    };
  }

  function acquire(label, overrides = {}) {
    const record = preregister(label);
    const opts = options(label);
    record.dataDir = opts.dataDir;
    let captured = null;
    Worker.prototype.on = function captureExactOwnedHandle(...args) {
      if (captured === null) {
        captured = this;
        record.handle = this;
        // Registered through the SAVED native method (never the patched one, so there is no
        // recursion), and BEFORE the client's first hint post: the ready/exit/error promises
        // exist before any fault can be injected.
        ORIGINAL_WORKER_PROTOTYPE_ON.call(this, 'exit', (code) => {
          record.exited = true;
          record.exitCode = code;
          record.exitMark = mark(`exit:${label}`);
          record.resolveExit(code);
        });
        ORIGINAL_WORKER_PROTOTYPE_ON.call(this, 'error', (error) => {
          // A native worker 'error' means the worker faulted: it can never be mistaken for the
          // expected `terminate()` exit code, so it is recorded as a FIXTURE failure (the child
          // then exits non-zero) -- never thrown from the listener, and never a reason to skip
          // physical cleanup.
          const described = describeError(error);
          record.errorSeen = described;
          record.nativeErrors.push(described);
          if (!observations.nativeWorkerErrors) observations.nativeWorkerErrors = [];
          observations.nativeWorkerErrors.push({ label, at: mark(`worker-error:${label}`), error: described });
          fixtureErrors.push({ stage: 'native-worker-error', label, error: described });
        });
        ORIGINAL_WORKER_PROTOTYPE_ON.call(this, 'message', (message) => {
          if (!message || typeof message !== 'object') return;
          if (message.type === 'ready' && !record.readySeen) {
            record.readySeen = true;
            record.readyMark = mark(`ready:${label}`);
            record.resolveReady(true);
          }
        });
      }
      return ORIGINAL_WORKER_PROTOTYPE_ON.apply(this, args);
    };
    try {
      record.client = startUsageLedger({
        decisionsRequestJson: async () => ({ status: 200, json: { configured: false, route: null } }),
        ...opts,
        ...overrides,
        workerPath: __filename,
        logger: {
          warn: (message, detail) => {
            if (!observations.warnings) observations.warnings = [];
            if (observations.warnings.length < 20) {
              observations.warnings.push(`${message}${detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 160)}`}`);
            }
          },
        },
      });
      record.acquired = true;
    } finally {
      Worker.prototype.on = ORIGINAL_WORKER_PROTOTYPE_ON; // interception scoped to acquisition
    }
    if (!record.handle) {
      // Acquired but no captured handle: acquisition is UNKNOWN, not "safely never created".
      throw new Error(`fixture: ${label} acquired a client but no native Worker was captured`);
    }
    return record;
  }

  // An own-property override on the EXACT captured handle only; `patched` records what to
  // delete, so every patched method is restored before cleanup terminates anything.
  function patch(record, method, replacement) {
    record.handle[method] = replacement;
    if (!record.patched.includes(method)) record.patched.push(method);
  }

  function unpatch(record, method) {
    record.patched = record.patched.filter((name) => name !== method);
    delete record.handle[method];
  }

  function stopClient(record) {
    record.stopCalls += 1;
    return observeSettlement(record.client.stop(), `${record.label}#${record.stopCalls}`);
  }

  async function awaitReady(record) {
    await hangBound(record.readyPromise, `worker ${record.label} ready`);
    if (!record.readySeen) throw new Error(`fixture: worker ${record.label} never posted ready`);
  }

  function enableMockTimers() {
    // Node's own node:test MockTracker, setTimeout ONLY: the client's real 5s hint interval
    // stays real (and unref'd), and no parent clock can control the worker isolate.
    require('node:test').mock.timers.enable({ apis: ['setTimeout'] });
    observations.clock = 'node:test mock.timers (setTimeout only)';
  }

  // A throwing timer callback propagates out of tick(). An INJECTED sentinel is recorded as an
  // observation; anything else is a fixture error that must fail the child (after cleanup).
  function recordTimerError(stage, error) {
    if (!observations.timerErrors) observations.timerErrors = [];
    const entry = { stage, error: describeError(error), isInjectedSentinel: isInjectedSentinel(error) };
    observations.timerErrors.push(entry);
    if (!entry.isInjectedSentinel) fixtureErrors.push({ stage, error: describeError(error) });
    return entry;
  }

  function tick(ms) {
    if (!observations.ticks) observations.ticks = [];
    const entry = { ms, threw: false, code: null, isInjectedSentinel: false, message: null };
    try {
      require('node:test').mock.timers.tick(ms);
    } catch (error) {
      const recorded = recordTimerError('tick', error);
      entry.threw = true;
      entry.code = recorded.error.code;
      entry.isInjectedSentinel = recorded.isInjectedSentinel;
      entry.message = recorded.error.message;
    }
    observations.ticks.push(entry);
    return entry;
  }

  function resetMockTimers() {
    try { require('node:test').mock.timers.reset(); }
    catch (error) { recordTimerError('reset', error); }
  }

  function ownership(client) {
    const status = client.status();
    return {
      running: status.running,
      restarts: status.restarts,
      lastExit: status.lastExit === null || status.lastExit === undefined ? null : bounded(status.lastExit),
      currentIsClient: currentUsageLedger() === client,
      currentIsNull: currentUsageLedger() === null,
    };
  }

  function selfExit(record, code = 0) {
    // A REAL native exit request: the worker role calls process.exit() in its own thread.
    ORIGINAL_WORKER_PROTOTYPE_POST_MESSAGE.call(record.handle, { type: '__ulSelfExit', code });
  }

  async function cleanup() {
    const report = {
      restored: [], nativeTerminations: [], physicalExits: [], stopSettlements: [],
      failures: [], unknownAcquisitions: [], rootRemoved: false, rootsRetained: [],
    };
    // 1. Restore every patched method before anything is terminated.
    for (const record of records) {
      for (const method of [...record.patched]) unpatch(record, method);
      report.restored.push({ label: record.label, patchedMethodsRemaining: record.patched.length });
    }
    // 2. Stop every acquired client (B included) so respawn/hint timers are disarmed and a
    //    non-zero exit cannot schedule a worker outside captured ownership. Settlements are
    //    OBSERVED here, never awaited: a broken pending stop must not block the physical exit.
    for (const record of records) {
      if (!record.acquired || !record.client) continue;
      const view = stopClient(record);
      report.stopSettlements.push({ label: record.label, view });
    }
    // 3. Terminate ONLY the synthetic handles this fixture captured, with the ORIGINAL native
    //    method, keeping the returned promise so no rejection is discarded.
    for (const record of records) {
      if (!record.handle || record.exited) continue;
      record.terminateAttempts += 1;
      try {
        const promise = ORIGINAL_WORKER_PROTOTYPE_TERMINATE.call(record.handle);
        report.nativeTerminations.push({ label: record.label, view: observeSettlement(promise, `${record.label}#cleanup-terminate`) });
      } catch (error) {
        report.failures.push({ label: record.label, stage: 'native-terminate', error: describeError(error) });
      }
    }
    // 4. Await the REAL physical exits.
    for (const record of records) {
      if (!record.handle) continue;
      if (record.exited) { report.physicalExits.push({ label: record.label, exitCode: record.exitCode }); continue; }
      try {
        const code = await hangBound(record.exitPromise, `worker ${record.label} exit after cleanup terminate`);
        report.physicalExits.push({ label: record.label, exitCode: code });
      } catch (error) {
        report.failures.push({ label: record.label, stage: 'physical-exit', error: describeError(error) });
      }
    }
    // 5. The real exit is the authority, so the termination promises are settled only NOW -- and
    //    their settlement is awaited (never discarded): a controlled later rejection is handled
    //    here and reported, while anything genuinely unexpected still fails the child.
    report.nativeTerminationSettlements = [];
    for (const entry of report.nativeTerminations) {
      try {
        const outcome = await hangBound(entry.view.promise.then(
          (code) => ({ status: 'fulfilled', exitCode: code }),
          (error) => ({ status: 'rejected', error: describeError(error) }),
        ), `native terminate settlement ${entry.label}`);
        report.nativeTerminationSettlements.push({ label: entry.label, ...outcome });
        if (outcome.status === 'rejected') {
          report.failures.push({ label: entry.label, stage: 'native-terminate-settlement', error: outcome.error });
        }
      } catch (error) {
        report.failures.push({ label: entry.label, stage: 'native-terminate-settlement', error: describeError(error) });
      }
    }
    // 6. Drain the mocked clock's attempt bookkeeping BEFORE resetting it.
    tick(STOP_GRACE_MS);
    await barriers();
    resetMockTimers();
    await barriers();
    // 7. Root deletion is authorized ONLY by known-exited exact captured handles.
    for (const record of records) {
      if (!record.acquired) { report.unknownAcquisitions.push({ label: record.label, reason: 'acquire never completed' }); continue; }
      if (!record.handle) { report.unknownAcquisitions.push({ label: record.label, reason: 'client acquired but no handle captured' }); continue; }
      if (!record.exited) report.unknownAcquisitions.push({ label: record.label, reason: 'handle not known exited' });
    }
    report.stopSettlements = report.stopSettlements.map((entry) => ({
      label: entry.label,
      status: entry.view.settled ? entry.view.status : 'pending',
      reasonCode: entry.view.reason ? entry.view.reason.code : null,
    }));
    report.nativeTerminations = report.nativeTerminations.map((entry) => entry.label);
    const unresolved = records.filter((record) => record.handle && !record.exited).map((record) => record.label);
    if (unresolved.length === 0 && report.unknownAcquisitions.length === 0 && report.failures.length === 0) {
      for (const dir of roots) {
        try { fs.rmSync(dir, { recursive: true, force: true }); }
        catch (error) { report.failures.push({ stage: 'rm-root', dir, error: describeError(error) }); }
      }
      report.rootRemoved = report.failures.length === 0;
      if (!report.rootRemoved) report.rootsRetained = roots.slice();
    } else {
      // Closure or acquisition is unknown: retain the roots instead of deleting live resources.
      report.rootsRetained = roots.slice();
    }
    report.unresolvedHandles = unresolved;
    return report;
  }

  return {
    mode, observations, records, roots, fixtureErrors,
    mark, root, preregister, options, acquire, patch, unpatch, stopClient, observeSettlement,
    awaitReady, enableMockTimers, tick, resetMockTimers, ownership, selfExit, cleanup,
    sentinelRejections, unexpectedRejections,
  };
}

// ---------------------------------------------------------------------------------------------
// Scenario modes.

// 1. Expiry + terminate Promise rejection: stop() must reject with the ORIGINAL sentinel and
//    keep owning the still-live worker. The retry control against the restored native
//    termination then runs ONLY when that first outcome really happened.
async function mode1(fx) {
  const record = fx.acquire('A');
  await fx.awaitReady(record);
  fx.enableMockTimers();

  fx.patch(record, 'terminate', () => {
    record.terminateAttempts += 1;
    fx.mark('terminate:attempt:1');
    return Promise.reject(SENTINELS.mode1Terminate);
  });

  const first = fx.stopClient(record);
  fx.tick(STOP_GRACE_MS);
  await barriers();

  // Unconditional snapshot of the FIRST outcome: the parent must be able to fail the desired
  // outcome here even when the fixture's retry control cannot be reached at all.
  fx.observations.firstStop = {
    status: first.settled ? first.status : 'pending',
    value: first.value,
    reason: first.reason,
    reasonCode: first.reason ? first.reason.code : null,
    reasonIsExactInjectedObject: first.reasonRef === SENTINELS.mode1Terminate,
    pending: !first.settled,
  };
  fx.observations.ownershipAfterFailure = fx.ownership(record.client);
  fx.observations.workerStillLiveAfterFailure = !record.exited;
  fx.observations.terminateAttemptsAfterFailure = record.terminateAttempts;
  fx.observations.sentinelUnhandledRejectionsBeforeRetry = fx.sentinelRejections.length;

  const ownershipNow = fx.ownership(record.client);
  const retryGate = {
    firstStopRejectedWithInjectedSentinel: first.settled && first.status === 'rejected' && first.reasonRef === SENTINELS.mode1Terminate,
    ownershipRetained: ownershipNow.running === true && ownershipNow.currentIsClient === true && ownershipNow.lastExit === null,
    handleStillLive: record.exited === false,
  };
  const retryAllowed = retryGate.firstStopRejectedWithInjectedSentinel && retryGate.ownershipRetained && retryGate.handleStillLive;

  if (!retryAllowed) {
    // Base falsely fulfills stop() and releases the still-live worker, so the retry control is
    // explicitly UNREACHED here. Never wait on an intentionally broken pending promise: record
    // the gate and let cleanup terminate the exact captured handle natively.
    fx.observations.retry = {
      executed: false,
      reason: 'first stop did not reject the injected sentinel while retaining ownership of a still-live handle',
      gate: retryGate,
    };
    fx.observations.lastExitAfterScenario = fx.ownership(record.client).lastExit;
    return;
  }

  const clientBefore = record.client;
  const handleBefore = record.handle;
  const terminateAttemptsBefore = record.terminateAttempts;
  // A TRANSPARENT native wrapper on the EXACT captured handle: it counts the physical attempt and
  // records the real receiver, then delegates to the ORIGINAL native terminate, so the retry's
  // claim is linked to an actual invocation rather than to a field nothing updates.
  let retryTerminateReceiver = null;
  fx.patch(record, 'terminate', function retryTerminate(...args) {
    record.terminateAttempts += 1;
    record.retryTerminateCalled = true;
    retryTerminateReceiver = this;
    record.retryTerminateCallMark = fx.mark('retry-terminate-call');
    return ORIGINAL_WORKER_PROTOTYPE_TERMINATE.apply(this, args);
  });
  const second = fx.stopClient(record);
  fx.tick(STOP_GRACE_MS); // the same, unchanged grace
  // The branch is the MEASURED synchronous invocation of the transparent native terminate during
  // the mocked grace -- never a local event-loop-turn budget: a native thread exit is external
  // scheduling. If termination really was invoked, await the registered actual exit; if it was
  // not, record the missing call/exit for the parent and leave cleanup to terminate natively.
  if (record.retryTerminateCalled) {
    await hangBound(record.exitPromise, 'mode1 retry real exit');
  }
  await barriers(6); // observe the stop settlement; never await a possibly-broken pending stop

  const marks = fx.observations.marks || [];
  const stopSettledMarks = marks.filter((entry) => entry.name === `stop-settled:${record.label}#2`).map((entry) => entry.at);
  fx.observations.retry = {
    executed: true,
    gate: retryGate,
    sameClient: record.client === clientBefore,
    sameHandle: record.handle === handleBefore,
    terminateAttemptsDelta: record.terminateAttempts - terminateAttemptsBefore,
    terminateAttempts: record.terminateAttempts,
    retryTerminateCalled: record.retryTerminateCalled,
    terminateReceiverIsTheSameHandle: retryTerminateReceiver === handleBefore && retryTerminateReceiver === record.handle,
    retryTerminateCallMark: record.retryTerminateCallMark,
    realExitObserved: record.exited,
    realExitCode: record.exitCode,
    exitAfterRetryTerminateCall: record.exitMark !== null && record.retryTerminateCallMark !== null
      && record.retryTerminateCallMark < record.exitMark,
    exitMark: record.exitMark,
    stopSettledMarks,
    exitPrecedesSuccessfulStop: record.exitMark !== null && stopSettledMarks.some((at) => at > record.exitMark),
    stop: {
      status: second.settled ? second.status : 'pending',
      value: second.value,
      reason: second.reason,
      pending: !second.settled,
    },
  };
  fx.observations.lastExitAfterRetry = fx.ownership(record.client).lastExit;
  fx.observations.sentinelUnhandledRejectionsAfterRetry = fx.sentinelRejections.length;
}

// 2. Two concurrent stops + a synchronous shutdown postMessage throw + a synchronous
//    terminate throw: exactly ONE physical termination attempt, both callers reject with the
//    same ORIGINAL error object, and ownership is retained.
async function mode2(fx) {
  const record = fx.acquire('A');
  await fx.awaitReady(record);
  fx.enableMockTimers();

  fx.patch(record, 'postMessage', (...args) => {
    const message = args[0];
    if (message && message.type === 'shutdown') {
      record.shutdownPosts += 1;
      throw SENTINELS.mode2ShutdownPost;
    }
    return ORIGINAL_WORKER_PROTOTYPE_POST_MESSAGE.call(record.handle, ...args);
  });
  fx.patch(record, 'terminate', () => {
    record.terminateAttempts += 1;
    throw SENTINELS.mode2Terminate;
  });

  const first = fx.stopClient(record);
  const second = fx.stopClient(record); // concurrent: started before either can settle
  await barriers();

  fx.observations.concurrentStops = {
    first: { status: first.settled ? first.status : 'pending', reasonCode: first.reason ? first.reason.code : null, reasonIsExactInjectedObject: first.reasonRef === SENTINELS.mode2Terminate, pending: !first.settled },
    second: { status: second.settled ? second.status : 'pending', reasonCode: second.reason ? second.reason.code : null, reasonIsExactInjectedObject: second.reasonRef === SENTINELS.mode2Terminate, pending: !second.settled },
    sameOriginalErrorObject: first.reasonRef !== null && first.reasonRef === second.reasonRef,
    sameOriginalErrorIsInjectedTerminateThrow: first.reasonRef === SENTINELS.mode2Terminate && second.reasonRef === SENTINELS.mode2Terminate,
    terminateAttempts: record.terminateAttempts,
    shutdownPosts: record.shutdownPosts,
    stopCalls: record.stopCalls,
  };
  fx.observations.ownershipAfterFailure = fx.ownership(record.client);
  fx.observations.workerStillLiveAfterFailure = !record.exited;
  fx.observations.sentinelUnhandledRejections = fx.sentinelRejections.length;

  // Flush the grace timer that is still armed (if any): a timer whose callback throws
  // synchronously propagates out of tick(). The injected sentinel is recorded; any other error
  // is a fixture failure.
  fx.observations.terminateAttemptsBeforeTick = record.terminateAttempts;
  fx.observations.tickAfterConcurrentStops = fx.tick(STOP_GRACE_MS);
  fx.observations.terminateAttemptsAfterTick = record.terminateAttempts;
  await barriers();
  fx.unpatch(record, 'terminate');
  fx.unpatch(record, 'postMessage');
}

// 3. A failed physical attempt, then a REAL exit WITHOUT another stop: the exit path itself
//    must retire this instance's ownership and record the exit. An ordinary retry is not a
//    substitute, so the fixture never calls stop() again here.
async function mode3(fx) {
  const record = fx.acquire('A');
  await fx.awaitReady(record);
  fx.enableMockTimers();

  fx.patch(record, 'terminate', () => {
    record.terminateAttempts += 1;
    return Promise.reject(SENTINELS.mode3Terminate);
  });
  const failed = fx.stopClient(record);
  fx.tick(STOP_GRACE_MS);
  await barriers();
  fx.observations.failedStop = {
    status: failed.settled ? failed.status : 'pending',
    value: failed.value,
    reasonCode: failed.reason ? failed.reason.code : null,
    reasonIsExactInjectedObject: failed.reasonRef === SENTINELS.mode3Terminate,
    pending: !failed.settled,
  };
  fx.observations.ownershipAfterFailedStop = fx.ownership(record.client);
  fx.observations.workerStillLiveAfterFailedStop = !record.exited;
  fx.observations.stopCallsBeforeRealExit = record.stopCalls;

  fx.unpatch(record, 'terminate');
  fx.selfExit(record, 0);
  await hangBound(record.exitPromise, 'mode3 real self-exit');
  await barriers();

  fx.observations.realExit = { exited: record.exited, exitCode: record.exitCode, mark: record.exitMark };
  fx.observations.ownershipAfterRealExit = fx.ownership(record.client);
  fx.observations.stopCallsMeasuredInScenario = record.stopCalls; // measured: no retirement retry was used
  fx.observations.sentinelUnhandledRejections = fx.sentinelRejections.length;
}

// 4. Failed A -> (A retained, current is still A) -> a real B start -> a real exit of A: B's
//    exact handle and current pointer must survive a no-worker stop of A, including the
//    permanent-listener race where A's exit lands while B is the current instance.
async function mode4(fx) {
  const recordA = fx.acquire('A');
  await fx.awaitReady(recordA);
  fx.enableMockTimers();

  fx.patch(recordA, 'terminate', () => {
    recordA.terminateAttempts += 1;
    return Promise.reject(SENTINELS.mode4Terminate);
  });
  const failedA = fx.stopClient(recordA);
  fx.tick(STOP_GRACE_MS);
  await barriers();
  fx.observations.failedAStop = {
    status: failedA.settled ? failedA.status : 'pending',
    value: failedA.value,
    reasonCode: failedA.reason ? failedA.reason.code : null,
    reasonIsExactInjectedObject: failedA.reasonRef === SENTINELS.mode4Terminate,
    pending: !failedA.settled,
  };
  // BEFORE B exists: A's ownership must still be A's, or the exit listener has nothing to race.
  fx.observations.aOwnershipBeforeBStart = fx.ownership(recordA.client);
  fx.observations.aWorkerStillLiveBeforeBStart = !recordA.exited;

  fx.unpatch(recordA, 'terminate');
  const recordB = fx.acquire('B');
  await fx.awaitReady(recordB);
  fx.observations.afterBStart = {
    currentIsB: currentUsageLedger() === recordB.client,
    aRunning: recordA.client.status().running,
    bRunning: recordB.client.status().running,
    handlesDistinct: recordA.handle !== recordB.handle,
    rootsDistinct: recordA.dataDir !== recordB.dataDir,
  };

  const bTerminateAttemptsBefore = recordB.terminateAttempts;
  fx.selfExit(recordA, 0);
  await hangBound(recordA.exitPromise, 'mode4 A real self-exit');
  await barriers();
  fx.observations.afterAExit = {
    aExited: recordA.exited,
    aExitCode: recordA.exitCode,
    aLastExit: fx.ownership(recordA.client).lastExit,
    currentIsB: currentUsageLedger() === recordB.client,
    bRunning: recordB.client.status().running,
    bLastExit: fx.ownership(recordB.client).lastExit,
    bHandleExited: recordB.exited,
  };

  const noWorkerStop = fx.stopClient(recordA);
  await barriers(6);
  fx.observations.aStopAfterExit = {
    status: noWorkerStop.settled ? noWorkerStop.status : 'pending',
    value: noWorkerStop.value,
    reason: noWorkerStop.reason,
    terminateAttemptsDuring: recordA.terminateAttempts,
  };
  fx.observations.bUntouchedByAStop = {
    terminateAttemptsDelta: recordB.terminateAttempts - bTerminateAttemptsBefore,
    currentIsB: currentUsageLedger() === recordB.client,
    bRunning: recordB.client.status().running,
    bHandleExited: recordB.exited,
  };
  fx.observations.sentinelUnhandledRejections = fx.sentinelRejections.length;
}

// 5. A REAL exit before a controlled LATE termination rejection: stop() success stays success
//    and emits no unhandled rejection; plus a genuine-success concurrent sibling control and a
//    no-worker stop after the exit was already observed.
async function mode5(fx) {
  const recordA = fx.acquire('A');
  await fx.awaitReady(recordA);
  fx.enableMockTimers();

  fx.patch(recordA, 'terminate', function terminating() {
    recordA.terminateAttempts += 1;
    // The ORIGINAL native termination really happens; its promise then rejects afterwards.
    return ORIGINAL_WORKER_PROTOTYPE_TERMINATE.call(this).then(() => {
      // Mark the INSTANT the late rejection is produced, BEFORE the throw, so the ordering
      // claim never depends on the unhandled-rejection observer firing.
      recordA.lateRejectionProducedMark = fx.mark('late-rejection-produced:A');
      throw SENTINELS.mode5Late;
    });
  });

  const first = fx.stopClient(recordA);
  fx.tick(STOP_GRACE_MS);
  await hangBound(recordA.exitPromise, 'mode5 real native exit');
  await hangBound(first.promise.then(() => true, () => true), 'mode5 stop settlement');
  await barriers();
  fx.mark('late-rejection-window-closed:A');

  fx.observations.firstStop = {
    status: first.settled ? first.status : 'pending',
    value: first.value,
    reason: first.reason,
    pending: !first.settled,
  };
  fx.observations.realExit = {
    exited: recordA.exited,
    exitCode: recordA.exitCode,
    exitMark: recordA.exitMark,
    lastExit: fx.ownership(recordA.client).lastExit,
    running: recordA.client.status().running,
  };
  fx.observations.lateRejection = {
    produced: recordA.lateRejectionProducedMark !== null,
    producedMark: recordA.lateRejectionProducedMark,
    // Intermediate snapshot only: the parent's oracle is the payload's post-cleanup
    // sentinelUnhandledRejections array, not this number.
    unhandledObservationsAtSnapshot: fx.sentinelRejections.length,
  };
  fx.observations.exitPrecedesLateRejection = recordA.exitMark !== null
    && recordA.lateRejectionProducedMark !== null
    && recordA.exitMark < recordA.lateRejectionProducedMark;
  fx.observations.terminateAttempts = recordA.terminateAttempts;

  fx.unpatch(recordA, 'terminate');
  const attemptsBeforeNoWorkerStop = recordA.terminateAttempts;
  const noWorkerStop = fx.stopClient(recordA);
  await barriers(6);
  fx.observations.noWorkerStopAfterObservedExit = {
    status: noWorkerStop.settled ? noWorkerStop.status : 'pending',
    value: noWorkerStop.value,
    reason: noWorkerStop.reason,
    terminateAttemptsDelta: recordA.terminateAttempts - attemptsBeforeNoWorkerStop,
  };

  // Genuine-success concurrent sibling control: no fault injected, real native termination.
  // Both stops start BEFORE the grace is ticked, so a coalescer that clears the shared
  // attempt's timer and cancels it is detected (no termination call, no physical exit).
  const recordC = fx.acquire('C');
  await fx.awaitReady(recordC);
  fx.patch(recordC, 'postMessage', (...args) => {
    const message = args[0];
    if (message && message.type === 'shutdown') recordC.shutdownPosts += 1;
    return ORIGINAL_WORKER_PROTOTYPE_POST_MESSAGE.call(recordC.handle, ...args);
  });
  fx.patch(recordC, 'terminate', function terminatingSibling() {
    recordC.terminateAttempts += 1;
    return ORIGINAL_WORKER_PROTOTYPE_TERMINATE.call(this);
  });
  const siblingStopInvocationMarks = [fx.mark('sibling-stop-invoked:1')];
  const sibling1 = fx.stopClient(recordC);
  siblingStopInvocationMarks.push(fx.mark('sibling-stop-invoked:2'));
  const sibling2 = fx.stopClient(recordC);
  const siblingCountersBeforeTick = { shutdownPosts: recordC.shutdownPosts, terminateAttempts: recordC.terminateAttempts };
  const siblingGraceTickMark = fx.mark('sibling-grace-tick');
  fx.tick(STOP_GRACE_MS);
  // Branch on the MEASURED synchronous termination call made during the mocked grace: a coalescer
  // that cancels the shared attempt's timer produces no call, and that must be REPORTED (missing
  // call/exit, pending stops) rather than waited on. Never a local event-loop-turn budget.
  const siblingTerminateCalled = recordC.terminateAttempts > siblingCountersBeforeTick.terminateAttempts;
  if (siblingTerminateCalled) {
    await hangBound(recordC.exitPromise, 'mode5 sibling real exit');
  }
  await barriers(6);
  const siblingMarks = fx.observations.marks || [];
  const siblingStopSettledMarks = siblingMarks
    .filter((entry) => entry.name === `stop-settled:${recordC.label}#1` || entry.name === `stop-settled:${recordC.label}#2`)
    .map((entry) => entry.at);
  fx.observations.siblingConcurrentStops = {
    stopInvocationMarks: siblingStopInvocationMarks,
    graceTickMark: siblingGraceTickMark,
    stopsInvokedBeforeGraceTick: siblingStopInvocationMarks.every((at) => at < siblingGraceTickMark),
    shutdownPostsBeforeTick: siblingCountersBeforeTick.shutdownPosts,
    terminateAttemptsBeforeTick: siblingCountersBeforeTick.terminateAttempts,
    shutdownPosts: recordC.shutdownPosts,
    terminateAttempts: recordC.terminateAttempts,
    first: { status: sibling1.settled ? sibling1.status : 'pending', value: sibling1.value, reason: sibling1.reason, pending: !sibling1.settled },
    second: { status: sibling2.settled ? sibling2.status : 'pending', value: sibling2.value, reason: sibling2.reason, pending: !sibling2.settled },
    stopSettledMarks: siblingStopSettledMarks,
    terminateCalledInGrace: siblingTerminateCalled,
    realExitObserved: recordC.exited,
    realExitCode: recordC.exitCode,
    realExitMark: recordC.exitMark,
    exitPrecedesBothStopSettlements: recordC.exitMark !== null && siblingStopSettledMarks.length === 2
      && siblingStopSettledMarks.every((at) => at > recordC.exitMark),
    stopCalls: recordC.stopCalls,
  };
  fx.unpatch(recordC, 'postMessage');
  fx.unpatch(recordC, 'terminate');
  fx.observations.sentinelUnhandledRejections = fx.sentinelRejections.length;
}

const MODES = { mode1, mode2, mode3, mode4, mode5 };

// Child-scoped unhandled-rejection observation, scoped to the EXACT injected sentinel objects:
// those sentinels are the evidence that a still-live handle was falsely released. Anything else
// is a fixture failure. The handler is removed again before the child completes naturally, so
// nothing is suppressed.
function installRejectionObserver(fx) {
  const handler = (reason) => {
    if (isInjectedSentinel(reason)) {
      fx.sentinelRejections.push({ code: reason.code, mark: fx.mark('sentinel-unhandled-rejection') });
      return;
    }
    fx.unexpectedRejections.push(describeError(reason));
  };
  process.on('unhandledRejection', handler);
  return handler;
}

async function main() {
  const mode = process.argv[2] || '';
  const fx = createFixture(mode);
  const observer = installRejectionObserver(fx);
  let failure = null;
  try {
    if (!MODES[mode]) throw new Error(`fixture: unknown scenario mode ${JSON.stringify(mode)}`);
    await MODES[mode](fx);
  } catch (error) {
    failure = describeError(error);
  }
  let cleanup = null;
  let cleanupFailure = null;
  try { cleanup = await fx.cleanup(); } catch (error) { cleanupFailure = describeError(error); }
  // Drain barriers with the observer still installed, snapshot, then remove it.
  await barriers(6);
  const sentinelUnhandled = fx.sentinelRejections.slice();
  const unexpected = fx.unexpectedRejections.slice();
  process.off('unhandledRejection', observer);

  const payload = {
    ok: !failure && !cleanupFailure && !!cleanup && cleanup.failures.length === 0
      && cleanup.unknownAcquisitions.length === 0 && unexpected.length === 0 && fx.fixtureErrors.length === 0,
    mode,
    observations: fx.observations,
    sentinelUnhandledRejections: sentinelUnhandled,
    unexpectedRejections: unexpected,
    fixtureErrors: fx.fixtureErrors,
    cleanup,
    failure,
    cleanupFailure,
  };
  fs.writeSync(1, `${JSON.stringify(payload)}\n`);
  if (!payload.ok) {
    fs.writeSync(2, `[usage-ledger-stop-scenario] ${mode} fixture problem: ${JSON.stringify({
      failure, cleanupFailure, unexpected, fixtureErrors: fx.fixtureErrors,
      cleanupFailures: cleanup ? cleanup.failures : null,
      unknownAcquisitions: cleanup ? cleanup.unknownAcquisitions : null,
    })}\n`);
  }
  return payload.ok ? 0 : 1;
}

// ---------------------------------------------------------------------------------------------
// Main-role entry point: LAST statement in the file, after MODES and every helper exists, so the
// synchronous prologue of an async main() can never read an uninitialized module binding.
// The main role never force-exits: it sets process.exitCode and lets the loop drain, so a leaked
// live handle shows up as a child that does not complete rather than as a masked success.

if (isMainThread) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      fs.writeSync(2, `[usage-ledger-stop-scenario] fixture crashed: ${JSON.stringify(describeError(error))}\n`);
      process.exitCode = 1;
    },
  );
}
