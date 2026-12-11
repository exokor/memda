'use strict';

require('@memda/shared/network/external-network-guard').armExternalNetworkGuardFromEnv();

const fs = require('node:fs');
const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');
const { installParentDeathWatch } = require('../lib/parent-death');
const { strFlag, boolFlag } = require('../lib/env-flags');
const { createWedgeCapture, wedgeCaptureConfig, captureMainStack } = require('../lib/main-thread-wedge-capture');
const { readMainThreadEvidence } = require('@memda/shared/platform/main-thread-evidence');
const { livenessFilePath, resolveInstanceTag } = require('../lib/mcp-daemon-liveness');

// This file runs under EITHER transport —
//   - `child_process.fork` (fork mode, the historical/default-off path):
//     `parentPort` is undefined; messages arrive on `process`'s IPC channel
//     via `process.send`/`process.on('message', ...)`.
//   - `worker_threads.Worker` (thread mode, default ON): `parentPort` is a
//     MessagePort; messages arrive via `parentPort.postMessage`/`.on('message', ...)`.
// Same {type: 'heartbeat'|'ready'|'incident'|'close'|'closed'} message
// protocol either way — only the transport underneath differs.
const runtimeData = workerData || {};
const heartbeatMs = Math.max(10, Number(runtimeData.heartbeatMs ?? process.env.MEMDA_WATCHDOG_HEARTBEAT_MS) || 50);
const thresholdMs = Math.max(heartbeatMs * 2, Number(runtimeData.thresholdMs ?? process.env.MEMDA_WATCHDOG_THRESHOLD_MS) || 200);

const transport = parentPort || {
  postMessage(message) {
    if (!process.connected || typeof process.send !== 'function') return;
    try { process.send(message); } catch { /* expected: IPC channel can close between the connected check and the send call; there is no other channel left to report the failure on */ }
  },
  on(event, handler) {
    if (event === 'message') process.on('message', handler);
  },
};

let lastHeartbeatAt = Date.now();
let lastSequence = 0;
let alertedSequence = -1;

function send(message) {
  transport.postMessage(message);
}

// Record a main-thread
// wedge FROM THIS THREAD while it is happening -- the /proc evidence, the JS stack (thread mode
// only, via the main thread's inspector) and both writes all happen here, never on the frozen main
// thread. Options arrive through workerData (thread mode) or the env (fork mode); env numbers are
// clamped by wedgeCaptureConfig, workerData numbers are trusted.
const envWedge = wedgeCaptureConfig(process.env);
const wedgeLogPath = runtimeData.wedgeLogPath || strFlag('MEMDA_WEDGE_LOG_PATH', '') || null;
const wedgeRepoRoot = runtimeData.repoRoot || strFlag('MEMDA_WEDGE_REPO_ROOT', '') || process.cwd();
if (wedgeLogPath) {
  try {
    fs.mkdirSync(path.dirname(wedgeLogPath), { recursive: true });
  } catch {
    /* expected: the perf-incidents directory is created by the incident log too; a failure here only means the worker's own append is a no-op */
  }
}
const wedge = createWedgeCapture({
  config: {
    enabled: runtimeData.wedgeCapture !== undefined ? !!runtimeData.wedgeCapture : envWedge.enabled,
    captureMs: runtimeData.wedgeCaptureMs !== undefined ? Number(runtimeData.wedgeCaptureMs) : envWedge.captureMs,
    stackTimeoutMs: runtimeData.wedgeStackTimeoutMs !== undefined ? Number(runtimeData.wedgeStackTimeoutMs) : envWedge.stackTimeoutMs,
  },
  // Thread mode shares the daemon's pid (main tid == pid); a forked watchdog is its own process,
  // so the daemon it watches is its parent.
  pid: parentPort ? process.pid : process.ppid,
  logPath: wedgeLogPath,
  repoRoot: wedgeRepoRoot,
  // The inspector pause needs a Worker thread's connectToMainThread; in fork mode there is no
  // parentPort, so the record is still written with stack_status:'unavailable'.
  capture: parentPort ? captureMainStack : () => Promise.resolve({ stack: null, stack_status: 'unavailable' }),
});
const wedgeCaptureEnabled = runtimeData.wedgeCapture !== undefined ? !!runtimeData.wedgeCapture : envWedge.enabled;
const wedgeCaptureMs = runtimeData.wedgeCaptureMs !== undefined ? Number(runtimeData.wedgeCaptureMs) : envWedge.captureMs;

// The liveness
// file. It is written HERE, from the watchdog WORKER thread, once a second -- never from the main
// thread -- so a main thread frozen in kernel I/O still leaves a fresh record naming its lateness,
// which the stdio proxy reads to say WHY a tool call timed out. The daemon it watches is this
// process in thread mode (main tid == pid) and its parent in fork mode, exactly as `wedge.pid`.
const watchPid = parentPort ? process.pid : process.ppid;
const livenessEnabled = boolFlag('MEMDA_LIVENESS_FILE', true);
const LIVENESS_WRITE_MS = 1000;
const instanceTag = resolveInstanceTag(process.env);
const livenessPath = runtimeData.livenessPath || strFlag('MEMDA_LIVENESS_PATH', '') || livenessFilePath(process.env);
// The Linux state is read from /proc only while a wedge is open (lateness >= the wedge threshold),
// and cached for the episode so the once-a-second writer does not re-read /proc every second.
let linuxStateCache = null;

function writeLiveness(nowMs) {
  if (!livenessEnabled || !livenessPath) return;
  const latenessMs = nowMs - lastHeartbeatAt;
  const wedgeOpen = wedgeCaptureEnabled && latenessMs >= wedgeCaptureMs;
  let linuxState = null;
  if (wedgeOpen) {
    if (linuxStateCache === null) {
      try {
        linuxStateCache = (readMainThreadEvidence(watchPid) || {}).state || null;
      } catch {
        // expected: the /proc evidence read is best-effort; a failure leaves linux_state null and
        // must never break the once-a-second liveness write itself.
        linuxStateCache = null;
      }
    }
    linuxState = linuxStateCache;
  } else {
    linuxStateCache = null;
  }
  const record = {
    schema: 1,
    pid: watchPid,
    instance: instanceTag,
    written_at: new Date(nowMs).toISOString(),
    main_last_heartbeat_at: new Date(lastHeartbeatAt).toISOString(),
    main_lateness_ms: latenessMs,
    wedge_open: !!wedgeOpen,
    linux_state: linuxState,
  };
  const tmp = `${livenessPath}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(livenessPath), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(record));
    fs.renameSync(tmp, livenessPath);
  } catch {
    /* expected: the liveness write is best-effort telemetry; a full/read-only run dir must not kill the watchdog interval */
  }
}

let livenessTimer = null;
if (livenessEnabled) {
  try {
    writeLiveness(Date.now()); // seed the file immediately; the first interval tick is 1 s away
  } catch {
    /* expected: the immediate seed is best-effort, identical to the interval write above */
  }
  livenessTimer = setInterval(() => {
    try {
      writeLiveness(Date.now());
    } catch {
      /* expected: a throwing writeLiveness cannot happen (it is total), but a surprise here must not stop the watchdog */
    }
  }, LIVENESS_WRITE_MS);
  livenessTimer.unref?.();
}

const timer = setInterval(() => {
  const now = Date.now();
  const latenessMs = now - lastHeartbeatAt;
  // Evaluated on EVERY tick, before the incident early-return: a wedge that never lifts still
  // gets its record written from the worker thread.
  wedge.onTick(latenessMs, lastHeartbeatAt, lastSequence);
  if (latenessMs < thresholdMs || alertedSequence === lastSequence) return;
  alertedSequence = lastSequence;
  send({
    type: 'incident',
    observed_at: new Date(now).toISOString(),
    lateness_ms: latenessMs,
    last_heartbeat_at: new Date(lastHeartbeatAt).toISOString(),
    sequence: lastSequence,
    watcher_pid: process.pid,
  });
}, heartbeatMs);
timer.unref?.();

transport.on('message', (message) => {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'heartbeat') {
    lastHeartbeatAt = Date.now();
    lastSequence = Number(message.sequence) || lastSequence + 1;
    alertedSequence = -1;
    // The wedge episode ends here: a fresh capture is allowed after the next wedge.
    wedge.onHeartbeat();
    // A fresh heartbeat ends any open wedge episode, so the cached Linux state is re-read only
    // when the next wedge opens.
    linuxStateCache = null;
    return;
  }
  if (message.type === 'close') {
    parentDeathWatch.stop();
    clearInterval(timer);
    if (livenessTimer) clearInterval(livenessTimer);
    send({ type: 'closed' });
    // Release the transport so the worker's loop can drain and the thread
    // exits (a live 'message' listener on parentPort otherwise keeps it alive
    // after close). Posted messages ('closed') are still delivered.
    setImmediate(() => (parentPort ? parentPort.close() : process.disconnect?.()));
  }
});

// No DB handle here; the backstop just needs to stop the heartbeat timer and
// exit so an orphaned watchdog doesn't keep polling forever. A worker_thread
// cannot outlive its owning process (it has no PID of its own to orphan), so
// the backstop is a no-op in thread mode — `installParentDeathWatch` already
// no-ops itself when there is no `process.send` IPC channel, but we also
// skip installing it entirely here to avoid the ppid-poll setInterval it
// would otherwise arm.
const parentDeathWatch = !parentPort
  ? installParentDeathWatch({
    label: 'event-loop-watchdog',
    onShutdown: () => { clearInterval(timer); if (livenessTimer) clearInterval(livenessTimer); },
  })
  : { installed: false, stop() {} };

send({ type: 'ready', pid: process.pid, heartbeat_ms: heartbeatMs, threshold_ms: thresholdMs });
