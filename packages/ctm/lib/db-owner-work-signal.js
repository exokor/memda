'use strict';

const URGENT_CELL = 0;
const INTERACTIVE_CELL = 1;
const CELL_COUNT = 2;

function createWorkSignal(buffer = null) {
  const shared = buffer || new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * CELL_COUNT);
  const view = new Int32Array(shared);
  const cellFor = (lane) => lane === 'urgent' ? URGENT_CELL : INTERACTIVE_CELL;
  return {
    buffer: shared,
    view,
    increment(lane) {
      if (lane !== 'urgent' && lane !== 'high') return;
      Atomics.add(view, cellFor(lane), 1);
    },
    decrement(lane) {
      if (lane !== 'urgent' && lane !== 'high') return;
      const cell = cellFor(lane);
      while (true) {
        const current = Atomics.load(view, cell);
        if (current <= 0) return;
        if (Atomics.compareExchange(view, cell, current, current - 1) === current) return;
      }
    },
    snapshot() {
      return {
        urgentPending: Math.max(0, Atomics.load(view, URGENT_CELL)),
        interactivePending: Math.max(0, Atomics.load(view, INTERACTIVE_CELL)),
      };
    },
  };
}

function shouldYieldToPending(view, {
  bulkElapsedMs = 0,
  minimumSliceMs = Number(process.env.CTM_BULK_MIN_SLICE_MS) || 200,
  interactiveEnabled = process.env.CTM_YIELD_TO_INTERACTIVE !== '0',
} = {}) {
  if (!view) return false;
  if (Atomics.load(view, URGENT_CELL) > 0) return true;
  return interactiveEnabled
    && Number(bulkElapsedMs) >= Math.max(0, Number(minimumSliceMs) || 0)
    && Atomics.load(view, INTERACTIVE_CELL) > 0;
}

module.exports = {
  CELL_COUNT,
  INTERACTIVE_CELL,
  URGENT_CELL,
  createWorkSignal,
  shouldYieldToPending,
};
