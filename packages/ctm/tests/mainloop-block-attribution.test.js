'use strict';

// Main-loop block attribution: the two blind spots that let the lag detector
// blame the host for blocks that were our own synchronous fs work.
//
// A long block can report an unknown active op whose evidence names only one
// aggregated sync-io statSync span.
//
// Most of that block was covered by recorded synchronous statSync spans, and the
// classifier still called it a host problem. Two independent causes:
//
//  `findRecentSynchronousBlockEvidence` returned on the FIRST SINGLE span whose
//      own overlap reached the coverage floor. The reported recent figure is the by-name
//      SUM of many spans (each >= the 50ms sampling floor, none individually >= half
//      of the block), so the matcher found nothing. It must measure the UNION of
//      the spans overlapping the block — and a union, not a sum, so nested spans
//      (an op wrapper plus the sync call inside it) cannot report more covered time
//      than the block actually lasted.
//
//  There was no exact measure of synchronous-I/O time inside a block at all. The
//      span ring only sees calls >= CTM_SYNC_IO_SPAN_MIN_MS (50ms, rate-capped to 30
//      per minute), but the real shape is a storm of small ones: one
//      reconciler job alone can make many thousands of statSync/existsSync calls
//      well under the floor. A block made entirely of those is
//      invisible to the ring and falls through to the load-average branch. The
//      tripwire already times every one of those calls, so the loop can carry an exact
//      cumulative counter and difference it across the block.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { recordExternalSpan } = require('../lib/perf-tracker');
// Test-reach hub split: the sync-I/O counter is lib/mainloop-block-coverage.js's,
// and the block-evidence readers now live in lib/mainloop-reporting.js.
const { recordSyncIoCall } = require('../lib/mainloop-block-coverage');
const {
  buildEventLoopBlockEvidence,
  captureEventLoopEvidenceBaseline,
  findRecentSynchronousBlockEvidence,
} = require('../lib/mainloop-reporting');

describe('block coverage is the union of overlapping spans', () => {
  it('many small spans that together cover half the block are found', () => {
    // Ten 60ms sync-io spans back to back: no single one reaches half of a 1200ms
    // block, but together they cover 600ms of it.
    const blockEnd = Date.now() - 3000;
    const blockStart = blockEnd - 1200;
    for (let i = 0; i < 10; i++) {
      const start = blockStart + i * 60;
      recordExternalSpan('sync-io:statSync', start, start + 60);
    }

    const evidence = findRecentSynchronousBlockEvidence(1200, {
      blockStartMs: blockStart,
      blockEndMs: blockEnd,
      minCoverageRatio: 0.5,
    });

    assert.ok(evidence, 'expected summed span coverage to explain the block');
    assert.equal(evidence.name, 'sync-io:statSync');
    assert.equal(evidence.overlapMs, 600);
    assert.equal(evidence.spanCount, 10);
  });

  it('nested spans are unioned, never summed — coverage can never exceed the block', () => {
    // An op wrapper span with the sync call it issued nested inside it. Summing the
    // two would claim 600ms of a 500ms block; the union is the honest 400ms.
    const blockEnd = Date.now() - 9000;
    const blockStart = blockEnd - 500;
    recordExternalSpan('timer:maintenance', blockStart, blockStart + 400);
    recordExternalSpan('sync-io:realpathSync', blockStart + 100, blockStart + 300);

    const evidence = findRecentSynchronousBlockEvidence(500, {
      blockStartMs: blockStart,
      blockEndMs: blockEnd,
      minCoverageRatio: 0.5,
    });

    assert.ok(evidence, 'expected the nested spans to explain the block');
    assert.equal(evidence.overlapMs, 400, 'union of [0,400) and [100,300) is 400ms, not 600ms');
    assert.ok(evidence.overlapMs <= 500, 'coverage must never exceed the block duration');
  });

  it('spans that do not reach the coverage floor still return null', () => {
    const blockEnd = Date.now() - 15000;
    const blockStart = blockEnd - 1000;
    recordExternalSpan('sync-io:openSync', blockStart, blockStart + 80);

    const evidence = findRecentSynchronousBlockEvidence(1000, {
      blockStartMs: blockStart,
      blockEndMs: blockEnd,
      minCoverageRatio: 0.5,
    });

    assert.equal(evidence, null, '80ms of a 1000ms block explains nothing');
  });
});

describe('exact synchronous-I/O time inside a block', () => {
  it('sync-I/O covering half the block outranks the load average', () => {
    // This shape: main thread mostly off-CPU, host run queue deep — but the
    // time is accounted for, in syscalls we issued.
    const evidence = buildEventLoopBlockEvidence(
      { syncIoMs: 1000, syncIoCalls: 400 },
      { syncIoMs: 1700, syncIoCalls: 900 },
      {
        blockedMs: 1200,
        mainThreadCpuDeltaMs: 140,
        processCpuDeltaMs: 260,
        memory: {},
        host: { freeBytes: 8e9, totalBytes: 64e9, loadAvg: [58, 40, 40], cores: 16 },
      },
    );

    assert.equal(evidence.signal, 'main_sync_wait');
    assert.equal(evidence.syncIoMsDelta, 700);
    assert.equal(evidence.syncIoCallsDelta, 500);
    assert.equal(evidence.syncIoPct, 58.3);
  });

  it('a block with little sync-I/O on a deep run queue is off-cpu (was host-oversubscribed)', () => {
    const evidence = buildEventLoopBlockEvidence(
      { syncIoMs: 1000, syncIoCalls: 400 },
      { syncIoMs: 1030, syncIoCalls: 410 },
      {
        blockedMs: 1200,
        mainThreadCpuDeltaMs: 140,
        processCpuDeltaMs: 260,
        memory: {},
        host: { freeBytes: 8e9, totalBytes: 64e9, loadAvg: [58, 40, 40], cores: 16 },
      },
    );

    assert.equal(evidence.signal, 'off-cpu');
    assert.equal(evidence.syncIoMsDelta, 30);
  });

  it('a short block needs at least the 50ms floor of sync-I/O, not just a ratio', () => {
    // 60% of an 80ms block is only 48ms — below the floor every other signal uses.
    const evidence = buildEventLoopBlockEvidence(
      { syncIoMs: 0, syncIoCalls: 0 },
      { syncIoMs: 48, syncIoCalls: 30 },
      {
        blockedMs: 80,
        mainThreadCpuDeltaMs: 4,
        processCpuDeltaMs: 8,
        memory: {},
        host: { freeBytes: 8e9, totalBytes: 64e9, loadAvg: [58, 40, 40], cores: 16 },
      },
    );

    assert.notEqual(evidence.signal, 'main_sync_wait');
  });

  it('the baseline carries a monotonic cumulative sync-I/O counter', () => {
    const before = captureEventLoopEvidenceBaseline();
    assert.equal(typeof before.syncIoMs, 'number');
    assert.equal(typeof before.syncIoCalls, 'number');

    recordSyncIoCall(12.5);
    recordSyncIoCall(7.5);

    const after = captureEventLoopEvidenceBaseline();
    assert.equal(after.syncIoMs - before.syncIoMs, 20);
    assert.equal(after.syncIoCalls - before.syncIoCalls, 2);
  });

  it('a negative or non-finite duration never moves the counter', () => {
    const before = captureEventLoopEvidenceBaseline();
    recordSyncIoCall(-5);
    recordSyncIoCall(NaN);
    recordSyncIoCall(undefined);
    const after = captureEventLoopEvidenceBaseline();
    assert.equal(after.syncIoMs, before.syncIoMs);
    assert.equal(after.syncIoCalls, before.syncIoCalls);
  });
});

// Test-reach hub split: the three
// readers moved to lib/mainloop-reporting.js and now read perf-tracker's process state
// through getters. These pin that the getters are LIVE reads of the state perf-tracker's own
// writers still mutate — not snapshots taken at require time — and that the moved names have
// really left perf-tracker's export surface.
describe('perf-tracker getters are live, and the readers left perf-tracker', () => {
  const perfTracker = require('../lib/perf-tracker');

  it('recentSpans() is the live ring the moved overlap matcher walks', () => {
    perfTracker.recordCompletedSpan('getter-probe', 300);
    const spans = perfTracker.recentSpans();
    assert.equal(spans[spans.length - 1].name, 'getter-probe', 'the getter sees the span the writer just pushed');

    const evidence = findRecentSynchronousBlockEvidence(300, { blockEndMs: Date.now() });
    assert.equal(evidence.name, 'getter-probe', 'the moved matcher reads the same ring through the getter');
  });

  it('memoryExtras() is a live read of the provider, folded into the moved evidence builder', () => {
    assert.equal(perfTracker.memoryExtras(), null, 'no provider installed');
    perfTracker.setMemoryExtrasProvider(() => ({ zstdContexts: 7 }));
    try {
      assert.deepEqual(perfTracker.memoryExtras(), { zstdContexts: 7 });
      const evidence = buildEventLoopBlockEvidence({}, {}, {
        blockedMs: 100,
        host: { freeBytes: 1, totalBytes: 2, loadAvg: [0, 0, 0], cores: 1 },
        memory: {},
      });
      assert.equal(evidence.zstdContexts, 7, 'the moved builder carries the extra alongside its own fields');
    } finally {
      perfTracker.setMemoryExtrasProvider(null);
    }
  });

  it('gcCount()/gcMs() read the live counters the GC observer bumps', () => {
    // Bracket the baseline read so a real GC firing mid-test cannot make this flaky.
    const countLo = perfTracker.gcCount();
    const msLo = perfTracker.gcMs();
    const baseline = captureEventLoopEvidenceBaseline();
    const countHi = perfTracker.gcCount();
    const msHi = perfTracker.gcMs();
    assert.ok(baseline.gcCount >= countLo && baseline.gcCount <= countHi, 'the moved baseline reports the same live counter');
    assert.ok(baseline.gcMs >= msLo && baseline.gcMs <= msHi, 'the moved baseline reports the same live GC ms');
  });

  it('perf-tracker no longer exports the moved readers', () => {
    for (const name of [
      'buildEventLoopBlockEvidence',
      'captureEventLoopEvidenceBaseline',
      'findRecentSynchronousBlockEvidence',
      'recordSyncIoCall',
      'recordMainDbCall',
    ]) {
      assert.equal(name in perfTracker, false, `${name} must have left perf-tracker`);
    }
  });
});
