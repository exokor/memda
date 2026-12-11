'use strict';

/*
 * An in-flight DELETE fence for the JSONL fs-watcher.
 *
 * The defect this closes: DELETE /api/session (server/parts/23-load-messages.js#apiDeleteSession)
 * correctly awaits the owner-routed `deleteCtmSession` before it answers 200, so the reply does
 * follow the committed cascade. But the JSONL fs-watcher's OWNER branch
 * (server/parts/16-recent-session.js#_handleClaudeWatcherNew) reads `agent_sessions.ctm_session_id`
 * on the MAIN-thread core connection and only then posts `upsertSession` — which is owner-routed
 * too, i.e. it lands on the SAME serialized db-owner worker queue. Under load the main-thread read
 * still shows the pre-delete row (the worker's core transaction is uncommitted), so the queued
 * upsert runs BEHIND the delete and `INSERT ... ON CONFLICT(id) DO UPDATE` (db/parts/26-upsert-session.js)
 * re-creates the very `ctm_sessions` row the delete had removed — after the API already answered
 * `{"ok":true,"deleted":false,"transcriptsKept":3}`. The non-primary instance deliberately KEEPS the
 * transcript files, so the debounced file-new always fires; the tombstone guard cannot
 * help here because it too reads core.db on the main thread and cannot see an uncommitted tombstone.
 *
 * Why a main-thread fence is sufficient: the route's (mark, post-delete) pair and the watcher's
 * (check, post-upsert) pair are each one synchronous block on the same thread, so they have a total
 * order. If the watcher's block is first, its upsert is queued ahead of the delete and the row ends
 * up gone; if the route's block is first, the watcher observes the fence and skips. Either way the
 * row cannot come back after the reply.
 *
 * Re-entrancy: a refcount, not a boolean — two overlapping DELETEs of one id must not let the first
 * one's `finally` clear the second one's fence.
 */

const inFlightDeletes = new Map(); // ctmSessionId -> refcount

function markSessionDeleting(id) {
  if (id == null) return;
  const key = String(id);
  if (!key) return;
  inFlightDeletes.set(key, (inFlightDeletes.get(key) || 0) + 1);
}

function clearSessionDeleting(id) {
  if (id == null) return;
  const key = String(id);
  const next = (inFlightDeletes.get(key) || 0) - 1;
  if (next > 0) inFlightDeletes.set(key, next);
  else inFlightDeletes.delete(key);
}

function isSessionDeleting(id) {
  if (id == null) return false;
  return inFlightDeletes.has(String(id));
}

// Test-only: the map is process-global, so a harness that drives several delete scenarios in one
// process clears it between cases. Never called from product code.
function _resetSessionDeleteFenceForTest() {
  inFlightDeletes.clear();
}

module.exports = { markSessionDeleting, clearSessionDeleting, isSessionDeleting, _resetSessionDeleteFenceForTest };
