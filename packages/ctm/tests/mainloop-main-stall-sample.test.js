'use strict';

// The main-stall sampler no longer runs on the
// main thread. It used to: `sampleMainStallOnce` lived in lib/mainloop-observability.js and
// was called from the lag tick, so it could only ever fire AFTER the stall had ended, long
// after the incident it was meant to observe. It now runs in workers/watchdog-worker.js,
// which is still ticking while the main thread is stalled.
//
// What is left on this side, and what this file pins:
// * startMainWatchdog passes `nativeSample: { dir: dataDir }` and a 24-byte `selfShared`
// (3 BigInt64 slots) into the worker, and lib/host-self-truth-watchdog.js still passes
// neither (so session hosts are never sampled);
// * the worker's `native-sample` message is logged once as
// `[main-stall] native sample pid=… gapMs=… file=…`;
// * runLagTick reads those three slots and hands the measured suspension to the sleep
// verdict — including the suspendedMs overlap that goes into the incident
// evidence and the [suspected-sleep] line;
// * nothing on the main thread spawns a process any more.
//
// The worker is faked: this file must never start a real watchdog thread or a real
// /usr/bin/sample (tests/watchdog-worker-measured-suspension.test.js drives the tick body
// itself, with an injected execFile).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const workerThreads = require('node:worker_threads');

const { createMainloopObservability } = require('../lib/mainloop-observability');

const DATA_DIR = path.join(os.tmpdir(), 'ctm-main-stall-sample-test');
const NOW = 1_800_000_000_000;

function makeFakeWorkerClass() {
  const instances = [];
  class FakeWorker {
    constructor(scriptPath, options) {
      this.scriptPath = scriptPath;
      this.options = options;
      this.listeners = new Map();
      this.unrefed = false;
      instances.push(this);
    }
    on(event, handler) {
      const list = this.listeners.get(event) || [];
      list.push(handler);
      this.listeners.set(event, list);
      return this;
    }
    off(event, handler) {
      const list = this.listeners.get(event) || [];
      this.listeners.set(event, list.filter((fn) => fn !== handler));
      return this;
    }
    unref() { this.unrefed = true; }
    emit(event, payload) {
      for (const handler of this.listeners.get(event) || []) handler(payload);
    }
  }
  return { FakeWorker, instances };
}

function withFakeWorker(fn) {
  const { FakeWorker, instances } = makeFakeWorkerClass();
  const real = workerThreads.Worker;
  workerThreads.Worker = FakeWorker;
  try {
    return fn(instances);
  } finally {
    workerThreads.Worker = real;
  }
}

function makePerfTracker(state) {
  return {
    SLEEP_BLOCK_MS: 30000,
    eventLoopBlockMs: () => state.blockedMs,
    getAttributionState: () => ({ activeAsyncOperation: null, activeSyncSegment: null }),
    isSuspectedSleepBlock: (blockedMs, options) => {
      state.sleepOptions = options;
      return state.suspectedSleep;
    },
    recordEventLoopLagSample: () => ({ blockedMs: state.blockedMs, recorded: true, shouldReport: true }),
    loadPerCore: () => null,
    perfLogsEnabled: () => true,
    shouldLogPerf: () => false,
    getRecentSpans: () => ({ top: [] }),
    getEventLoopStats: () => ({ recentBlocks: [] }),
    eventLoopLagProfileSuffix: () => '',
  };
}

// test-reach hub split: the block-evidence readers moved out of perf-tracker into
// lib/mainloop-reporting.js, so this harness double moved with them.
function makeMainloopReporting() {
  return {
    captureEventLoopEvidenceBaseline: () => ({ mainThreadCpuMicros: 0, processCpuMicros: 0 }),
    findRecentSynchronousBlockEvidence: () => null,
    buildEventLoopBlockEvidence: () => ({
      signal: 'off-cpu', syncIoMsDelta: 0, mainDbMsDelta: 0, offCpuMs: 0, offCpuUnexplainedMs: 0,
    }),
  };
}

function buildHarness(state = {}) {
  const incidents = [];
  const warnLines = [];
  const errorLines = [];
  const originalWarn = console.warn;
  const originalError = console.error;
  console.warn = (...args) => { warnLines.push(args.map(String).join(' ')); };
  console.error = (...args) => { errorLines.push(args.map(String).join(' ')); };
  try {
    const observability = createMainloopObservability({
      perfTracker: makePerfTracker(state),
      mainloopReporting: makeMainloopReporting(),
      dbModule: state.dbModule || { getWriteLockStats: () => ({ busy: 0 }) },
      getSessions: () => new Map(),
      getMainDbCensus: () => ({ getRecentOps: () => [] }),
      eventLoopIncidents: { record: (input) => { incidents.push(input); return { id: 'el-test' }; } },
      getServerBootId: () => 'test-boot',
      getCtmReadPool: () => null,
      getCtmWorktreeWorker: () => null,
      getCtmDbWorker: () => null,
      mainloopDiagLogger: { maybeLog: () => {} },
      onSuspectedSleep: () => {},
      watchdogWorkerPath: path.join(__dirname, '..', 'workers', 'watchdog-worker.js'),
      logDir: os.tmpdir(),
      dataDir: DATA_DIR,
      env: state.env || {},
      strFlag: (name, fallback) => fallback,
      inspectorModule: { Session: class { connect() {} disconnect() {} post() {} } },
    });
    return {
      observability,
      state,
      incidents,
      warnLines,
      errorLines: () => errorLines,
      mainStallLines: () => warnLines.filter((line) => line.startsWith('[main-stall]')),
      suspectedSleepLines: () => warnLines.filter((line) => line.startsWith('[suspected-sleep]')),
      restore: () => { console.warn = originalWarn; console.error = originalError; },
    };
  } catch (e) {
    console.warn = originalWarn;
    console.error = originalError;
    throw e;
  }
}

test('the worker is handed nativeSample { dir } and a 3-slot selfShared buffer', () => {
  withFakeWorker((instances) => {
    const harness = buildHarness({ blockedMs: 0, suspectedSleep: false });
    try {
      harness.observability.startMainWatchdog();

      assert.equal(instances.length, 1, 'startMainWatchdog starts exactly one worker');
      const worker = instances[0];
      assert.equal(worker.scriptPath, path.join(__dirname, '..', 'workers', 'watchdog-worker.js'));
      assert.deepEqual(worker.options.workerData.nativeSample, { dir: DATA_DIR });
      const selfShared = worker.options.workerData.selfShared;
      assert.ok(selfShared instanceof SharedArrayBuffer, 'the measured suspension buffer is shared memory');
      assert.equal(selfShared.byteLength, 24, 'three BigInt64 slots');
      assert.ok(worker.options.workerData.shared instanceof SharedArrayBuffer);
      assert.equal(worker.unrefed, true, 'the watchdog must not hold the process open');

      const slots = harness.observability._test.watchdogSelfSlots();
      assert.ok(slots instanceof BigInt64Array);
      assert.equal(slots.length, 3);
      assert.equal(slots.buffer, selfShared, 'the main thread reads the same buffer the worker writes');

      // The row threshold is its own knob at 200 ms, and the row names the
      // instance it came from and writes the shared log directory only for the primary instance.
      const workerData = worker.options.workerData;
      assert.equal(workerData.recordMs, 200, 'the row threshold defaults to 200 ms');
      assert.equal(workerData.thresholdMs, 500, 'the console line / stall file latch is unchanged');
      assert.equal(workerData.instance, 'primary', 'no DEV_CTM_PORT and no test runner: this is primary');
      assert.equal(workerData.port, 3456, 'the default CTM port');
      assert.equal(workerData.rowsPerHour, 120, 'the hourly cap');
      assert.equal(workerData.logPath, path.join(os.tmpdir(), 'ctm-main-stalls.jsonl'));
      assert.equal(workerData.opTable, undefined, 'the server passes no op table — the row\'s op is empty');
    } finally {
      harness.restore();
    }
  });
});

test('CTM_MAIN_WATCHDOG_RECORD_MS moves the row threshold, with a 100 ms floor', () => {
  withFakeWorker((instances) => {
    const raised = buildHarness({ blockedMs: 0, suspectedSleep: false, env: { CTM_MAIN_WATCHDOG_RECORD_MS: '1500' } });
    try {
      raised.observability.startMainWatchdog();
      assert.equal(instances[0].options.workerData.recordMs, 1500);
    } finally {
      raised.restore();
    }
  });
  withFakeWorker((instances) => {
    const floored = buildHarness({ blockedMs: 0, suspectedSleep: false, env: { CTM_MAIN_WATCHDOG_RECORD_MS: '10' } });
    try {
      floored.observability.startMainWatchdog();
      assert.equal(instances[0].options.workerData.recordMs, 100, 'the threshold never goes below 100 ms');
    } finally {
      floored.restore();
    }
  });
});

test('a dev instance names itself dev and keeps its rows under the data directory', () => {
  withFakeWorker((instances) => {
    const harness = buildHarness({
      blockedMs: 0,
      suspectedSleep: false,
      env: { DEV_CTM_PORT: '3458', CTM_MAINLOOP_STALL_ROWS_PER_HOUR: '7' },
    });
    try {
      harness.observability.startMainWatchdog();
      const workerData = instances[0].options.workerData;
      assert.equal(workerData.instance, 'dev');
      assert.equal(workerData.port, 3458, 'the dev port is the row\'s port');
      assert.equal(workerData.rowsPerHour, 7, 'CTM_MAINLOOP_STALL_ROWS_PER_HOUR overrides the cap');
      assert.equal(
        workerData.logPath,
        path.join(DATA_DIR, 'logs', 'ctm-main-stalls.jsonl'),
        'a dev instance never writes the shared log directory',
      );
    } finally {
      harness.restore();
    }
  });
});

test('a stall row is persisted as the __host__ mainloop-stall diagnostic', () => {
  const diags = [];
  withFakeWorker((instances) => {
    const harness = buildHarness({
      blockedMs: 0,
      suspectedSleep: false,
      dbModule: {
        getWriteLockStats: () => ({ busy: 0 }),
        addSessionDiagnostic: (...args) => diags.push(args),
      },
    });
    try {
      harness.observability.startMainWatchdog();
      const row = { schema: 1, blockedMs: 450, class: 'js-sync' };
      instances[0].emit('message', { type: 'stall-row', at: NOW, row });

      assert.equal(diags.length, 1, 'the row reaches the diagnostic writer');
      assert.deepEqual(diags[0], ['__host__', 'mainloop-stall', row]);
    } finally {
      harness.restore();
    }
  });
});

test('a still-draining or unwired diagnostic writer never breaks the message path', () => {
  withFakeWorker((instances) => {
    const harness = buildHarness({
      blockedMs: 0,
      suspectedSleep: false,
      dbModule: {
        getWriteLockStats: () => ({ busy: 0 }),
        addSessionDiagnostic: () => { throw new Error('db busy'); },
      },
    });
    try {
      harness.observability.startMainWatchdog();
      assert.doesNotThrow(
        () => instances[0].emit('message', { type: 'stall-row', row: { schema: 1 } }),
        'a diagnostics write must never break the watchdog message handler',
      );
      assert.match(harness.errorLines().join('\n'), /\[main-stall\] row persist failed: db busy/);
    } finally {
      harness.restore();
    }
  });

  // No writer reachable at all (the session-host shape, and the plain unit harness): a no-op.
  withFakeWorker((instances) => {
    const harness = buildHarness({ blockedMs: 0, suspectedSleep: false });
    try {
      harness.observability.startMainWatchdog();
      assert.doesNotThrow(() => instances[0].emit('message', { type: 'stall-row', row: { schema: 1 } }));
      assert.deepEqual(harness.errorLines(), []);
    } finally {
      harness.restore();
    }
  });
});

test('a native-sample message is logged once as the [main-stall] line', () => {
  withFakeWorker((instances) => {
    const harness = buildHarness({ blockedMs: 0, suspectedSleep: false });
    try {
      harness.observability.startMainWatchdog();
      assert.equal(harness.mainStallLines().length, 0, 'nothing is logged until the worker samples');

      const file = path.join(DATA_DIR, 'main-stall-2026-10-20T10-00-00.000Z.txt');
      instances[0].emit('message', { type: 'native-sample', file, gapMs: 1200 });

      const lines = harness.mainStallLines();
      assert.equal(lines.length, 1);
      assert.equal(lines[0], `[main-stall] native sample pid=${process.pid} gapMs=1200 file=${file}`);
    } finally {
      harness.restore();
    }
  });
});

test('runLagTick reads the worker slots and hands the measured suspension to the verdict', () => {
  const realNow = Date.now;
  Date.now = () => NOW;
  try {
    const state = { blockedMs: 117143, suspectedSleep: true };
    const harness = buildHarness(state);
    try {
      harness.observability.startMainWatchdog();
      const slots = harness.observability._test.watchdogSelfSlots();
      Atomics.store(slots, 0, BigInt(NOW - 20)); // the worker is ticking again after the freeze
      Atomics.store(slots, 1, BigInt(NOW - 117143)); // it was frozen through the whole gap
      Atomics.store(slots, 2, BigInt(NOW));
      harness.warnLines.length = 0; // drop whatever startMainWatchdog's first stamp already logged

      harness.observability._test.runLagTick(50);

      assert.deepEqual(state.sleepOptions.watchdog, {
        lastTickAt: NOW - 20,
        suspendedFrom: NOW - 117143,
        suspendedTo: NOW,
        intervalMs: 50,
      });
      assert.equal(state.sleepOptions.gapStartMs, NOW - 117143);

      const sleepLines = harness.suspectedSleepLines();
      assert.equal(sleepLines.length, 1, 'the sleep verdict is reported');
      assert.match(sleepLines[0], /suspendedMs=117143/, 'the measured overlap names how long the worker was frozen');
    } finally {
      harness.restore();
    }
  } finally {
    Date.now = realNow;
  }
});

test('the measured suspension reaches the incident evidence as suspendedMs', () => {
  const realNow = Date.now;
  Date.now = () => NOW;
  try {
    const state = { blockedMs: 117143, suspectedSleep: false }; // a real freeze, not a sleep
    const harness = buildHarness(state);
    try {
      harness.observability.startMainWatchdog();
      const slots = harness.observability._test.watchdogSelfSlots();
      Atomics.store(slots, 0, BigInt(NOW - 20));
      Atomics.store(slots, 1, BigInt(NOW - 60000));
      Atomics.store(slots, 2, BigInt(NOW));
      harness.incidents.length = 0; // drop whatever startMainWatchdog's first stamp already recorded

      harness.observability._test.runLagTick(50);

      assert.equal(harness.incidents.length, 1, 'a non-sleep long block is recorded as an incident');
      assert.equal(harness.incidents[0].evidence.suspendedMs, 60000, 'the overlap with the gap is carried');
      assert.equal(harness.incidents[0].blockedMs, 117143);
    } finally {
      harness.restore();
    }
  } finally {
    Date.now = realNow;
  }
});

test('no watchdog running means no measurement, and the legacy verdict is used', () => {
  const realNow = Date.now;
  Date.now = () => NOW; // the gap start is derived from the clock, so pin the clock
  try {
    const state = { blockedMs: 117143, suspectedSleep: true };
    const harness = buildHarness(state);
    try {
      assert.equal(harness.observability._test.watchdogSelfSlots(), null, 'no watchdog, no shared slots');
      harness.observability._test.runLagTick(50);
      assert.equal(state.sleepOptions.watchdog, undefined, 'the verdict falls back to the counters');
      assert.equal(state.sleepOptions.gapStartMs, NOW - 117143, 'the gap start is still passed');
      assert.match(harness.suspectedSleepLines()[0], /suspendedMs=0/);
    } finally {
      harness.restore();
    }
  } finally {
    Date.now = realNow;
  }
});

test('the main thread never spawns the native sampler again', () => {
  // A regression back to main-thread sampling must fail here: the module has no execFile
  // seam, no latch, and no /usr/bin/sample. The worker owns the spawn.
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'mainloop-observability.js'), 'utf8');
  assert.ok(!source.includes('sampleMainStallOnce'), 'the main-thread sampler is deleted');
  assert.ok(!/execFile\s*\(/.test(source), 'no main-thread process launch remains in this module');
  assert.ok(!source.includes('/usr/bin/sample'), 'the sample binary is named only in the worker');

  const observability = buildHarness({ blockedMs: 0, suspectedSleep: false });
  try {
    assert.equal(observability.observability._test.mainStallSampled, undefined, 'the old latch seam is gone');
    assert.equal(typeof observability.observability._test.runLagTick, 'function', 'the lag tick seam stays');
  } finally {
    observability.restore();
  }
});
