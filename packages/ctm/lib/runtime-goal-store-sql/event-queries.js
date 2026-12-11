'use strict';

// ctm_runtime_goal_events query text.

const EVENT_IDEMPOTENCY_LOOKUP = `SELECT goal_id, idempotency_hash, idempotency_auth_hash FROM ctm_runtime_goal_events
       WHERE goal_id = ? AND idempotency_scope = ? AND idempotency_key = ?`;
const ADMISSION_EVENT_LOOKUP = `
      SELECT event.goal_id, event.idempotency_hash
      FROM ctm_runtime_goal_events AS event
      JOIN ctm_runtime_goals AS goal ON goal.goal_id = event.goal_id
      WHERE goal.ctm_session_id = ?
        AND event.idempotency_scope = 'createOrResume'
        AND event.idempotency_key = ?
    `;
const INSERT_GOAL_EVENT = `
      INSERT INTO ctm_runtime_goal_events (
        goal_id, seq, event_id, event_type, attempt_no, payload_json,
        idempotency_scope, idempotency_key, idempotency_hash, idempotency_auth_hash, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;
const ACTION_REPLAY_EVENT_HASH = `SELECT idempotency_hash FROM ctm_runtime_goal_events
      WHERE goal_id=? AND idempotency_scope='recordExternalInteractionAction' AND idempotency_key=?`;
const EVENTS_FOR_GOAL = `
      SELECT * FROM ctm_runtime_goal_events
      WHERE goal_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?
    `;

module.exports = {
  ACTION_REPLAY_EVENT_HASH,
  ADMISSION_EVENT_LOOKUP,
  EVENTS_FOR_GOAL,
  EVENT_IDEMPOTENCY_LOOKUP,
  INSERT_GOAL_EVENT,
};
