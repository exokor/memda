'use strict';

// Exact accounting for "how much of this event-loop block is actually explained?", split
// out of lib/perf-tracker.js so the classifier there stays a ranking of signals and the
// measurement lives somewhere pure and testable.
//
// Both halves exist because of the same measured failure in production: a block whose own
// recorded sync-I/O covered most of it — yet the classifier fell past every sync/GC/fault rung
// and landed on the host-load rung (the rung renamed `off-cpu`), calling it a host problem.

// Span coverage. The old matcher returned the first single span whose own overlap reached
// the floor, so a block made of many separately-recorded calls — none individually half
// the block — matched nothing and fell through to the load-average branch.
//
// Coverage is the UNION of the overlapping intervals, never their sum: an op wrapper span
// and the sync call nested inside it are the same wall-clock time counted twice, and a sum
// could claim more covered time than the block lasted.
function unionMs(intervals) {
  intervals.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let cursor = -Infinity;
  for (const [lo, hi] of intervals) {
    const from = Math.max(lo, cursor);
    if (hi > from) { total += hi - from; cursor = hi; }
  }
  return total;
}

// `spans` is perf-tracker's ring, oldest-first; it is walked newest-first so that the
// naming rule is unchanged — a single span that covers the block on its own still names
// it, and the largest cumulative contributor names it only when no single span does.
function selectBlockCoverage(spans, { blockStart, blockEnd, minOverlap }) {
  const intervals = [];
  const overlapByName = new Map();
  let named = null;
  let dominant = null;
  let dominantOverlapMs = 0;
  for (let i = spans.length - 1; i >= 0; i--) {
    const span = spans[i];
    if (span.end <= blockStart) break;
    const lo = Math.max(span.start, blockStart);
    const hi = Math.min(span.end, blockEnd);
    if (hi <= lo) continue;
    const overlap = hi - lo;
    intervals.push([lo, hi]);
    if (!named && overlap >= minOverlap) named = span;
    const byName = (overlapByName.get(span.name) || 0) + overlap;
    overlapByName.set(span.name, byName);
    if (byName > dominantOverlapMs) { dominantOverlapMs = byName; dominant = span; }
  }
  const winner = named || dominant;
  if (!winner) return null;
  const overlapMs = unionMs(intervals);
  if (overlapMs < minOverlap) return null;
  return { ...winner, overlapMs, spanCount: intervals.length, dominantOverlapMs };
}

// Exact, unthresholded synchronous-I/O time. The span ring only admits calls >=
// CTM_SYNC_IO_SPAN_MIN_MS (50ms, rate-capped), which structurally cannot see the dominant
// shape: over one long window a reconciliation job alone made tens of thousands of statSync
// and hundreds of thousands of existsSync calls. A block built entirely
// out of those leaves no span at all.
//
// lib/sync-io-census.js already times every wrapped sync call, so the only thing missing was
// somewhere to add it up. Two increments per call, no syscall, no allocation; differencing
// the cumulative across a block gives the exact syscall time inside it.
let _syncIoCumMs = 0;
let _syncIoCumCalls = 0;

function recordSyncIoCall(ms) {
  const dur = Number(ms);
  if (!Number.isFinite(dur) || dur < 0) return;
  _syncIoCumMs += dur;
  _syncIoCumCalls += 1;
}

// The same treatment for the other synchronous sink on the main thread. better-sqlite3 is
// a native call, not an fs.*Sync one, so the sync-I/O wrappers never see it; lib/main-db-census.js
// already times every main-thread query, so it feeds this counter from the same place.
let _mainDbCumMs = 0;
let _mainDbCumCalls = 0;

function recordMainDbCall(ms) {
  const dur = Number(ms);
  if (!Number.isFinite(dur) || dur < 0) return;
  _mainDbCumMs += dur;
  _mainDbCumCalls += 1;
}

function syncIoCumulative() {
  return {
    syncIoMs: _syncIoCumMs,
    syncIoCalls: _syncIoCumCalls,
    mainDbMs: _mainDbCumMs,
    mainDbCalls: _mainDbCumCalls,
  };
}

module.exports = { selectBlockCoverage, unionMs, recordSyncIoCall, recordMainDbCall, syncIoCumulative };
