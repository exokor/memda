'use strict';

const { bindWorkspaceActivitySource, cloneState, reduceWorkspaceActivity,
  revalidateWorkspaceSelection } = require('../session-workspace-activity');

function parseState(row) {
  if (!row) return null;
  try { return JSON.parse(row.state_json); } catch (error) { error.code = 'SESSION_WORKSPACE_ACTIVITY_CORRUPT'; throw error; }
}

const UPSERT = `INSERT INTO session_workspace_activity (session_id, session_epoch, state_json, updated_at)
  VALUES (?, ?, ?, datetime('now')) ON CONFLICT(session_id) DO UPDATE SET session_epoch = excluded.session_epoch,
    state_json = excluded.state_json, updated_at = excluded.updated_at`;

// All methods are registered owner actions in db.js. The injected getter selects the
// authoritative core-domain handle, never the primary render handle. The store is
// synchronous; every caller runs inside the core-domain db.transaction().
function createSessionWorkspaceActivityStore(getCoreDb) {
  if (typeof getCoreDb !== 'function') throw new TypeError('getCoreDb is required');
  function readRow(db, sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return null;
    return parseState(db.prepare('SELECT state_json FROM session_workspace_activity WHERE session_id = ?').get(sessionId));
  }
  function write(db, state) {
    db.prepare(UPSERT).run(state.sessionId, state.sessionEpoch, JSON.stringify(state));
  }
  function readSessionWorkspaceTracking(sessionId) {
    return readRow(getCoreDb(), sessionId);
  }
  function beginSessionWorkspaceEpoch(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('sessionId is required');
    const db = getCoreDb();
    return db.transaction(() => {
      const prior = readRow(db, sessionId);
      const epoch = (prior?.sessionEpoch || 0) + 1;
      // The CTM session epoch fences in-flight callbacks, not provider source history.
      // Durable cursors, recent event IDs and generation bindings survive the epoch bump so a
      // restart/replay stays comparable instead of re-ingesting from scratch. A v1 row (or a
      // cold-seeded `{}`) is normalized to the complete v2 shape, never partially upgraded.
      const state = { ...cloneState(prior, sessionId, epoch), sessionId, sessionEpoch: epoch };
      write(db, state);
      return state;
    })();
  }
  function applySessionWorkspaceActivity(event) {
    const db = getCoreDb();
    return db.transaction(() => {
      const prior = readRow(db, event?.sessionId);
      if (!prior) return { state: null, accepted: false, reason: 'epoch_not_started', selectionChanged: false };
      const result = reduceWorkspaceActivity(prior, event);
      if (result.accepted) write(db, result.state);
      return result;
    })();
  }
  // Owner CAS: revalidate a hydrated/legacy selection against an independently verified
  // workspace. Increments selectionVersion at most once and never touches activity recency.
  function revalidateSessionWorkspaceSelection(input) {
    const db = getCoreDb();
    return db.transaction(() => {
      const prior = readRow(db, input?.sessionId);
      const result = revalidateWorkspaceSelection(prior, input);
      if (result.accepted && result.selectionChanged) write(db, result.state);
      return result;
    })();
  }
  // Owner-authorized provider source generation binding.
  function bindSessionWorkspaceActivitySource(input, options = {}) {
    const db = getCoreDb();
    return db.transaction(() => {
      const prior = readRow(db, input?.sessionId);
      const result = bindWorkspaceActivitySource(prior, input, options);
      if (result.accepted) write(db, result.state);
      return result;
    })();
  }
  return { beginSessionWorkspaceEpoch, applySessionWorkspaceActivity, readSessionWorkspaceTracking,
    revalidateSessionWorkspaceSelection, bindSessionWorkspaceActivitySource };
}

module.exports = { createSessionWorkspaceActivityStore };
