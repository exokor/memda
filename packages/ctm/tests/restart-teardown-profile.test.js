'use strict';

// Why this exists. A primary restart can freeze the main thread for tens of seconds starting
// within one 50ms watchdog heartbeat of the restart click:
//
//   click -> last heartbeat -> resumes: a wall-clock gap with almost no process CPU
//     [suspected-sleep] the gap looked like a sleep, not compute
//
// The teardown in apiRestartCtm emits NOTHING between the restart ledger line and the WAL
// checkpoint, so 93 seconds of wall time had no attribution at all -- the freeze could not
// be pinned to a statement from logs alone. This profiler closes that hole: every teardown
// phase is timed, the slowest-first summary is printed before the process exits, and the
// in-flight phase is readable while it is still running so even a teardown that never
// finishes names itself.

const test = require('node:test');
const assert = require('node:assert/strict');

const restartProfile = require('../lib/restart-profile');

test('phases are recorded and summarised slowest-first', () => {
  restartProfile.reset();
  restartProfile.mark('ws-close', 12);
  restartProfile.mark('quiesce-sessions', 910);
  restartProfile.mark('http-close', 4);
  const summary = restartProfile.summary();
  assert.match(summary, /^\[restart-profile\] total=/);
  const order = ['quiesce-sessions', 'ws-close', 'http-close']
    .map((label) => summary.indexOf(label));
  assert.ok(order[0] < order[1] && order[1] < order[2], `slowest first, got:\n${summary}`);
  assert.match(summary, /910ms {2}quiesce-sessions/);
});

test('measure returns the value and still records when the phase throws', () => {
  restartProfile.reset();
  assert.equal(restartProfile.measure('ok', () => 7), 7);
  assert.throws(() => restartProfile.measure('boom', () => { throw new Error('x'); }), /x/);
  const labels = restartProfile.getProfile().marks.map((m) => m.label);
  assert.deepEqual(labels, ['ok', 'boom'], 'a throwing phase is still attributed');
});

test('measureAsync awaits the phase and records its duration', async () => {
  restartProfile.reset();
  const value = await restartProfile.measureAsync('async-phase', async () => 'done');
  assert.equal(value, 'done');
  const mark = restartProfile.getProfile().marks.find((m) => m.label === 'async-phase');
  assert.ok(mark && typeof mark.ms === 'number', 'the async phase is recorded');
});

test('the in-flight phase is readable while it is still running', () => {
  // This is the property that makes a teardown which NEVER completes still diagnosable:
  // whatever is hung is named in current() before the summary would ever be printed.
  restartProfile.reset();
  assert.equal(restartProfile.current(), null, 'nothing in flight before the first phase');
  let seen = null;
  restartProfile.measure('slow-phase', () => { seen = restartProfile.current(); });
  assert.equal(seen, 'slow-phase', 'the running phase names itself while it runs');
  assert.equal(restartProfile.current(), null, 'cleared once the phase completes');
});

test('a phase that throws does not leave a stale in-flight label', () => {
  restartProfile.reset();
  assert.throws(() => restartProfile.measure('bad', () => { throw new Error('nope'); }));
  assert.equal(restartProfile.current(), null);
});

// server.js is too heavyweight to boot in a unit test (real ports, real workers), so the
// wiring is asserted against the SOURCE TEXT -- the existing convention here
// (the sibling *-wiring.test.js files in this directory).
const fs = require('node:fs');
const path = require('node:path');

function restartHandlerSource() {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  // The whole guarded restart
  // moved out of apiRestartCtm() into restartCtmInProcess(), and apiRestartCtm() is now only the
  // thin HTTP wrapper over it. Both must exist -- the wrapper is the door, the extracted function
  // holds the sync tail and the deferred teardown -- and the region has to start at whichever the
  // composer emitted first (the split plan does not name the new declaration, so it is an "extra"
  // anchored just before the wrapper) or the phase-coverage assertions below would read a region
  // that no longer contains the teardown they exist to protect.
  const apiRestartStart = server.indexOf('function apiRestartCtm(');
  assert.ok(apiRestartStart >= 0, 'could not locate apiRestartCtm in server.js');
  const inProcessStart = server.indexOf('function restartCtmInProcess(');
  assert.ok(inProcessStart >= 0, 'could not locate restartCtmInProcess in server.js (the extracted restart primitive)');
  const start = Math.min(apiRestartStart, inProcessStart);
  const end = server.indexOf('\n// --- Queue Engine Hook ---', start);
  assert.ok(end > start, 'could not locate the end of apiRestartCtm');
  // The 'wal-checkpoint' and
  // 'close-db-workers' phases moved out of apiRestartCtm's own body entirely, into
  // lib/db-owner-process-exit.js's closeDbForProcessExit() -- the one door apiRestartCtm,
  // shutdown() and every _exitForLaunchdRestart caller now share. Both labels are still timed
  // with the same _restartProfile calls, just from inside that door; concatenate its source so
  // the phase-coverage assertions below still see them.
  const doorSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'db-owner-process-exit.js'), 'utf8');
  return doorSource + server.slice(start, end);
}

test('the restart teardown phase-times every step that can block', () => {
  const body = restartHandlerSource();
  // The synchronous tail: the four captured freezes all began inside it, within one 50ms
  // heartbeat of the click and BEFORE the 300ms setTimeout body could run.
  for (const label of [
    'notify-clients',
    'goal-dispatcher-close',
    'memda-history-runtime-close',
    'idle-analysis:start',
    'ws-close:start',
    'http-close:start',
    'scheduler-shutdown:start',
    'session-capture-detach',
    'session-stream-stop',
    'jsonl-watcher-stop',
  ]) {
    assert.match(body, new RegExp(`measure\\('${label.replace(':', ':')}'`), `sync phase ${label} is not timed`);
  }
  // The async body, where the checkpoint and session quiesce live.
  for (const label of [
    'quiesce-sessions',
    'wal-checkpoint',
    'close-db-workers',
    // The main-handle close lost its phase label when it moved into the door. Pinned here so
    // a slow restart can still name it.
    'db-close',
    'flush-session-diagnostics',
  ]) {
    assert.match(body, new RegExp(`measureAsync\\('${label}'`), `async phase ${label} is not timed`);
  }
});

test('the profile is printed before the process exits, not after', () => {
  const body = restartHandlerSource();
  const printed = body.indexOf('_restartProfile.summary()');
  // The door's first argument is no longer the literal 'api-restart' -- restartCtmInProcess()
  // computes it (`method === 'self-watchdog' ? 'self-restart' : 'api-restart'`) so an
  // unattended self-restart names itself. Find the call itself, and keep pinning that the HTTP path
  // still reaches the door with the HTTP reason.
  const exited = body.indexOf('_exitForLaunchdRestart(');
  assert.ok(printed > 0, 'the restart profile summary is never printed');
  assert.ok(exited > 0, 'the launchd exit call moved');
  assert.ok(printed < exited, 'the summary must be printed BEFORE the exit or it is lost');
  assert.match(body, /'api-restart'/, 'the HTTP restart must still name itself api-restart at the exit door');
});

// An exit-42 restart leaves Memda running for the next CTM to adopt by pid;
// only the SIGINT/SIGTERM shutdown() still stops it.
test('_exitForLaunchdRestart does not stop Memda; shutdown() still does', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const bodyOf = (signature, endMarker) => {
    const start = server.indexOf(signature);
    assert.ok(start >= 0, `could not locate ${signature}`);
    const end = server.indexOf(endMarker, start);
    assert.ok(end > start, `could not locate the end of ${signature}`);
    return server.slice(start, end);
  };
  const exitBody = bodyOf('async function _exitForLaunchdRestart(', '\nfunction _mergeCloudflareTransportEnv');
  assert.doesNotMatch(exitBody, /_stopMemdaForProcessExit|stopForProcessExit/);
  assert.ok(!server.includes('_stopMemdaForProcessExit'), 'the exit-path Memda stop helper is gone');
  // The signals are wired through the platform seam (`onShutdownRequest(shutdown)`), so
  // shutdown()'s body ends at the crash-handler section that follows it in the logical source.
  assert.match(server, /\nonShutdownRequest\(shutdown\);/, 'shutdown() is still the SIGINT/SIGTERM handler');
  assert.match(bodyOf('function shutdown(', '\n// --- Crash Handlers ---'), /memdaSupervisor\.stopForProcessExit\('shutdown'\)/);
});

// The old primary must not load files from the NEW checkout mid-teardown.
test('server.js requires lib/restart-* only at top level', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const lines = server.split('\n').map((text, i) => ({ text, n: i + 1 })).filter((l) => /require\('\.\/lib\/restart/.test(l.text));
  assert.ok(lines.length >= 3, 'the restart libs are still required');
  // A column-0 line is module top level. A split-part block (`{ const __split_t = require(...); S.a = __split_t.a; }`,
  // tools/split-file/rewrite-ops.js) reads back as `const { a } = ...` only for names in the split plan's
  // state.kinds; a binding added after the split keeps the block form, and it is top level all the same.
  for (const l of lines) assert.match(l.text, /^(?:const |\{ const __split_t = require\('\.\/lib\/restart)/, `server.js:${l.n} lazily requires a restart lib: ${l.text.slice(0, 100)}`);
});

// A teardown step that never resolves is bounded by one deadline.
test('a never-resolving teardown step ledgers teardown-deadline naming the step, then takes the exit-42 door', async () => {
  const { withTeardownDeadline, createTeardownExpiry, RESTART_TEARDOWN_DEADLINE_MS } = require('../lib/restart-teardown-deadline');
  assert.equal(RESTART_TEARDOWN_DEADLINE_MS, 30_000);
  let fire; let cleared = 0;
  const stages = []; const exits = [];
  const onExpire = createTeardownExpiry({
    ledger: { appendRestartReceiptStage: (id, stage, detail) => stages.push({ id, stage, detail }) },
    receipt: { restartId: 'restart-1' }, build: 'b', log: () => {},
    exitForRestart: async (...a) => { exits.push(a); },
  });
  let step = null;
  const result = withTeardownDeadline(async () => { step = 'quiesce-sessions'; await new Promise(() => {}); }, {
    deadlineMs: 123, onExpire, currentStep: () => step,
    setTimer: (fn, ms) => { assert.equal(ms, 123); fire = fn; return 'T'; }, clearTimer: () => { cleared += 1; },
  });
  await new Promise((r) => setImmediate(r));
  fire();
  const out = await result;
  assert.equal(out.expired, true);
  assert.equal(out.step, 'quiesce-sessions');
  assert.equal(stages.length, 1);
  assert.equal(stages[0].detail.exitCause, 'teardown-deadline');
  assert.equal(stages[0].detail.step, 'quiesce-sessions');
  assert.deepEqual(exits[0].slice(0, 1), ['api-restart-teardown-deadline']);
  assert.equal(exits[0][2].dbClose, 'post_failed');
  assert.equal(cleared, 1);
});

test('a teardown that finishes in time clears the deadline and never expires', async () => {
  const { withTeardownDeadline } = require('../lib/restart-teardown-deadline');
  let cleared = 0;
  const out = await withTeardownDeadline(async () => {}, { onExpire: () => assert.fail('must not expire'), setTimer: () => 'T', clearTimer: () => { cleared += 1; } });
  assert.deepEqual(out, { expired: false });
  assert.equal(cleared, 1);
});

// ---------------------------------------------------------------------------------------------
// USAGE-LEDGER PHYSICAL SHUTDOWN WIRING (the client's lifetime).
//
// server.js starts a usage-ledger client at boot but must stop it on every process-exit path,
// must skip the start when the process is already leaving, and must never let a failed stop
// masquerade as a released lane. server.js is far too heavy to boot here, so -- following the
// convention already used by this file -- each path's EXACT function/arrow is located in the
// Acorn AST of the real source bytes and EXECUTED in a VM with only its side-effect boundaries
// stubbed. No production predicate or implementation is copied into this file: what runs below is
// what ships.

const vm = require('node:vm');
const acorn = require('acorn');
const os = require('node:os');

const usageLedgerServerSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const usageLedgerServerAst = acorn.parse(usageLedgerServerSource, { ecmaVersion: 'latest', allowHashBang: true });

// An injected failure, so the assertions can prove IDENTITY (===) of the reported error rather
// than matching a look-alike.
const USAGE_LEDGER_STOP_ERROR = (() => {
  const error = new Error('usage-ledger stop failed (injected)');
  error.code = 'ULN_UNIT_STOP_REJECTED';
  return error;
})();

function usageLedgerFunctionNode(name) {
  const node = usageLedgerServerAst.body.find((entry) => entry.type === 'FunctionDeclaration' && entry.id && entry.id.name === name);
  assert.ok(node, `server.js must still declare ${name}()`);
  return node;
}

function usageLedgerSourceOf(node) {
  return usageLedgerServerSource.slice(node.start, node.end);
}

function* usageLedgerWalk(node, parent) {
  if (!node || typeof node.type !== 'string') return;
  yield [node, parent];
  for (const key of Object.keys(node)) {
    if (key === 'start' || key === 'end' || key === 'type') continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const child of value) if (child && typeof child.type === 'string') yield* usageLedgerWalk(child, node);
    } else if (value && typeof value.type === 'string') {
      yield* usageLedgerWalk(value, node);
    }
  }
}

// A fresh VM context whose globals are EXACTLY the declared IO/boundary bindings below. There is
// deliberately no catch-all: a collaborator the extracted source needs but this file did not
// declare must surface as a visible ReferenceError, never as a silently truthy stand-in.
function usageLedgerContext(bindings) {
  const sandbox = { ...bindings };
  vm.createContext(sandbox);
  return sandbox;
}

function usageLedgerEvaluate(source, sandbox, filename) {
  return vm.runInContext(`(${source})`, sandbox, { filename });
}

// The `_isShuttingDown = true;` / `_fatalExiting = true;` statements the real exit paths execute.
// The fixture runs THESE bytes, never a hand-copied `= true`.
function usageLedgerFlagAssignmentSource(functionName, flagName) {
  const fn = usageLedgerFunctionNode(functionName);
  for (const [node] of usageLedgerWalk(fn)) {
    if (node.type !== 'ExpressionStatement') continue;
    const expression = node.expression;
    if (expression && expression.type === 'AssignmentExpression' && expression.left.type === 'Identifier' && expression.left.name === flagName) {
      return usageLedgerSourceOf(node);
    }
  }
  assert.fail(`server.js:${functionName}() no longer assigns ${flagName}`);
}

// The usage-ledger client module the production paths reach: `currentUsageLedger()` is the
// held/rejecting/absent client under test and `stop()` records the call.
function usageLedgerClientModule({ state, clientPresent = true, stopOutcome = 'reject' }) {
  let releaseStop;
  const stopPromise = new Promise((resolve, reject) => {
    releaseStop = () => {
      state.stopReleased = true;
      state.downstreamBeforeRelease = state.boundaries.filter((entry) => entry.name !== 'usage-ledger-stop').map((entry) => entry.name);
      state.exitCallsBeforeRelease = state.exitCalls.slice();
      if (stopOutcome === 'reject') reject(USAGE_LEDGER_STOP_ERROR);
      else resolve({ ok: true });
    };
  });
  // The harness owns this promise, so it handles it: the rejection is observable, never
  // unhandled, and production still sees exactly the rejected promise.
  state.stopSettlements = [];
  stopPromise.then(
    () => state.stopSettlements.push('fulfilled'),
    (error) => state.stopSettlements.push(error === USAGE_LEDGER_STOP_ERROR ? 'rejected-original' : 'rejected-other'),
  );
  const client = {
    status: () => ({ running: true, restarts: 0, ticks: 0, lastStatus: null, lastExit: null }),
    requestBackfill() {},
    stop: () => {
      state.stopCalls += 1;
      state.record('usage-ledger-stop');
      return stopPromise;
    },
  };
  return {
    module: { startUsageLedger: () => client, currentUsageLedger: () => (clientPresent ? client : null) },
    client,
    release: () => releaseStop(),
  };
}

// Shared teardown-boundary machinery: whichever comes FIRST -- the injected usage-ledger stop, a
// downstream DB/diagnostic closure, or the body settling -- resolves `boundary`. That is what
// keeps a base that never stops the client from hanging the file.
function usageLedgerTeardownState() {
  const state = {
    sequence: 0, boundaries: [], firstBoundary: null, stopCalls: 0, exitCalls: [], reports: [],
    phases: [], stopReleased: false, stopSettlements: [], downstreamBeforeRelease: null,
    exitCallsBeforeRelease: null, exitForRestartArgs: null, bodySettled: false, bodyError: null,
    cleanShutdownMarkers: [],
  };
  let resolveBoundary;
  const boundary = new Promise((resolve) => { resolveBoundary = resolve; });
  state.boundary = boundary;
  state.record = (name) => {
    state.sequence += 1;
    state.boundaries.push({ at: state.sequence, name });
    if (state.firstBoundary === null) {
      state.firstBoundary = name;
      resolveBoundary(name);
    }
    return state.sequence;
  };
  state.downstream = (label, value) => async (...args) => {
    state.record(`downstream:${label}`);
    if (typeof value === 'function') return value(...args);
    return value;
  };
  state.order = (label) => { state.phases.push(label); return label; };
  return state;
}

function usageLedgerTeardownBindings(state, clientModule, extra = {}) {
  const binder = {
    console: { log() {}, warn() {}, error() {} },
    process: {
      pid: 4321,
      exit: (code) => { state.exitCalls.push(code); state.record('downstream:process-exit'); },
      kill: () => { state.record('downstream:process-kill'); },
    },
    // Timers are boundaries, never executed callbacks: a shutdown body's safety-net timer must
    // not fire inside a deterministic unit test.
    setTimeout: () => ({ unref() {}, ref() {} }),
    clearTimeout: () => {},
    setInterval: () => ({ unref() {}, ref() {} }),
    clearInterval: () => {},
    setImmediate: (callback) => { if (typeof callback === 'function') callback(); return {}; },
    queueMicrotask: (callback) => callback(),
    usageLedgerRuntime: clientModule,
    errorSink: {
      report: (scope, error, details) => {
        state.reports.push({ scope, error, details });
        state.record(`report:${scope}`);
      },
    },
    // shutdown() closes the
    // CONTROL links this process dialed with a LAZY `require('./lib/remote-machine-link')` (a lib/**
    // cycle reason -- 47-refresh-session.js's own note). It is a collaborator like any other, so it is
    // declared here: the context above deliberately has no catch-all, so an undeclared one is a visible
    // ReferenceError, never a silently truthy stand-in. That ReferenceError was the red -- the
    // extracted bytes call `require`, the sandbox did not declare it, and shutdown()'s own catch then
    // reported it through the errorSink, recording `report:shutdown:close-outbound-links` as the FIRST
    // boundary. The close is modelled as an ORDER beside `_closeWebSocketClientsForRestart`, its sibling
    // in the same `ws-close` step: a network teardown step, not one of the awaited DB/diagnostic
    // boundaries this oracle watches. The contract that the captured client's stop is awaited before
    // quiesce/DB closure is unchanged, so the usage-ledger
    // stop stays the FIRST teardown boundary -- closing a socket first cannot lose ledger rows.
    require: (specifier) => {
      if (specifier === './lib/remote-machine-link') {
        return {
          closeOutboundLinksForShutdown: () => { state.order('close-outbound-links'); return Promise.resolve(); },
        };
      }
      throw new Error(`fixture: unexpected teardown dependency require(${JSON.stringify(specifier)})`);
    },
    schedulerShutdown: Promise.resolve(),
    wsShutdown: Promise.resolve(),
    httpShutdown: Promise.resolve(),
    idleAnalysisShutdown: Promise.resolve({ timedOut: false }),
    _quiesceSessionsForProcessExit: state.downstream('quiesce-sessions'),
    _flushSessionDiagnosticsForExit: state.downstream('flush-session-diagnostics'),
    _closeDbForProcessExit: state.downstream('close-db-for-process-exit', () => ({ checkpoint: 'wal-passive' })),
    // The fatal exit
    // door latches the process-wide shutdown marker (lib/shutdown-latch.js) before it closes the DB,
    // so no member sweep or peer dial starts once identity is gone. Declared here because the
    // extracted `_fatalShutdown` body names it; an undeclared collaborator surfaces as a
    // ReferenceError, exactly as intended.
    markShuttingDown: state.downstream('mark-shutting-down'),
    _closeMediaStore: state.downstream('close-media-store'),
    managedBrowserBroker: { close: state.downstream('managed-browser-close') },
    runtimeGoalStore: { close: state.downstream('runtime-goal-store-close') },
    headlessWorker: { terminate: state.downstream('headless-worker-terminate') },
    memdaSupervisor: { childExitWaitMs: 16000, stopForProcessExit: state.downstream('memda-stop-for-process-exit') },
    _mainDbCensus: { flushRequestGuardPersistence: state.downstream('flush-request-guard') },
    _desktopIndex: { stop: state.downstream('desktop-index-stop') },
    _draftPublication: { dispose: () => state.order('draft-publication-dispose') },
    _imageWriteProofs: { dispose: () => state.order('image-write-proofs-dispose') },
    _dbCloseOutcome: () => 'clean',
    reconcileMissingStartupTasks: state.downstream('reconcile-missing-startup-tasks'),
    memdaTranscript: { flushAll: state.downstream('memda-transcript-flush') },
    memdaExitSafetyNetMs: 1000,
    _restartProfile: {
      reset: () => {},
      current: () => null,
      measure: (label, fn) => { state.order(`phase:${label}`); return fn(); },
      measureAsync: async (label, fn) => { state.order(`phase:${label}`); return fn(); },
    },
    _restartLedger: {
      recordRestartQuiesced: (...args) => { state.restartQuiescedArgs = args; },
      writeCleanShutdownMarker: (info) => { state.cleanShutdownMarkers.push(info); return true; },
    },
    _collectInFlightSessionsForShutdown: () => [],
    restartReceipt: { restartId: 'restart-injected' },
    // restartCtmInProcess() names the exit-door reason from the caller's own
    // `method` (`'api-restart'` for the HTTP door, `'self-restart'` for the self-restart watchdog),
    // so the extracted teardown body reads it. This is the HTTP restart path, so it reads 'api' --
    // which is what makes the exit-policy assertion below expect the door's first argument to be
    // 'api-restart'. An undeclared collaborator still surfaces as a visible ReferenceError here.
    method: 'api',
    _bootBuildSha: 'build-injected',
    _exitForLaunchdRestart: async (...args) => {
      state.exitForRestartArgs = args;
      state.record('downstream:exit-for-launchd-restart');
    },
    ...extra,
  };
  return binder;
}

// Drive an already-started async teardown body: observe its FIRST boundary (the injected stop, a
// downstream DB/diagnostic closure, or the body settling -- so a base that never stops the client
// resolves instead of hanging), then keep the stop HELD through ONE REAL HOST setImmediate barrier
// and snapshot what the body actually did while held, then ALWAYS release the held stop and await
// the handled body.
//
// Why the barrier exists: the entry signal alone is NOT proof that the body awaits the stop. A
// fire-and-forget stop (`client.stop().catch(...)`, not awaited) can record the entry, then advance
// its remaining stages in the next microtask checkpoint. Every other async collaborator in these
// fixtures is an already-resolved fake, so one real host setImmediate turn drains their complete
// microtask chains -- this is NOT a native-thread deadline and NOT a performance assertion.
async function usageLedgerAwaitFirstBoundary({ pending, clientModule, state }) {
  assert.ok(pending && typeof pending.then === 'function', 'the teardown body must be async');
  const handled = pending.then(
    (value) => { state.bodySettled = true; state.record('body-settled'); return { status: 'fulfilled', value }; },
    (error) => { state.bodySettled = true; state.bodyError = error; state.record('body-settled'); return { status: 'rejected', error }; },
  );
  let held = null;
  let settled = null;
  try {
    const firstBoundary = await state.boundary;
    // ONE real host setImmediate turn -- the host harness's own turn, never a VM fake immediate.
    await new Promise((resolve) => setImmediate(resolve));
    held = {
      firstBoundary,
      stopEntriesWhileHeld: state.boundaries.filter((entry) => entry.name === 'usage-ledger-stop').length,
      downstreamWhileHeld: state.boundaries.filter((entry) => entry.name.startsWith('downstream:')).map((entry) => entry.name),
      exitCallsWhileHeld: state.exitCalls.slice(),
      bodySettledWhileHeld: state.bodySettled,
      stopCallsWhileHeld: state.stopCalls,
      phasesWhileHeld: state.phases.slice(),
      reportsWhileHeld: state.reports.map((entry) => entry.scope),
    };
  } finally {
    // ALWAYS release AND await the handled body HERE, inside the finally: if anything above threw,
    // a post-finally await would be skipped and the fixture would be left undrained.
    if (!state.stopReleased) clientModule.release();
    settled = await handled;
  }
  return { firstBoundary: held ? held.firstBoundary : null, held, body: settled };
}

// Run the ACTUAL shutdown() function (not just its deferred arrow) against explicit IO shell
// boundaries, capture the real setTimeout(..., 50) callback it arms, and hand that callback back
// as the deferred teardown body. `isLaunchdManagedPrimary()` is false so the launchd recovery
// branch is short-circuited, and a hit on it is recorded rather than silently ignored.
function usageLedgerShutdownShell(state, clientModule) {
  const timers = { deferred: null, others: [] };
  const bindings = usageLedgerTeardownBindings(state, clientModule.module, {
    setTimeout: (callback, ms) => {
      if (ms === 50) timers.deferred = callback;
      else timers.others.push(ms);
      return { unref() {}, ref() {} };
    },
    clearInterval: () => {},
    serverConfig: { CTM_SESSION_ANALYSIS_SHUTDOWN_MS: 25 },
    _recentlyIdleAnalysisScheduler: null,
    quiesceRecentlyIdleAnalysisScheduler: () => { state.order('idle-analysis-quiesce'); return Promise.resolve({ timedOut: false }); },
    sdNotify: { stopping: () => state.order('sd-notify-stopping') },
    isLaunchdManagedPrimary: () => false,
    _spawnDetachedRestartKickstart: () => { state.record('downstream:spawn-detached-kickstart'); },
    fs: { existsSync: () => true },
    noRespawnSentinelPath: () => '/nonexistent/ctm-no-respawn',
    _closeWebSocketClientsForRestart: () => { state.order('ws-close'); return Promise.resolve(); },
    _stopAcceptingHttpRequests: () => { state.order('http-stop'); return Promise.resolve(); },
    _ctmScheduler: null,
    _sessionCapture: null,
    _sessionStream: null,
    _jsonlWatcher: null,
    _tailscaleCertificateSupervisor: { stop: () => state.order('tailscale-stop') },
    runtimeGoalContinuationDispatcher: { close: () => state.order('goal-dispatcher-close') },
    runtimeInteractionExpiryTimer: null,
    _microsoftOwnerRuntime: null,
    _memdaHistoryMigrationRuntime: null,
    _imageUploadCanary: { stop: () => state.order('image-canary-stop') },
    // Declared explicitly, never auto-created: these are the process-wide flags the real paths set.
    _isShuttingDown: false,
    _ctmDbClosingForProcessExit: false,
  });
  const sandbox = usageLedgerContext(bindings);
  const shutdown = usageLedgerEvaluate(usageLedgerSourceOf(usageLedgerFunctionNode('shutdown')), sandbox, 'server.js#shutdown');
  shutdown();
  assert.equal(sandbox._isShuttingDown, true, 'the REAL shutdown() must mark the process as shutting down');
  assert.ok(timers.deferred, 'shutdown() must still defer its teardown to the setTimeout(..., 50) callback');
  return { sandbox, timers, pending: timers.deferred() };
}

test('shutdown() stops the usage ledger as its first teardown boundary and keeps the existing exit policy', async () => {
  // (a) A held client whose stop() rejects: the ORIGINAL error must be reported through the
  //     shutdown:usage-ledger-stop scope, and nothing downstream may run before it settles. The
  //     WHOLE shutdown() function runs here; its deferred body is the real 50ms callback.
  const state = usageLedgerTeardownState();
  const clientModule = usageLedgerClientModule({ state, stopOutcome: 'reject' });
  const shell = usageLedgerShutdownShell(state, clientModule);
  const outcome = await usageLedgerAwaitFirstBoundary({ pending: shell.pending, clientModule, state });

  // HELD-STOP ORACLE (the strengthened part): with the stop still held across a real host
  // setImmediate turn, the real teardown may not have advanced past it at all.
  assert.equal(outcome.held.firstBoundary, 'usage-ledger-stop',
    `the FIRST teardown boundary of shutdown() must be the usage-ledger stop (saw ${outcome.held.firstBoundary})`);
  assert.equal(outcome.held.stopEntriesWhileHeld, 1, 'shutdown() enters the client stop exactly once while held');
  assert.deepEqual(outcome.held.downstreamWhileHeld, [],
    'no DB/diagnostic/quiesce boundary may run while the usage-ledger stop is still held');
  assert.deepEqual(outcome.held.exitCallsWhileHeld, [], 'no exit door / process exit may run while the stop is held');
  assert.equal(outcome.held.bodySettledWhileHeld, false, 'the teardown body must still be pending while the stop is held');
  assert.deepEqual(outcome.held.reportsWhileHeld, [], 'nothing may be reported while the stop is still held');

  // Release-time snapshots (unchanged) corroborate the same ordering once the stop settles.
  assert.equal(outcome.firstBoundary, 'usage-ledger-stop',
    `the FIRST teardown boundary of shutdown() must be the usage-ledger stop (saw ${outcome.firstBoundary})`);
  assert.equal(state.stopCalls, 1, 'shutdown() must stop the current usage-ledger client exactly once');
  assert.deepEqual(state.downstreamBeforeRelease, [],
    'no DB/diagnostic/exit boundary may run while the usage-ledger stop is still held');
  assert.deepEqual(state.exitCallsBeforeRelease, [], 'the process must not exit before the stop settles');
  assert.deepEqual(state.stopSettlements, ['rejected-original']);
  assert.equal(state.bodySettled, true);
  assert.equal(state.bodyError, null, `shutdown() must survive a failed stop (rejected with ${state.bodyError && state.bodyError.message})`);
  const reported = state.reports.find((entry) => entry.scope === 'shutdown:usage-ledger-stop');
  assert.ok(reported, `the failed stop must be reported through the shutdown:usage-ledger-stop scope (saw ${JSON.stringify(state.reports.map((entry) => entry.scope))})`);
  assert.equal(reported.error, USAGE_LEDGER_STOP_ERROR, 'the ORIGINAL error object must be reported, not a copy');
  assert.deepEqual(state.exitCalls, [0], 'the existing clean-exit policy is unchanged');
  // A graceful signal stop writes the clean-shutdown marker after the DB close.
  assert.equal(state.cleanShutdownMarkers.length, 1, 'shutdown() writes exactly one clean-shutdown marker');
  assert.equal(state.cleanShutdownMarkers[0].reason, 'shutdown:unknown');
  assert.equal(state.cleanShutdownMarkers[0].dbClose, 'clean');
  assert.deepEqual(state.cleanShutdownMarkers[0].inFlight, []);
  assert.ok(state.boundaries.some((entry) => entry.name === 'downstream:quiesce-sessions'),
    'the teardown must still continue after a failed usage-ledger stop');
  assert.equal(shell.sandbox._ctmDbClosingForProcessExit, true, 'the real deferred body ran to its end');
  assert.ok(state.phases.includes('goal-dispatcher-close'),
    `the real synchronous shell ran (saw ${JSON.stringify(state.phases)})`);
  // The sync shell also closes the control links this process dialed, beside the browser
  // sockets in the same `ws-close` step. It is a network teardown step modelled as an ORDER, not a
  // watched boundary, so it must be recorded (the collaborator really ran) and must NOT show up as a
  // `shutdown:close-outbound-links` failure report. This is what keeps the held-stop oracle honest:
  // the first boundary stays the usage-ledger stop, and the close is not silently invisible.
  assert.ok(state.phases.includes('close-outbound-links'),
    `shutdown() must close the outbound control links beside the browser sockets (saw ${JSON.stringify(state.phases)})`);
  assert.equal(state.reports.some((entry) => entry.scope === 'shutdown:close-outbound-links'), false,
    'the outbound-link close must not be reported as a failure (the declared collaborator must have run)');
  assert.equal(state.boundaries.some((entry) => entry.name === 'downstream:spawn-detached-kickstart'), false,
    'the launchd recovery branch must not be reached on a non-launchd instance');

  // (b) An absent client is harmless: no stop call, no report, nothing thrown, same exit policy.
  const absentState = usageLedgerTeardownState();
  const absentModule = usageLedgerClientModule({ state: absentState, clientPresent: false });
  const absentShell = usageLedgerShutdownShell(absentState, absentModule);
  const absentOutcome = await usageLedgerAwaitFirstBoundary({ pending: absentShell.pending, clientModule: absentModule, state: absentState });
  assert.equal(absentState.stopCalls, 0, 'an absent client must not be stopped');
  assert.equal(absentState.bodyError, null, 'an absent client must not throw');
  assert.deepEqual(absentState.reports, [], 'an absent client must not be reported as a failure');
  assert.deepEqual(absentState.exitCalls, [0]);
  assert.equal(absentShell.sandbox._isShuttingDown, true, 'the real shell ran for the absent case too');
  // No held-body-pending requirement is imposed on the absence control: with nothing to stop there
  // is no held boundary, and the body must simply finish normally.
  assert.equal(absentOutcome.held.stopEntriesWhileHeld, 0, 'an absent client has no stop entry to hold');
  assert.notEqual(absentOutcome.firstBoundary, 'usage-ledger-stop',
    'with no client there is no usage-ledger boundary, so the first boundary is downstream');
  assert.equal(absentOutcome.body.status, 'fulfilled');
});

test('apiRestartCtm stops the usage ledger as its first teardown boundary, under the restart phase and scope', async () => {
  // NOTE: this executes the EXACT AST-extracted deferred teardown body with its surrounding IO
  // locals declared. It boots no server and therefore claims nothing about auth, preflight or
  // network behaviour -- only about the ordering and the reported scope of the ledger stop.
  // The deferred teardown body moved out of apiRestartCtm() -- which is now the thin
  // HTTP wrapper, and holds only the guard + the response -- into restartCtmInProcess(). Same bytes,
  // same boundary order, one declaration further in.
  const restartNode = usageLedgerFunctionNode('restartCtmInProcess');
  const deadlineCall = [...usageLedgerWalk(restartNode)]
    .map(([node]) => node)
    .find((node) => node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === '_withTeardownDeadline'
      && node.arguments[0] && node.arguments[0].type === 'ArrowFunctionExpression' && node.arguments[0].async === true);
  assert.ok(deadlineCall, 'restartCtmInProcess() must still run its deferred teardown through _withTeardownDeadline');
  const bodyNode = deadlineCall.arguments[0];

  const state = usageLedgerTeardownState();
  const clientModule = usageLedgerClientModule({ state, stopOutcome: 'reject' });
  const bindings = usageLedgerTeardownBindings(state, clientModule.module);
  const sandbox = usageLedgerContext(bindings);
  const body = usageLedgerEvaluate(usageLedgerSourceOf(bodyNode), sandbox, 'server.js#apiRestartCtm/deferred-teardown');
  const outcome = await usageLedgerAwaitFirstBoundary({ pending: body(), clientModule, state });

  const phases = state.phases.filter((label) => label.startsWith('phase:')).map((label) => label.slice('phase:'.length));
  // HELD-STOP ORACLE (the strengthened part): while the stop is still held across a real host
  // setImmediate turn, the restart teardown may not have advanced past it.
  assert.equal(outcome.held.firstBoundary, 'usage-ledger-stop',
    `the FIRST teardown boundary of the restart path must be the usage-ledger stop (saw ${outcome.held.firstBoundary})`);
  assert.equal(outcome.held.stopEntriesWhileHeld, 1, 'the restart teardown enters the client stop exactly once while held');
  assert.deepEqual(outcome.held.downstreamWhileHeld, [],
    'no DB/diagnostic/exit boundary may run while the usage-ledger stop is still held');
  assert.deepEqual(outcome.held.exitCallsWhileHeld, [], 'the restart exit door may not run while the stop is held');
  assert.equal(outcome.held.bodySettledWhileHeld, false, 'the restart teardown body must still be pending while the stop is held');
  assert.deepEqual(outcome.held.reportsWhileHeld, [], 'nothing may be reported while the stop is still held');

  // Release-time snapshots (unchanged) corroborate the same ordering once the stop settles.
  assert.equal(outcome.firstBoundary, 'usage-ledger-stop',
    `the FIRST teardown boundary of the restart path must be the usage-ledger stop (saw ${outcome.firstBoundary})`);
  assert.equal(state.stopCalls, 1, 'the restart teardown must stop the current usage-ledger client exactly once');
  assert.ok(phases.includes('usage-ledger-stop'), `the restart profile must phase-time the stop (saw ${JSON.stringify(phases)})`);
  assert.ok(phases.indexOf('usage-ledger-stop') < phases.indexOf('quiesce-sessions'),
    `the ledger stop must be phase-timed BEFORE the session quiesce (saw ${JSON.stringify(phases)})`);
  assert.deepEqual(state.downstreamBeforeRelease, [],
    'no DB/diagnostic/exit boundary may run while the usage-ledger stop is still held');
  assert.deepEqual(state.exitCallsBeforeRelease, []);
  const reported = state.reports.find((entry) => entry.scope === 'restart:usage-ledger-stop');
  assert.ok(reported, `the failed stop must be reported through the restart:usage-ledger-stop scope (saw ${JSON.stringify(state.reports.map((entry) => entry.scope))})`);
  assert.equal(reported.error, USAGE_LEDGER_STOP_ERROR, 'the ORIGINAL error object must be reported, not a copy');
  assert.equal(state.bodyError, null, `the restart teardown must survive a failed stop (rejected with ${state.bodyError && state.bodyError.message})`);
  // Cross-realm values: normalize to host data before comparing (the args array is a VM array).
  assert.deepEqual(Array.from(state.exitForRestartArgs || []).slice(0, 2), ['api-restart', bindings.restartReceipt],
    'the exit policy is unchanged: the same door, with the same receipt');
  assert.equal(state.exitForRestartArgs[2].dbClose, 'clean', 'the exit still reports the db-close outcome');
  assert.deepEqual(Object.keys(state.exitForRestartArgs[2]).sort(), ['dbClose'], 'the exit detail shape is unchanged');
  assert.ok(state.boundaries.some((entry) => entry.name === 'downstream:quiesce-sessions'),
    'the restart teardown must still continue after a failed usage-ledger stop');

  // Harmless absence control: with no current client the same body must still run to the exit.
  const absentState = usageLedgerTeardownState();
  const absentModule = usageLedgerClientModule({ state: absentState, clientPresent: false });
  const absentSandbox = usageLedgerContext(usageLedgerTeardownBindings(absentState, absentModule.module));
  const absentBody = usageLedgerEvaluate(usageLedgerSourceOf(bodyNode), absentSandbox, 'server.js#apiRestartCtm/deferred-teardown-absent');
  const absentOutcome = await usageLedgerAwaitFirstBoundary({ pending: absentBody(), clientModule: absentModule, state: absentState });
  assert.equal(absentState.stopCalls, 0, 'an absent client must not be stopped');
  assert.equal(absentState.bodyError, null, 'an absent client must not throw');
  assert.deepEqual(absentState.reports, [], 'an absent client must not be reported as a failure');
  // No held-body-pending requirement on the absence control: nothing to stop, so nothing is held
  // and the body must simply finish normally.
  assert.equal(absentOutcome.held.stopEntriesWhileHeld, 0, 'an absent client has no stop entry to hold');
  assert.notEqual(absentOutcome.firstBoundary, 'usage-ledger-stop');
  assert.equal(Array.from(absentState.exitForRestartArgs || [])[0], 'api-restart', 'the restart still reaches its exit door');
  assert.equal(absentOutcome.body.status, 'fulfilled');
});

test('_fatalShutdown hands the usage-ledger stop to _runFatalShutdownSteps as the first optional stage', async () => {
  const stepsNode = usageLedgerFunctionNode('_runFatalShutdownSteps');
  const fatalNode = usageLedgerFunctionNode('_fatalShutdown');

  // The REAL _runFatalShutdownSteps bytes, executed with the options _fatalShutdown hands it.
  const realRunFatalShutdownSteps = usageLedgerEvaluate(
    usageLedgerSourceOf(stepsNode),
    usageLedgerContext({ console: { warn() {}, error() {} } }),
    'server.js#_runFatalShutdownSteps',
  );
  assert.equal(typeof realRunFatalShutdownSteps, 'function');

  // One scenario = the REAL _fatalShutdown() called with an explicit IO shell, whose void runner is
  // wrapped at the sandbox binding so its ACTUAL promise is recorded without touching its bytes.
  function runFatalScenario({ clientPresent }) {
    const scenarioState = usageLedgerTeardownState();
    const scenarioModule = usageLedgerClientModule({ state: scenarioState, clientPresent, stopOutcome: 'reject' });
    const runnerView = { promise: null, settled: false, error: null };
    let options = null;
    const bindings = usageLedgerTeardownBindings(scenarioState, scenarioModule.module, {
      quiesceRecentlyIdleAnalysisScheduler: () => { scenarioState.order('idle-analysis-quiesce'); return Promise.resolve({ timedOut: false }); },
      _recentlyIdleAnalysisScheduler: null,
      serverConfig: { CTM_SESSION_ANALYSIS_SHUTDOWN_MS: 25 },
      runtimeGoalContinuationDispatcher: { close: () => scenarioState.order('goal-dispatcher-close') },
      _memdaHistoryMigrationRuntime: { close: () => scenarioState.order('memda-history-close') },
      sdNotify: { stopping: () => scenarioState.order('sd-notify-stopping') },
      _runCtmDbWorkerOp: scenarioState.downstream('wal-checkpoint'),
      dbModule: { drainOwnerWrites: scenarioState.downstream('drain-owner-writes'), closeDb: scenarioState.downstream('close-db') },
      _flushSessionDiagnosticsForExit: scenarioState.downstream('flush-session-diagnostics'),
      _mainDbCensus: { flushRequestGuardPersistence: scenarioState.downstream('flush-request-guard') },
      managedBrowserBroker: { close: scenarioState.downstream('managed-browser-close') },
      runtimeGoalStore: { close: scenarioState.downstream('runtime-goal-store-close') },
      // Declared explicitly: the re-entrancy flag must start false, or _fatalShutdown returns
      // immediately and nothing is exercised.
      _fatalExiting: false,
      _runFatalShutdownSteps: (stepsOptions) => {
        options = stepsOptions;
        const promise = realRunFatalShutdownSteps(stepsOptions);
        runnerView.promise = promise;
        // Handled, never discarded: awaited only after the held stop has been released.
        promise.then(() => { runnerView.settled = true; }, (error) => { runnerView.settled = true; runnerView.error = error; });
        return promise;
      },
      // _fatalShutdown hands its steps to the deadline wrapper, which
      // runs _runFatalShutdownSteps and then takes the SIGKILL door. The wrapper itself is covered by
      // tests/fatal-shutdown-deadline.test.js; here it forwards to the bound runner so this test keeps
      // exercising the REAL step bytes, and no door is taken in-process.
      FATAL_SHUTDOWN_DEADLINE_MS: 10_000,
      _runFatalShutdownWithDeadline: (stepsOptions) => bindings._runFatalShutdownSteps(stepsOptions),
    });
    bindings.usageLedgerRuntime = scenarioModule.module;
    const sandbox = usageLedgerContext(bindings);
    const fatalShutdown = usageLedgerEvaluate(usageLedgerSourceOf(fatalNode), sandbox, 'server.js#_fatalShutdown');
    fatalShutdown(1, '[FATAL] injected', 'injected detail');
    return { state: scenarioState, module: scenarioModule, sandbox, runner: runnerView, options: () => options };
  }

  // (a) A held client whose stop() rejects: the held stop must block the stage chain.
  const scenario = runFatalScenario({ clientPresent: true });
  const state = scenario.state;
  let held = null;
  let runnerError = null;
  try {
    // Snapshot the HELD state by reading the live boundaries/exit calls directly: the
    // *BeforeRelease fields are only populated when the stop is released, so they must never be
    // asserted while it is still held. The snapshot is taken after ONE real host setImmediate
    // turn, so a voided (fire-and-forget) stop cannot hide its later progress behind the entry
    // signal alone.
    const firstStageBoundary = await state.boundary;
    await new Promise((resolve) => setImmediate(resolve)); // real host turn, never a VM fake immediate
    held = {
      firstStageBoundary,
      stageOrder: state.boundaries
        .filter((entry) => entry.name === 'usage-ledger-stop' || entry.name.startsWith('downstream:'))
        .map((entry) => entry.name),
      downstreamWhileHeld: state.boundaries.filter((entry) => entry.name.startsWith('downstream:')).map((entry) => entry.name),
      exitCallsWhileHeld: state.exitCalls.slice(),
      stopCallsWhileHeld: state.stopCalls,
      runnerSettledWhileHeld: scenario.runner.settled,
      reentrancyGuarded: scenario.sandbox._fatalExiting,
      optionsCaptured: !!scenario.options(),
      stopUsageLedgerType: typeof (scenario.options() || {}).stopUsageLedger,
      runnerInvoked: !!scenario.runner.promise,
    };
  } finally {
    // ALWAYS release and await the real runner, so a causal failure above cannot skip cleanup.
    if (!state.stopReleased) scenario.module.release();
    try { await scenario.runner.promise; } catch (error) { runnerError = error; }
  }

  assert.equal(runnerError, null, `the fatal runner must not reject (${runnerError && runnerError.message})`);
  assert.equal(held.reentrancyGuarded, true, 'the fatal path is still re-entrancy guarded');
  assert.equal(held.optionsCaptured, true, '_fatalShutdown must hand its steps to _runFatalShutdownSteps');
  assert.equal(held.stopUsageLedgerType, 'function',
    'the fatal options must carry the usage-ledger stop as the stopUsageLedger step');
  assert.equal(held.runnerInvoked, true, 'the fatal runner must have been invoked');
  assert.equal(held.firstStageBoundary, 'usage-ledger-stop',
    `the usage-ledger stop must be the FIRST optional fatal stage (saw ${JSON.stringify(held.stageOrder)})`);
  assert.equal(held.stopCallsWhileHeld, 1, 'the stop is entered exactly once while held');
  assert.deepEqual(held.downstreamWhileHeld, [],
    'no DB/diagnostic stage may run while the usage-ledger stop is still held');
  assert.deepEqual(held.exitCallsWhileHeld, [], 'the fatal exit must not happen while the stop is held');
  assert.equal(held.runnerSettledWhileHeld, false, 'the fatal runner must not have settled while the stop is held');

  assert.equal(state.stopCalls, 1, 'the fatal path must stop the current client exactly once');
  assert.deepEqual(state.stopSettlements, ['rejected-original']);
  const reported = state.reports.find((entry) => entry.scope === 'fatal-shutdown:usage-ledger-stop');
  assert.ok(reported, `a rejected ledger stop must be reported under fatal-shutdown:usage-ledger-stop (saw ${JSON.stringify(state.reports.map((entry) => entry.scope))})`);
  assert.equal(reported.error, USAGE_LEDGER_STOP_ERROR, 'the ORIGINAL error object must be reported, not a copy');
  const stages = state.boundaries.map((entry) => entry.name);
  assert.ok(stages.includes('downstream:flush-session-diagnostics') && stages.includes('downstream:drain-owner-writes'),
    `the remaining fatal stages must still run after a failed ledger stop (saw ${JSON.stringify(stages)})`);
  // The fatal path never calls process.exit() (it joins worker threads, so a wedged shutdown must still join them).
  assert.deepEqual(state.exitCalls, [], 'the fatal path must never call process.exit');
  assert.equal(typeof (scenario.options() || {}).exit, 'undefined', '_fatalShutdown must not pass process.exit as the steps exit');

  // (b) Harmless absence control: no current client -> the stages still run, same exit policy.
  const absent = runFatalScenario({ clientPresent: false });
  await absent.runner.promise;
  assert.equal(absent.state.stopCalls, 0, 'an absent client must not be stopped');
  assert.deepEqual(absent.state.reports, [], 'an absent client must not be reported as a failure');
  assert.deepEqual(absent.state.exitCalls, [], 'the fatal path must never call process.exit (no client)');
});

test('_runBootSequence must not start the usage-ledger client while the process is leaving', async () => {
  const bootNode = usageLedgerFunctionNode('_runBootSequence');
  const registerCall = [...usageLedgerWalk(bootNode)]
    .map(([node]) => node)
    .find((node) => node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'registerSessionJobs');
  assert.ok(registerCall, '_runBootSequence must still register its session jobs');
  const dependencies = registerCall.arguments[1];
  assert.equal(dependencies.type, 'ObjectExpression');
  const usageLedgerProperty = dependencies.properties.find((entry) => entry.type === 'Property' && entry.key && !entry.computed && entry.key.name === 'usageLedger');
  assert.ok(usageLedgerProperty, '_runBootSequence must still pass usageLedger to registerSessionJobs');
  const initializerNode = usageLedgerProperty.value;

  const shutdownFlagStatement = usageLedgerFlagAssignmentSource('shutdown', '_isShuttingDown');
  const fatalFlagStatement = usageLedgerFlagAssignmentSource('_fatalShutdown', '_fatalExiting');
  // The restart path's `_isShuttingDown = true;` moved with the body, into
  // restartCtmInProcess(); the wrapper must not mark the process as leaving before the verdict.
  const restartFlagStatement = usageLedgerFlagAssignmentSource('restartCtmInProcess', '_isShuttingDown');

  function evaluateBootInitializer(pathName) {
    const calls = [];
    const readOps = [];
    const dataDir = path.join(os.tmpdir(), 'ul-boot-initializer');
    const clientModule = {
      startUsageLedger: (options) => {
        calls.push(options);
        return { status: () => ({ running: true }), stop: async () => ({ ok: true }) };
      },
      currentUsageLedger: () => null,
    };
    const bindings = {
      require: (specifier) => {
        if (specifier === './lib/usage-ledger/client') return clientModule;
        if (specifier === './lib/data-dir') return { getDataDir: () => dataDir };
        if (specifier === './lib/usage-ledger/pricing') return { pricingRowsGuard: (fn) => fn };
        throw new Error(`fixture: unexpected boot dependency require(${JSON.stringify(specifier)})`);
      },
      // Injected server dependencies, exactly as the boot sequence has them in scope.
      usageLedgerRuntime: clientModule,
      serverConfig: { MEMDA_DISABLED: '1' },
      dbModule: { getDbPath: () => path.join(dataDir, 'ctm.db') },
      _runReadPoolOp: (...args) => { readOps.push(args); return Promise.resolve({ sources: [], next: null }); },
      normalizeAgentType: (value) => ['claude', 'codex'].includes(value) ? value : '',
      detectAgentType: () => '',
      _heartbeatTokenFileInfo: new Map(),
      _isShuttingDown: false,
      _fatalExiting: false,
      _isPrimaryInstance: true,
      sessions: new Map([['s-injected', { id: 's-injected', agentType: 'claude', jsonlPath: path.join(dataDir, 's-injected.jsonl'), _tokenJsonlPath: path.join(dataDir, 's-adopted.jsonl') }]]),
      _isLiveTerminalSession: (session) => session.agentType === 'claude',
      _sessionTokenPricingRows: () => [{ id: 'claude-opus-4-6' }],
      _loadPressure: { getStatus: () => ({ shedding: false }) },
    };
    const sandbox = usageLedgerContext(bindings);
    for (const helper of ['_heartbeatAgentType', '_heartbeatTokenPath']) {
      sandbox[helper] = usageLedgerEvaluate(usageLedgerSourceOf(usageLedgerFunctionNode(helper)), sandbox, `server.js#${helper}`);
    }
    // The REAL exit-path flag statements run here: the values are never hand-copied.
    if (pathName === 'shutdown') vm.runInContext(shutdownFlagStatement, sandbox, { filename: 'server.js#shutdown/_isShuttingDown' });
    if (pathName === 'fatal') vm.runInContext(fatalFlagStatement, sandbox, { filename: 'server.js#_fatalShutdown/_fatalExiting' });
    if (pathName === 'apiRestart') vm.runInContext(restartFlagStatement, sandbox, { filename: 'server.js#restartCtmInProcess/_isShuttingDown' });
    const value = vm.runInContext(`(${usageLedgerSourceOf(initializerNode)})`, sandbox, { filename: 'server.js#_runBootSequence/usageLedger' });
    return { calls, value, sandbox, dataDir, readOps };
  }

  // Healthy boot: the client starts once with the current production dependencies.
  const healthy = evaluateBootInitializer('healthy');
  assert.equal(healthy.calls.length, 1,
    `a healthy boot must start exactly one usage-ledger client (saw ${healthy.calls.length})`);
  const options = healthy.calls[0];
  assert.deepEqual(Object.keys(options).sort(), ['autoBackfill', 'dataDir', 'decisionsRequestJson', 'liveRoots', 'pressure', 'pricingRows', 'sourceCatalog'],
    'the boot options include isolated decisions and off-thread source discovery');
  assert.equal(options.dataDir, healthy.dataDir);
  assert.equal(options.autoBackfill, true, 'autoBackfill still follows the primary-instance flag');
  // Cross-realm values: the callbacks return VM arrays/objects, so normalize to host data first.
  assert.equal(options.pressure().shedding, false, 'the pressure probe is unchanged');
  const pricingRows = Array.from(options.pricingRows(), (row) => ({ id: row.id }));
  assert.deepEqual(pricingRows, [{ id: 'claude-opus-4-6' }], 'the pricing-row probe is unchanged');
  const liveRoots = Array.from(options.liveRoots(), (row) => ({ provider: row.provider, path: row.path }));
  assert.deepEqual(liveRoots, [{ provider: 'claude', path: path.join(healthy.dataDir, 's-adopted.jsonl') }],
    'the real heartbeat helper supplies the adopted token path');
  const disabled = await options.decisionsRequestJson('/api/decisions/status');
  assert.equal(disabled.status, 503);
  assert.equal(disabled.json.error, 'memda_disabled', 'disabled decisions are isolated without network access');
  assert.equal(healthy.readOps.length, 0, 'source lookup remains lazy during boot');
  await options.sourceCatalog({ after: 'cursor-one', limit: 200 });
  assert.deepEqual(JSON.parse(JSON.stringify(healthy.readOps)), [[
    'readUsageLedgerSources', { dbPath: path.join(healthy.dataDir, 'ctm.db'), after: 'cursor-one', limit: 200 },
    { timeoutMs: 5000, requestClass: 'service' },
  ]], 'catalog lookup uses the bounded service read pool');

  // Late boot after shutdown() set its flag: no client may be started.
  const afterShutdown = evaluateBootInitializer('shutdown');
  assert.equal(afterShutdown.sandbox._isShuttingDown, true, 'the REAL shutdown() flag statement ran');
  assert.equal(afterShutdown.calls.length, 0,
    'a boot that lands after shutdown() must NOT start a usage-ledger client that nothing will stop');

  // Late boot after _fatalShutdown() set its flag: no client may be started.
  const afterFatal = evaluateBootInitializer('fatal');
  assert.equal(afterFatal.sandbox._fatalExiting, true, 'the REAL _fatalShutdown() flag statement ran');
  assert.equal(afterFatal.calls.length, 0,
    'a boot that lands after a fatal exit must NOT start a usage-ledger client that nothing will stop');

  // Late boot after apiRestartCtm() set the same flag: no client may be started either.
  const afterRestart = evaluateBootInitializer('apiRestart');
  assert.equal(afterRestart.sandbox._isShuttingDown, true, 'the REAL apiRestartCtm() flag statement ran');
  assert.equal(afterRestart.calls.length, 0,
    'a boot that lands after a restart teardown began must NOT start a usage-ledger client that nothing will stop');
});

// ---------------------------------------------------------------------------------------------
// HARNESS CONTROL for the held-stop oracle above.
//
// This is a control for THIS FILE's observation machinery, not a claim about production source and
// not a substitute for executing the real server nodes above. It runs two MINIATURE IO drivers
// (written here on purpose, sharing only the held-stop harness) that differ in exactly one way:
//
//   awaiting driver    - awaits the injected stop, so it cannot reach its downstream boundary.
//   fire-and-forget    - voids a handled stop (`.catch(...)`, never awaited) and then walks through
//                        already-resolved fake microtasks to its named downstream boundary.
//
// Both produce the SAME first-boundary entry signal, so the entry signal alone cannot tell them
// apart; the held snapshot (taken after one real host setImmediate turn) must.

async function runMiniatureTeardownDriver({ awaitsStop }) {
  const state = usageLedgerTeardownState();
  const clientModule = usageLedgerClientModule({ state, stopOutcome: 'reject' });
  const bindings = {
    usageLedgerRuntime: clientModule.module,
    errorSink: {
      report: (scope, error) => {
        state.reports.push({ scope, error });
        state.record(`report:${scope}`);
      },
    },
    downstreamStep: state.downstream('miniature-downstream'),
    process: {
      pid: 4321,
      exit: (code) => { state.exitCalls.push(code); state.record('downstream:process-exit'); },
      kill: () => {},
    },
    setTimeout: () => ({ unref() {}, ref() {} }),
  };
  const driverSource = awaitsStop
    ? `(async () => {
         const client = usageLedgerRuntime.currentUsageLedger();
         if (client) {
           try { await client.stop(); } catch (error) { errorSink.report('miniature:usage-ledger-stop', error); }
         }
         await downstreamStep();
         process.exit(0);
       })`
    : `(async () => {
         const client = usageLedgerRuntime.currentUsageLedger();
         if (client) {
           client.stop().catch((error) => errorSink.report('miniature:usage-ledger-stop', error));
         }
         await downstreamStep();
         process.exit(0);
       })`;
  const driver = usageLedgerEvaluate(driverSource, usageLedgerContext(bindings), 'tests/fixture#miniature-teardown-driver');
  const outcome = await usageLedgerAwaitFirstBoundary({ pending: driver(), clientModule, state });
  return { state, outcome };
}

test('HARNESS CONTROL: the held-stop oracle rejects a fire-and-forget stop and accepts an awaiting one', async () => {
  const awaiting = await runMiniatureTeardownDriver({ awaitsStop: true });
  const voided = await runMiniatureTeardownDriver({ awaitsStop: false });

  // Both drivers record the SAME first boundary: entry alone is not proof of awaiting.
  assert.equal(awaiting.outcome.held.firstBoundary, 'usage-ledger-stop');
  assert.equal(voided.outcome.held.firstBoundary, 'usage-ledger-stop',
    'the voided driver records the same stop entry');
  assert.equal(voided.outcome.held.stopEntriesWhileHeld, 1);

  // The awaiting driver is genuinely held: nothing downstream, no exit, body still pending.
  assert.deepEqual(awaiting.outcome.held.downstreamWhileHeld, [],
    'an awaiting driver may not reach its downstream boundary while the stop is held');
  assert.deepEqual(awaiting.outcome.held.exitCallsWhileHeld, [], 'an awaiting driver may not exit while the stop is held');
  assert.equal(awaiting.outcome.held.bodySettledWhileHeld, false);

  // The voided driver walks straight past it, and the SAME snapshot must catch that.
  assert.equal(voided.outcome.held.bodySettledWhileHeld, true, 'the voided driver completes while the stop is "held"');
  // The voided driver reaches its named downstream boundary AND the exit door (which records its
  // own downstream boundary), in that order, while the stop is "held" -- both are kept.
  assert.deepEqual(voided.outcome.held.downstreamWhileHeld,
    ['downstream:miniature-downstream', 'downstream:process-exit'],
    'the voided driver reaches its downstream boundary and the exit door while the stop is "held"');
  assert.deepEqual(voided.outcome.held.exitCallsWhileHeld, [0], 'the voided driver exits while the stop is "held"');

  // The oracle therefore separates them on the held snapshot alone.
  const heldClean = (result) => result.outcome.held.stopEntriesWhileHeld === 1
    && result.outcome.held.downstreamWhileHeld.length === 0
    && result.outcome.held.exitCallsWhileHeld.length === 0
    && result.outcome.held.bodySettledWhileHeld === false;
  assert.equal(heldClean(awaiting), true, 'the awaiting driver satisfies the held-stop oracle');
  assert.equal(heldClean(voided), false, 'the voided driver is rejected by the held-stop oracle');

  // Both drivers release and finish in their harness's finally: the rejection is handled and
  // reported, never an unhandled rejection escaping the control.
  for (const [label, result] of [['awaiting', awaiting], ['voided', voided]]) {
    assert.equal(result.state.stopReleased, true, `${label}: the harness always releases the held stop`);
    assert.deepEqual(result.state.stopSettlements, ['rejected-original'], `${label}: the injected rejection is handled`);
    assert.equal(result.state.reports.length, 1, `${label}: the driver reports the failed stop exactly once`);
    assert.equal(result.state.reports[0].scope, 'miniature:usage-ledger-stop');
    assert.equal(result.state.reports[0].error, USAGE_LEDGER_STOP_ERROR, `${label}: the ORIGINAL error object is reported`);
    assert.deepEqual(result.state.exitCalls, [0], `${label}: the driver reaches its exit exactly once`);
    assert.equal(result.outcome.body.status, 'fulfilled');
  }
});

// A peer's
// ONLY link to this process is the CONTROL link this process dialed, so BOTH exit doors must act on
// it. The planned restart announces `server-restarting` and then closes it 1012/'CTM restart'
// (pinned behaviourally in tests/restart-outbound-links.test.js against the real lib); a SIGTERM shutdown
// closes the same links 1012 with reason 'CTM shutdown' and announces NOTHING — a peer must not
// enter the 120 s planned-restart hold for a process that is simply going away. server.js is
// too heavyweight to boot (real ports, real workers), so the call SITE is asserted against the
// logical source, the existing convention in this file.
test('shutdown() closes the outbound control links 1012/"CTM shutdown" and announces nothing', () => {
  const server = usageLedgerServerSource;
  const start = server.indexOf('function shutdown(');
  assert.ok(start >= 0, 'could not locate shutdown in server.js');
  const end = server.indexOf('\n// --- Crash Handlers ---', start);
  assert.ok(end > start, 'could not locate the end of shutdown');
  const body = server.slice(start, end);
  assert.match(body,
    /require\('\.\/lib\/remote-machine-link'\)\.closeOutboundLinksForShutdown\(\{ code: 1012, reason: 'CTM shutdown' \}\)/,
    'a SIGTERM shutdown closes the control links this process dialed — 1012, reason "CTM shutdown"');
  assert.doesNotMatch(body, /announceToOutboundLinks/,
    'a shutdown is not a restart: it must send no server-restarting frame on those links');
});

// The restart door: the SAME links are announced to and closed 1012/'CTM restart' by
// the restart teardown -- both new calls sit inside the existing measured phases, so the teardown's
// phase attribution is unchanged (a listener on `notify-clients` and a promise folded into the
// existing `ws-close:start` await, not a new phase).
test('the restart teardown announces to and closes the outbound control links in the existing phases', () => {
  const server = usageLedgerServerSource;
  const start = server.indexOf('function restartCtmInProcess(');
  assert.ok(start >= 0, 'could not locate restartCtmInProcess in server.js');
  const end = server.indexOf('\n// --- Queue Engine Hook ---', start);
  assert.ok(end > start, 'could not locate the end of restartCtmInProcess');
  const body = server.slice(start, end);
  const notifyStart = body.indexOf("measure('notify-clients'");
  const wsCloseStart = body.indexOf("measure('ws-close:start'");
  assert.ok(notifyStart >= 0 && wsCloseStart > notifyStart, 'both measured phases are still present, in order');
  assert.ok(body.indexOf('_announceOutboundRestart') > notifyStart && body.indexOf('_announceOutboundRestart') < wsCloseStart,
    'the control-link notice is sent inside notify-clients, with the browser notice');
  assert.ok(body.indexOf('_closeOutboundLinksForRestart') > wsCloseStart,
    'the control-link close is awaited beside the browser close, inside ws-close:start');
});
