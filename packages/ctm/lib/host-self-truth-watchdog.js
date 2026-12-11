'use strict';

// A blocked main
// thread cannot observe itself. A worker_thread reads a SharedArrayBuffer the
// caller stamps BEFORE every headless-term op, so an operator can see which op
// wedged a host/worker even while its event loop never yields. No env flags --
// always on wherever this is called; thresholds are named constants, not
// tunables.
//
// Worker half: extracted verbatim from workers/session-host-pool-process.js
// so the legacy in-process headless worker thread (workers/headless-term-worker.js)
// can wire the SAME op-stamp buffer + watchdog instead of leaving a wedged op
// inside it invisible.

const path = require('path');
const os = require('os');
const { Worker } = require('worker_threads');
const { workerOptions } = require('@memda/shared/worker-heap-options');
const { setOpStampBuffer } = require('./headless-term-service');
const { hostStallFilePath } = require('./host-registry');
const { getDataDir } = require('./data-dir');
const { stallInstance, stallLogPath, stallPort } = require('./mainloop-stall-row');

const HOST_WATCHDOG_INTERVAL_MS = 100;
const HOST_WATCHDOG_THRESHOLD_MS = 500;
const HOST_WATCHDOG_RECORD_MS = 2000;
// Index into this table IS the opCode stamped in shared slot 3 (0 = 'none', kept
// as an explicit table entry so opTable[opCode] never needs an offset on either
// side -- see headless-term-service.js's _opCode / watchdog-worker.js's opName).
const HOST_WATCHDOG_OP_TABLE = [
  'none', 'create', 'feed', 'note-input', 'recheck', 'verify-start', 'verify-end',
  'resize', 'set-emit-clamp', 'ack', 'frame-receipt', 'nack', 'client-detached',
  'client-attached', 'keyframe-req', 'frame-undeliverable', 'restore-applied',
  'set-viewing', 'serialize', 'fingerprint', 'getText', 'getTextFull',
  'getViewportText', 'composer-probe', 'getRows', 'reset', 'flush-archive',
  'mirror-status', 'mirrors-report', 'trim-mirrors', 'flush-tail', 'destroy',
  'painted-read', 'drop-painted',
  // Appended ONLY -- an entry's index IS its opCode, so
  // reordering or removing any of the rows above would relabel every stamp a
  // still-running host writes. These three were missing and stamped as 'none'.
  'serialize-bootstrap', 'painted-seal', 'painted-reopen',
];

function _hostCpuUsageMs() {
  const usage = process.cpuUsage();
  return Math.round((usage.user + usage.system) / 1000);
}

// role/hostId identify the caller in the stall file + jsonl record (role is
// stamped into watchdog-worker.js's workerData.role and echoed verbatim into
// both; hostId names the stall file via hostStallFilePath). logTag is an
// optional suffix appended to the console.error lines only -- callers that
// share a process.pid with another running watchdog (e.g. a worker thread
// nested inside another worker thread) can pass one to tell their
// `[host-stall]` lines apart in ctm.log; omitting it (the pool host's call)
// keeps that caller's log lines byte-identical to before this extraction.
function startHostSelfTruthWatchdog({ role, hostId, logTag } = {}) {
  try {
    const shared = new SharedArrayBuffer(32);
    const heartbeat = new BigInt64Array(shared);
    setOpStampBuffer(shared, HOST_WATCHDOG_OP_TABLE);
    const stamp = () => {
      Atomics.store(heartbeat, 0, BigInt(Date.now()));
      Atomics.store(heartbeat, 1, BigInt(_hostCpuUsageMs()));
    };
    stamp();
    const stallFilePath = hostStallFilePath(getDataDir(), hostId);
    // A dev or test session host keeps its stall rows under its own data directory
    // instead of the shared ~/.memda/logs, and the row names which instance it was. Both files on
    // this path write JSONL only — session hosts have no db handle and never persist a row.
    const dataDir = getDataDir();
    const instance = stallInstance(process.env);
    const logPath = stallLogPath({ instance, dataDir, logDir: path.join(os.homedir(), '.memda', 'logs') });
    // Name + resourceLimits from sizes.workerHeapMb['hostSelfTruthWatchdog'] (small cap only).
    const worker = new Worker(path.join(__dirname, '..', 'workers', 'watchdog-worker.js'), workerOptions('hostSelfTruthWatchdog', {
      workerData: {
        shared,
        intervalMs: HOST_WATCHDOG_INTERVAL_MS,
        thresholdMs: HOST_WATCHDOG_THRESHOLD_MS,
        recordMs: HOST_WATCHDOG_RECORD_MS,
        pid: process.pid,
        role,
        logPath,
        instance,
        port: stallPort(process.env),
        stallFilePath,
        opTable: HOST_WATCHDOG_OP_TABLE,
      },
    }));
    worker.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'stall-start') {
        console.error(`[host-stall] start pid=${process.pid}${logTag ? ` ${logTag}` : ''} gapMs=${Math.round(msg.gapMs || 0)} op=${msg.op || 'none'} session=${msg.sessionId8 || 'none'}`);
      } else if (msg.type === 'stall-end') {
        console.error(`[host-stall] end pid=${process.pid}${logTag ? ` ${logTag}` : ''} durationMs=${Math.round(msg.durationMs || 0)}`);
      }
    });
    worker.on('error', (err) => {
      console.error(`[host-stall] watchdog worker error: ${err && err.message ? err.message : err}`);
    });
    worker.unref?.();
    const timer = setInterval(stamp, HOST_WATCHDOG_INTERVAL_MS);
    timer.unref?.();
    return {
      shared,
      worker,
      stop() {
        clearInterval(timer);
        try { worker.terminate(); } catch { /* expected: already gone */ }
        setOpStampBuffer(null);
      },
    };
  } catch (err) {
    console.error(`[host-stall] failed to start watchdog: ${err && err.message ? err.message : err}`);
    return null;
  }
}

module.exports = {
  startHostSelfTruthWatchdog,
  HOST_WATCHDOG_INTERVAL_MS,
  HOST_WATCHDOG_THRESHOLD_MS,
  HOST_WATCHDOG_RECORD_MS,
  HOST_WATCHDOG_OP_TABLE,
};
