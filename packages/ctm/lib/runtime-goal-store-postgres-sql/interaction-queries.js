'use strict';

// ctm_runtime_external_interactions query text (Postgres lane).

const PENDING_INTERACTION_FOR_GOAL = `SELECT interaction_id FROM "ctm"."ctm_runtime_external_interactions"
      WHERE goal_id=$1 AND status NOT IN ('resolved','cancelled','expired') LIMIT 1`;
const CANCEL_INTERACTIONS_BELOW_VERSION = `UPDATE "ctm"."ctm_runtime_external_interactions"
        SET status='cancelled',version=version+1,
          delivery_status=CASE WHEN status='resolved' THEN 'none' ELSE delivery_status END,
          delivery_attempt_no=CASE WHEN status='resolved' THEN 0 ELSE delivery_attempt_no END,
          delivery_claimed_at_ms=CASE WHEN status='resolved' THEN 0 ELSE delivery_claimed_at_ms END,
          delivery_acked_at_ms=CASE WHEN status='resolved' THEN 0 ELSE delivery_acked_at_ms END,
          updated_at_ms=$1,resolved_at_ms=$1
        WHERE goal_id=$2 AND contract_version<$3 AND (
          status NOT IN ('resolved','cancelled','expired')
          OR (status='resolved' AND delivery_status!='acked')
        )`;
const CANCEL_PENDING_INTERACTIONS_FOR_GOAL = `UPDATE "ctm"."ctm_runtime_external_interactions" SET status='cancelled',
        version=version+1,updated_at_ms=$1,resolved_at_ms=$1 WHERE goal_id=$2
        AND status NOT IN ('resolved','cancelled','expired')`;
const INTERACTION_BY_OPERATION_KEY = `SELECT * FROM "ctm"."ctm_runtime_external_interactions"
        WHERE operation_key=$1`;
const INSERT_INTERACTION = `INSERT INTO "ctm"."ctm_runtime_external_interactions" (
        interaction_id,goal_id,ctm_session_id,attempt_no,contract_version,provider_turn_id,tool_call_id,
        request_id,operation_key,semantic_hash,kind,source,origin,display_url,message,browser_json,
        completion_json,question_json,protected_continuation_json,allowed_actions_json,status,version,creation_auth_hash,creation_expected_version,
        deadline_at_ms,created_at_ms,updated_at_ms
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27)`;
const INTERACTION_BY_ID = `SELECT * FROM "ctm"."ctm_runtime_external_interactions"
        WHERE interaction_id=$1`;
const INTERACTION_BY_ID_FOR_SESSION = `SELECT * FROM "ctm"."ctm_runtime_external_interactions"
      WHERE interaction_id=$1 AND ctm_session_id=$2`;
const INTERACTIONS_PAGE_FOR_SESSION = `SELECT * FROM "ctm"."ctm_runtime_external_interactions"
      WHERE ctm_session_id=$1 AND interaction_id>$2 AND ($3='' OR status=$3)
      ORDER BY interaction_id ASC LIMIT $4`;
const RECOVERABLE_INTERACTIONS_PAGE = `SELECT * FROM "ctm"."ctm_runtime_external_interactions"
      WHERE status NOT IN ('resolved','cancelled','expired')
        AND (updated_at_ms>$1 OR (updated_at_ms=$1 AND interaction_id>$2))
      ORDER BY updated_at_ms ASC,interaction_id ASC LIMIT $3`;
const INTERACTION_GOAL_FOR_SESSION = `SELECT goal_id FROM "ctm"."ctm_runtime_external_interactions"
        WHERE interaction_id=$1 AND ctm_session_id=$2`;
const ACTION_INTERACTION_BY_ID = `SELECT * FROM "ctm"."ctm_runtime_external_interactions"
          WHERE interaction_id=$1`;
const ACTION_INTERACTION_BY_ID_SESSION = `SELECT * FROM "ctm"."ctm_runtime_external_interactions"
        WHERE interaction_id=$1 AND ctm_session_id=$2 FOR UPDATE`;
const RECORD_INTERACTION_ACTION_UPDATE = `UPDATE "ctm"."ctm_runtime_external_interactions"
        SET lifecycle_json=$1,protected_fallback_payload_json=COALESCE($2,protected_fallback_payload_json),version=version+1,updated_at_ms=$3
        WHERE interaction_id=$4 AND version=$5 AND status NOT IN ('resolved','cancelled','expired')`;
const ACTION_INTERACTION_BY_ID_AFTER = `SELECT * FROM "ctm"."ctm_runtime_external_interactions"
        WHERE interaction_id=$1`;
const REPLAY_INTERACTION_BY_ID_SESSION = `SELECT * FROM "ctm"."ctm_runtime_external_interactions"
      WHERE interaction_id=$1 AND ctm_session_id=$2`;
const RESOLVE_TARGET_INTERACTION = `SELECT goal_id FROM "ctm"."ctm_runtime_external_interactions"
        WHERE interaction_id=$1 AND ctm_session_id=$2`;
const RESOLVE_TARGET_INTERACTION_FOR_SESSION = `SELECT * FROM "ctm"."ctm_runtime_external_interactions"
        WHERE interaction_id=$1 AND ctm_session_id=$2 FOR UPDATE`;
const RESOLVE_INTERACTION_UPDATE = `UPDATE "ctm"."ctm_runtime_external_interactions"
        SET status='resolved',version=version+1,protected_resolution_json=$1,protected_fallback_payload_json=$2,resolution_digest=$3,
          delivery_status='available',delivery_attempt_no=0,delivery_claimed_at_ms=0,delivery_acked_at_ms=0,
          updated_at_ms=$4,resolved_at_ms=$4 WHERE interaction_id=$5 AND version=$6
          AND status NOT IN ('resolved','cancelled','expired')`;
const INTERACTION_BY_ID_AFTER_RESOLVE = `SELECT * FROM "ctm"."ctm_runtime_external_interactions"
        WHERE interaction_id=$1`;
const CLAIM_TARGET_INTERACTION = `SELECT * FROM "ctm"."ctm_runtime_external_interactions"
        WHERE interaction_id=$1 AND goal_id=$2 FOR UPDATE`;
const CLAIM_DELIVERY_UPDATE = `UPDATE "ctm"."ctm_runtime_external_interactions" SET delivery_status='claimed',
        delivery_attempt_no=$1,delivery_claimed_at_ms=$2,updated_at_ms=$2 WHERE interaction_id=$3`;
const INTERACTION_BY_ID_AFTER_CLAIM = `SELECT * FROM "ctm"."ctm_runtime_external_interactions"
        WHERE interaction_id=$1`;
const ACK_TARGET_INTERACTION = `SELECT * FROM "ctm"."ctm_runtime_external_interactions"
        WHERE interaction_id=$1 AND goal_id=$2 FOR UPDATE`;
const ACK_DELIVERY_UPDATE = `UPDATE "ctm"."ctm_runtime_external_interactions" SET delivery_status='acked',
        delivery_acked_at_ms=$1,updated_at_ms=$1 WHERE interaction_id=$2`;
const INTERACTION_BY_ID_AFTER_ACK = `SELECT * FROM "ctm"."ctm_runtime_external_interactions"
        WHERE interaction_id=$1`;
const CONTINUATION_TARGET_INTERACTION = `SELECT * FROM "ctm"."ctm_runtime_external_interactions"
        WHERE interaction_id=$1 AND goal_id=$2 FOR UPDATE`;
const COMPLETE_CONTINUATION_UPDATE = `UPDATE "ctm"."ctm_runtime_external_interactions"
        SET protected_resolution_json=$1,updated_at_ms=$2 WHERE interaction_id=$3`;
const INTERACTION_BY_ID_AFTER_CONTINUATION = `SELECT * FROM "ctm"."ctm_runtime_external_interactions"
        WHERE interaction_id=$1`;
const TERMINATE_TARGET_INTERACTION = `SELECT goal_id FROM "ctm"."ctm_runtime_external_interactions"
        WHERE interaction_id=$1 AND ctm_session_id=$2`;
const TERMINATE_TARGET_INTERACTION_SESSION = `SELECT * FROM "ctm"."ctm_runtime_external_interactions"
        WHERE interaction_id=$1 AND ctm_session_id=$2 FOR UPDATE`;
const TERMINATE_UNVERSIONED_UPDATE = `UPDATE "ctm"."ctm_runtime_external_interactions" SET status=$1,
          version=version+1,updated_at_ms=$2,resolved_at_ms=$2 WHERE interaction_id=$3
          AND status NOT IN ('resolved','cancelled','expired')`;
const TERMINATE_VERSIONED_UPDATE = `UPDATE "ctm"."ctm_runtime_external_interactions" SET status=$1,
          version=version+1,updated_at_ms=$2,resolved_at_ms=$2 WHERE interaction_id=$3 AND version=$4
          AND status NOT IN ('resolved','cancelled','expired')`;
const INTERACTION_BY_ID_AFTER_TERMINATE = `SELECT * FROM "ctm"."ctm_runtime_external_interactions"
        WHERE interaction_id=$1`;
const EXPIRED_INTERACTIONS_DUE = `SELECT interaction_id,ctm_session_id
      FROM "ctm"."ctm_runtime_external_interactions" WHERE deadline_at_ms IS NOT NULL
      AND deadline_at_ms<=$1 AND status NOT IN ('resolved','cancelled','expired')
      ORDER BY deadline_at_ms,interaction_id LIMIT $2`;
const INTERACTIONS_FOR_GOAL_SNAPSHOT = `SELECT *
      FROM "ctm"."ctm_runtime_external_interactions" WHERE goal_id=$1
      ORDER BY created_at_ms,interaction_id`;

module.exports = {
  ACK_DELIVERY_UPDATE,
  ACK_TARGET_INTERACTION,
  ACTION_INTERACTION_BY_ID,
  ACTION_INTERACTION_BY_ID_AFTER,
  ACTION_INTERACTION_BY_ID_SESSION,
  CANCEL_INTERACTIONS_BELOW_VERSION,
  CANCEL_PENDING_INTERACTIONS_FOR_GOAL,
  CLAIM_DELIVERY_UPDATE,
  CLAIM_TARGET_INTERACTION,
  COMPLETE_CONTINUATION_UPDATE,
  CONTINUATION_TARGET_INTERACTION,
  EXPIRED_INTERACTIONS_DUE,
  INSERT_INTERACTION,
  INTERACTIONS_FOR_GOAL_SNAPSHOT,
  INTERACTIONS_PAGE_FOR_SESSION,
  INTERACTION_BY_ID,
  INTERACTION_BY_ID_AFTER_ACK,
  INTERACTION_BY_ID_AFTER_CLAIM,
  INTERACTION_BY_ID_AFTER_CONTINUATION,
  INTERACTION_BY_ID_AFTER_RESOLVE,
  INTERACTION_BY_ID_AFTER_TERMINATE,
  INTERACTION_BY_ID_FOR_SESSION,
  INTERACTION_BY_OPERATION_KEY,
  INTERACTION_GOAL_FOR_SESSION,
  PENDING_INTERACTION_FOR_GOAL,
  RECORD_INTERACTION_ACTION_UPDATE,
  RECOVERABLE_INTERACTIONS_PAGE,
  REPLAY_INTERACTION_BY_ID_SESSION,
  RESOLVE_INTERACTION_UPDATE,
  RESOLVE_TARGET_INTERACTION,
  RESOLVE_TARGET_INTERACTION_FOR_SESSION,
  TERMINATE_TARGET_INTERACTION,
  TERMINATE_TARGET_INTERACTION_SESSION,
  TERMINATE_UNVERSIONED_UPDATE,
  TERMINATE_VERSIONED_UPDATE,
};
