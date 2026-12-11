'use strict';

// The residue: what a main-loop block was doing when it was NOT computing, NOT in a
// synchronous fs/child_process call, and NOT in the main-thread DB.
//
// After the sync-I/O accounting landed, a block still ends up on an inferential host
// signal whenever the sync-I/O delta is small, which is not good enough:
//
//   a block whose active op is (unknown), below the oversubscription threshold, with no
//   spans, no GC and no paging still reports a `main_descheduled` host signal.
//
// That host signal is a guess dressed as a finding: the block's own main-thread CPU share
// is small, so most of its wall time is off-CPU, and nothing in the evidence says where
// that time went.
//
// These fields don't guess. Every block now publishes how much of itself was off-CPU and
// how much of that off-CPU time is accounted for by blocking calls we actually timed:
//
//   offCpuMs            = blockedMs - mainThreadCpuMs        (GC is main-thread CPU, so
//                                                             it is already inside that)
//   offCpuUnexplainedMs = offCpuMs - (syncIoMsDelta + mainDbMsDelta), floored at 0
//
// A large offCpuUnexplainedMs is the honest statement of the thing still not understood,
// and it is a number that can be watched rather than a label that can be argued with.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

// Test-reach hub split: the main-DB counter is lib/mainloop-block-coverage.js's, and
// the block-evidence readers now live in lib/mainloop-reporting.js.
const { recordMainDbCall } = require('../lib/mainloop-block-coverage');
const {
  buildEventLoopBlockEvidence,
  captureEventLoopEvidenceBaseline,
} = require('../lib/mainloop-reporting');

const HOST = { freeBytes: 8e9, totalBytes: 64e9, loadAvg: [58, 40, 40], cores: 16 };
const QUIET_HOST = { freeBytes: 8e9, totalBytes: 64e9, loadAvg: [14, 14, 14], cores: 16 };

describe('off-CPU residue accounting', () => {
  it('names the unexplained off-CPU time of the 1005ms/21%-CPU block', () => {
    const evidence = buildEventLoopBlockEvidence({}, {}, {
      blockedMs: 1005,
      mainThreadCpuDeltaMs: 214,
      processCpuDeltaMs: 265,
      memory: {},
      host: QUIET_HOST,
    });

    assert.equal(evidence.offCpuMs, 791);
    assert.equal(evidence.offCpuUnexplainedMs, 791, 'nothing timed explains any of it');
    assert.equal(evidence.offCpuUnexplainedPct, 78.7);
  });

  it('blocking calls we timed are subtracted from the residue', () => {
    const evidence = buildEventLoopBlockEvidence(
      { syncIoMs: 0, syncIoCalls: 0, mainDbMs: 0, mainDbCalls: 0 },
      { syncIoMs: 300, syncIoCalls: 220, mainDbMs: 200, mainDbCalls: 15 },
      {
        blockedMs: 1000,
        mainThreadCpuDeltaMs: 100,
        processCpuDeltaMs: 150,
        memory: {},
        host: QUIET_HOST,
      },
    );

    assert.equal(evidence.offCpuMs, 900);
    assert.equal(evidence.mainDbMsDelta, 200);
    assert.equal(evidence.mainDbCallsDelta, 15);
    assert.equal(evidence.offCpuUnexplainedMs, 400, '900 off-CPU less 300 fs less 200 db');
  });

  it('the residue never goes negative when timings overlap the block edges', () => {
    const evidence = buildEventLoopBlockEvidence(
      { syncIoMs: 0, mainDbMs: 0 },
      { syncIoMs: 900, mainDbMs: 900 },
      {
        blockedMs: 1000,
        mainThreadCpuDeltaMs: 100,
        processCpuDeltaMs: 150,
        memory: {},
        host: QUIET_HOST,
      },
    );

    assert.equal(evidence.offCpuUnexplainedMs, 0);
    assert.equal(evidence.offCpuUnexplainedPct, 0);
  });

  it('main-thread DB time counts toward main_sync_wait, like fs time', () => {
    // The composer-freeze lane measured 98.8s over 157 blocks of main_sync_wait on
    // SQLite. Synchronous is synchronous: better-sqlite3 is a native call, not an
    // fs.*Sync one, so it needs its own counter to reach the same signal.
    const evidence = buildEventLoopBlockEvidence(
      { syncIoMs: 0, mainDbMs: 0 },
      { syncIoMs: 10, mainDbMs: 700 },
      {
        blockedMs: 1200,
        mainThreadCpuDeltaMs: 140,
        processCpuDeltaMs: 260,
        memory: {},
        host: HOST,
      },
    );

    assert.equal(evidence.signal, 'main_sync_wait');
  });

  it('the baseline carries a monotonic cumulative main-DB counter', () => {
    const before = captureEventLoopEvidenceBaseline();
    assert.equal(typeof before.mainDbMs, 'number');
    assert.equal(typeof before.mainDbCalls, 'number');

    recordMainDbCall(9);
    recordMainDbCall(11);

    const after = captureEventLoopEvidenceBaseline();
    assert.equal(after.mainDbMs - before.mainDbMs, 20);
    assert.equal(after.mainDbCalls - before.mainDbCalls, 2);
  });

  it('a negative or non-finite duration never moves the main-DB counter', () => {
    const before = captureEventLoopEvidenceBaseline();
    recordMainDbCall(-5);
    recordMainDbCall(NaN);
    recordMainDbCall(undefined);
    const after = captureEventLoopEvidenceBaseline();
    assert.equal(after.mainDbMs, before.mainDbMs);
    assert.equal(after.mainDbCalls, before.mainDbCalls);
  });

  it('counter scopes are stated truthfully and do not disturb the residue math', () => {
    // The residue fields above are derived from thread CPU while the paging /
    // fs / context-switch deltas come from process resourceUsage. The scope fields name
    // that boundary; adding them must leave every existing number byte-identical.
    const evidence = buildEventLoopBlockEvidence({}, {}, {
      blockedMs: 1005,
      mainThreadCpuDeltaMs: 214,
      processCpuDeltaMs: 265,
      memory: {},
      host: QUIET_HOST,
    });
    assert.equal(evidence.cpuScope, 'thread');
    assert.equal(evidence.resourceUsageScope, 'process');
    assert.equal(evidence.offCpuMs, 791, 'adding scope fields must not change offCpuMs');
    assert.equal(evidence.offCpuUnexplainedMs, 791);
  });
});

// The watchdog worker measures how much of a
// gap the whole process was suspended; when that is most of the block, the label is the
// suspension itself, not an inference from CPU or run queue.
//
// The incident this comes from: a long block with the
// main thread at 0ms CPU, the process at 0ms CPU, a low load — and a suspension of the same
// length measured by the watchdog. The old ladder called that `off-cpu` (then named `off-cpu-unattributed`),
// i.e. "we don't know", when the process had simply been frozen the whole time.
describe('whole-process suspension attribution', () => {
  it('a block that is entirely measured suspension is process-suspended', () => {
    const evidence = buildEventLoopBlockEvidence({}, {}, {
      blockedMs: 11015,
      mainThreadCpuDeltaMs: 0,
      processCpuDeltaMs: 0,
      suspendedMs: 11015,
      memory: {},
      host: QUIET_HOST,
    });

    assert.equal(evidence.signal, 'process-suspended');
    assert.equal(evidence.suspendedMs, 11015);
  });

  it('without a measured suspension the same block keeps its old label', () => {
    const evidence = buildEventLoopBlockEvidence({}, {}, {
      blockedMs: 11015,
      mainThreadCpuDeltaMs: 0,
      processCpuDeltaMs: 0,
      suspendedMs: 0,
      memory: {},
      host: QUIET_HOST,
    });

    assert.equal(evidence.signal, 'off-cpu');
  });

  it('a block below the 1000ms floor is never relabelled as suspension', () => {
    const evidence = buildEventLoopBlockEvidence({}, {}, {
      blockedMs: 800,
      mainThreadCpuDeltaMs: 0,
      processCpuDeltaMs: 0,
      suspendedMs: 800,
      memory: {},
      host: QUIET_HOST,
    });

    assert.notEqual(evidence.signal, 'process-suspended');
  });

  it('a suspension that is a minority of the block does not relabel it', () => {
    const evidence = buildEventLoopBlockEvidence({}, {}, {
      blockedMs: 4000,
      mainThreadCpuDeltaMs: 0,
      processCpuDeltaMs: 0,
      suspendedMs: 1500,
      memory: {},
      host: QUIET_HOST,
    });

    assert.notEqual(evidence.signal, 'process-suspended');
  });

  it('suspension outranks off-cpu on a loaded host', () => {
    const evidence = buildEventLoopBlockEvidence({}, {}, {
      blockedMs: 3000,
      mainThreadCpuDeltaMs: 0,
      processCpuDeltaMs: 0,
      suspendedMs: 3000,
      memory: {},
      host: HOST,
    });

    assert.equal(evidence.signal, 'process-suspended');
  });
});
