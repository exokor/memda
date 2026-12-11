'use strict';

// Restart-breadcrumb journal, memda daemon (READ) side. The
// supervisor (packages/ctm/lib/memda-supervisor.js) is the only
// writer; this module only ever reads the tail of the file, at boot, to
// answer "why was I restarted".
//
// Rather than independently re-deriving the
// path from a homedir + tag formula that could silently drift from the
// supervisor's own (now canonical-path-aware, see
// lib/ctm-boot-lifecycle.js's isPrimaryInstance()) write-side logic, the
// supervisor now passes the EXACT path it wrote/will write to as
// MEMDA_LIFECYCLE_JOURNAL_PATH on the child's env (see spawnMemda()'s
// childEnv). This makes write/read coherence structural instead of
// convention: whatever the supervisor decides — primary, dev, test, a
// future gating change — the daemon reads the SAME file, no matter what.
// The homedir+tag derivation below is kept ONLY as a fallback for the
// (should-be-rare) case the env var is absent — e.g. a hand-run agent.js
// outside the supervisor's spawn — and still mirrors the heartbeat file's
// tag formula for that fallback case.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { heartbeatTag } = require('./process-liveness');

function lifecycleJournalPath(env = process.env) {
  if (env.MEMDA_LIFECYCLE_JOURNAL_PATH) return env.MEMDA_LIFECYCLE_JOURNAL_PATH;
  return path.join(os.homedir(), '.memda', 'logs', `memda-lifecycle-${heartbeatTag(env)}.jsonl`);
}

// Cheap "read the last relevant line" for a boot-time check — reads only a
// bounded tail of the file (the journal can grow up to its 8 MiB rotation cap
// on the writer side), never the whole thing.
//
// FINAL-REVIEW FIX: in every real supervised restart the WRITER appends its
// own `spawn` line (and, moments later, `ready`) AFTER the predecessor's
// terminal `exit`/`kill` line and BEFORE this daemon boots — so the literal
// last line on disk is always OUR OWN `spawn` record, and a naive
// last-line read made the breadcrumb permanently silent in production.
// Scan the tail backward, skipping records that describe the CURRENT
// launch (`spawn`, `ready`), and return the most recent terminal event
// (`exit`, `kill`, `api_stop`, ...). Returns null if the file is
// missing/empty/unparseable or the tail holds no non-launch record.
const CURRENT_LAUNCH_EVENTS = new Set(['spawn', 'ready']);

function readLastLifecycleLine(filePath, { tailBytes = 8192 } = {}) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.fstatSync(fd).size;
    if (size === 0) return null;
    const readSize = Math.min(size, Math.max(256, Number(tailBytes) || 8192));
    const buffer = Buffer.alloc(readSize);
    fs.readSync(fd, buffer, 0, readSize, size - readSize);
    const lines = buffer.toString('utf8').split('\n').map((line) => line.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      let record;
      try {
        record = JSON.parse(lines[i]);
      } catch {
        // A truncated/corrupt line (e.g. the oldest, cut by the bounded tail
        // read, or a partial write) — skip it and keep scanning backward.
        continue;
      }
      if (record && CURRENT_LAUNCH_EVENTS.has(record.event)) continue;
      return record ?? null;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd != null) {
      try { fs.closeSync(fd); } catch { /* expected: the read at line 55 already completed before this close runs, so a closeSync failure here cannot affect the parsed result — only a resource-cleanup step, not the read outcome */ }
    }
  }
}

// A predecessor record is worth a boot-time breadcrumb only when it
// describes a non-clean end:
//   - `kill`: the supervisor force-killed the previous instance (recovery,
//     api_restart, ...). These never get a matching `exit` line — the
//     supervisor's own intentionallyStopped flag suppresses it, see
//     handleChildFailure() in memda-supervisor.js — so `kill` IS the last
//     line on disk for that shutdown.
//   - `exit` with a nonzero code or a signal: an actual crash.
// Clean transitions (api_stop, api_start, spawn, ready, or an `exit` with
// code 0/no signal) are silent — nothing worth reporting.
// An `exit_kind: 'external_signal'` record is breadcrumb-
// worthy even in the code:0/signal:null shape (the daemon's own shutdown()
// ran process.exit(0) after recording the signal that woke it) — that shape
// would otherwise satisfy neither hasNonzeroCode nor hasSignal below and be
// mistaken for a clean, silent exit. A plain exit 0 record with no
// exit_kind still falls through to the ordinary check and stays silent.
function isNonCleanPredecessor(record) {
  if (!record) return false;
  if (record.event === 'kill') return true;
  if (record.event === 'exit') {
    if (record.exit_kind === 'external_signal') return true;
    const hasNonzeroCode = Number.isFinite(record.exit_code) && record.exit_code !== 0;
    const hasSignal = !!record.signal;
    return hasNonzeroCode || hasSignal;
  }
  return false;
}

// Formats the one-line breadcrumb agent.js logs at boot, or null when the
// predecessor's last transition was clean (or there is no predecessor).
function describeRestartReason(record) {
  if (!isNonCleanPredecessor(record)) return null;
  if (record.event === 'exit' && record.exit_kind === 'external_signal') {
    const pid = record.pid ?? 'unknown';
    const uptimeS = record.uptime_s ?? 'unknown';
    return `stopped by external ${record.signal_received || 'signal'} (prev pid ${pid}, uptime ${uptimeS}s)`;
  }
  const trigger = record.trigger || 'unknown';
  const pid = record.pid ?? 'unknown';
  const exitCode = record.exit_code ?? 'unknown';
  const uptimeS = record.uptime_s ?? 'unknown';
  return `restarted because ${trigger} (prev pid ${pid}, exit code ${exitCode}, uptime ${uptimeS}s)`;
}

module.exports = {
  lifecycleJournalPath,
  readLastLifecycleLine,
  isNonCleanPredecessor,
  describeRestartReason,
};
