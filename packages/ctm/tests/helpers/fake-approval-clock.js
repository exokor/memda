'use strict';

// Fake now/sleep pair for the pty-approval scheduler's injected clock.
// sleep(ms) advances the fake now by ms and
// resolves on a microtask, so a budget-racing case never waits on real time.

function createFakeApprovalClock({ startMs = Date.now() } = {}) {
  let t = startMs;
  return {
    now: () => t,
    sleep: async (ms, value) => { t += Math.max(0, Number(ms) || 0); return value; },
    advance(ms) { t += Math.max(0, Number(ms) || 0); },
  };
}

module.exports = { createFakeApprovalClock };
