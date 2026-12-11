'use strict';

// The fatal path used to end in process.exit(1) with NO overall deadline over its steps. A
// primary CTM could wedge for a long time inside that exit: Node joins worker threads
// synchronously, and a worker can sit in a native SQLite call. So the fatal chain now runs under
// one deadline and ends in SIGKILL -- the
// same door the restart path already uses.
//
// server.js is an 82-line loader after the split, and booting it for real is not a unit test
// (real ports, real workers). The wiring is therefore asserted against the SOURCE TEXT, the
// convention this directory already uses (tests/restart-teardown-profile.test.js,
// tests/server-listeners.test.js): the extracted functions are the REAL bytes, evaluated in a
// context whose globals are exactly the collaborators declared below.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');
const { withTeardownDeadline } = require('../lib/restart-teardown-deadline');

const SERVER_SOURCE = readLogicalSource(require('node:path').join(__dirname, '..', 'server.js'));

function fatalSourceOf(name) {
  return extractFunctionSource(SERVER_SOURCE, name, { kind: 'function' }).text;
}

// The production constant, read from the source rather than copied: the assertions below must
// measure the value the module actually ships.
const FATAL_DEADLINE_DECLARATION = (() => {
  const match = /^const FATAL_SHUTDOWN_DEADLINE_MS = ([0-9_]+);$/m.exec(SERVER_SOURCE);
  assert.ok(match, 'server.js must declare FATAL_SHUTDOWN_DEADLINE_MS');
  return match[0];
})();

// A fresh VM context whose globals are EXACTLY these bindings plus the real third-party helper --
// deliberately no catch-all, so a collaborator the fatal path needs but this file did not declare
// surfaces as a ReferenceError instead of a silently truthy stand-in.
function loadFatal(names, bindings = {}) {
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    Promise,
    setTimeout,
    clearTimeout,
    _withTeardownDeadline: withTeardownDeadline,
    ...bindings,
  };
  const text = names.map((name) => fatalSourceOf(name)).join('\n');
  vm.runInNewContext(`${FATAL_DEADLINE_DECLARATION}\n${text}\nthis.loaded = { ${names.join(', ')} };`, sandbox);
  return { sandbox, loaded: sandbox.loaded };
}

test('the fatal deadline is 10s -- the fatal chain must never wedge the process for longer', () => {
  const value = Number(FATAL_DEADLINE_DECLARATION.replace(/\D/g, ''));
  assert.equal(value, 10_000, 'FATAL_SHUTDOWN_DEADLINE_MS must be 10_000');
});

test('a never-settling step takes the injected exit door at the deadline, naming the step', async () => {
  const logs = [];
  const doors = [];
  let fatalStep = null;
  const { loaded } = loadFatal(['_runFatalShutdownSteps', '_runFatalShutdownWithDeadline'], {
    console: { log() {}, warn() {}, error: (line) => logs.push(String(line)) },
  });

  await loaded._runFatalShutdownWithDeadline({
    code: 1,
    idleAnalysisShutdown: Promise.resolve({ timedOut: false }),
    stopUsageLedger: () => new Promise(() => {}), // never settles: the wedge shape
    report() {},
    warn() {},
    onStep: (scope) => { fatalStep = scope; },
  }, {
    deadlineMs: 50,
    exitDoor: () => doors.push(Date.now()),
    currentStep: () => fatalStep,
  });

  assert.equal(doors.length, 1, 'the exit door must be taken exactly once when the deadline expires');
  assert.match(logs.join('\n'), /\[FATAL\] shutdown deadline 50ms expired in step "fatal-shutdown:usage-ledger-stop"/,
    'the deadline log must name the step that was in flight');
});

test('settled steps take the door exactly once after the last step, with no deadline log', async () => {
  const logs = [];
  const order = [];
  const exits = [];
  const { loaded } = loadFatal(['_runFatalShutdownSteps', '_runFatalShutdownWithDeadline'], {
    console: { log() {}, warn() {}, error: (line) => logs.push(String(line)) },
  });

  await loaded._runFatalShutdownWithDeadline({
    code: 11,
    idleAnalysisShutdown: Promise.resolve({ timedOut: false }),
    stopUsageLedger: async () => { order.push('usage-ledger-stop'); },
    flushDiagnostics: async () => { order.push('diagnostic-flush'); },
    closeDb: async () => { order.push('db-close'); },
    // The steps' own exit contract is replaced inside the wrapper: this must never run.
    exit: (code) => exits.push(code),
    report() {},
    warn() {},
  }, {
    deadlineMs: 5000,
    exitDoor: () => order.push('door'),
  });

  assert.deepEqual(order, ['usage-ledger-stop', 'diagnostic-flush', 'db-close', 'door'],
    'the door must be taken once, after the last step');
  assert.deepEqual(exits, [], 'the steps must not take their own exit -- the deadline door is the only exit');
  assert.deepEqual(logs, [], 'a chain that settles must not log a deadline expiry');
});

test('the production door kills the watch child first, then SIGKILLs its own pid', () => {
  const calls = [];
  const { loaded } = loadFatal(['_fatalExitDoor', '_runFatalShutdownSteps', '_runFatalShutdownWithDeadline'], {
    _watchWorkerClient: { getDefaultWatchClient: () => ({ killForExit: () => calls.push('killForExit') }) },
    process: { pid: 4321, kill: (pid, signal) => calls.push(`kill ${pid} ${signal}`) },
  });

  loaded._fatalExitDoor();

  assert.deepEqual(calls, ['killForExit', 'kill 4321 SIGKILL'],
    'the door is killForExit() then process.kill(process.pid, "SIGKILL")');
});

test('no process.exit is reachable from the fatal path', () => {
  // Scoped to exactly the three functions the fatal path owns, so the SIGINT/SIGTERM shutdown()
  // and apiRestartCtm() exits elsewhere in the same file cannot satisfy or defeat this.
  for (const name of ['_fatalShutdown', '_runFatalShutdownWithDeadline', '_runFatalShutdownSteps']) {
    assert.doesNotMatch(fatalSourceOf(name), /process\s*\.\s*exit/,
      `${name}() must never call process.exit -- the fatal path exits by signal`);
  }
  assert.match(fatalSourceOf('_runFatalShutdownWithDeadline'), /_fatalExitDoor/,
    'the default door must be the SIGKILL door');
  // The re-entrancy guard that makes the extra call a no-op is still the first statement.
  assert.match(fatalSourceOf('_fatalShutdown'), /if\s*\(_fatalExiting\)\s*return;/,
    'the fatal path must still bail out when it is already exiting');
});

test('a second _fatalShutdown is a no-op, so the door is taken exactly once', async () => {
  const kills = [];
  const quiesced = [];
  const stepsRun = [];
  let releaseKill;
  const killed = new Promise((resolve) => { releaseKill = resolve; });
  let timeoutTimer = null;
  const timedOut = new Promise((resolve, reject) => {
    timeoutTimer = setTimeout(() => reject(new Error('the fatal exit door never ran within 5s')), 5000);
  });

  const { loaded } = loadFatal(
    ['_runFatalShutdownSteps', '_runFatalShutdownWithDeadline', '_fatalExitDoor', '_fatalPreStep', '_fatalShutdown'],
    {
      _fatalExiting: false,
      runtimeGoalContinuationDispatcher: { close: () => quiesced.push('goal-dispatcher') },
      _memdaHistoryMigrationRuntime: { close: () => quiesced.push('memda-history') },
      quiesceRecentlyIdleAnalysisScheduler: () => { quiesced.push('idle-analysis'); return Promise.resolve({ timedOut: false }); },
      _recentlyIdleAnalysisScheduler: null,
      serverConfig: { CTM_SESSION_ANALYSIS_SHUTDOWN_MS: 25 },
      sdNotify: { stopping: () => quiesced.push('sd-notify') },
      usageLedgerRuntime: { currentUsageLedger: () => null },
      _flushSessionDiagnosticsForExit: async () => { stepsRun.push('diagnostic-flush'); },
      _mainDbCensus: { flushRequestGuardPersistence: async () => { stepsRun.push('request-guard-flush'); } },
      markShuttingDown: () => { quiesced.push('shutdown-latch'); },
      dbModule: { drainOwnerWrites: async () => { stepsRun.push('owner-write-drain'); }, closeDb: () => { stepsRun.push('db-close'); } },
      _runCtmDbWorkerOp: async () => { stepsRun.push('wal-checkpoint'); },
      managedBrowserBroker: { close: async () => { stepsRun.push('managed-browser-close'); } },
      runtimeGoalStore: { close: async () => { stepsRun.push('runtime-goal-store-close'); } },
      errorSink: { report: () => { stepsRun.push('report'); } },
      _watchWorkerClient: { getDefaultWatchClient: () => ({ killForExit: () => kills.push('killForExit') }) },
      process: { pid: 4321, kill: () => { kills.push('kill'); releaseKill(); } },
    },
  );

  try {
    loaded._fatalShutdown(1, '[FATAL] injected', 'injected detail');
    loaded._fatalShutdown(1, '[FATAL] injected again', 'injected detail');
    await Promise.race([killed, timedOut]);
    // One more macrotask turn: a second (unguarded) run would have reached its own door by now.
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    clearTimeout(timeoutTimer);
  }

  assert.deepEqual(kills, ['killForExit', 'kill'], 'the exit door must be taken exactly once');
  assert.deepEqual(stepsRun.filter((step) => step === 'db-close'), ['db-close'],
    'the shutdown chain must run once, not once per call');
  assert.equal(quiesced.filter((phase) => phase === 'idle-analysis').length, 1,
    'the second call must return at the re-entrancy guard');
});

test('_runFatalShutdownSteps still hands its injected exit the code, exactly once', async () => {
  const exits = [];
  const reports = [];
  const { loaded } = loadFatal(['_runFatalShutdownSteps']);

  await loaded._runFatalShutdownSteps({
    code: 17,
    idleAnalysisShutdown: Promise.resolve({ timedOut: false }),
    stopUsageLedger: async () => {},
    flushDiagnostics: async () => { throw new Error('flush failed (injected)'); },
    report: (scope) => reports.push(scope),
    exit: (code) => exits.push(code),
  });

  assert.deepEqual(exits, [17], 'the steps keep their injected exit contract');
  assert.deepEqual(reports, ['fatal-shutdown:diagnostic-flush'], 'a failing step is still reported by scope');
});

test('a missing exit option still leaves the steps a no-op exit (options-injected, never implicit)', async () => {
  const reports = [];
  const { loaded } = loadFatal(['_runFatalShutdownSteps']);

  await assert.doesNotReject(() => loaded._runFatalShutdownSteps({
    code: 3,
    idleAnalysisShutdown: Promise.resolve({ timedOut: false }),
    report: (scope) => reports.push(scope),
  }));

  assert.deepEqual(reports, [], 'no step and no exit was supplied, so nothing is reported');
});
