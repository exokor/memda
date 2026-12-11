'use strict';

// This is the
// low-over-signalled probe that workers/db-owner-worker.js _pump() calls after dequeuing a `low`
// task. The work signal counts requests the main thread has issued, including ones that have not
// reached the queue's lanes yet, so a signalled total above the queue's own ready high/urgent
// depth means a `low` task was dispatched while higher-priority work was waiting.
// A factory with no worker globals, so the decision and its 10 s emit window are unit-testable
// without spawning the worker thread; read-only — it never reorders dispatch.
const DISPATCH_PROBE_WINDOW_MS = 10 * 1000;
function createLowOverSignalledProbe({ windowMs = DISPATCH_PROBE_WINDOW_MS, log = (line) => console.log(line) } = {}) {
  let lastEmitAt = 0;
  let suppressed = 0;
  return function observeLowDispatch({ op, snapshot, queuedUrgent = 0, queuedHigh = 0, at = Date.now() }) {
    if (!snapshot) return null;
    const signalledHigh = Number(snapshot.interactivePending || 0);
    const signalledUrgent = Number(snapshot.urgentPending || 0);
    if (signalledHigh + signalledUrgent <= Number(queuedUrgent || 0) + Number(queuedHigh || 0)) return null;
    if (lastEmitAt && at - lastEmitAt < windowMs) {
      suppressed += 1;
      return null;
    }
    const line = `[db-owner-dispatch] low-over-signalled op=${op} signalledHigh=${signalledHigh} signalledUrgent=${signalledUrgent} `
      + `queuedHigh=${Number(queuedHigh || 0)} queuedUrgent=${Number(queuedUrgent || 0)} suppressed=${suppressed}`;
    lastEmitAt = at;
    suppressed = 0;
    try { log(line); } catch { /* expected: a throwing injected log must not break dispatch */ }
    return line;
  };
}

module.exports = { DISPATCH_PROBE_WINDOW_MS, createLowOverSignalledProbe };
