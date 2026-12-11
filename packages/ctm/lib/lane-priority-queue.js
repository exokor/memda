'use strict';

// Generic two-lane FIFO scheduler shared by every "interactive requests must
// never queue behind background work" spot the layered-resume design touches:
// the launch-plan-pool worker dispatch queue, the lifecycle
// wake-slot admission queue, and the activation-gate queue.
//
// Semantics: push(lane, item) appends to that lane's own FIFO; pop() always
// drains the highest-priority non-empty lane first (arrival order is
// preserved WITHIN a lane, never across lanes). An unrecognized lane name
// falls back to the lowest-priority lane rather than throwing, so a caller
// that forgets to classify a request degrades to "queue behind everything
// real" instead of crashing.
//
// This is intentionally just ordering — no async/await, no I/O, no timers —
// so every caller can unit-test its own dispatch-on-free-slot logic against a
// deterministic queue.

const DEFAULT_LANES = Object.freeze(['interactive', 'background']);

function createLanePriorityQueue({ lanes = DEFAULT_LANES } = {}) {
  const order = lanes.length ? [...lanes] : [...DEFAULT_LANES];
  const fallbackLane = order[order.length - 1];
  const queues = new Map(order.map((lane) => [lane, []]));

  function laneFor(lane) {
    return queues.has(lane) ? lane : fallbackLane;
  }

  function push(lane, item) {
    queues.get(laneFor(lane)).push(item);
  }

  function pop() {
    for (const lane of order) {
      const q = queues.get(lane);
      if (q.length) return q.shift();
    }
    return undefined;
  }

  function peek() {
    for (const lane of order) {
      const q = queues.get(lane);
      if (q.length) return q[0];
    }
    return undefined;
  }

  function size(lane) {
    if (lane === undefined) {
      let total = 0;
      for (const q of queues.values()) total += q.length;
      return total;
    }
    return queues.get(laneFor(lane)).length;
  }

  return {
    push,
    pop,
    peek,
    size,
    isEmpty: () => size() === 0,
    lanes: () => [...order],
  };
}

module.exports = { createLanePriorityQueue, DEFAULT_LANES };
