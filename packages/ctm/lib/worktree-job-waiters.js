'use strict';

// A New Session with "new worktree" runs a job on the box that owns the repo, then sends the
// create. Learning the job finished only on the client's next fixed-interval poll adds a
// needless delay between "box finished the job" and "create sent".
// `GET /api/worktrees/create-jobs/:id?waitMs=N` instead HOLDS the request until the job's next
// progress write or N ms, so one relay round trip replaces the blind interval. Everything about
// that hold lives here -- clamp, registry, timer -- so server.js wires only two call sites:
// `wait()` in the job GET (waitMs > 0, job not terminal) and `wake(jobId)` from
// `_recordWorktreeCreateJobProgress`, the single chokepoint every job transition passes through.
//
// The ceiling is load-bearing, not a preference: the hub relays this GET through
// lib/remote-machine-proxy.js (`DEFAULT_TIMEOUT_MS = 10_000`) and the client poll aborts at
// 10 000 ms, so a hold must finish under both. Never raise either to make a wait fit.
const MAX_WAIT_MS = 8000;

// `waitMs` arrives as a raw query-string value. Absent/blank/non-numeric is today's behaviour:
// 0 == answer immediately. A number is truncated to an integer and clamped into [0, MAX_WAIT_MS].
function clampWaitMs(raw) {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return 0;
  if (typeof raw === 'string' && raw.trim() === '') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.min(MAX_WAIT_MS, Math.max(0, Math.trunc(n)));
}

function createWorktreeJobWaiters({ setTimeout = global.setTimeout, clearTimeout = global.clearTimeout } = {}) {
  const byJob = new Map(); // jobId -> Set<waiter>

  // The ONE exit for every settle path (woken / timeout / aborted): clear the timer, detach the
  // abort listener, drop the registry entry. Nothing may survive a settle.
  function settle(waiter, outcome) {
    if (waiter.settled) return false;
    waiter.settled = true;
    if (waiter.timer !== null) { clearTimeout(waiter.timer); waiter.timer = null; }
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
    const set = byJob.get(waiter.jobId);
    if (set) { set.delete(waiter); if (set.size === 0) byJob.delete(waiter.jobId); }
    waiter.resolve(outcome);
    return true;
  }

  /** Hold until the job's next progress write, `waitMs` elapses, or the caller goes away. */
  function wait(jobId, waitMs, { signal } = {}) {
    const id = String(jobId);
    const ms = clampWaitMs(waitMs);
    return new Promise((resolve) => {
      if (signal && signal.aborted) return resolve('aborted');
      if (ms <= 0) return resolve('timeout'); // 0 == today's immediate answer, no entry, no timer
      const waiter = { jobId: id, resolve, settled: false, timer: null, signal: signal || null, onAbort: null };
      if (waiter.signal) {
        waiter.onAbort = () => settle(waiter, 'aborted');
        waiter.signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      if (!byJob.has(id)) byJob.set(id, new Set());
      byJob.get(id).add(waiter);
      waiter.timer = setTimeout(() => settle(waiter, 'timeout'), ms);
    });
  }

  /** Release every waiter on `jobId`; returns how many were released (0 when nobody waits). */
  function wake(jobId) {
    const set = byJob.get(String(jobId));
    if (!set) return 0;
    let released = 0;
    for (const waiter of [...set]) if (settle(waiter, 'woken')) released += 1;
    return released;
  }

  function size() {
    let total = 0;
    for (const set of byJob.values()) total += set.size;
    return total;
  }

  return { wait, wake, size };
}

module.exports = { createWorktreeJobWaiters, clampWaitMs, MAX_WAIT_MS };
