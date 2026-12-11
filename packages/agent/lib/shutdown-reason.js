'use strict';

// The daemon-side half of "exit truth" — a
// one-shot breadcrumb naming WHICH signal is driving this shutdown, written
// synchronously before any drain stage runs (see agent.js's shutdown()).
//
// The supervisor (packages/ctm/lib/memda-supervisor.js) reads this
// file, keyed by pid, to tell a supervisor-external SIGTERM/SIGINT (e.g. a
// laptop-sleep signal, `killall node`, macOS AppNap) apart from an actual
// crash — see classifyExit() there. Both sides resolve the SAME directory
// via MEMDA_LIVE_DATA_DIR (see packages/agent/lib/boot-preflight.js's
// defaultLiveDataDir and memda-supervisor.js's spawnMemda()/memdaLiveDataDir()).
//
// Deliberately node-core-only (fs/path), no dependency on the rest of
// agent.js's require wall, so it can be called as the very first statement
// of the shutdown handler without risk of itself becoming a new failure
// source mid-shutdown.

const fs = require('fs');
const path = require('path');

function shutdownReasonPath(liveDataDir) {
  return path.join(liveDataDir, 'memda-shutdown-reason.json');
}

// Best-effort, synchronous. Must never block or delay the shutdown it is
// annotating — any failure (read-only fs, missing dir that can't be
// created, ...) is swallowed.
function writeShutdownReason({ pid, signal, at }, liveDataDir) {
  try {
    const filePath = shutdownReasonPath(liveDataDir);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({ pid, signal, at }));
  } catch { /* expected: must never block exit */ }
}

// One-shot read: a hit, a stale record, or an other-pid record all consume
// (unlink) the file so nothing lingers to be misread by a later, unrelated
// exit. Returns the parsed { pid, signal, at } record only on a genuine
// hit; null in every other case (missing, unparseable, wrong pid, stale).
function readShutdownReason(liveDataDir, { pid, maxAgeMs = 120000, nowMs = Date.now() } = {}) {
  const filePath = shutdownReasonPath(liveDataDir);
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    // expected: no file (nothing wrote a reason, or a prior read already
    // consumed it) — nothing to unlink, nothing to report.
    return null;
  }

  let record = null;
  try {
    record = JSON.parse(raw);
  } catch { /* expected: falls through to the unlink-and-return-null path below via record staying null */ }

  if (!record || typeof record !== 'object' || record.pid !== pid) {
    try { fs.unlinkSync(filePath); } catch { /* expected: best-effort cleanup of an unparseable/other-pid record; a failed unlink is unobservable to the caller */ }
    return null;
  }

  const atMs = Date.parse(record.at);
  if (!Number.isFinite(atMs) || nowMs - atMs > maxAgeMs) {
    try { fs.unlinkSync(filePath); } catch { /* expected: best-effort cleanup of a stale record; a failed unlink is unobservable to the caller */ }
    return null;
  }

  try { fs.unlinkSync(filePath); } catch { /* expected: one-shot read consumes the file even if the unlink itself fails; the caller already has the parsed record */ }
  return record;
}

module.exports = { shutdownReasonPath, writeShutdownReason, readShutdownReason };
