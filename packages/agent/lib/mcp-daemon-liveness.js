'use strict';

// A transport timeout must name its cause. The daemon's watchdog WORKER
// THREAD writes a small liveness file once a second (workers/event-loop-watchdog.js)
// while the main thread may be frozen in kernel I/O; this module reads that file (and,
// for the restart case, the supervisor's lifecycle journal) and turns it into ONE of a
// closed set of causes. It is PURE apart from the injected reads: every filesystem and
// process-access call arrives through `readFile` / `readLifecycleTail` / `isPidAlive`,
// so a test never has to touch the real liveness file, journal or /proc.
//
// The file path is resolved here ONCE and shared with the writer (the watchdog worker)
// so write and read cannot drift: `livenessFilePath()` mirrors how the wedge log path
// resolves its data dir (MEMDA_DATA_DIR/CTM_DATA_DIR, else the platform data dir) and
// its instance tag (MEMDA_INSTANCE_TAG, else MEMDA_PORT, else 'primary').

const fs = require('node:fs');
const path = require('node:path');
const { strFlag } = require('./env-flags');
const { getDataDir } = require('./ctm-data-dir');
const { heartbeatTag } = require('./process-liveness');
const { lifecycleJournalPath } = require('./lifecycle-journal');

const DEFAULT_STALE_MS = 5000;
const DEFAULT_STALL_MS = 5000;
// A retry hint for the "the tool did not run" causes; examples show "Retry in 30 s".
const DEFAULT_RETRY_AFTER_MS = 30000;
// The lifecycle journal can grow to its rotation cap; only its tail is ever needed.
const LIFECYCLE_TAIL_BYTES = 64 * 1024;
// The supervisor writes `spawn`/`ready`/`degraded`/`kill`/`exit`/... A last record of `kill`
// (force-killed, no matching exit) or `spawn` (still booting) with no later `ready` means the
// daemon is on its way up or down, not merely absent.
const RESTARTING_EVENTS = new Set(['kill', 'spawn']);

// The instance tag the liveness FILENAME carries — the same formula as the heartbeat file and
// the lifecycle journal (lib/process-liveness.js heartbeatTag), so all three name one instance.
function resolveInstanceTag(env = process.env, instanceTag) {
  if (instanceTag) return String(instanceTag);
  return heartbeatTag(env) || 'primary';
}

// `<data dir>/run`, resolved exactly as agent.js resolves the wedge log's data dir: the
// MEMDA_DATA_DIR/CTM_DATA_DIR override through the env-flags seam (a raw process.env read would be
// a new ratchet pair), else the platform data dir.
function livenessDir() {
  const override = strFlag('MEMDA_DATA_DIR', '') || strFlag('CTM_DATA_DIR', '');
  return path.join(override ? path.resolve(override) : getDataDir(), 'run');
}

// The liveness file the watchdog worker writes and this module reads.
function livenessFilePath(env = process.env, instanceTag) {
  const tag = resolveInstanceTag(env, instanceTag);
  return path.join(livenessDir(env), `memda-liveness-${tag}.json`);
}

// The supervisor's lifecycle journal for this instance (writer: packages/ctm/lib/
// memda-supervisor.js). Reuses lib/lifecycle-journal.js so the read path is the same one the
// daemon already trusts at boot.
function lifecycleFilePath(env = process.env) {
  return lifecycleJournalPath(env);
}

// Best-effort pid liveness: signal 0 never delivers, it only probes. ESRCH => gone; EPERM =>
// alive but owned by another user. Never throws.
function defaultIsPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    return !!error && error.code === 'EPERM';
  }
}

// The bounded tail read (never the whole journal): open, fstat, read the last <= maxBytes. A
// missing/unreadable file returns null (the caller treats that as "no lifecycle signal").
function readTailSync(filePath, maxBytes = LIFECYCLE_TAIL_BYTES) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.fstatSync(fd).size;
    if (size === 0) return '';
    const readSize = Math.min(size, Math.max(256, Number(maxBytes) || LIFECYCLE_TAIL_BYTES));
    const buffer = Buffer.alloc(readSize);
    fs.readSync(fd, buffer, 0, readSize, size - readSize);
    return buffer.toString('utf8');
  } catch {
    // HANDLE: an absent/unreadable journal is a normal state (no supervisor, first boot) — the
    // caller only needs "no restart signal", which null conveys.
    return null;
  } finally {
    if (fd != null) {
      try { fs.closeSync(fd); } catch { /* expected: the bounded read at line 69 already produced the result; a close failure cannot change it and there is no other channel to report on */ }
    }
  }
}

// The LAST parseable record in the bounded tail, or null. Scans backward and skips truncated/
// corrupt lines (the tail cut can split the oldest line).
function lastLifecycleRecord(tail) {
  if (!tail) return null;
  const lines = String(tail).split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      return JSON.parse(line);
    } catch {
      // expected: the oldest line in the bounded tail may be cut mid-record by the read window;
      // skip it and keep scanning backward for the newest complete record.
      continue;
    }
  }
  return null;
}

// "The daemon is restarting": the journal's last record is a kill/spawn with no later ready. A
// missing/unreadable journal is NOT a restart signal (returns false).
function isRestarting(lifecyclePath, readLifecycleTail) {
  if (!lifecyclePath) return false;
  let tail;
  try {
    tail = readLifecycleTail(lifecyclePath);
  } catch {
    // HANDLE: an injected reader that throws is treated as "no journal", never as restarting.
    return false;
  }
  const record = lastLifecycleRecord(tail);
  return !!record && RESTARTING_EVENTS.has(record.event);
}

/**
 * Classify WHY a Memda MCP tool call timed out at the transport layer.
 *
 * @param {object} input
 * @param {string} input.livenessPath        the liveness file
 * @param {string|null} [input.lifecyclePath] the supervisor lifecycle journal
 * @param {number} [input.now]               injected clock, default Date.now()
 * @param {number} [input.staleMs]           liveness older than this => daemon_down, default 5000
 * @param {number} [input.stallMs]           lateness at/above this => main_thread_stalled, default 5000
 * @param {Function} [input.readFile]        injected read of the liveness file, default fs.readFileSync
 * @param {Function} [input.isPidAlive]      injected pid probe, default process.kill(pid, 0)
 * @param {Function} [input.readLifecycleTail] injected bounded journal-tail read, default readTailSync
 * @param {number} [input.retryAfterMs]      retry hint for the "did not run" causes, default 30000
 * @returns {{cause:'main_thread_stalled'|'daemon_down'|'daemon_restarting'|'tool_slow'|'unknown',
 *            stall_ms:number|null, pid:number|null, linux_state:string|null, retry_after_ms:number}}
 */
function classifyTimeoutCause({
  livenessPath,
  lifecyclePath = null,
  now = Date.now(),
  staleMs = DEFAULT_STALE_MS,
  stallMs = DEFAULT_STALL_MS,
  readFile = fs.readFileSync,
  isPidAlive = defaultIsPidAlive,
  readLifecycleTail = readTailSync,
  retryAfterMs = DEFAULT_RETRY_AFTER_MS,
} = {}) {
  let record = null;
  try {
    record = JSON.parse(String(readFile(livenessPath, 'utf8')));
  } catch {
    // HANDLE: an absent/unreadable/corrupt liveness file cannot prove the daemon is down AND
    // cannot show a stall — fall through to restarting/unknown below.
    record = null;
  }

  // A record that parses but is not the expected shape (an array, no integer pid, no parsable written_at)
  // is as unreadable as a corrupt file: it cannot prove the daemon is down, so it is `unknown` too.
  const wellFormed = record && typeof record === 'object' && !Array.isArray(record)
    && Number.isInteger(record.pid) && Number.isFinite(Date.parse(record.written_at));
  if (!wellFormed) {
    // A restarting daemon may have no (or a gone process's) liveness file at all.
    if (isRestarting(lifecyclePath, readLifecycleTail)) {
      return { cause: 'daemon_restarting', stall_ms: null, pid: null, linux_state: null, retry_after_ms: retryAfterMs };
    }
    return { cause: 'unknown', stall_ms: null, pid: null, linux_state: null, retry_after_ms: 0 };
  }

  const pid = Number.isInteger(record.pid) ? record.pid : null;
  const linuxState = typeof record.linux_state === 'string' && record.linux_state ? record.linux_state : null;
  const lateness = Number.isFinite(Number(record.main_lateness_ms)) ? Number(record.main_lateness_ms) : null;
  const writtenAt = Date.parse(record.written_at);
  const age = Number.isFinite(writtenAt) ? now - writtenAt : Infinity;
  const alive = pid != null && !!isPidAlive(pid);
  const fresh = age >= 0 && age <= staleMs;

  if (fresh && alive) {
    if (lateness != null && lateness >= stallMs) {
      return { cause: 'main_thread_stalled', stall_ms: lateness, pid, linux_state: linuxState, retry_after_ms: retryAfterMs };
    }
    return { cause: 'tool_slow', stall_ms: lateness, pid, linux_state: linuxState, retry_after_ms: 0 };
  }

  // Stale file or dead pid: the tool did not run. Distinguish an intentional restart (the journal
  // says kill/spawn with no ready) from a plain absence. Restarting is checked BEFORE down because
  // a restarting daemon's own file is exactly the stale/dead one daemon_down would otherwise claim.
  if (isRestarting(lifecyclePath, readLifecycleTail)) {
    return { cause: 'daemon_restarting', stall_ms: lateness, pid, linux_state: linuxState, retry_after_ms: retryAfterMs };
  }
  return { cause: 'daemon_down', stall_ms: lateness, pid, linux_state: linuxState, retry_after_ms: retryAfterMs };
}

module.exports = {
  classifyTimeoutCause,
  livenessFilePath,
  lifecycleFilePath,
  resolveInstanceTag,
  defaultIsPidAlive,
  readTailSync,
  lastLifecycleRecord,
  DEFAULT_STALE_MS,
  DEFAULT_STALL_MS,
  DEFAULT_RETRY_AFTER_MS,
  LIFECYCLE_TAIL_BYTES,
};
