'use strict';
// Persistent activity log for coding sessions, tasks, and skills.
// Events persist in brain DB so users can see "what happened while I was away."

let brain;
function getBrain() { if (!brain) brain = require('../brain'); return brain; }

// This used to `require('../loops/brain-write')` for its
// brainWrite() seam, which is a NEW lib/ -> packages/agent/loops/ dependency-lint edge (lib/ may
// not import memda-level modules — see loops/brain-write.js's own header comment for why
// IT lives under loops/, not lib/). Fixed the same way embeddings.js avoids an analogous
// require-cycle: inline the SAME canWrite()-then-owner-route decision loops/brain-write.js
// implements, using ONLY lib/ -> lib/ requires (this file's existing lazy `getBrain()` for
// brain.js reads, and lib/parent-brain-owner-client.js for the owner-routed branch) plus a
// LOCAL implementation function for the actual write. loops/brain-write.js's brainWrite()
// remains the CANONICAL copy of this canWrite()-then-route logic — mirror any change there
// here too, there is no way to just import it without recreating the same layering problem.
function _writeActivityLogCustom(method, impl, payload) {
  const b = getBrain();
  if (b.isDbOpen() && !b.getDb().readonly) {
    return impl(payload);
  }
  const parentBrainOwner = require('./parent-brain-owner-client');
  if (parentBrainOwner.isAvailable()) {
    return parentBrainOwner.brainCall(method, [payload]);
  }
  const err = new Error(`activity-log: no writable brain and no brain owner available for ${method}`);
  err.code = 'MEMDA_BRAIN_WRITE_UNAVAILABLE';
  throw err;
}

// Local implementations — reached either directly above (this process holds the brain
// RW) or via workers/brain-owner-worker.js's CUSTOM_BRAIN_CALLS (owner-routed), which
// requires this same module's exported `_commitXxx` functions. Moved from
// loops/brain-custom-writes.js to here purely to remove
// the lib->loops edge above — same bodies, same callers, just relocated.
function _commitActivityLogAppend({ sessionId, type, title, body, detail } = {}) {
  getBrain().getDb().prepare(
    `INSERT INTO activity_log (session_id, type, title, body, detail)
     VALUES (?, ?, ?, ?, ?)`
  ).run(sessionId || null, type, title, body || null, detail || null);
  return { ok: true };
}

function _commitActivityLogMarkRead({ id } = {}) {
  const db = getBrain().getDb();
  if (id == null) db.prepare('UPDATE activity_log SET read = 1 WHERE read = 0').run();
  else db.prepare('UPDATE activity_log SET read = 1 WHERE id = ?').run(id);
  return { ok: true };
}

function _commitActivityLogPrune({ days = 30 } = {}) {
  const res = getBrain().getDb().prepare(
    `DELETE FROM activity_log WHERE created_at < datetime('now', '-' || ? || ' days')`
  ).run(days);
  return { deleted: res.changes || 0 };
}

/**
 * Log an activity entry.
 * @param {Object} entry
 * @param {string} [entry.session_id] - Associated session/task ID
 * @param {string} entry.type - Event type (coding_start, coding_complete, coding_error, task_complete, task_error, etc.)
 * @param {string} entry.title - Human-readable title
 * @param {string} [entry.body] - Short description / first N chars of output
 * @param {string} [entry.detail] - JSON metadata blob
 */
// Routed through the local custom-call dispatch above — reachable
// from the worker-job path (the 'jobs' scheduler job in
// lib/scheduler-worker-jobs.js → jobs/job-runner.js runDueJobs; it was
// loops/tasks.js's 'tasks.runDueTasks' until that engine was deleted), which can
// run against a read-only brain.
async function log(entry) {
  await _writeActivityLogCustom('activityLogAppend', _commitActivityLogAppend, {
    sessionId: entry.session_id || null,
    type: entry.type,
    title: entry.title,
    body: entry.body || null,
    detail: entry.detail || null,
  });
}

/**
 * List activity entries with optional filters.
 * @param {Object} [opts]
 * @param {number} [opts.limit=50]
 * @param {number} [opts.offset=0]
 * @param {string} [opts.type] - Filter by type
 * @param {boolean} [opts.unreadOnly] - Only unread entries
 * @returns {Array}
 */
function list({ limit = 50, offset = 0, type, unreadOnly } = {}) {
  const db = getBrain().getDb();
  const conditions = [];
  const params = [];

  if (type) {
    conditions.push('type = ?');
    params.push(type);
  }
  if (unreadOnly) {
    conditions.push('read = 0');
  }

  const where = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : '';
  params.push(limit, offset);

  return db.prepare(
    `SELECT * FROM activity_log ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`
  ).all(...params);
}

/**
 * Mark a single activity entry as read.
 * @param {number} id
 */
async function markRead(id) {
  await _writeActivityLogCustom('activityLogMarkRead', _commitActivityLogMarkRead, { id });
}

/**
 * Mark all unread entries as read.
 */
async function markAllRead() {
  await _writeActivityLogCustom('activityLogMarkRead', _commitActivityLogMarkRead, { id: null });
}

/**
 * Get the count of unread activity entries.
 * @returns {number}
 */
function unreadCount() {
  const db = getBrain().getDb();
  const row = db.prepare('SELECT count(*) AS cnt FROM activity_log WHERE read = 0').get();
  return row.cnt;
}

/**
 * Delete activity entries older than N days.
 * @param {number} [days=30]
 */
async function cleanup(days = 30) {
  await _writeActivityLogCustom('activityLogPrune', _commitActivityLogPrune, { days });
}

module.exports = {
  log, list, markRead, markAllRead, unreadCount, cleanup,
  // exported for workers/brain-owner-worker.js's CUSTOM_BRAIN_CALLS (owner-routed path)
  _commitActivityLogAppend, _commitActivityLogMarkRead, _commitActivityLogPrune,
};
