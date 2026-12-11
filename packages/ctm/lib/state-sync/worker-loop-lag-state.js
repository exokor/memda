'use strict';

// The census
// found the headless worker's own event-loop lag measured nowhere (monitorEventLoopDelay only
// ran on main, lib/perf-tracker.js). workers/headless-term-worker.js samples it every 1s and
// posts a 'worker-loop-lag' message only when the worst delay in that window was >= 100ms; main
// (server.js's headlessWorker.on('message', ...) handler) calls noteWorkerLoopLag(msg) on
// receipt. Report-only: folded into the typing-latency-rollup (getRollupExtras) and into
// /api/diagnostics/perf-summary's headlessWorker section (getWorkerLoopLag) -- nothing reads
// this state back into a decision. One module-scope sample, not per-session: the worker thread
// is shared across sessions, so its loop lag is a single process-wide signal.
let _sample = { maxMs: 0, p99Ms: 0, opQueueDepth: 0, at: 0 };

function noteWorkerLoopLag(msg = {}) {
  _sample = {
    maxMs: Number(msg.maxMs) || 0,
    p99Ms: Number(msg.p99Ms) || 0,
    opQueueDepth: Number(msg.opQueueDepth) || 0,
    at: Date.now(),
  };
}

function getWorkerLoopLag() { return _sample; }

// The server.js worker-message dispatcher calls this once per message; it both
// recognizes and applies a 'worker-loop-lag' message, so the caller needs only one line.
function noteIfWorkerLoopLag(msg = {}) {
  if (msg.type !== 'worker-loop-lag') return false;
  noteWorkerLoopLag(msg);
  return true;
}

// The typing-latency-rollup's getRollupExtras hook, built here (not
// inline in server.js) so server.js only needs a one-line closure. `loadStatus` is the caller's
// already-fetched `_loadPressure.getStatus()` result -- read once by the caller, passed in here,
// never fetched a second time. loadPerCore/elu live under loadStatus.inputs (composePressureVerdict's
// attribution echo), not a `.load` key. ctxSwitchRate now reads load-pressure.js's own
// read-only ctxSwitchRate mirror of the sampled involuntary-context-switch rate.
function buildRollupExtras(loadStatus) {
  const inputs = (loadStatus && loadStatus.inputs) || {};
  return {
    workerLoopMaxMs: _sample.maxMs,
    host: {
      loadPerCore: Number(inputs.loadPerCore) || 0,
      elu: Number(inputs.elu) || 0,
      ctxSwitchRate: Math.max(0, Number(loadStatus && loadStatus.ctxSwitchRate) || 0),
    },
  };
}

module.exports = { noteWorkerLoopLag, getWorkerLoopLag, buildRollupExtras, noteIfWorkerLoopLag };
