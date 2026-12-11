'use strict';

// `post(node:inspector)` is costly ON MAIN each time the auto-profiler arms — session.connect()
// + Profiler.enable were paid
// fresh on EVERY arm. _startCpuProfile now reuses a persistent inspector session across capture
// cycles (created lazily on first use, kept across successful stop cycles), so only the FIRST
// arm pays connect+enable; subsequent arms only post Profiler.start. The one exception: a failed
// Profiler.start DROPS the cached session (it may have become invalid) so the next arm can
// reconnect fresh instead of failing forever. The auto-profile cooldown default was also raised
// 5min -> 15min.
//
// This used to eval a text span sliced out of server.js in a vm sandbox (the CPU
// profiler lived inline there). It now lives in lib/mainloop-observability.js as a real,
// requireable module — this test drives it directly via createMainloopObservability()'s test
// seam (`_test.startCpuProfile`/`_test.stopCpuProfile`/`_test.cpuProfileState`) with an injected
// fake `inspectorModule`, instead of a VM sandbox with a fake `require`.

const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createMainloopObservability } = require('../lib/mainloop-observability');

function buildHarness({ profilerEnableErr = null, profilerStartErr = null, perfTracker, mainloopReporting } = {}) {
  const calls = { connect: 0, enable: 0, start: 0, stop: 0, disconnect: 0, sessions: 0 };
  const errors = { profilerEnableErr, profilerStartErr };
  class FakeSession {
    constructor() { calls.sessions += 1; }
    connect() { calls.connect += 1; }
    disconnect() { calls.disconnect += 1; }
    post(method, cb) {
      if (method === 'Profiler.enable') { calls.enable += 1; return void (cb && cb(errors.profilerEnableErr)); }
      if (method === 'Profiler.start') { calls.start += 1; return void (cb && cb(errors.profilerStartErr)); }
      if (method === 'Profiler.stop') {
        calls.stop += 1;
        return void (cb && cb(null, { profile: { nodes: [], samples: [] } }));
      }
    }
  }
  const observability = createMainloopObservability({
    perfTracker: perfTracker || {},
    // test-reach hub split: the block-evidence readers moved to lib/mainloop-reporting.js.
    mainloopReporting: mainloopReporting || { captureEventLoopEvidenceBaseline: () => ({}) },
    dbModule: {},
    getSessions: () => new Map(),
    getMainDbCensus: () => ({ getRecentOps: () => [] }),
    eventLoopIncidents: { record: () => null },
    getServerBootId: () => 'test-boot',
    getCtmReadPool: () => null,
    getCtmWorktreeWorker: () => null,
    getCtmDbWorker: () => null,
    mainloopDiagLogger: { maybeLog: () => {} },
    onSuspectedSleep: () => {},
    watchdogWorkerPath: path.join(__dirname, '..', 'workers', 'watchdog-worker.js'),
    logDir: os.tmpdir(),
    env: { CTM_MAIN_WATCHDOG: '0' },
    strFlag: (n, d) => d,
    inspectorModule: { Session: FakeSession },
  });
  return { observability, calls, errors };
}

test('first capture connects + enables + starts; a second capture cycle only re-starts (no reconnect/re-enable)', async () => {
  const { observability, calls } = buildHarness();

  await new Promise((resolve) => observability._test.startCpuProfile(resolve));
  assert.equal(calls.connect, 1);
  assert.equal(calls.enable, 1);
  assert.equal(calls.start, 1);
  assert.equal(observability._test.cpuProfileState().capturing, true);

  await new Promise((resolve) => { observability._test.stopCpuProfile('', {}); setTimeout(resolve, 0); });
  assert.equal(calls.disconnect, 0, 'the persistent session must not be disconnected on stop');
  assert.equal(observability._test.cpuProfileState().capturing, false);
  assert.equal(observability._test.cpuProfileState().hasInspector, true, 'the inspector session itself persists across a stop');

  await new Promise((resolve) => observability._test.startCpuProfile(resolve));
  assert.equal(calls.connect, 1, 'second capture must NOT reconnect');
  assert.equal(calls.enable, 1, 'second capture must NOT re-enable the profiler');
  assert.equal(calls.start, 2, 'second capture still posts a fresh Profiler.start');
});

test('a failed Profiler.start drops the persistent session so the next arm reconnects fresh', async () => {
  const { observability, calls, errors } = buildHarness({ profilerStartErr: new Error('inspector gone') });

  // First arm: Profiler.start fails — the cached session may be invalid (inspector disconnected
  // internally after a protocol error). Keeping it would make every future capture fail forever
  // (the auto-profiler goes permanently dead until process restart).
  let started = false;
  await new Promise((resolve) => {
    observability._test.startCpuProfile(() => { started = true; });
    setTimeout(resolve, 0);
  });
  assert.equal(started, false, 'onStarted must not fire when Profiler.start errors');
  assert.equal(observability._test.cpuProfileState().hasInspector, false, 'a failed Profiler.start must drop the cached session');
  assert.equal(calls.disconnect, 1, 'the possibly-broken session is explicitly disconnected');
  assert.equal(calls.start, 1, 'no in-arm retry — recovery happens on the NEXT arm');

  // Second arm: the inspector works again — the arm rebuilds connect+enable fresh and succeeds.
  errors.profilerStartErr = null;
  await new Promise((resolve) => observability._test.startCpuProfile(resolve));
  assert.equal(calls.connect, 2, 'the next arm reconnects fresh after the drop');
  assert.equal(calls.enable, 2, 'the next arm re-enables the profiler on the fresh session');
  assert.equal(observability._test.cpuProfileState().capturing, true, 'the retried arm captures normally');
});

// Profiler.start is a costly synchronous span on main and used to be attributed as
// `(unknown)` in the block-attribution system (getAttributionState()/findRecentSynchronousBlockEvidence())
// because nothing named the synchronous span it runs inside of. _startCpuProfile now wraps the
// `session.post('Profiler.start', ...)` call in perfTracker.runSyncProbed('profiler-start', ...).
test('Profiler.start is wrapped in a named runSyncProbed span, not left unattributed', async () => {
  const runSyncProbedCalls = [];
  const perfTracker = {
    runSyncProbed: (name, fn) => { runSyncProbedCalls.push(name); return fn(); },
  };
  const { observability } = buildHarness({ perfTracker });
  await new Promise((resolve) => observability._test.startCpuProfile(resolve));
  assert.deepStrictEqual(runSyncProbedCalls, ['profiler-start']);
});

// A perfTracker stub without runSyncProbed (the shape every OTHER test in this file already
// injects) must still start a profile normally -- the guard falls back to calling fn() directly.
test('still starts a profile when perfTracker has no runSyncProbed (defensive fallback)', async () => {
  const { observability, calls } = buildHarness();
  await new Promise((resolve) => observability._test.startCpuProfile(resolve));
  assert.equal(calls.start, 1);
  assert.equal(observability._test.cpuProfileState().capturing, true);
});

// warmCpuInspectorSession lets server.js pay connect+enable at boot, off
// the hot path, instead of on the first live arm (which may be mid-freeze). It must not itself
// start a capture, and a later real arm must not pay connect/enable again.
test('warmCpuInspectorSession connects+enables without starting a capture', async () => {
  const { observability, calls } = buildHarness();
  await new Promise((resolve) => {
    observability.warmCpuInspectorSession();
    setTimeout(resolve, 0);
  });
  assert.equal(calls.connect, 1);
  assert.equal(calls.enable, 1);
  assert.equal(calls.start, 0, 'warming must not itself start a capture');
  assert.equal(observability._test.cpuProfileState().hasInspector, true);

  await new Promise((resolve) => observability._test.startCpuProfile(resolve));
  assert.equal(calls.connect, 1, 'the real arm reuses the warmed session');
  assert.equal(calls.enable, 1, 'the real arm does not re-enable');
  assert.equal(calls.start, 1);
});

// The auto-arm-on-(unknown)-freeze mechanism this test covered was deleted —
// `profiler-start` itself was the largest named main-loop blocker on a busy instance. See
// lib/mainloop-observability.js's removal comment.
