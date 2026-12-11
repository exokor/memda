'use strict';

// Liveness heartbeat. CTM's supervisor used to treat a failed MCP tool
// call (memda_memory_status, exercised through admission control + a 5000ms
// tool budget) as proof the daemon was dead. A daemon that is up but
// legitimately busy (e.g. initialIngest right after boot) fails that probe
// and gets SIGTERM'd — a self-inflicted restart storm. This module gives the
// supervisor a truer liveness signal: a file touched every ~5s from the
// MAIN thread's own timer. A wedged event loop stops advancing this file
// even though the process itself is still alive, which is exactly the
// failure mode a liveness check should catch — and exactly the failure mode
// a busy-but-healthy daemon does NOT exhibit.
//
// Both Memda (writer) and the CTM supervisor (reader) derive the same path
// independently from MEMDA_INSTANCE_TAG (set by the supervisor on spawn) so
// no cross-process handshake is required.

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_INTERVAL_MS = 5000;

function heartbeatTag(env = process.env) {
  return env.MEMDA_INSTANCE_TAG || String(env.MEMDA_PORT || 'primary');
}

function heartbeatFilePath(env = process.env) {
  return path.join(os.homedir(), '.memda', 'run', `memda-heartbeat-${heartbeatTag(env)}`);
}

let _warnedTouchFailureOnce = false;

function touchHeartbeat(filePath = heartbeatFilePath()) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    // Content is diagnostic only — the supervisor reads mtime, not the body.
    fs.writeFileSync(filePath, `${process.pid}\n${Date.now()}\n`);
    return true;
  } catch (err) {
    // Otherwise a writer-side failure (e.g. a read-only/missing ~/.memda, disk
    // full) is silent forever and the supervisor just sees "stale" with no clue why.
    if (!_warnedTouchFailureOnce) {
      _warnedTouchFailureOnce = true;
      console.warn(`[memda] liveness heartbeat touch failed for ${filePath} (${err?.code || 'unknown'}): ${err?.message || err}`);
    }
    return false;
  }
}

// process-wide "we are tearing down" flag. agent.js's teardown
// sequence sets this at entry, BEFORE any drain stage runs, so /healthz
// (server.js) can flip readiness off immediately instead of only after the
// (now up-to-15s) staged drains finish. Module-scoped rather than routed
// through brain/scheduler state because it must stay readable even if later
// drain stages (DB close, etc.) are mid-failure.
let _shuttingDown = false;

function markShuttingDown() {
  _shuttingDown = true;
}

function isShuttingDown() {
  return _shuttingDown;
}

let _activeHeartbeatPath = null;

// Starts the MAIN-THREAD interval that touches the heartbeat file. Must be
// called from the process whose event loop we want to prove is alive — never
// from a worker thread, or a wedged main loop would stay "alive" by proxy.
// Returns a stop() function (tests + graceful shutdown).
function startLivenessHeartbeat({ intervalMs = DEFAULT_INTERVAL_MS, filePath = heartbeatFilePath() } = {}) {
  _activeHeartbeatPath = filePath;
  touchHeartbeat(filePath);
  const timer = setInterval(() => touchHeartbeat(filePath), Math.max(250, Number(intervalMs) || DEFAULT_INTERVAL_MS));
  if (typeof timer.unref === 'function') timer.unref();
  return () => {
    clearInterval(timer);
    if (_activeHeartbeatPath === filePath) _activeHeartbeatPath = null;
  };
}

// A synchronous boot step (brain migration 89's backfill over a large live table) blocks the
// interval above for longer than CTM's 90 s liveness bound; calling this between its batches
// proves progress. A no-op unless THIS process started the heartbeat, so a test or CLI that
// runs migrations can never freshen the primary daemon's file and mask a real wedge.
function pulseLivenessHeartbeat() {
  return _activeHeartbeatPath ? touchHeartbeat(_activeHeartbeatPath) : false;
}

// Async on purpose: /healthz runs inside server.js's foreground-contract
// request wrapper, which flags synchronous fs calls as tripwire violations
// (see lib/foreground-contract.js installSyncTripwires). fs.promises.stat
// keeps the read off that ledger entirely. Resolves to null if the file is
// missing/unreadable.
async function readLivenessHeartbeatAgeMs(filePath = heartbeatFilePath()) {
  try {
    const stat = await fs.promises.stat(filePath);
    return Math.max(0, Date.now() - stat.mtimeMs);
  } catch {
    return null;
  }
}

module.exports = {
  DEFAULT_INTERVAL_MS,
  heartbeatFilePath,
  heartbeatTag,
  isShuttingDown,
  markShuttingDown,
  pulseLivenessHeartbeat,
  readLivenessHeartbeatAgeMs,
  startLivenessHeartbeat,
  touchHeartbeat,
};
