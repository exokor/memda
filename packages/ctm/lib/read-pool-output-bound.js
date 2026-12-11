'use strict';
const v8 = require('node:v8');

// Enforce a read-pool op's declared byte bound WHILE the result is being built
// instead of materializing the FULL result and checking its serialized size afterward (the
// post-hoc check in workers/read-pool-worker.js _pump()). The post-hoc path let a worker fully
// build — and OOM on — a result it was always going to reject; the incidents this fixes
// (a canonical-agent-events read and a session-timeline summary) both died
// before the after-the-fact check ever ran. Kill switch: CTM_READPOOL_STREAM_BOUNDS (default ON).
const STREAM_BOUNDS_ENABLED = process.env.CTM_READPOOL_STREAM_BOUNDS !== '0';

function outputTooLargeError(op) {
  const error = new Error(`read-pool output exceeds declared byte bound: ${op}`);
  error.code = 'CTM_READ_POOL_OUTPUT_TOO_LARGE';
  return error;
}

// A running, conservative byte estimate charged PER accumulated item — never re-serializes
// the whole result-so-far, only the item just added, so the cost stays proportional to what's
// already been paid to build/read that item. Monotonic: once `bytes` crosses `maxOutputBytes`
// it stays crossed, so the very next charge() throws and the caller must stop accumulating.
function createStreamingByteBound(op, maxOutputBytes) {
  const bound = STREAM_BOUNDS_ENABLED ? Math.max(0, Number(maxOutputBytes) || 0) : 0;
  let bytes = 2; // '[]' '{}' baseline, matches the eventual JSON.stringify shape closely enough
  return {
    get bytes() { return bytes; },
    get enabled() { return bound > 0; },
    // Charges `item` own serialized size against the running total and throws the typed
    // bound error the instant it crosses — call this PER item as it's accumulated (pushed
    // into the result array/map), not once at the end.
    charge(item) {
      if (bound <= 0) return item;
      let itemBytes;
      try { itemBytes = Buffer.byteLength(JSON.stringify(item) ?? '', 'utf8'); }
      catch { itemBytes = 0; }
      bytes += itemBytes + 1; // +1 amortizes the array/object separator
      if (bytes > bound) throw outputTooLargeError(op);
      return item;
    },
  };
}

// A WORKING-SET budget, not an output bound. An op whose RESULT is small but whose
// INTERMEDIATE is big — buildRecentCatalogVariants reads the whole catalog via queryAllSessionsData
// before projecting a bundle — must stop reading before the intermediate outgrows THIS worker's heap,
// independent of the op's declared maxOutputBytes (which only bounds what leaves the worker).
//
// The unit conversion: createStreamingByteBound charges JSON-serialized bytes, while the heap the
// rows actually occupy is larger (object headers, per-field property slots, string overhead).
//
// MEASURED (synthetic corpus in a Worker: several thousand ctm_sessions and agent_sessions rows of
// multi-KB text; queryAllSessionsData iterated with the streaming bound): retained V8 used_heap_size
// growth ran a little above the bytes the bound charged, stable across worker heaps of different
// sizes. Rounded UP for safety.
const WORKING_SET_RATIO = 1.3;
// Keep the bounded working set well under the isolate limit, leaving room for the transient peak
// (the row being built, the result bundle) and for V8's own bookkeeping.
const DEFAULT_WORKING_SET_FRACTION = 0.35;

// The byte total the streaming bound may charge before the caller must stop accumulating, sized to
// THIS isolate's heap: heap_size_limit * fraction / ratio. Read at call time (never cached), so a
// worker pool that changes resourceLimits, and a test that runs under a small heap, each get their
// own budget.
function workingSetBudgetBytes({ fraction = DEFAULT_WORKING_SET_FRACTION, ratio = WORKING_SET_RATIO } = {}) {
  const heapLimit = v8.getHeapStatistics().heap_size_limit;
  const safeRatio = Number.isFinite(ratio) && ratio > 0 ? ratio : WORKING_SET_RATIO;
  const safeFraction = Number.isFinite(fraction) && fraction > 0 ? fraction : DEFAULT_WORKING_SET_FRACTION;
  return Math.floor(heapLimit * safeFraction / safeRatio);
}

module.exports = {
  createStreamingByteBound, outputTooLargeError, STREAM_BOUNDS_ENABLED,
  workingSetBudgetBytes, WORKING_SET_RATIO, DEFAULT_WORKING_SET_FRACTION,
};
