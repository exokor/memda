'use strict';

// Pins the honest fall-through: the
// event-loop-block evidence builder must not claim `main_descheduled` (kernel
// evicted us) unless there is actual host evidence for it (an oversubscribed
// run queue or a real jump in involuntary context switches). Otherwise it must
// say `off-cpu` — we genuinely do not know why the loop was off-CPU.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  recordCompletedSpan,
  MAINLOOP_DESCHED_LOAD,
  MAINLOOP_DESCHED_INVOLCTX,
} = require('../lib/perf-tracker');
// Test-reach hub split: the block-evidence readers now live in lib/mainloop-reporting.js.
const {
  buildEventLoopBlockEvidence,
  findRecentSynchronousBlockEvidence,
} = require('../lib/mainloop-reporting');

describe('mainloop attribution honesty', () => {
  it('a recorded span overlapping a block yields main_sync_wait + the op name', () => {
    // Simulate a namedInterval callback that ran a 200ms synchronous chunk: record
    // the span the way perf-tracker's wrap()/runSync() would, then ask the overlap
    // matcher (used by the real lag detector) to find it for a block that occurred
    // during that window. No timers/sleeps — the span's own end is `Date.now()` at
    // record time (that's how recordCompletedSpan/_recordSpan work), so the block
    // window is derived from that instant rather than an arbitrary fixed timestamp.
    const dur = 200;
    recordCompletedSpan('fs-watcher:scan', dur, { owner: 'fs-watcher' });
    const end = Date.now();
    const start = end - dur;

    const overlapEvidence = findRecentSynchronousBlockEvidence(dur, {
      blockStartMs: start,
      blockEndMs: end,
      minCoverageRatio: 0.5,
    });
    assert.ok(overlapEvidence, 'expected the recorded span to be found by overlap matching');
    assert.equal(overlapEvidence.name, 'fs-watcher:scan');

    const evidence = buildEventLoopBlockEvidence({}, {}, {
      blockedMs: dur,
      mainThreadCpuDeltaMs: 5,
      processCpuDeltaMs: 5,
      host: { freeBytes: 4e9, totalBytes: 64e9, loadAvg: [0.3, 0.3, 0.3], cores: 8 },
      memory: { rss: 1000, heapUsed: 200, heapTotal: 300, external: 40, arrayBuffers: 20 },
      recentSyncEvidence: overlapEvidence,
    });

    assert.equal(evidence.signal, 'main_sync_wait');
    assert.equal(evidence.syncSpan.name, 'fs-watcher:scan');
  });

  it('no span, low load, no involCtx jump => off-cpu', () => {
    const previous = { involuntaryContextSwitches: 0 };
    const current = { involuntaryContextSwitches: 10 };
    const host = { freeBytes: 4e9, totalBytes: 64e9, loadAvg: [0.3, 0.3, 0.3], cores: 1 };
    const memory = { rss: 1000, heapUsed: 200, heapTotal: 300, external: 40, arrayBuffers: 20 };

    const evidence = buildEventLoopBlockEvidence(previous, current, {
      blockedMs: 500,
      mainThreadCpuDeltaMs: 5,
      processCpuDeltaMs: 5,
      host,
      memory,
    });

    assert.equal(evidence.loadPerCore, 0.3);
    assert.equal(evidence.involuntaryContextSwitchDelta, 10);
    assert.equal(evidence.signal, 'off-cpu');
  });

  it('loadPerCore >= threshold (but below the higher host-oversubscribed bar) => main_descheduled', () => {
    const previous = { involuntaryContextSwitches: 0 };
    const current = { involuntaryContextSwitches: 0 };
    // 1.7x/core clears MAINLOOP_DESCHED_LOAD (1.5) but stays under the stricter
    // host-oversubscribed bar (2x/core, a different/higher-confidence signal) so this
    // pins the descheduling fall-through specifically, not the oversubscribed branch.
    const host = { freeBytes: 4e9, totalBytes: 64e9, loadAvg: [1.7, 1.7, 1.7], cores: 1 };
    const memory = { rss: 1000, heapUsed: 200, heapTotal: 300, external: 40, arrayBuffers: 20 };

    const evidence = buildEventLoopBlockEvidence(previous, current, {
      blockedMs: 500,
      mainThreadCpuDeltaMs: 5,
      processCpuDeltaMs: 5,
      host,
      memory,
    });

    assert.equal(evidence.loadPerCore, 1.7);
    assert.ok(evidence.loadPerCore >= MAINLOOP_DESCHED_LOAD);
    assert.equal(evidence.signal, 'main_descheduled');
  });

  it('involuntaryContextSwitchDelta >= threshold => main_descheduled', () => {
    const previous = { involuntaryContextSwitches: 0 };
    const current = { involuntaryContextSwitches: 600 };
    const host = { freeBytes: 4e9, totalBytes: 64e9, loadAvg: [0.3, 0.3, 0.3], cores: 1 };
    const memory = { rss: 1000, heapUsed: 200, heapTotal: 300, external: 40, arrayBuffers: 20 };

    const evidence = buildEventLoopBlockEvidence(previous, current, {
      blockedMs: 500,
      mainThreadCpuDeltaMs: 5,
      processCpuDeltaMs: 5,
      host,
      memory,
    });

    assert.equal(evidence.involuntaryContextSwitchDelta, 600);
    assert.ok(evidence.involuntaryContextSwitchDelta >= MAINLOOP_DESCHED_INVOLCTX);
    assert.equal(evidence.signal, 'main_descheduled');
  });

  // The evidence
  // must state its COUNTER SCOPES rather than letting process-wide CPU read as thread CPU.
  // Additive — signals/thresholds above are unchanged. `cpuScope` names the source of
  // `cpuMs`/`cpuPct`, which come from `mainThreadCpuDeltaMs ?? cpuDeltaMs`; `processCpuDeltaMs`
  // alone does NOT feed cpuMs, and a non-number input (null/string) is not a supplied counter.
  const HOST = { freeBytes: 4e9, totalBytes: 64e9, loadAvg: [0.3, 0.3, 0.3], cores: 8 };
  const MEM = { rss: 1000, heapUsed: 200, heapTotal: 300, external: 40, arrayBuffers: 20 };
  const scopes = (options) => {
    const evidence = buildEventLoopBlockEvidence({}, {}, { blockedMs: 500, host: HOST, memory: MEM, ...options });
    return { cpuScope: evidence.cpuScope, resourceUsageScope: evidence.resourceUsageScope };
  };

  it('thread CPU supplied => cpuScope=thread, resourceUsageScope=process', () => {
    assert.deepEqual(scopes({ mainThreadCpuDeltaMs: 5, processCpuDeltaMs: 5 }),
      { cpuScope: 'thread', resourceUsageScope: 'process' });
  });

  it('legacy cpuDeltaMs (the cpuMs fallback source) => cpuScope=process, never thread', () => {
    assert.deepEqual(scopes({ cpuDeltaMs: 5 }),
      { cpuScope: 'process', resourceUsageScope: 'process' });
  });

  it('process CPU ALONE does not feed cpuMs => cpuScope=unknown, not thread', () => {
    assert.deepEqual(scopes({ processCpuDeltaMs: 5 }),
      { cpuScope: 'unknown', resourceUsageScope: 'process' });
  });

  it('no CPU input at all => cpuScope=unknown', () => {
    assert.deepEqual(scopes({}), { cpuScope: 'unknown', resourceUsageScope: 'process' });
  });

  it('null/empty/string CPU inputs are NOT supplied counters (Number(null) is 0)', () => {
    // Each of these would coerce to 0 under Number(); strict finite-number validation must
    // reject them so a null/empty/string input is not mislabelled as a real thread/process claim.
    for (const value of [null, '', '5', undefined, NaN]) {
      assert.deepEqual(scopes({ mainThreadCpuDeltaMs: value, cpuDeltaMs: value, processCpuDeltaMs: value }),
        { cpuScope: 'unknown', resourceUsageScope: 'process' }, `value=${JSON.stringify(value)}`);
    }
  });

  it('a non-nullish INVALID mainThreadCpuDeltaMs wins over a valid legacy cpuDeltaMs => unknown', () => {
    // cpuMs resolves as `mainThreadCpuDeltaMs ?? cpuDeltaMs`, and `??` stops at null/undefined
    // only — so an invalid-but-non-nullish explicit input (a string here) is what cpuMs used.
    // The scope must be `unknown`, NOT the legacy alias's `process`, even though cpuDeltaMs is
    // a valid number. (Legacy fallback applies only when the explicit input is nullish.)
    assert.deepEqual(scopes({ mainThreadCpuDeltaMs: '5', cpuDeltaMs: 5 }),
      { cpuScope: 'unknown', resourceUsageScope: 'process' });
    assert.deepEqual(scopes({ mainThreadCpuDeltaMs: NaN, cpuDeltaMs: 5 }),
      { cpuScope: 'unknown', resourceUsageScope: 'process' });
    // Control: a NULLISH explicit input falls through to the valid legacy alias => process.
    assert.deepEqual(scopes({ mainThreadCpuDeltaMs: null, cpuDeltaMs: 5 }),
      { cpuScope: 'process', resourceUsageScope: 'process' });
  });
});
