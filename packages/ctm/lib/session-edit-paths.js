'use strict';

// The
// store for the lead's edit paths — the CTM-only fact the `redone` label turns on.
//
// The writer is lib/storage/session-edit-paths-store.js (an owner-execution zone), bound by db.js
// as the owner mutation `recordSessionEditPath`; lib/api/ingress.js's PostToolUse branch (the same
// hook stream the lead-work tracker already rides) calls it through dbModule for every edit-tool
// call the LEAD makes -- one row per (ctm_session_id, prompt_id, ms timestamp, path relative to the
// session cwd). Command text never crosses the hook boundary (bin/claude-hook.js), so nothing here
// can leak it. This module holds only the pure path rule and the read.
//
// The reader is lib/worker-outcome-facts.js: the worker's lead is worker_sessions.parent_ctm_session_id,
// and the reader asks how many of the worker's touched paths the lead edited AFTER terminal_at.
//
// Retention: session_edit_paths is a CORE_CLEANUP_TABLES entry (lib/delete-ctm-session-saga.js),
// so deleting the CTM session sweeps these rows along with the session's other core rows.

const path = require('node:path');

// `rel_path` = the file path relative to the session cwd. A path outside cwd — or a call with no
// known cwd — stores the ABSOLUTE path (the honest value: we cannot name a repo-relative one).
function relPathFor(filePath, cwd) {
  const abs = path.resolve(String(filePath));
  if (!cwd) return abs;
  const root = path.resolve(String(cwd));
  const rel = path.relative(root, abs);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return abs;
  return rel;
}

/**
 * The lead's edit paths in (sinceTs, untilTs], oldest first. `sinceTs` is exclusive so a caller
 * passes terminal_at directly: "edits strictly after terminal".
 * @returns {Array<{ts:number, rel_path:string, prompt_id:string}>}
 */
function listEditPathsAfter(db, { ctmSessionId, sinceTs, untilTs } = {}) {
  if (!db || !ctmSessionId) return [];
  const since = Number.isFinite(Number(sinceTs)) ? Math.trunc(Number(sinceTs)) : 0;
  const until = Number.isFinite(Number(untilTs)) ? Math.trunc(Number(untilTs)) : Number.MAX_SAFE_INTEGER;
  const rows = db.prepare(
    'SELECT ts, rel_path, prompt_id FROM session_edit_paths WHERE ctm_session_id = ? AND ts > ? AND ts <= ? ORDER BY ts ASC, rel_path ASC',
  ).all(String(ctmSessionId), since, until);
  return rows.map((row) => ({ ts: Number(row.ts), rel_path: String(row.rel_path), prompt_id: String(row.prompt_id == null ? '' : row.prompt_id) }));
}

module.exports = { listEditPathsAfter, relPathFor };
