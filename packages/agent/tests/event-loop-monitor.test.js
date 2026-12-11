'use strict';

// The monitor exists to surface a wedged event loop (synchronous DB query starving the
// loop) instead of letting the daemon look alive while every request times out. These
// tests verify it detects a deliberate synchronous block and reports it.

const { describe, it, after, afterEach, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const monitor = require('../lib/event-loop-monitor');
const errorSink = require('../lib/error-sink');
const incidentLog = require('../lib/incident-log');
const { ProcessErrorReporter } = require('../lib/process-error-reporter');
const recoveryLogger = require('../lib/recovery-logger');

// These tests drive the real monitor against the real shared incident log, so they install a
// per-test recorder fixture rather than queueing real writes, and the teardown puts that recorder
// back. The shared instance itself is owned by long-lived holders that keep a reference for the
// life of the process (error-sink builds its default reporter around it at module load), so test
// teardown must not close, rotate or rebind it. This reporter mirrors that long-lived holder.
const borrowedLogger = incidentLog.getIncidentLog();
const borrowedRecord = borrowedLogger.record;
const retainedReporter = new ProcessErrorReporter({ incidentLog: borrowedLogger });

// A per-call suffix keeps each synthetic report a distinct fingerprint, so the retained reporter
// always takes its first-report path and hands exactly one event to the recorder.
let retainedReportSequence = 0;

let activeRecorder = null;

function deterministicHistogram(maxNs = 120e6) {
  let enabled = false;
  let resets = 0;
  return {
    get max() { return maxNs; },
    get mean() { return maxNs / 2; },
    percentile: () => maxNs,
    enable: () => { enabled = true; },
    disable: () => { enabled = false; },
    reset: () => { resets++; },
    get enabled() { return enabled; },
    get resets() { return resets; },
  };
}

function measuredMainCpuResources() {
  const memory = process.memoryUsage();
  return {
    cpu: {
      processRatio: 1,
      processMs: 500,
      workerRatio: null,
      mainRatio: 1,
      process_ratio: 1,
      process_ms: 500,
      worker_ratio: null,
      main_ratio: 1,
    },
    elu: { utilization: 1, active_ms: 500, idle_ms: 0 },
    gc: { durationMs: 0, kind: null, count: 0 },
    memory: {
      rss_bytes: memory.rss,
      heap_used_bytes: memory.heapUsed,
      heap_total_bytes: memory.heapTotal,
      external_bytes: memory.external,
      array_buffers_bytes: memory.arrayBuffers,
    },
  };
}

// Teardown for every test in this file: stop the monitor, then put the recorder fixture back.
function cleanupMonitorTest() {
  try {
    monitor.stop();
  } finally {
    try {
      if (activeRecorder) activeRecorder.recordMock.mock.restore();
    } finally {
      activeRecorder = null;
    }
  }
}

describe('event-loop-monitor', () => {
  beforeEach((t) => {
    const logger = incidentLog.getIncidentLog();
    const events = [];
    const originalRecord = logger.record;
    const recordMock = t.mock.method(logger, 'record', (event) => {
      events.push(event);
      return true;
    });
    activeRecorder = { logger, originalRecord, events, recordMock };
  });

  afterEach(() => cleanupMonitorTest());
  after(() => cleanupMonitorTest());

  it('reports disabled stats when not running', () => {
    const s = monitor.stats();
    assert.equal(s.enabled, false);
  });

  it('is idempotent on start and reports enabled stats', () => {
    monitor.start({ sampleMs: 1000, warnThresholdMs: 1000, force: true });
    monitor.start({ sampleMs: 1000, warnThresholdMs: 1000, force: true }); // second call is a no-op
    monitor.recordExternalIncident({ lateness_ms: 350, watcher_pid: 123 });
    const s = monitor.stats();
    assert.equal(s.enabled, true);
    assert.equal(typeof s.peak_ms, 'number');
    assert.equal(s.incidents.incidents[0].classification, 'unknown');
    assert.equal(s.incidents.incidents[0].delay_ms, 350);
  });

  it('reports incident-log failures while preserving the external incident result', () => {
    const logger = incidentLog.getIncidentLog();
    const originalRecord = logger.record;
    const originalRecoveryError = recoveryLogger.error;
    const recovery = [];
    logger.record = () => {
      throw Object.assign(new Error('incident log unavailable'), {
        code: `INCIDENT_LOG_TEST_${Date.now()}`,
      });
    };
    recoveryLogger.error = (...args) => recovery.push(args);
    try {
      const incident = monitor.recordExternalIncident({ lateness_ms: 275, watcher_pid: 123 });
      assert.equal(incident.delay_ms, 275);
      assert.ok(recovery.some((entry) => (
        entry[0] === 'event-loop-monitor' && entry[1] === 'stall-incident-record'
      )));
    } finally {
      logger.record = originalRecord;
      recoveryLogger.error = originalRecoveryError;
    }
  });

  it('reports closed or queue-full incident-log rejections through the fallback facade', () => {
    const logger = incidentLog.getIncidentLog();
    const originalRecord = logger.record;
    const originalReport = errorSink.report;
    const reports = [];
    logger.record = () => false;
    errorSink.report = (...args) => reports.push(args);
    try {
      const incident = monitor.recordExternalIncident({ lateness_ms: 280, watcher_pid: 123 });
      assert.equal(incident.delay_ms, 280);
      assert.equal(reports.length, 1);
      assert.equal(reports[0][0], 'event-loop-monitor');
      assert.equal(reports[0][1], 'stall-incident-record');
      assert.equal(reports[0][2].code, 'MEMDA_INCIDENT_LOG_DROPPED');
    } finally {
      logger.record = originalRecord;
      errorSink.report = originalReport;
    }
  });

  it('retains a 100ms incident without emitting a warning below the warning threshold', () => {
    const warnings = [];
    let sample = null;
    // Deterministic: inject the histogram and drive the sample tick by hand instead of
    // racing a real setTimeout/blockFor against the host scheduler (flaky under load).
    const histogram = deterministicHistogram(140e6);
    monitor.start({
      sampleMs: 1000,
      incidentThresholdMs: 100,
      warnThresholdMs: 30_000,
      histogramFactory: () => histogram,
      schedule: (callback) => { sample = callback; return { unref() {} }; },
      clear: () => {},
      onWarn: (warning) => warnings.push(warning),
      force: true,
    });

    sample();

    assert.equal(warnings.length, 0);
    assert.ok(monitor.stats().incidents.recorded >= 1);
    assert.ok(monitor.stats().incidents.incidents[0].delay_ms >= 100);
  });

  it('detects and warns about a synchronous block that starves the loop', () => {
    const warnings = [];
    const logs = [];
    let sample = null;
    // Deterministic: inject the histogram/schedule so the 120ms "block" is a fixed
    // histogram reading instead of a real blockFor()+wait() race (flaky under load).
    const histogram = deterministicHistogram(120e6);
    monitor.start({
      sampleMs: 1000,
      warnThresholdMs: 50,
      histogramFactory: () => histogram,
      schedule: (callback) => { sample = callback; return { unref() {} }; },
      clear: () => {},
      onWarn: (w) => warnings.push(w),
      resourceSampler: measuredMainCpuResources,
      getContext: () => ({
        scheduler: { active: [{ name: 'backfill', cwd: '/Users/example-private-user/src/tools' }] },
        runtime_active: [{ name: 'brain.write.private@example.com', ageMs: 42000 }],
      }),
      log: (msg) => logs.push(msg),
      force: true,
    });

    sample();

    assert.ok(warnings.length >= 1, 'onWarn should fire for a 120ms block over a 50ms threshold');
    assert.ok(warnings[0].maxMs >= 50, `maxMs should reflect the block, got ${warnings[0].maxMs}`);
    assert.ok(logs.some((l) => /event loop delayed/.test(l)), 'should log a human-readable warning');
    assert.ok(logs.some((l) => /overlap: .*scheduler=.*backfill/.test(l)), 'warning should include active scheduler context');
    assert.ok(logs.some((l) => /runtime=.*<email>/.test(l)), 'warning should include sanitized runtime context');
    assert.match(warnings[0].contextSummary, /scheduler=.*backfill/);
    assert.match(warnings[0].contextSummary, /runtime=.*<email>/);
    assert.equal(warnings[0].context.scheduler.active[0].cwd, '/Users/<user>/src/tools');
    assert.equal(warnings[0].context.runtime_active[0].name, '<email>');

    const s = monitor.stats();
    assert.ok(s.peak_ms >= 50, `peak_ms should retain the worst spell, got ${s.peak_ms}`);
    assert.ok(s.last_warning && s.last_warning.maxMs >= 50, 'last_warning should be recorded');
    assert.match(s.last_warning.context_summary, /scheduler=.*backfill/);
    assert.equal(s.last_warning.classification, 'main_cpu');
    assert.equal(s.last_warning.overlap.scheduler_active, 1);
    assert.equal(s.last_warning.process.pid, process.pid);
    assert.equal(s.last_warning.process.thread, 'main');
    assert.ok(logs.some((l) => new RegExp(`pid=${process.pid}`).test(l)), 'log should include process pid');
    assert.ok(logs.some((l) => /thread=main/.test(l)), 'log should include thread identity');
    assert.ok(logs.some((l) => /class=main_cpu/.test(l)), 'log should include evidence-backed classification');
    assert.ok(s.incidents.total >= 1);
    assert.equal(s.incidents.incidents[0].classification, 'main_cpu');
    assert.equal(typeof s.last_warning.metrics.cpu.process_ratio, 'number');
    assert.equal(typeof s.last_warning.metrics.memory.rss_bytes, 'number');
  });

  it('records one deterministic sample and resets its histogram after the sample', () => {
    const warnings = [];
    let sample = null;
    const histogram = deterministicHistogram();
    monitor.start({
      sampleMs: 1000,
      incidentThresholdMs: 100,
      warnThresholdMs: 50,
      histogramFactory: () => histogram,
      schedule: (callback) => { sample = callback; return { unref() {} }; },
      clear: () => {},
      resourceSampler: () => ({
        cpu: { processRatio: 1, processMs: 120, workerRatio: null, mainRatio: 1 },
        elu: { utilization: 1, active_ms: 120, idle_ms: 0 },
        gc: { durationMs: 0, kind: null, count: 0 },
        memory: {},
      }),
      log: () => {},
      onWarn: (warning) => warnings.push(warning),
      force: true,
    });

    assert.equal(typeof sample, 'function');
    sample();

    const stats = monitor.stats();
    assert.equal(stats.incidents.total, 1);
    assert.equal(stats.incidents.recorded, 1);
    assert.equal(warnings.length, 1);
    assert.equal(histogram.resets, 1);
    assert.equal(histogram.enabled, true);
  });

  it('does not record or warn for a deterministic below-threshold sample', () => {
    const warnings = [];
    let sample = null;
    const histogram = deterministicHistogram(80e6);
    monitor.start({
      sampleMs: 1000,
      incidentThresholdMs: 100,
      warnThresholdMs: 50,
      histogramFactory: () => histogram,
      schedule: (callback) => { sample = callback; return { unref() {} }; },
      clear: () => {},
      resourceSampler: () => ({
        cpu: { processRatio: 0.1, processMs: 8, workerRatio: null, mainRatio: 0.1 },
        elu: { utilization: 0.1, active_ms: 8, idle_ms: 72 },
        gc: { durationMs: 0, kind: null, count: 0 },
        memory: {},
      }),
      onWarn: (warning) => warnings.push(warning),
      force: true,
    });

    sample();

    const stats = monitor.stats();
    assert.equal(stats.incidents.total, 0);
    assert.equal(stats.incidents.recorded, 0);
    assert.equal(warnings.length, 0);
    assert.equal(histogram.resets, 1);
  });

  it('classifies measured main CPU without inventing a scheduler attribution', () => {
    const warnings = [];
    const logs = [];
    let sample = null;
    monitor.start({
      sampleMs: 1000,
      warnThresholdMs: 50,
      histogramFactory: () => deterministicHistogram(120e6),
      schedule: (callback) => { sample = callback; return { unref() {} }; },
      clear: () => {},
      onWarn: (w) => warnings.push(w),
      resourceSampler: measuredMainCpuResources,
      getContext: () => ({
        scheduler: { active: [] },
        runtime_active: [],
        worker_pool: { busy: 0, size: 4, queued: 0 },
      }),
      log: (msg) => logs.push(msg),
      force: true,
    });

    sample();

    assert.ok(warnings.length >= 1, 'onWarn should fire for a measured main CPU stall');
    assert.equal(warnings[0].classification, 'main_cpu');
    assert.equal(warnings[0].overlap.scheduler_active, 0);
    assert.equal(warnings[0].process.pid, process.pid);
    assert.equal(warnings[0].process.thread, 'main');
    assert.ok(logs.some((l) => /class=main_cpu/.test(l)), 'log should identify measured main CPU work');
    assert.ok(logs.some((l) => new RegExp(`pid=${process.pid}`).test(l)), 'log should include process pid');
  });

  it('attributes stalls to recently completed runtime work in the sample window', () => {
    const warnings = [];
    const logs = [];
    let sample = null;
    monitor.start({
      sampleMs: 1000,
      warnThresholdMs: 50,
      histogramFactory: () => deterministicHistogram(120e6),
      schedule: (callback) => { sample = callback; return { unref() {} }; },
      clear: () => {},
      onWarn: (w) => warnings.push(w),
      resourceSampler: measuredMainCpuResources,
      getContext: () => ({
        scheduler: { active: [] },
        runtime_active: [],
        runtime_recent: [{
          name: 'brain.write.private@example.com',
          durationMs: 321,
          at: new Date().toISOString(),
        }],
        worker_pool: { busy: 0, size: 4, queued: 0 },
      }),
      log: (msg) => logs.push(msg),
      force: true,
    });

    sample();

    assert.ok(warnings.length >= 1, 'onWarn should fire for a recent-runtime stall');
    assert.equal(warnings[0].classification, 'main_cpu');
    assert.equal(warnings[0].overlap.scheduler_active, 0);
    assert.match(warnings[0].contextSummary, /recent=.*<email>:321ms/);
    assert.ok(logs.some((l) => /recent=.*<email>:321ms/.test(l)), 'log should include recent runtime context');
    assert.ok(logs.some((l) => /class=main_cpu/.test(l)), 'runtime overlap must not replace causal evidence');
  });

  it('stop() disables the monitor', () => {
    monitor.start({ sampleMs: 1000, force: true });
    assert.equal(monitor.isRunning(), true);
    monitor.stop();
    assert.equal(monitor.isRunning(), false);
    assert.equal(monitor.stats().enabled, false);
  });

  // The monitor hands each incident it records to the recorder installed at the time, and the
  // teardown puts that recorder back without disturbing the shared log it borrowed.
  it('records an external incident through the installed recorder and leaves the shared log alone', () => {
    const { logger, originalRecord, events } = activeRecorder;
    const queuedBefore = logger.queue.length;
    const writtenBefore = logger.written;
    let captured = null;
    let queuedAfter = null;
    let writtenAfter = null;
    let stopped = null;
    let loggerOpen = null;
    let sharedIdentitySame = null;
    let recorderRestored = null;

    try {
      monitor.start({
        sampleMs: 1000,
        force: true,
        histogramFactory: () => deterministicHistogram(),
        schedule: () => ({ unref() {} }),
        clear: () => {},
      });
      captured = monitor.recordExternalIncident({ lateness_ms: 350, watcher_pid: 123 });
      queuedAfter = logger.queue.length;
      writtenAfter = logger.written;
    } finally {
      cleanupMonitorTest();
      stopped = monitor.isRunning() === false;
      loggerOpen = logger.closed === false;
      sharedIdentitySame = incidentLog.getIncidentLog() === logger;
      recorderRestored = logger.record === originalRecord;
    }

    assert.equal(events.length, 1, `the installed recorder must capture the incident once, got ${events.length}`);
    assert.equal(events[0], captured, 'the recorder must capture the incident the monitor returned');
    assert.equal(queuedAfter, queuedBefore, 'the recorder fixture must not queue a real write');
    assert.equal(writtenAfter, writtenBefore, 'the recorder fixture must not write the incident file');
    assert.equal(stopped, true, 'teardown must stop the monitor');
    assert.equal(loggerOpen, true, 'teardown must leave the shared incident log open');
    assert.equal(sharedIdentitySame, true, 'teardown must keep the shared incident log shared');
    assert.equal(recorderRestored, true, 'teardown must restore the previous recorder');
  });

  // A retained reporter borrows the shared incident log for the life of the process, so teardown
  // must not strand it on a closed or replaced logger, and must hand the real record method back
  // once the recorder fixture is done.
  it('keeps the retained error reporter writing to an open, still-shared incident log', async (t) => {
    await cleanupMonitorTest();

    const events = [];
    const recordMock = t.mock.method(borrowedLogger, 'record', (event) => {
      if (borrowedLogger.closed) return false;
      events.push(event);
      return true;
    });
    try {
      retainedReportSequence += 1;
      retainedReporter.report(`event-loop-monitor-retained-reporter-${retainedReportSequence}`, Object.assign(
        new Error('synthetic retained-reporter process error'),
        { code: 'RETAINED_REPORTER_SYNTHETIC', kind: 'guard', operation: 'guard' },
      ));
    } finally {
      recordMock.mock.restore();
    }

    assert.equal(borrowedLogger.closed, false, 'teardown must leave the borrowed incident log open');
    assert.equal(incidentLog.getIncidentLog(), borrowedLogger, 'teardown must keep the borrowed incident log shared');
    assert.equal(borrowedLogger.record, borrowedRecord, 'teardown must restore the real record method');
    assert.equal(events.length, 1, `the retained reporter must record one process_error event, got ${events.length}`);
    assert.equal(events[0] && events[0].type, 'process_error', 'the recorded event must be a process_error');
  });
});

// ===========================================================================
// The
// runtime_event:event_loop ledger write is coalesced to <= 1 per 30 s per process, keeping
// the largest block and a count. Injected clock + scheduler: no real timer, no wall clock.
// ===========================================================================

const { createEventLoopLedgerCoalescer, DEFAULT_WINDOW_MS } = require('../lib/event-loop-ledger-coalescer');

function fakeClock() {
  let t = 0;
  let timers = [];
  return {
    now: () => t,
    schedule: (fn, ms) => { const h = { at: t + ms, fn }; timers.push(h); return h; },
    cancel: (h) => { timers = timers.filter((x) => x !== h); },
    advanceTo(target) {
      for (;;) {
        const due = timers.filter((h) => h.at <= target).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers = timers.filter((h) => h !== due);
        t = due.at;
        due.fn();
      }
      t = target;
    },
  };
}

it('100 stall callbacks in 10 s -> at most one ledger write', () => {
  const clock = fakeClock();
  const writes = [];
  const c = createEventLoopLedgerCoalescer({ write: (s) => writes.push({ at: clock.now(), ...s }), now: clock.now, schedule: clock.schedule, cancel: clock.cancel });
  assert.equal(DEFAULT_WINDOW_MS, 30_000);
  for (let i = 0; i < 100; i += 1) {
    clock.advanceTo(i * 100);
    c.offer({ maxMs: 200 + (i === 42 ? 5000 : i), meanMs: 10, contextSummary: `tick ${i}` });
  }
  assert.ok(writes.length <= 1, `writes in the 10 s burst: ${writes.length}`);
  // The window's pending summary lands when the next window opens, keeping max + count.
  clock.advanceTo(30_000);
  assert.equal(writes.length, 2);
  assert.equal(writes[0].count, 1);
  assert.equal(writes[1].at, 30_000);
  assert.equal(writes[1].maxMs, 5200, 'the largest block in the window is kept');
  assert.equal(writes[1].contextSummary, 'tick 42', 'with that stall\'s own context');
  assert.equal(writes[1].count, 99, 'every absorbed stall is counted');
});

it('meta: 1,000 stall callbacks produce <= ceil(window / 30 s) writes and lose no stall', () => {
  const clock = fakeClock();
  const writes = [];
  const c = createEventLoopLedgerCoalescer({ write: (s) => writes.push({ at: clock.now(), ...s }), now: clock.now, schedule: clock.schedule, cancel: clock.cancel });
  const windowMs = 10 * 60_000;
  let maxSeen = 0;
  for (let i = 0; i < 1000; i += 1) {
    clock.advanceTo(Math.floor((i * windowMs) / 1000));
    const maxMs = 100 + ((i * 7919) % 4000);
    maxSeen = Math.max(maxSeen, maxMs);
    c.offer({ maxMs });
  }
  const inWindow = writes.filter((w) => w.at < windowMs).length;
  assert.ok(inWindow <= Math.ceil(windowMs / 30_000), `${inWindow} writes in ${windowMs} ms`);
  clock.advanceTo(windowMs + 30_000);
  assert.equal(writes.reduce((n, w) => n + w.count, 0), 1000, 'every stall is in some write\'s count');
  assert.equal(Math.max(...writes.map((w) => w.maxMs)), maxSeen);
  for (let i = 1; i < writes.length; i += 1) {
    assert.ok(writes[i].at - writes[i - 1].at >= 30_000, 'consecutive writes are at least one window apart');
  }
});

it('a quiet window writes the next stall at once; close() drops the pending summary', () => {
  const clock = fakeClock();
  const writes = [];
  const c = createEventLoopLedgerCoalescer({ write: (s) => writes.push(s), now: clock.now, schedule: clock.schedule, cancel: clock.cancel });
  c.offer({ maxMs: 300 });
  clock.advanceTo(120_000);
  c.offer({ maxMs: 400 });
  assert.equal(writes.length, 2, 'a stall after a quiet window is written immediately');
  c.offer({ maxMs: 500 });
  assert.equal(c.pending().count, 1);
  c.close();
  clock.advanceTo(300_000);
  assert.equal(writes.length, 2);
  assert.throws(() => createEventLoopLedgerCoalescer({}), /requires write/);
});
