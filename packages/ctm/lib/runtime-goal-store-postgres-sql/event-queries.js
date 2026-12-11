'use strict';

// ctm_runtime_goal_events query text (Postgres lane).

const EVENT_IDEMPOTENCY_LOOKUP = `
      SELECT goal_id, idempotency_hash, idempotency_auth_hash
      FROM "ctm"."ctm_runtime_goal_events"
      WHERE goal_id = $1 AND idempotency_scope = $2 AND idempotency_key = $3
    `;
const ADMISSION_EVENT_LOOKUP = `
      SELECT event.goal_id, event.idempotency_hash
      FROM "ctm"."ctm_runtime_goal_events" AS event
      JOIN "ctm"."ctm_runtime_goals" AS goal ON goal.goal_id = event.goal_id
      WHERE goal.ctm_session_id = $1
        AND event.idempotency_scope = 'createOrResume'
        AND event.idempotency_key = $2
    `;
const NEXT_EVENT_SEQUENCE = `
      SELECT COALESCE(MAX(seq), 0) + 1 AS seq
      FROM "ctm"."ctm_runtime_goal_events" WHERE goal_id = $1
    `;
const INSERT_GOAL_EVENT = `
      INSERT INTO "ctm"."ctm_runtime_goal_events" (
        goal_id, seq, event_id, event_type, attempt_no, payload_json,
        idempotency_scope, idempotency_key, idempotency_hash, idempotency_auth_hash, created_at_ms
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    `;
const ACTION_REPLAY_EVENT_HASH = `SELECT idempotency_hash FROM "ctm"."ctm_runtime_goal_events"
      WHERE goal_id=$1 AND idempotency_scope='recordExternalInteractionAction' AND idempotency_key=$2`;
const EVENTS_FOR_GOAL = `
      SELECT * FROM "ctm"."ctm_runtime_goal_events"
      WHERE goal_id = $1 AND seq > $2 ORDER BY seq ASC LIMIT $3
    `;

module.exports = {
  ACTION_REPLAY_EVENT_HASH,
  ADMISSION_EVENT_LOOKUP,
  EVENTS_FOR_GOAL,
  EVENT_IDEMPOTENCY_LOOKUP,
  INSERT_GOAL_EVENT,
  NEXT_EVENT_SEQUENCE,
};
