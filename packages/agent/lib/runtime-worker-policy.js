'use strict';
function compactProcessStatus(status) {
  if (!status || typeof status !== 'object') return { processIsolated: true, ready: false, pid: null };
  return {
    processIsolated: status.processIsolated !== false,
    ready: status.ready === true,
    pid: status.pid || null,
    rss_bytes: Math.max(0, Number(status.rssBytes ?? status.heap?.rss) || 0),
    pendingClientRequests: Math.max(0, Number(status.pendingClientRequests) || 0),
    pendingClientBytes: Math.max(0, Number(status.pendingClientBytes) || 0),
    retiringConnections: Math.max(0, Number(status.retiringConnections) || 0),
    startupConnectionReserved: Math.max(0, Number(status.startupConnectionReserved) || 0),
    active: status.active === true,
    closed: status.closed === true,
    retired_idle: Math.max(0, Number(status.retiredIdle) || 0),
    idle_timeout_ms: Math.max(0, Number(status.idleTimeoutMs) || 0),
  };
}
// One db-process child per key; a scheduler pool names its own child, everything else is 'default'.
const DB_PROCESS_DEFAULT_KEY = 'default';
function dbProcessKey(value) {
  const key = String(value ?? '').trim().toLowerCase();
  return /^[a-z0-9_:-]{1,40}$/.test(key) ? key : DB_PROCESS_DEFAULT_KEY;
}
// Free scheduler slots of one process child (its physical queue is two deep).
function processCapacity(status = {}) {
  const workerOccupied = Math.max(0, Number(status.activeCount) || (status.active ? 1 : 0)) + Math.max(0, Number(status.pending) || 0);
  const clientOccupied = Math.max(0, Number(status.pendingClientRequests) || 0) + Math.max(0, Number(status.startingCount) || 0);
  return Math.max(0, 2 - Math.max(workerOccupied, clientOccupied));
}
// Idle-retire window for ONE scheduler pool's child, from that pool's own request cadence
// (Keeps one child per pool; this only decides how long an idle one stays resident).
// Each child costs ~90-150 MB RSS at rest and ~0.1-0.4 s CPU to respawn, so a child is kept
// warm only while its pool's jobs keep arriving within `warmGapMs` of each other (the 30 s
// io/task/embedding ticks); a pool whose last gap was longer (think 120 s, connections 5 min,
// reflect 1 h) retires `coldGraceMs` after its job and respawns on its next one. The first
// request has no gap yet and gets one warm window to show its cadence. Never longer than
// the pool's own default idle timeout.
const SCHEDULER_CHILD_WARM_GAP_MS = 60 * 1000;
const SCHEDULER_CHILD_COLD_GRACE_MS = 10 * 1000;
function schedulerChildIdleTimeoutMs(lastGapMs, options = {}) {
  const defaultIdleMs = Math.max(50, Number(options.defaultIdleMs) || 5 * 60 * 1000);
  const warmGapMs = Math.max(50, Number(options.warmGapMs) || SCHEDULER_CHILD_WARM_GAP_MS);
  const coldGraceMs = Math.max(50, Number(options.coldGraceMs) || SCHEDULER_CHILD_COLD_GRACE_MS);
  const gap = Number(lastGapMs);
  if (lastGapMs === null || lastGapMs === undefined || !Number.isFinite(gap) || gap < 0) return Math.min(defaultIdleMs, warmGapMs);
  return Math.min(defaultIdleMs, gap <= warmGapMs ? 2 * warmGapMs : coldGraceMs);
}
function truthy(value) { return ['1', 'true', 'yes', 'on'].includes(String(value || '').trim().toLowerCase()); }
function falsey(value) { return ['0', 'false', 'no', 'off'].includes(String(value || '').trim().toLowerCase()); }
module.exports = {
  compactProcessStatus, dbProcessKey, processCapacity, truthy, falsey, DB_PROCESS_DEFAULT_KEY,
  schedulerChildIdleTimeoutMs, SCHEDULER_CHILD_WARM_GAP_MS, SCHEDULER_CHILD_COLD_GRACE_MS,
};
