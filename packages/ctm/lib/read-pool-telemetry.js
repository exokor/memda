'use strict';

// Pure telemetry helpers for the read pool (fixed-bucket latency histograms and
// refusal snapshots). Leaf module: it must not require the client.

const HISTOGRAM_EDGES_MS = Object.freeze([1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, Infinity]);
const REFUSAL_LOG_INTERVAL_MS = 10_000;
const REFUSAL_SNAPSHOT_LIMIT = 16;
const REFUSAL_LOG_HOLDER_LIMIT = 12;

function _createHistogram() {
  return { buckets: new Array(HISTOGRAM_EDGES_MS.length).fill(0), count: 0, sum: 0 };
}

function _observe(histogram, ms) {
  const value = Math.max(0, Number(ms) || 0);
  let i = 0;
  while (i < HISTOGRAM_EDGES_MS.length - 1 && value > HISTOGRAM_EDGES_MS[i]) i += 1;
  histogram.buckets[i] += 1;
  histogram.count += 1;
  histogram.sum += value;
}

function _cloneHistogram(histogram) {
  return { buckets: [...histogram.buckets], count: histogram.count, sum: histogram.sum };
}

// Occupied entries whose caller gave up (timeout/abort) while the worker still runs them.
function countGhosts(occupied) {
  let count = 0;
  for (const entry of occupied.values()) if (entry.orphanedAt) count += 1;
  return count;
}

// The worker's oldest occupied entry (insertion-order tie-break, matching the refusal snapshot's own
// loop), or null. Shared by buildRefusalSnapshot and ReadPoolClient.getStatus()'s per-worker rows,
// so "what is this worker running right now" has ONE implementation.
function oldestOccupied(occupied) {
  let oldest = null;
  for (const entry of occupied.values()) {
    if (!oldest || entry.startedAt < oldest.startedAt) oldest = entry;
  }
  return oldest;
}

// A ghost's deadline span: the caller's full timeout (fallbackSpanMs when it had none).
function ghostSpanMs(entry, fallbackSpanMs) {
  return entry.deadline > 0 && entry.enqueuedAt > 0 ? entry.deadline - entry.enqueuedAt : fallbackSpanMs;
}

// The first ghost that has run past max(multiple x its own deadline span, floorMs).
// Stage 1 is (2, 0); stage 2 is (4, ghostTerminateFloorMs).
function findOverdueGhost(occupied, now, fallbackSpanMs, multiple = 2, floorMs = 0) {
  for (const entry of occupied.values()) {
    if (!entry.orphanedAt) continue;
    if (now - entry.startedAt > Math.max(multiple * ghostSpanMs(entry, fallbackSpanMs), floorMs)) return entry;
  }
  return null;
}

function buildRefusalSnapshot({ now, op, requestClass, reason, workers, liveSize, waitersByClass, running, lastEmptyAtInteractive }) {
  let ghosts = 0;
  const perWorker = workers.map((w) => {
    ghosts += countGhosts(w.occupied);
    const oldest = oldestOccupied(w.occupied);
    return {
      index: w.index,
      ready: w.ready,
      retired: w.retired,
      inFlight: w.inFlight,
      currentOp: oldest ? oldest.op : null,
      currentOpAgeMs: oldest ? now - oldest.startedAt : 0,
    };
  });
  const waiting = {
    interactive: waitersByClass.interactive.length,
    service: waitersByClass.service.length,
    batch: waitersByClass.batch.length,
  };
  let oldestWaiterAgeMs = 0;
  for (const list of Object.values(waitersByClass)) {
    for (const waiter of list) oldestWaiterAgeMs = Math.max(oldestWaiterAgeMs, now - waiter.enqueuedAt);
  }
  return {
    at: now,
    op,
    requestClass,
    reason,
    liveSize,
    running,
    waiting,
    perWorker,
    oldestWaiterAgeMs,
    lastEmptyAgeMs: { interactive: waiting.interactive === 0 ? 0 : now - lastEmptyAtInteractive },
    ghosts,
  };
}

function formatRefusalLogLine(snapshot, holderLimit = REFUSAL_LOG_HOLDER_LIMIT) {
  const { running, waiting } = snapshot;
  const holders = snapshot.perWorker
    .filter((w) => w.currentOp)
    .slice(0, holderLimit)
    .map((w) => `${w.currentOp}:${w.currentOpAgeMs}`)
    .join(',');
  return `[read-pool] refused class=${snapshot.requestClass} reason=${snapshot.reason} op=${snapshot.op} live=${snapshot.liveSize} `
    + `running=${running.interactive}/${running.service}/${running.batch} `
    + `waiting=${waiting.interactive}/${waiting.service}/${waiting.batch} `
    + `ghosts=${snapshot.ghosts} holders=${holders}`;
}

module.exports = {
  HISTOGRAM_EDGES_MS,
  REFUSAL_LOG_INTERVAL_MS,
  REFUSAL_SNAPSHOT_LIMIT,
  REFUSAL_LOG_HOLDER_LIMIT,
  _createHistogram,
  _observe,
  _cloneHistogram,
  buildRefusalSnapshot,
  formatRefusalLogLine,
  countGhosts,
  oldestOccupied,
  findOverdueGhost,
  ghostSpanMs,
};
