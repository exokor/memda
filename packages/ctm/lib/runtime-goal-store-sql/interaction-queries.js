'use strict';

// ctm_runtime_external_interactions query text.

const PENDING_INTERACTION_FOR_GOAL = `SELECT interaction_id FROM ctm_runtime_external_interactions
      WHERE goal_id=? AND status NOT IN ('resolved','cancelled','expired') LIMIT 1`;
const CANCEL_INTERACTIONS_BELOW_VERSION = `UPDATE ctm_runtime_external_interactions
        SET status='cancelled',version=version+1,
          delivery_status=CASE WHEN status='resolved' THEN 'none' ELSE delivery_status END,
          delivery_attempt_no=CASE WHEN status='resolved' THEN 0 ELSE delivery_attempt_no END,
          delivery_claimed_at_ms=CASE WHEN status='resolved' THEN 0 ELSE delivery_claimed_at_ms END,
          delivery_acked_at_ms=CASE WHEN status='resolved' THEN 0 ELSE delivery_acked_at_ms END,
          updated_at_ms=?,resolved_at_ms=?
        WHERE goal_id=? AND contract_version<? AND (
          status NOT IN ('resolved','cancelled','expired')
          OR (status='resolved' AND delivery_status!='acked')
        )`;
const CANCEL_PENDING_INTERACTIONS_FOR_GOAL = `UPDATE ctm_runtime_external_interactions SET status='cancelled',
        version=version+1,updated_at_ms=?,resolved_at_ms=? WHERE goal_id=?
        AND status NOT IN ('resolved','cancelled','expired')`;
const INSERT_INTERACTION = `INSERT INTO ctm_runtime_external_interactions (
        interaction_id,goal_id,ctm_session_id,attempt_no,contract_version,provider_turn_id,tool_call_id,
        request_id,operation_key,semantic_hash,kind,source,origin,display_url,message,browser_json,
        completion_json,question_json,protected_continuation_json,allowed_actions_json,status,version,creation_auth_hash,creation_expected_version,
        deadline_at_ms,created_at_ms,updated_at_ms
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;
const INTERACTION_BY_ID_FOR_SESSION = `SELECT * FROM ctm_runtime_external_interactions
      WHERE interaction_id=? AND ctm_session_id=?`;
const INTERACTIONS_PAGE_FOR_SESSION = `SELECT * FROM ctm_runtime_external_interactions
      WHERE ctm_session_id=? AND interaction_id>? AND (?='' OR status=?)
      ORDER BY interaction_id ASC LIMIT ?`;
const RECOVERABLE_INTERACTIONS_PAGE = `SELECT * FROM ctm_runtime_external_interactions
      WHERE status NOT IN ('resolved','cancelled','expired')
        AND (updated_at_ms>? OR (updated_at_ms=? AND interaction_id>?))
      ORDER BY updated_at_ms ASC,interaction_id ASC LIMIT ?`;
const INTERACTION_GOAL_FOR_SESSION = `SELECT goal_id FROM ctm_runtime_external_interactions
        WHERE interaction_id=? AND ctm_session_id=?`;
const INTERACTION_BY_ID_WITH_SESSION = `SELECT * FROM ctm_runtime_external_interactions
        WHERE interaction_id=? AND ctm_session_id=?`;
const RECORD_INTERACTION_ACTION_UPDATE = `UPDATE ctm_runtime_external_interactions
        SET lifecycle_json=?,protected_fallback_payload_json=COALESCE(?,protected_fallback_payload_json),version=version+1,updated_at_ms=?
        WHERE interaction_id=? AND version=? AND status NOT IN ('resolved','cancelled','expired')`;
const INTERACTION_LOOKUP_BY_ID_SESSION = `SELECT * FROM ctm_runtime_external_interactions
      WHERE interaction_id=? AND ctm_session_id=?`;
const RESOLVE_TARGET_INTERACTION = `SELECT * FROM ctm_runtime_external_interactions
        WHERE interaction_id=? AND ctm_session_id=?`;
const RESOLVE_INTERACTION_UPDATE = `UPDATE ctm_runtime_external_interactions SET status='resolved',
        version=version+1,protected_resolution_json=?,protected_fallback_payload_json=?,resolution_digest=?,delivery_status='available',
        delivery_attempt_no=0,delivery_claimed_at_ms=0,delivery_acked_at_ms=0,updated_at_ms=?,resolved_at_ms=?
        WHERE interaction_id=? AND version=? AND status NOT IN ('resolved','cancelled','expired')`;
const CLAIM_TARGET_INTERACTION = `SELECT * FROM ctm_runtime_external_interactions
        WHERE interaction_id=? AND goal_id=?`;
const CLAIM_DELIVERY_UPDATE = `UPDATE ctm_runtime_external_interactions SET delivery_status='claimed',
        delivery_attempt_no=?,delivery_claimed_at_ms=?,updated_at_ms=? WHERE interaction_id=?`;
const INTERACTION_BY_ID_AFTER_CLAIM = `SELECT * FROM ctm_runtime_external_interactions
        WHERE interaction_id=?`;
const CONTINUATION_TARGET_INTERACTION = `SELECT * FROM ctm_runtime_external_interactions
        WHERE interaction_id=? AND goal_id=?`;
const COMPLETE_CONTINUATION_UPDATE = `UPDATE ctm_runtime_external_interactions SET protected_resolution_json=?,updated_at_ms=?
        WHERE interaction_id=?`;
const INTERACTION_BY_ID_AFTER_CONTINUATION = `SELECT * FROM ctm_runtime_external_interactions
        WHERE interaction_id=?`;
const ACK_TARGET_INTERACTION = `SELECT * FROM ctm_runtime_external_interactions
        WHERE interaction_id=? AND goal_id=?`;
const ACK_DELIVERY_UPDATE = `UPDATE ctm_runtime_external_interactions SET delivery_status='acked',
        delivery_acked_at_ms=?,updated_at_ms=? WHERE interaction_id=?`;
const INTERACTION_BY_ID_AFTER_ACK = `SELECT * FROM ctm_runtime_external_interactions
        WHERE interaction_id=?`;
const TERMINATE_TARGET_INTERACTION = `SELECT * FROM ctm_runtime_external_interactions
        WHERE interaction_id=? AND ctm_session_id=?`;
const TERMINATE_UNVERSIONED_UPDATE = `UPDATE ctm_runtime_external_interactions SET status=?,version=version+1,
          updated_at_ms=?,resolved_at_ms=? WHERE interaction_id=? AND status NOT IN ('resolved','cancelled','expired')`;
const TERMINATE_VERSIONED_UPDATE = `UPDATE ctm_runtime_external_interactions SET status=?,version=version+1,
          updated_at_ms=?,resolved_at_ms=? WHERE interaction_id=? AND version=? AND status NOT IN ('resolved','cancelled','expired')`;
const EXPIRED_INTERACTIONS_DUE = `SELECT interaction_id,ctm_session_id FROM ctm_runtime_external_interactions
      WHERE deadline_at_ms IS NOT NULL AND deadline_at_ms<=?
        AND status NOT IN ('resolved','cancelled','expired') ORDER BY deadline_at_ms,interaction_id LIMIT ?`;
const INTERACTIONS_FOR_GOAL_SNAPSHOT = `SELECT * FROM ctm_runtime_external_interactions
        WHERE goal_id=? ORDER BY created_at_ms,interaction_id`;

module.exports = {
  ACK_DELIVERY_UPDATE,
  ACK_TARGET_INTERACTION,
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
  INTERACTION_BY_ID_AFTER_ACK,
  INTERACTION_BY_ID_AFTER_CLAIM,
  INTERACTION_BY_ID_AFTER_CONTINUATION,
  INTERACTION_BY_ID_FOR_SESSION,
  INTERACTION_BY_ID_WITH_SESSION,
  INTERACTION_GOAL_FOR_SESSION,
  INTERACTION_LOOKUP_BY_ID_SESSION,
  PENDING_INTERACTION_FOR_GOAL,
  RECORD_INTERACTION_ACTION_UPDATE,
  RECOVERABLE_INTERACTIONS_PAGE,
  RESOLVE_INTERACTION_UPDATE,
  RESOLVE_TARGET_INTERACTION,
  TERMINATE_TARGET_INTERACTION,
  TERMINATE_UNVERSIONED_UPDATE,
  TERMINATE_VERSIONED_UPDATE,
};
