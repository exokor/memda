'use strict';

// Pure exit classification + the externalStops
// 30-minute ring, extracted out of memda-supervisor.js (file-size lint
// ratchet — see lint/file-size.config.json) so classifying "was this exit a
// crash, or something else entirely" doesn't grow that already-large file.
// No I/O here: memda-supervisor.js owns reading the daemon's shutdown-reason
// file (packages/agent/lib/shutdown-reason.js), journaling, and telemetry; this
// module only makes the classification decision and keeps the rolling
// window of past external-stop decisions.

const EXTERNAL_STOP_WINDOW_MS = 30 * 60 * 1000;

// Priority order matters: spawn_failed (the OS-level spawn itself failed —
// there is no real child to have received a signal) beats exempt_restart
// (a deliberate self-restart code like 75/9) beats external_signal beats
// the crash fallback.
//
// external_signal fires in either of two observed shapes:
//   - code===0, signal===null, and a shutdownReason record for this exact
//     pid exists: the daemon's own shutdown() ran process.exit(0) after
//     recording which signal woke it — the common macOS shape once the
//     signal handlers are installed.
//   - signal is 'SIGTERM' or 'SIGINT' directly: Node reported the
//     terminating signal itself (e.g. the child died before/without its own
//     handler running).
function classifyExit({ code, signal, spawnError, shutdownReason, exemptExitCodes }) {
  if (spawnError) return 'spawn_failed';
  if (exemptExitCodes && exemptExitCodes.has(code)) return 'exempt_restart';
  if (
    (code === 0 && signal == null && shutdownReason != null)
    || signal === 'SIGTERM'
    || signal === 'SIGINT'
  ) {
    return 'external_signal';
  }
  return 'crash';
}

// Bookkeeping ring for "how many external stops landed in the last 30
// minutes" — mirrors memda-restart-accounting.js's prune-on-read pattern.
function createExternalStopsRing({ windowMs = EXTERNAL_STOP_WINDOW_MS } = {}) {
  let history = [];

  function prune(nowMs) {
    history = history.filter((e) => nowMs - e.at < windowMs);
  }

  function record(atMs, { signal, pid } = {}) {
    prune(atMs);
    history.push({ at: atMs, signal: signal || null, pid: pid ?? null });
  }

  function snapshot(nowMs) {
    prune(nowMs);
    const last = history[history.length - 1] || null;
    return {
      windowCount30m: history.length,
      lastSignal: last ? last.signal : null,
      lastAt: last ? new Date(last.at).toISOString() : null,
      lastPid: last ? last.pid : null,
    };
  }

  return { record, snapshot };
}

module.exports = { classifyExit, createExternalStopsRing, EXTERNAL_STOP_WINDOW_MS };
