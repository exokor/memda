'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { waitFor } = require('../../../tools/wait-for');

const { eventLoopBlockMs, getAttributionState, getOp, getRecentSpans, recordCompletedSpan, recordEventLoopBlock, recordEventLoopLagSample, eventLoopLagProfileSuffix, getEventLoopStats, shouldReportLag, wrap, wrapAsync, runSync, runSyncProbed } = require('../lib/perf-tracker');
// The block-evidence readers now live in lib/mainloop-reporting.js.
const { captureEventLoopEvidenceBaseline, buildEventLoopBlockEvidence, findRecentSynchronousBlockEvidence } = require('../lib/mainloop-reporting');

function captureWarn(fn) {
  const orig = console.warn;
  const lines = [];
  console.warn = (...a) => lines.push(a.join(' '));
  try { return { result: fn(), lines }; } finally { console.warn = orig; }
}
function busyWait(ms) { const t = Date.now(); while (Date.now() - t < ms) { /* spin */ } }
function assertNoActiveOp(message) {
  const op = getOp();
  assert.ok(op === null || /\(last completed(?:,.*)?\)$/.test(op.name), `${message}; got ${JSON.stringify(op)}`);
}

describe('perf-tracker', () => {
  it('getOp returns null when nothing is running', () => {
    assert.equal(getOp(), null);
  });

  it('wrap tags a sync call and clears the tag after return', () => {
    const fn = wrap('do-work', () => {
      const op = getOp();
      assert.ok(op, 'tag should be set during call');
      assert.equal(op.name, 'do-work');
      assert.ok(typeof op.start === 'number');
      assert.equal(op.active, true);
      return 42;
    });
    const result = fn();
    assert.equal(result, 42, 'sync return value should pass through');
    assert.equal(getOp(), null, 'tag should clear after sync return');
  });

  it('wrap returns sync values synchronously (does NOT wrap in Promise)', () => {
    const fn = wrap('sync-call', () => ({ ok: true }));
    const result = fn();
    assert.deepStrictEqual(result, { ok: true });
    // CRITICAL: must NOT be a Promise — the scheduler test suite asserts
    // sync return shape, and changing that breaks 4 relink-grace-window tests.
    assert.notEqual(typeof result?.then, 'function');
  });

  it('wrap clears the tag while an async function is awaiting', async () => {
    let opDuringAwait = 'unset';
    const fn = wrap('async-work', async () => {
      await new Promise((r) => setTimeout(r, 5));
      opDuringAwait = getOp();
      return 'done';
    });
    const promise = fn();
    assert.ok(typeof promise.then === 'function', 'async functions return a Promise');
    const result = await promise;
    assert.equal(result, 'done');
    assert.equal(opDuringAwait?.name, 'async-work', 'ALS keeps the owning op on its own continuation');
    assert.equal(opDuringAwait?.continuation, true);
    assertNoActiveOp('tag should clear after the promise settles');
  });

  it('separates an awaited async operation from a synchronous blocking segment', async () => {
    let syncPrefix;
    let continuation;
    const fn = wrap('async-owner', async () => {
      syncPrefix = getAttributionState();
      await Promise.resolve();
      continuation = getAttributionState();
    });
    await fn();
    assert.equal(syncPrefix.activeSyncSegment?.name, 'async-owner');
    assert.equal(syncPrefix.activeAsyncOperation?.name, 'async-owner');
    assert.equal(continuation.activeSyncSegment, null, 'awaited continuation is not synchronous evidence');
    assert.equal(continuation.activeAsyncOperation?.name, 'async-owner');
  });

  it('namedInterval self-attributes an async timer continuation', async () => {
    const { namedInterval } = require('../lib/perf-tracker');
    let observed = null;
    await new Promise((resolve) => {
      const timer = namedInterval('test:timer', async () => {
        await Promise.resolve();
        observed = getOp();
        clearInterval(timer);
        resolve();
      }, 1);
    });
    assert.equal(observed?.name, 'test:timer');
    assert.equal(observed?.continuation, true);
  });

  it('ALS attribution overhead is measured and reported, never asserted', () => {
    // A per-op elapsed-CPU bound is a timing verdict that misfires under load. The functional
    // guarantees are asserted by the sibling tests in this file ('namedInterval self-attributes an
    // async timer continuation', 'wrap restores the previous tag on nested calls'); this one only
    // reports the number, so it can never fail on a slow host.
    const iterations = 50_000;
    const measured = wrap('als-overhead-benchmark', () => 1);
    for (let i = 0; i < 1000; i += 1) measured();
    const startedCpu = process.cpuUsage();
    for (let i = 0; i < iterations; i += 1) measured();
    const cpu = process.cpuUsage(startedCpu);
    const microsecondsPerOp = (cpu.user + cpu.system) / iterations;
    console.log(`bench: wrapped-op ALS overhead ${microsecondsPerOp.toFixed(2)}us/op over ${iterations} ops`);
  });

  it('wrap restores the previous tag on nested calls', () => {
    const inner = wrap('inner', () => {
      assert.equal(getOp().name, 'inner');
    });
    const outer = wrap('outer', () => {
      assert.equal(getOp().name, 'outer');
      inner();
      // After inner returns, tag should be back to 'outer'
      assert.equal(getOp().name, 'outer');
    });
    outer();
    assertNoActiveOp('tag should clear after nested calls return');
  });

  it('wrap clears tag even when the wrapped fn throws', () => {
    const fn = wrap('boom', () => { throw new Error('boom'); });
    assert.throws(() => fn(), /boom/);
    assertNoActiveOp('tag should clear after throw');
  });

  it('wrap clears tag even when async fn rejects', async () => {
    const fn = wrap('async-boom', async () => { throw new Error('async-boom'); });
    await assert.rejects(() => fn(), /async-boom/);
    assertNoActiveOp('tag should clear after async rejection');
  });

  it('retains the last completed long operation briefly for lag attribution', (t) => {
    // This fixture has to stand for "a long operation" without depending on how long the
    // host takes to run it: the span duration comes from the module's own clock (Date, faked
    // below) and the CPU sample is pinned, so the classification under test is exact instead
    // of a race with the scheduler. A real busy loop would be wall-heavy under load and flip
    // the CPU-bound classification on a descheduling stall.
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const realCpuUsage = process.cpuUsage;
    process.cpuUsage = (previous) => previous
      ? { user: 1_000_000_000, system: 0 }
      : { user: 0, system: 0 };
    const fn = wrap('slow-sync', () => { t.mock.timers.tick(140); });
    try {
      fn();
    } finally {
      process.cpuUsage = realCpuUsage;
    }
    const op = getOp();
    assert.ok(op, 'recent long operation should be available after it returns');
    assert.equal(op.name, 'slow-sync (last completed)', 'a genuinely CPU-bound span is attributed plainly');
    assert.equal(op.offCpu, false, 'and is not flagged as a stall');
    assert.equal(op.active, false, 'completed context is never presented as an active span');
    assert.equal(op.completed, true);
  });

  it('flags a span that was OFF-CPU so a stall is never mistaken for a cost', (t) => {
    // The bug this exists to prevent: on the live primary `readPool:onSuccess:getAllSessionsData`
    // measured 458ms and was read as the biggest main-loop cost. Its mapper is `(res) => res ||
    // null`, benchmarked at 0.0026 MICROseconds — the 458ms was entirely stall (page faults /
    // descheduling under memory pressure). Wall time alone cannot tell those apart, and optimizing
    // the stalled one is pure waste.
    //
    // Both inputs are pinned so the classification is exact rather than a race with the host: the
    // span duration comes from the module's own clock (Date, faked below) and the CPU sample is
    // injected as 0. A real park plus a real process.cpuUsage() sample also counts the CPU burned
    // by V8/libuv background threads, which under load reported a parked span as busy (observed at
    // concurrency 45). isOffCpuSpan's own thresholds are pinned by the focused test below.
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const realCpuUsage = process.cpuUsage;
    process.cpuUsage = () => ({ user: 0, system: 0 });
    // Off-CPU: the thread burned no CPU — exactly what a page-fault storm looks like.
    const fn = wrap('stalled-span', () => { t.mock.timers.tick(140); });
    try {
      fn();
    } finally {
      process.cpuUsage = realCpuUsage;
    }
    const op = getOp();
    assert.ok(op, 'the span is still retained for attribution');
    assert.ok(op.name.startsWith('stalled-span (last completed'), 'still names the span');
    assert.equal(op.offCpu, true, 'but marks it OFF-CPU');
    assert.match(op.name, /OFF-CPU/, 'and says so in the name, where a reader will actually see it');
    assert.match(op.name, /stalled, not slow/, 'in words that stop the next reader optimizing it');
  });

  it('isOffCpuSpan: only claims a stall when the CPU evidence supports it', () => {
    const { isOffCpuSpan } = require('../lib/perf-tracker');
    assert.equal(isOffCpuSpan(400, 5), true, '5ms of CPU in a 400ms span => stalled');
    assert.equal(isOffCpuSpan(400, 390), false, 'CPU ~= wall => genuinely busy');
    assert.equal(isOffCpuSpan(400, 200), false, 'exactly at the ratio is not below it');
    // process.cpuUsage() is process-WIDE, so it can never prove main WAS busy (a hot worker thread
    // inflates it) — only that it was NOT. Unknown must therefore never be reported as a stall.
    assert.equal(isOffCpuSpan(400, null), false, 'unknown CPU => no claim');
    assert.equal(isOffCpuSpan(0, 0), false, 'a zero-length span is not a stall');
  });

  it('wrapAsync is an alias for wrap', () => {
    assert.equal(wrapAsync, wrap);
  });

  it('reports event-loop lag only for overrun beyond the polling interval', () => {
    assert.equal(eventLoopBlockMs(258, 100), 158);
    assert.equal(shouldReportLag(258, { intervalMs: 100, thresholdMs: 200 }), false);
    assert.equal(shouldReportLag(350, { intervalMs: 100, thresholdMs: 200 }), true);
    assert.equal(shouldReportLag(774, { intervalMs: 100, thresholdMs: 1000 }), false);
    assert.equal(shouldReportLag(1201, { intervalMs: 100, thresholdMs: 1000 }), true);
  });

  it('records unknown blocks from 200ms while preserving the 1000ms console gate', () => {
    getEventLoopStats({ reset: true });
    const boundary = recordEventLoopLagSample('apiSessionMessages', 300, {
      intervalMs: 100,
      recordThresholdMs: 200,
      reportThresholdMs: 200,
    });
    assert.equal(boundary.recorded, true, 'the 200ms recording boundary is inclusive');
    assert.equal(boundary.shouldReport, false, 'the attributed 200ms console boundary stays strict');
    let stats = getEventLoopStats({ reset: true });
    assert.equal(stats.topOps.find((op) => op.name === 'apiSessionMessages')?.sumMs, 200);

    const attributedAbove = recordEventLoopLagSample('apiSessionMessages', 301, {
      intervalMs: 100,
      recordThresholdMs: 200,
      reportThresholdMs: 200,
    });
    assert.equal(attributedAbove.shouldReport, true, 'an attributed 201ms block crosses the console gate');
    getEventLoopStats({ reset: true });

    const quiet = captureWarn(() => recordEventLoopLagSample('(unknown)', 600, {
      intervalMs: 100,
      recordThresholdMs: 200,
      reportThresholdMs: 1000,
      report: ({ blockedMs }) => console.warn(`[perf-lag] ${blockedMs}ms`),
    }));
    assert.equal(quiet.lines.length, 0, 'a 500ms unknown block is recorded without console noise');
    stats = getEventLoopStats({ reset: true });
    assert.equal(stats.unknown200To1000Ms, 500);
    assert.equal(stats.blocks, 1);

    const unknownBoundary = captureWarn(() => recordEventLoopLagSample('(unknown)', 1100, {
      intervalMs: 100,
      recordThresholdMs: 200,
      reportThresholdMs: 1000,
      report: ({ blockedMs }) => console.warn(`[perf-lag] ${blockedMs}ms`),
    }));
    assert.equal(unknownBoundary.result.recorded, true, 'unknown 1000ms is still recorded');
    assert.equal(unknownBoundary.result.shouldReport, false, 'unknown 1000ms console boundary stays strict');
    assert.equal(unknownBoundary.lines.length, 0);
    getEventLoopStats({ reset: true });

    const unknownAbove = recordEventLoopLagSample('(unknown)', 1101, {
      intervalMs: 100,
      recordThresholdMs: 200,
      reportThresholdMs: 1000,
    });
    assert.equal(unknownAbove.shouldReport, true, 'unknown 1001ms crosses the console gate');
    getEventLoopStats({ reset: true });

    const loud = captureWarn(() => recordEventLoopLagSample('(unknown)', 1600, {
      intervalMs: 100,
      recordThresholdMs: 200,
      reportThresholdMs: 1000,
      report: ({ blockedMs }) => console.warn(`[perf-lag] ${blockedMs}ms`),
    }));
    assert.deepEqual(loud.lines, ['[perf-lag] 1500ms']);
    stats = getEventLoopStats({ reset: true });
    assert.equal(stats.unknownMs, 1500);
    assert.equal(stats.blocks, 1);
  });

  it('attaches an active profile to every lag line regardless of attribution or CPU state', () => {
    const activeProfilePath = '/tmp/ctm-active.cpuprofile';
    let armCalls = 0;
    const armUnknownProfile = () => { armCalls += 1; return ''; };
    for (const op of [null, { name: 'apiSessionMessages' }]) {
      for (const idleDuringGap of [false, true]) {
        assert.equal(eventLoopLagProfileSuffix({
          activeProfilePath,
          op,
          idleDuringGap,
          blockedMs: 1500,
          armUnknownProfile,
        }), ` profile=${activeProfilePath}`);
      }
    }
    assert.equal(armCalls, 0, 'an active capture is reused without trying to arm another profiler');
  });

  it('runSync returns the value and tags the span during the call', () => {
    let during = 'unset';
    const r = runSync('span', () => { during = getOp(); return 7; });
    assert.equal(r, 7);
    assert.ok(during && during.name === 'span', 'span tagged during the call');
    // Note: getOp() after return may surface a prior test's (last completed) span
    // within its 1s TTL; the contract under test is the in-call tag + return value.
  });

  it('runSyncProbed: fast path is silent and returns the value', () => {
    const { result, lines } = captureWarn(() => runSyncProbed('fast', () => 11, { thresholdMs: 50, context: () => ({ a: 1 }) }));
    assert.equal(result, 11);
    assert.equal(lines.length, 0, 'fast span must not log');
  });

  // The [freeze-probe] console line is gated: silent by default, emitted under CTM_PERF_LOGS=1
  // (read dynamically), and always for critical (>= PERF_CRITICAL_MS) spans. The span timing +
  // _lastCompleted recording happen regardless (so getOp()/stats still work).
  function withPerfLogs(fn) {
    const prev = process.env.CTM_PERF_LOGS;
    process.env.CTM_PERF_LOGS = '1';
    try { return fn(); } finally { if (prev === undefined) delete process.env.CTM_PERF_LOGS; else process.env.CTM_PERF_LOGS = prev; }
  }

  it('runSyncProbed: slow path is SILENT by default (perf logs gated off)', (t) => {
    const prev = process.env.CTM_PERF_LOGS; delete process.env.CTM_PERF_LOGS;
    try {
      // Fake clock: the span must be >= the 10 ms threshold (a genuinely slow path) and stay
      // under PERF_CRITICAL_MS, which a fixed tick guarantees and a busy-wait only usually did.
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const { result, lines } = captureWarn(() => runSyncProbed('slow0', () => { t.mock.timers.tick(40); return 'x'; }, { thresholdMs: 10, context: () => ({ a: 1 }) }));
      assert.equal(result, 'x');
      assert.equal(lines.length, 0, 'default-off suppresses the freeze-probe line');
    } finally { if (prev !== undefined) process.env.CTM_PERF_LOGS = prev; }
  });

  it('runSyncProbed: slow path logs one [freeze-probe] line with context when CTM_PERF_LOGS=1', () => {
    const { result, lines } = withPerfLogs(() => captureWarn(() => runSyncProbed('slow', () => { busyWait(40); return 'x'; }, { thresholdMs: 10, context: () => ({ batchKB: 3, frames: 9 }) })));
    assert.equal(result, 'x');
    assert.equal(lines.length, 1);
    // `cpu=` sits between the duration and the context: a probe that "blocked 415ms" having burned
    // 2ms of CPU did not cost 415ms, and the log has to say so where a reader will see it. The
    // OFF-CPU suffix is optional here only because a busy-wait can itself be descheduled on a
    // loaded box — the field's presence is what's pinned, not which way it fell.
    assert.match(lines[0], /^\[freeze-probe\] slow blocked \d+ms cpu=\d+ms(?: OFF-CPU\([^)]*\))? batchKB=3 frames=9$/);
  });

  it('runSyncProbed: a throwing context never breaks the probe', () => {
    const { lines } = withPerfLogs(() => captureWarn(() => runSyncProbed('slow2', () => { busyWait(40); return 1; }, { thresholdMs: 10, context: () => { throw new Error('ctx-boom'); } })));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[freeze-probe\] slow2 blocked \d+ms cpu=\d+ms(?: OFF-CPU\([^)]*\))?$/);
  });

  it('runSyncProbed: still propagates the value when over threshold without context', () => {
    const { result, lines } = withPerfLogs(() => captureWarn(() => runSyncProbed('slow3', () => { busyWait(40); return 99; }, { thresholdMs: 10 })));
    assert.equal(result, 99);
    assert.equal(lines.length, 1);
  });

  it('getRecentSpans records over-threshold spans and sums them by name', (t) => {
    // Unique names so the module-global ring (shared across tests) can't confuse us.
    // Fake clock: span stamps and the query's maxAgeMs window then sit on the same clock,
    // so a slow host cannot age a just-recorded span out of the window.
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    runSync('grs-A', () => { t.mock.timers.tick(30); });
    runSync('grs-A', () => { t.mock.timers.tick(35); });  // same name → summed in the by-name list
    runSync('grs-B', () => { t.mock.timers.tick(40); });
    const { recent, top } = getRecentSpans({ maxAgeMs: 5000, limit: 24 });
    const names = recent.map((s) => s.name);
    assert.ok(names.includes('grs-A') && names.includes('grs-B'), 'over-threshold spans recorded');
    const a = top.find((t) => t.name === 'grs-A');
    // Bounded range catches a regression where a timestamp leaks in as the "duration".
    assert.ok(a && a.ms >= 60 && a.ms < 100000, `grs-A summed duration is a real ms value, got ${a && a.ms}`);
    assert.ok(top.find((t) => t.name === 'grs-B'), 'distinct names tracked separately');
    // Each recorded span's dur must be a plausible duration, never a wall-clock timestamp.
    for (const s of recent) assert.ok(s.dur >= 0 && s.dur < 100000, `span ${s.name} dur looks like a timestamp: ${s.dur}`);
  });

  it('unknown block evidence includes memory, CPU, GC, and externally recorded DB spans', () => {
    getEventLoopStats({ reset: true });
    recordCompletedSpan('main-db:all', 240);
    recordEventLoopBlock('(unknown)', 1008);
    const stats = getEventLoopStats({ reset: true });
    const block = stats.recentBlocks[0];
    assert.ok(block.recentSpans.some((span) => span.name === 'main-db:all'));
    assert.ok(block.evidence.rssBytes > 0);
    assert.ok(block.evidence.heapUsedBytes > 0);
    assert.ok(block.evidence.maxRssBytes > 0);
    assert.equal(typeof block.evidence.gcMaxMs, 'number');
    assert.ok(stats.memory.rss > 0);
  });

  it('captures separate main-thread and whole-process CPU baselines', () => {
    const baseline = captureEventLoopEvidenceBaseline();
    assert.equal(typeof baseline.mainThreadCpuMicros, 'number');
    assert.equal(typeof baseline.processCpuMicros, 'number');
    assert.ok(baseline.mainThreadCpuMicros >= 0);
    assert.ok(baseline.processCpuMicros >= baseline.mainThreadCpuMicros);
  });

  it('buildEventLoopBlockEvidence separates GC, paging, main CPU, descheduling, and sync waits', () => {
    const { buildEventLoopBlockEvidence } = require('../lib/mainloop-reporting');
    const previous = {
      rssBytes: 1000,
      gcCount: 4,
      gcMs: 20,
      minorPageFault: 10,
      majorPageFault: 1,
      fsRead: 5,
      fsWrite: 6,
      voluntaryContextSwitches: 7,
      involuntaryContextSwitches: 8,
    };
    // `cores` is pinned so the load-per-core signal is deterministic: without it the fixture's
    // loadAvg[0]=12 is 0.75x/core on a 16-core dev machine but 3x/core on a 4-core CI runner, and the
    // off-cpu assertion below would pass or fail depending on the machine.
    const host = { freeBytes: 4, totalBytes: 100, loadAvg: [12, 8, 4], cores: 16 };
    const memory = { rss: 1400, heapUsed: 200, heapTotal: 300, external: 40, arrayBuffers: 20 };

    const paging = buildEventLoopBlockEvidence(previous, {
      ...previous,
      rssBytes: 1400,
      minorPageFault: 13,
      majorPageFault: 2,
      involuntaryContextSwitches: 12,
    }, { blockedMs: 1000, mainThreadCpuDeltaMs: 100, processCpuDeltaMs: 650, host, memory });
    assert.equal(paging.signal, 'memory-paging');
    assert.equal(paging.mainThreadCpuPct, 10);
    assert.equal(paging.processCpuPct, 65);
    assert.equal(paging.majorPageFaultDelta, 1);
    assert.equal(paging.minorPageFaultDelta, 3);
    assert.equal(paging.involuntaryContextSwitchDelta, 4);
    assert.equal(paging.rssDeltaBytes, 400);
    assert.equal(paging.freePagesPct, 4);
    assert.equal(paging.hostFreePct, undefined);
    assert.deepEqual(paging.loadAvg, [12, 8, 4]);

    const gc = buildEventLoopBlockEvidence(previous, {
      ...previous, gcCount: 6, gcMs: 420,
    }, { blockedMs: 1000, mainThreadCpuDeltaMs: 200, processCpuDeltaMs: 800, host, memory });
    assert.equal(gc.signal, 'gc');
    assert.equal(gc.gcCountDelta, 2);
    assert.equal(gc.gcMsDelta, 400);

    const cpu = buildEventLoopBlockEvidence(previous, previous, {
      blockedMs: 1000, mainThreadCpuDeltaMs: 800, processCpuDeltaMs: 1200, host, memory,
    });
    assert.equal(cpu.signal, 'main_cpu');
    assert.equal(cpu.mainThreadCpuMs, 800);
    assert.equal(cpu.processCpuMs, 1200);

    // No host evidence of descheduling
    // (loadPerCore 0.75x/core, no involCtx jump) — honest fall-through is
    // off-cpu, not a claimed (and unproven) main_descheduled.
    const offCpu = buildEventLoopBlockEvidence(previous, previous, {
      blockedMs: 1000, mainThreadCpuDeltaMs: 100, processCpuDeltaMs: 900, host: { ...host, freeBytes: 40 }, memory,
    });
    assert.equal(offCpu.signal, 'off-cpu');

    const sync = buildEventLoopBlockEvidence(previous, previous, {
      blockedMs: 1000,
      mainThreadCpuDeltaMs: 100,
      processCpuDeltaMs: 900,
      host,
      memory,
      recentSyncEvidence: {
        name: 'main-db:all',
        dur: 900,
        owner: 'agent-session-kernel',
        sqlFingerprint: 'SELECT kind, payload_json FROM agent_ui_events WHERE session_id = ?',
      },
    });
    assert.equal(sync.signal, 'main_sync_wait');
    assert.deepEqual(sync.syncSpan, {
      name: 'main-db:all',
      dur: 900,
      owner: 'agent-session-kernel',
      sqlFingerprint: 'SELECT kind, payload_json FROM agent_ui_events WHERE session_id = ?',
    });
  });

  it('names a CPU-starved block off-cpu (load kept as evidence), and never blames free pages', () => {
    const { buildEventLoopBlockEvidence } = require('../lib/mainloop-reporting');
    const base = { rssBytes: 1000, gcCount: 4, gcMs: 20, minorPageFault: 10, majorPageFault: 1 };
    const memory = { rss: 1000, heapUsed: 200, heapTotal: 300, external: 40, arrayBuffers: 20 };

    // The live signature of the freeze: main blocked 533ms at 5% CPU, run queue 50 deep on 16
    // cores. Nothing paged, nothing GC'd, we weren't computing — we could not get a core.
    const starved = buildEventLoopBlockEvidence(base, base, {
      blockedMs: 533,
      mainThreadCpuDeltaMs: 27, // ~5%
      processCpuDeltaMs: 500,
      host: { freeBytes: 6e9, totalBytes: 64e9, loadAvg: [50.6, 56.5, 40.5], cores: 16 },
      memory,
    });
    assert.equal(starved.signal, 'off-cpu') // The host-load rung is labelled off-cpu; loadPerCore stays in evidence;
    assert.equal(starved.loadPerCore, 3.16);
    assert.equal(starved.hostCores, 16);

    // An idle host with the same off-CPU block is NOT oversubscribed — it is plainly waiting.
    const waiting = buildEventLoopBlockEvidence(base, base, {
      blockedMs: 533,
      mainThreadCpuDeltaMs: 27,
      processCpuDeltaMs: 500,
      host: { freeBytes: 6e9, totalBytes: 64e9, loadAvg: [1.2, 1.0, 0.9], cores: 16 },
      memory,
    });
    // LoadPerCore 0.08x/core is not descheduling evidence — off-cpu.
    assert.equal(waiting.signal, 'off-cpu');
    assert.equal(waiting.loadPerCore, 0.08);

    // Our own CPU work still outranks the host: a busy loop on a busy host is OUR bug.
    const ours = buildEventLoopBlockEvidence(base, base, {
      blockedMs: 1000,
      mainThreadCpuDeltaMs: 900,
      processCpuDeltaMs: 1200,
      host: { freeBytes: 6e9, totalBytes: 64e9, loadAvg: [50.6, 56.5, 40.5], cores: 16 },
      memory,
    });
    assert.equal(ours.signal, 'main_cpu');

    // Regression guard for the signal that lied. macOS reports nearly all pages as non-free
    // whenever it is using RAM as cache, so a 0.5%-free host with no paging, no GC and no CPU is
    // an ordinary off-CPU wait — it must never be attributed to memory.
    const scarcePages = buildEventLoopBlockEvidence(base, base, {
      blockedMs: 400,
      mainThreadCpuDeltaMs: 20,
      processCpuDeltaMs: 80,
      host: { freeBytes: 3e8, totalBytes: 64e9, loadAvg: [1.0, 1.0, 1.0], cores: 16 },
      memory,
    });
    assert.equal(scarcePages.freePagesPct, 0.5);
    assert.notEqual(scarcePages.signal, 'low-host-free');
    // LoadPerCore 0.0625x/core is not descheduling evidence — off-cpu.
    assert.equal(scarcePages.signal, 'off-cpu');
  });

  it('unknown attribution aggregates evidence coverage and resource-pressure signals', () => {
    getEventLoopStats({ reset: true });
    recordEventLoopBlock('(unknown)', 600, {
      evidence: {
        signal: 'memory-paging', cpuMs: 60, cpuPct: 10, gcMsDelta: 0,
        minorPageFaultDelta: 8, majorPageFaultDelta: 2, fsReadDelta: 4, fsWriteDelta: 1,
        voluntaryContextSwitchDelta: 3, involuntaryContextSwitchDelta: 9, freePagesPct: 4,
      },
    });
    recordEventLoopBlock('(unknown)', 400, {
      evidence: {
        signal: 'gc', cpuMs: 250, cpuPct: 63, gcMsDelta: 180,
        minorPageFaultDelta: 0, majorPageFaultDelta: 0, fsReadDelta: 0, fsWriteDelta: 0,
        voluntaryContextSwitchDelta: 1, involuntaryContextSwitchDelta: 1, freePagesPct: 8,
      },
    });
    const stats = getEventLoopStats({ reset: true });
    assert.equal(stats.unknownAttribution.capturedCount, 2);
    assert.equal(stats.unknownAttribution.capturedMs, 1000);
    assert.equal(stats.unknownAttribution.coveragePct, 100);
    assert.equal(stats.unknownAttribution.cpuMs, 310);
    assert.equal(stats.unknownAttribution.gcMs, 180);
    assert.equal(stats.unknownAttribution.majorPageFaults, 2);
    assert.equal(stats.unknownAttribution.fsReadOps, 4);
    assert.equal(stats.unknownAttribution.fsWriteOps, 1);
    assert.equal(stats.unknownAttribution.involuntaryContextSwitches, 10);
    assert.equal(stats.unknownAttribution.minFreePagesPct, 4);
    assert.deepEqual(
      stats.unknownAttribution.signals.map((item) => [item.name, item.count, item.sumMs]),
      [['memory-paging', 1, 600], ['gc', 1, 400]],
    );
    assert.equal(stats.recentBlocks[0].evidence.signal, 'gc');
  });

  it('an async span records only its synchronous prefix, not the awaited wall-clock', async (t) => {
    // wrap() reads the global Date.now() (lib/perf-tracker.js:757-787), so a fake Date drives both
    // the sync prefix and the awaited time exactly; a deferred the test releases is the "I/O".
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    let release;
    const io = new Promise((resolve) => { release = resolve; });
    const fn = wrap('grs-async', async () => {
      t.mock.timers.tick(30);                          // 30 ms sync prefix — the real block
      await io;                                        // awaited I/O — NOT a block
      return 7;
    });
    const wallStart = Date.now();
    const pending = fn();
    t.mock.timers.tick(80);                            // 80 ms pass while the span awaits
    release();
    const v = await pending;
    const wallMs = Date.now() - wallStart;
    assert.equal(v, 7);
    assert.equal(wallMs, 110, 'the fake clock saw the prefix and the awaited time');
    const { recent } = getRecentSpans({ maxAgeMs: 5000, limit: 24 });
    const s = recent.find((x) => x.name === 'grs-async');
    assert.ok(s, 'async span recorded');
    assert.equal(s.dur, 30, `records exactly the sync prefix and excludes the awaited time (wall=${wallMs})`);
  });

  it('event-loop budget aggregates blocks by op, tracks unknown share + sleep bucket, and resets', () => {
    getEventLoopStats({ reset: true }); // start clean
    recordEventLoopBlock('apiSessionPrompts', 300);
    recordEventLoopBlock('apiSessionPrompts', 200);
    recordEventLoopBlock('(unknown)', 400);
    recordEventLoopBlock('scheduler:foo', 100);
    recordEventLoopBlock('(unknown) (last completed)', 100); // also counts toward unknown
    recordEventLoopBlock('suspend-artifact', 60000);          // >= sleep threshold → separate bucket
    const s = getEventLoopStats();
    assert.equal(s.blocks, 5, 'sleep-sized block excluded from the named count');
    assert.equal(s.totalBlockedMs, 1100, '300+200+400+100+100');
    assert.equal(s.maxBlockMs, 400);
    assert.equal(s.suspectedSleep.count, 1);
    assert.equal(s.suspectedSleep.ms, 60000);
    assert.equal(s.unknownMs, 500, 'both (unknown)* blocks');
    assert.equal(s.unknown200To1000Ms, 400, '400ms anonymous block lands in the explicit blind-spot bucket');
    assert.equal(s.unknownSharePct, Math.round(100 * 500 / 1100));
    assert.equal(s.topOps[0].name, 'apiSessionPrompts', 'top op by summed ms');
    assert.equal(s.topOps[0].sumMs, 500);
    const unknownBucket = s.topOps.find((op) => op.name === '(unknown:200-1000)');
    assert.ok(unknownBucket, 'unknown 200-1000ms bucket is exposed as a distinct topOp');
    assert.equal(unknownBucket.sumMs, 400);
    assert.ok(Array.isArray(s.recentBlocks), 'recent block hints are exposed');
    assert.ok(s.delay && typeof s.delay.enabled === 'boolean', 'delay histogram diagnostics are present');
    assert.ok(s.elu && typeof s.elu.enabled === 'boolean', 'ELU diagnostics are present');
    assert.ok(
      s.recentBlocks.some((block) => block.bucket === '(unknown:200-1000)'),
      'recent block hints include the unknown 200-1000ms bucket'
    );
    // reset
    const after = getEventLoopStats({ reset: true });
    assert.ok(after.blocks >= 0);
    assert.equal(getEventLoopStats().blocks, 0, 'reset cleared the window');
  });

  it('unknown 200-1000ms block snapshots recent spans for attribution hints', () => {
    getEventLoopStats({ reset: true });
    // Use a dominant synthetic duration so earlier suite spans cannot displace
    // this named hint from the bounded top-six attribution snapshot.
    recordCompletedSpan('pre-block-sync', 10_000);
    recordEventLoopBlock('(unknown)', 450);
    const s = getEventLoopStats({ reset: true });
    assert.equal(s.unknown200To1000Ms, 450);
    assert.equal(s.recentBlocks.length, 1);
    assert.equal(s.recentBlocks[0].bucket, '(unknown:200-1000)');
    assert.ok(
      s.recentBlocks[0].recentSpans.some((span) => span.name === 'pre-block-sync'),
      'recent block carries attribution trail from completed spans'
    );
  });

  it('event-loop budget exposes a GC attribution block', async () => {
    const s = getEventLoopStats();
    assert.ok(s.gc && typeof s.gc === 'object', 'gc block present');
    assert.equal(typeof s.gc.enabled, 'boolean');
    assert.equal(typeof s.gc.count, 'number');
    assert.equal(typeof s.gc.ms, 'number');
    assert.equal(typeof s.gc.maxMs, 'number');
    assert.ok(Array.isArray(s.gc.byKind), 'byKind is an array');
    // Force a major GC if the runner exposes it, then confirm the observer
    // recorded at least one pause. PerformanceObserver delivers GC entries
    // asynchronously, so wait for the observed pause (hang guard bounds it).
    if (typeof global.gc === 'function') {
      getEventLoopStats({ reset: true });
      global.gc();
      const after = await waitFor(() => {
        const stats = getEventLoopStats();
        return !stats.gc.enabled || stats.gc.count >= 1 ? stats : null;
      }, { label: 'GC observer recorded the forced pause' });
      if (after.gc.enabled) {
        assert.ok(after.gc.count >= 1, 'observed at least one GC pause after global.gc()');
        assert.ok(after.gc.byKind.length >= 1, 'byKind populated');
      }
    }
  });

  it('getRecentSpans honors limit and maxAgeMs', () => {
    runSync('grs-lim', () => busyWait(25));
    assert.ok(getRecentSpans({ maxAgeMs: 5000, limit: 1 }).recent.length <= 1, 'limit caps the recent list');
    // A window in the past (negative age) excludes everything just recorded.
    assert.equal(getRecentSpans({ maxAgeMs: -1, limit: 6 }).recent.length, 0, 'past window returns nothing');
  });

  // --- suspected-sleep + worker-thread attribution (main-loop log fidelity) ---
  it('isSuspectedSleepBlock flags >= SLEEP_BLOCK_MS, not real freezes', () => {
    const { isSuspectedSleepBlock, SLEEP_BLOCK_MS } = require('../lib/perf-tracker');
    assert.equal(SLEEP_BLOCK_MS, 20000, 'default sleep threshold is 20s');
    assert.equal(isSuspectedSleepBlock(228059), true, 'a 228s gap is process-suspension, not a freeze');
    assert.equal(isSuspectedSleepBlock(20000), true, 'exactly the threshold is treated as sleep');
    assert.equal(isSuspectedSleepBlock(8550), false, 'an 8.5s block is a real freeze, not sleep');
    assert.equal(isSuspectedSleepBlock(0), false, 'zero is never sleep');
  });

  it('a synchronous span covering a long idle-CPU gap is classified as a real freeze', () => {
    const { isSuspectedSleepBlock } = require('../lib/perf-tracker');
    const { findRecentSynchronousBlockEvidence } = require('../lib/mainloop-reporting');
    getEventLoopStats({ reset: true });
    recordCompletedSpan('main-db:all', 216856);
    const blockedMs = 216896;
    const evidence = findRecentSynchronousBlockEvidence(blockedMs);
    assert.ok(evidence, 'the just-completed main-thread DB span is retained as evidence');
    assert.equal(evidence.name, 'main-db:all');
    assert.equal(
      isSuspectedSleepBlock(blockedMs, { idleDuringGap: true, recentSyncEvidence: evidence }),
      false,
      'synchronous work covering the wall gap overrides the low process-CPU heuristic',
    );
    recordEventLoopLagSample('(unknown)', blockedMs + 100, {
      intervalMs: 100,
      recordThresholdMs: 200,
      reportThresholdMs: 1000,
      suspectedSleep: false,
    });
    const stats = getEventLoopStats({ reset: true });
    assert.equal(stats.suspectedSleep.count, 0);
    assert.equal(stats.blocks, 1);
    assert.equal(stats.maxBlockMs, blockedMs);
  });

  it('correlates a just-completed synchronous span with a sub-second unknown block', () => {
    const { findRecentSynchronousBlockEvidence } = require('../lib/mainloop-reporting');
    getEventLoopStats({ reset: true });
    recordCompletedSpan('main-db:search', 480);
    const evidence = findRecentSynchronousBlockEvidence(600);
    assert.ok(evidence);
    assert.equal(evidence.name, 'main-db:search');
    assert.equal(evidence.dur, 480);
    assert.ok(evidence.overlapMs >= 300);
  });

  it('does not attribute a later block to a completed span that does not overlap it', () => {
    const { findRecentSynchronousBlockEvidence } = require('../lib/mainloop-reporting');
    getEventLoopStats({ reset: true });
    recordCompletedSpan('main-db:stale', 480);
    const evidence = findRecentSynchronousBlockEvidence(600, { blockEndMs: Date.now() + 2000 });
    assert.equal(evidence, null);
  });

  it('recordEventLoopBlock buckets sleep gaps OUT of topOps (already excluded from stats)', () => {
    getEventLoopStats({ reset: true });
    recordEventLoopBlock('(unknown)', 900000); // a wake-from-sleep gap
    recordEventLoopBlock('apiSessionMessages', 3000); // a real block
    const s = getEventLoopStats({ reset: true });
    assert.equal(s.suspectedSleep.count, 1, 'the 900s gap is bucketed as suspected sleep');
    assert.ok(!s.topOps.find((o) => o.name === '(unknown)'), 'sleep gap does not pollute topOps');
    assert.ok(s.topOps.find((o) => o.name === 'apiSessionMessages'), 'real block stays in topOps');
  });

  it('runSyncProbed on the main thread emits [freeze-probe], not [freeze-probe:worker]', () => {
    const { isWorkerThread } = require('../lib/perf-tracker');
    assert.equal(isWorkerThread, false, 'the test runs on the main thread');
    const prev = process.env.CTM_PERF_LOGS;
    process.env.CTM_PERF_LOGS = '1';
    const { lines } = captureWarn(() => runSyncProbed('main-probe-test', () => busyWait(200), {}));
    if (prev === undefined) delete process.env.CTM_PERF_LOGS; else process.env.CTM_PERF_LOGS = prev;
    const probe = lines.find((l) => l.includes('main-probe-test'));
    assert.ok(probe, 'a 200ms probe emits a line under CTM_PERF_LOGS');
    assert.ok(probe.startsWith('[freeze-probe]'), 'main-thread probe uses the bare [freeze-probe] tag');
    assert.ok(!probe.includes('[freeze-probe:worker]'), 'main-thread probe is NOT tagged worker');
  });
});
