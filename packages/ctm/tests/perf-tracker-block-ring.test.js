'use strict';

// The SECOND,
// separate ring of event-loop blocks that every non-sleep block feeds — not just the `(unknown)`
// subset _recentBlocks keeps — plus the overlap accessor an upload handler uses to attribute its
// own wall-clock span to host stalls.
//
// Hermetic and timer-free: recordEventLoopBlock is driven directly (same seam
// tests/perf-tracker.test.js already uses) and the ring is cleared through the existing
// getEventLoopStats({ reset: true }) path the module already resets on.

const test = require('node:test');
const assert = require('node:assert/strict');

const perfTracker = require('../lib/perf-tracker');

function resetRing() { perfTracker.getEventLoopStats({ reset: true }); }

test('ring keeps exactly _EVENT_LOOP_BLOCK_RING_MAX entries and drops the oldest', () => {
  resetRing();
  try {
    assert.equal(perfTracker._EVENT_LOOP_BLOCK_RING_MAX, 64);
    for (let i = 1; i <= 70; i++) {
      perfTracker.recordEventLoopBlock(`op-${i}`, 10, { evidence: { signal: `sig-${i}` } });
    }
    const ring = perfTracker.getRecentEventLoopBlocks();
    assert.equal(ring.length, 64, 'the ring is capped at 64 entries');
    // The first six pushes (op-1..op-6) fell off; the oldest survivor is op-7.
    assert.equal(ring[0].signal, 'sig-7');
    assert.equal(ring[ring.length - 1].signal, 'sig-70');
    assert.equal(ring[0].ms, 10);
  } finally { resetRing(); }
});

test('getRecentEventLoopBlocks returns oldest → newest and honours sinceMs', () => {
  resetRing();
  try {
    perfTracker.recordEventLoopBlock('a', 10, { evidence: { signal: 'a' } });
    const first = perfTracker.getRecentEventLoopBlocks()[0];
    perfTracker.recordEventLoopBlock('b', 10, { evidence: { signal: 'b' } });
    const all = perfTracker.getRecentEventLoopBlocks();
    assert.deepEqual(all.map(entry => entry.signal), ['a', 'b'], 'oldest first');
    const since = perfTracker.getRecentEventLoopBlocks({ sinceMs: first.at });
    assert.deepEqual(since.map(entry => entry.signal), ['a', 'b'], 'a block ending at exactly sinceMs is included');
    const last = all[all.length - 1];
    // Both pushes may land in the same millisecond, so state this as a property of the filter
    // rather than a fixed count: a cutoff at the newest end timestamp keeps a contiguous
    // newest-suffix that always includes the newest block, and a cutoff one ms later keeps nothing.
    const sinceNewest = perfTracker.getRecentEventLoopBlocks({ sinceMs: last.at });
    assert.equal(sinceNewest[sinceNewest.length - 1].signal, 'b',
      'the newest block is never filtered out by its own end timestamp');
    assert.deepEqual(sinceNewest, all.slice(all.length - sinceNewest.length),
      'the filtered list is a contiguous newest-suffix of the ring');
    assert.deepEqual(perfTracker.getRecentEventLoopBlocks({ sinceMs: last.at + 1 }), [],
      'a cutoff after the newest block selects nothing');
    assert.deepEqual(perfTracker.getRecentEventLoopBlocks({ sinceMs: 'nonsense' }).map(entry => entry.signal), ['a', 'b'],
      'a non-numeric cutoff degrades to the whole ring');
  } finally { resetRing(); }
});

test('a block missing evidence.signal is recorded as uncaptured', () => {
  resetRing();
  try {
    perfTracker.recordEventLoopBlock('pty:processData', 25, {});
    const ring = perfTracker.getRecentEventLoopBlocks();
    assert.equal(ring.length, 1);
    assert.equal(ring[0].signal, 'uncaptured');
  } finally { resetRing(); }
});

test('a suspected sleep block never enters the ring', () => {
  resetRing();
  try {
    perfTracker.recordEventLoopBlock('op', 10, { evidence: { signal: 'real' } });
    // Either form of the sleep classification must be excluded: the env-derived threshold and the
    // explicit suspectedSleep flag the lag detector passes for a wall-clock gap.
    perfTracker.recordEventLoopBlock('op', perfTracker.SLEEP_BLOCK_MS + 1, { evidence: { signal: 'slept' } });
    perfTracker.recordEventLoopBlock('op', 30_000, { suspectedSleep: true, evidence: { signal: 'flagged' } });
    const ring = perfTracker.getRecentEventLoopBlocks();
    assert.deepEqual(ring.map(entry => entry.signal), ['real'], 'only the real block is in the ring');
  } finally { resetRing(); }
});

test('eventLoopBlockOverlap sums overlapping blocks and clips partial edges', () => {
  resetRing();
  try {
    // Entries record `at = Date.now()` at detection with a backward `ms` span, so everything below
    // is expressed relative to the recorded entries (no timers, no wall-clock sleep).
    perfTracker.recordEventLoopBlock('a', 100, { evidence: { signal: 'main_cpu' } });
    perfTracker.recordEventLoopBlock('b', 40, { evidence: { signal: 'gc' } });
    const [a, b] = perfTracker.getRecentEventLoopBlocks();

    // A window that fully contains both blocks sums them exactly (drift-proof: full containment
    // contributes exactly `ms` per block).
    const contained = perfTracker.eventLoopBlockOverlap(Math.min(a.at - a.ms, b.at - b.ms) - 50, Math.max(a.at, b.at) + 50);
    assert.equal(contained.overlapMs, 140, '100 + 40 with both blocks fully inside the window');
    assert.equal(contained.blocks, 2);

    // A window starting 30 ms INTO block A and ending 10 ms BEFORE the ring's last block ends:
    // A's head is clipped (70 of its 100 ms fall inside) and B's tail is clipped (30 of its 40 ms).
    const start = a.at - a.ms + 30;
    const end = b.at - 10;
    const overlap = perfTracker.eventLoopBlockOverlap(start, end);
    assert.equal(overlap.blocks, 2, 'both blocks overlap the window');
    // 100 - 30 (A head) + 40 - 10 (B tail) = 90; tolerate the ≤1 ms Date.now() drift between the
    // two pushes landing in adjacent milliseconds.
    assert.ok(overlap.overlapMs >= 88 && overlap.overlapMs <= 92,
      `partial edges are clipped, not rounded up to the full 140 (got ${overlap.overlapMs})`);
    assert.ok(overlap.overlapMs < contained.overlapMs, 'clipping a window strictly reduces the sum');

    // A window that begins only after every recorded block has ended overlaps nothing — a block is
    // never credited to a request that started later.
    const after = perfTracker.eventLoopBlockOverlap(Math.max(a.at, b.at) + 10, Math.max(a.at, b.at) + 100);
    assert.deepEqual(after, { overlapMs: 0, dominantSignal: '', blocks: 0 });
  } finally { resetRing(); }
});

test('dominantSignal is the largest overlapping block signal, empty when nothing overlaps', () => {
  resetRing();
  try {
    assert.deepEqual(perfTracker.eventLoopBlockOverlap(Date.now() - 1000, Date.now()),
      { overlapMs: 0, dominantSignal: '', blocks: 0 }, 'an empty ring overlaps nothing');
    perfTracker.recordEventLoopBlock('small', 20, { evidence: { signal: 'gc' } });
    perfTracker.recordEventLoopBlock('big', 500, { evidence: { signal: 'main_sync_wait' } });
    const [small, big] = perfTracker.getRecentEventLoopBlocks();
    // A span wide enough to contain both blocks: the sum is exact (full containment contributes `ms`).
    const span = { start: Math.min(small.at - small.ms, big.at - big.ms) - 5, end: Math.max(small.at, big.at) + 5 };
    const overlap = perfTracker.eventLoopBlockOverlap(span.start, span.end);
    assert.equal(overlap.blocks, 2);
    assert.equal(overlap.overlapMs, small.ms + big.ms, '20 + 500, both fully contained');
    assert.equal(overlap.dominantSignal, 'main_sync_wait', 'the biggest overlapping block names the stall');
    // Narrow the span so the 20 ms block is entirely excluded — the dominant signal must follow
    // whichever block overlaps the window, not whichever is largest in the ring.
    const bigOnly = perfTracker.eventLoopBlockOverlap(big.at - big.ms, small.at - small.ms - 1);
    assert.equal(bigOnly.blocks, 1, 'the nested small block starts after this window ends');
    assert.equal(bigOnly.dominantSignal, 'main_sync_wait');
    assert.ok(bigOnly.overlapMs < big.ms, 'the 500 ms block is clipped by the window, not counted whole');
    // A span entirely before the ring's first block overlaps nothing.
    const before = perfTracker.eventLoopBlockOverlap(span.start - 10_000, span.start - 5_000);
    assert.deepEqual(before, { overlapMs: 0, dominantSignal: '', blocks: 0 });
    // Inverted/garbage input is reported as no overlap rather than a negative sum.
    assert.deepEqual(perfTracker.eventLoopBlockOverlap(span.end, span.start),
      { overlapMs: 0, dominantSignal: '', blocks: 0 });
    assert.deepEqual(perfTracker.eventLoopBlockOverlap(undefined, undefined),
      { overlapMs: 0, dominantSignal: '', blocks: 0 });
  } finally { resetRing(); }
});

test('the existing reset path clears the overlap ring too', () => {
  resetRing();
  perfTracker.recordEventLoopBlock('op', 50, { evidence: { signal: 'main_cpu' } });
  assert.equal(perfTracker.getRecentEventLoopBlocks().length, 1);
  perfTracker.getEventLoopStats({ reset: true });
  assert.deepEqual(perfTracker.getRecentEventLoopBlocks(), []);
  assert.deepEqual(perfTracker.eventLoopBlockOverlap(Date.now() - 5000, Date.now()),
    { overlapMs: 0, dominantSignal: '', blocks: 0 });
});
