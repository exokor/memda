'use strict';

// Worker-thread wrapper around the shared headless terminal service. The same
// service also runs inside per-session PTY host processes so snapshot,
// approval, and row-extraction behavior stays identical across both paths.

const { parentPort } = require('node:worker_threads');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const { bindHeadlessTerminalService } = require('../lib/headless-term-service');
const { startHostSelfTruthWatchdog } = require('../lib/host-self-truth-watchdog');

const service = bindHeadlessTerminalService({
  postMessage: (msg) => parentPort.postMessage(msg),
});

// This legacy in-process worker runs the SAME bindHeadlessTerminalService
// as the session-host pool process but, until now, had no op-stamp buffer and no
// watchdog, so a wedged op inside it was invisible. Same ordering rationale as the
// pool host's own comment (see lib/host-self-truth-watchdog.js): deferred one tick
// so nested Worker construction never delays this worker's own startup handshake.
// A nested `new Worker()` from inside a worker thread is supported by Node. Its
// `[host-stall]` console.error lines reach this process's stderr (ctm.log) just
// like any other console output from a worker thread -- that is the intended
// output; logTag disambiguates them from the pool host's identically-pid'd lines
// when both happen to run in the same OS process.
setImmediate(() => startHostSelfTruthWatchdog({
  role: 'headless-worker',
  hostId: `headless-worker-${process.pid}`,
  logTag: 'role=headless-worker',
}));

// The census
// found event-loop lag measured nowhere inside this worker (only on main, lib/perf-tracker.js)
// -- report-only, no gate/decision reads this. Every 1,000 ms, if the worst delay this window
// was >= 100 ms, post it and reset; a quiet window posts nothing.
const WORKER_LOOP_LAG_SAMPLE_MS = 1000;
const WORKER_LOOP_LAG_REPORT_THRESHOLD_MS = 100;
const _loopDelayHistogram = monitorEventLoopDelay({ resolution: 20 });
_loopDelayHistogram.enable();
const _workerLoopLagTimer = setInterval(() => {
  const maxMs = _loopDelayHistogram.max / 1e6;
  if (maxMs >= WORKER_LOOP_LAG_REPORT_THRESHOLD_MS) {
    parentPort.postMessage({
      type: 'worker-loop-lag',
      maxMs,
      p99Ms: _loopDelayHistogram.percentile(99) / 1e6,
      opQueueDepth: service.getStats ? (service.getStats().opQueues || 0) : 0,
    });
  }
  _loopDelayHistogram.reset();
}, WORKER_LOOP_LAG_SAMPLE_MS);
if (typeof _workerLoopLagTimer.unref === 'function') _workerLoopLagTimer.unref();

parentPort.on('message', (message) => {
  if (message?.type === 'get-status') {
    parentPort.postMessage({
      type: 'headless-status',
      requestId: String(message.requestId || ''),
      stats: service.getStats(),
    });
    return;
  }
  service.handleMessage(message);
});
