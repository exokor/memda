'use strict';

// ctm_runtime_goals / goal_objective_versions / goal_requirements / goal_attempts /
// goal_evidence / goal_verifications query text (Postgres lane).

function goalByIdSql(forUpdate) {
  return `
      SELECT * FROM "ctm"."ctm_runtime_goals"
      WHERE goal_id = $1${forUpdate ? ' FOR UPDATE' : ''}
    `;
}
function casSql(setSql, params) {
  return `
      UPDATE "ctm"."ctm_runtime_goals" SET ${setSql}
      WHERE goal_id = $${params.length + 1} AND version = $${params.length + 2}
    `;
}
const INSERT_OBJECTIVE_VERSION = `
      INSERT INTO "ctm"."ctm_runtime_goal_objective_versions" (
        goal_id, contract_version, objective_text, objective_hash, contract_json, created_at_ms
      ) VALUES ($1, $2, $3, $4, $5, $6)
    `;
const INSERT_REQUIREMENT = `
        INSERT INTO "ctm"."ctm_runtime_goal_requirements" (
          goal_id, contract_version, requirement_id, requirement_json, requirement_order, created_at_ms
        ) VALUES ($1, $2, $3, $4, $5, $6)
      `;
const OPEN_GOAL_FOR_SESSION = `
      SELECT * FROM "ctm"."ctm_runtime_goals"
      WHERE ctm_session_id = $1 AND status IN ('active', 'paused', 'blocked')
      LIMIT 1
    `;
const LATEST_GOAL_FOR_SESSION = `
      SELECT * FROM "ctm"."ctm_runtime_goals"
      WHERE ctm_session_id = $1
      ORDER BY updated_at_ms DESC, created_at_ms DESC, goal_id DESC
      LIMIT 1
    `;
const RECOVERABLE_GOALS = `
      SELECT * FROM "ctm"."ctm_runtime_goals"
      WHERE status = 'active' AND lease_expires_at_ms <= $1
      ORDER BY updated_at_ms ASC, goal_id ASC
    `;
const GOAL_BY_ID_FOR_SESSION = `
        SELECT * FROM "ctm"."ctm_runtime_goals"
        WHERE ctm_session_id = $1 AND status IN ('active', 'paused', 'blocked')
        LIMIT 1 FOR UPDATE
      `;
const INSERT_GOAL = `
        INSERT INTO "ctm"."ctm_runtime_goals" (
          goal_id, ctm_session_id, source_runtime_turn_id, current_activation_turn_id,
          status, phase, objective_text, objective_hash, contract_version, contract_json,
          version, token_budget, cost_budget_usd, attempt_budget, deadline_at_ms,
          created_at_ms, updated_at_ms
        ) VALUES ($1, $2, $3, $4, 'active', 'idle', $5, $6, 1, $7, 1, $8, $9, $10, $11, $12, $13)
      `;
const OBJECTIVE_VERSION_BY_ID = `
      SELECT * FROM "ctm"."ctm_runtime_goal_objective_versions"
      WHERE goal_id = $1 AND contract_version = $2
    `;
const OBJECTIVE_VERSION_NUMBERS = `
      SELECT contract_version FROM "ctm"."ctm_runtime_goal_objective_versions"
      WHERE goal_id = $1 ORDER BY contract_version ASC
    `;
const REQUIREMENTS_FOR_VERSION = `
      SELECT * FROM "ctm"."ctm_runtime_goal_requirements"
      WHERE goal_id = $1 AND contract_version = $2
      ORDER BY requirement_order ASC
    `;
const OBJECTIVE_VERSION_GOAL_SET = `
        objective_text = $1, objective_hash = $2, contract_version = $3, contract_json = $4,
        phase = CASE WHEN $5 > 0 THEN 'continuing' ELSE phase END,
        status_reason = CASE WHEN $5 > 0 THEN 'objective_updated' ELSE status_reason END,
        version = version + 1, updated_at_ms = $6
      `;
const RESUME_GOAL_SET = `status = 'active', phase = 'idle', status_reason = '',
          no_progress_streak = 0, progress_fingerprint = '', current_activation_turn_id = $1,
          lease_owner = '', lease_token = '', lease_expires_at_ms = 0,
          version = version + 1, updated_at_ms = $2
      `;
const INTERRUPT_RUNNING_ATTEMPT = `UPDATE "ctm"."ctm_runtime_goal_attempts" SET status = 'interrupted',
        stop_kind = 'user_interrupt', finished_at_ms = $1
        WHERE goal_id = $2 AND status = 'running'`;
const CANCEL_GOAL_SET = `status = 'cancelled', phase = 'idle', status_reason = $1, lease_owner = '',
          lease_token = '', lease_expires_at_ms = 0, terminal_at_ms = $2,
          version = version + 1, updated_at_ms = $3
        `;
const INSERT_ATTEMPT = `
        INSERT INTO "ctm"."ctm_runtime_goal_attempts" (
          goal_id, attempt_no, contract_version, activation_turn_id, provider_run_id, status,
          start_revision, start_revision_identity_json, started_at_ms
        ) VALUES ($1, $2, $3, $4, $5, 'running', $6, $7, $8)
      `;
const FINISH_ATTEMPT_UPDATE = `
        UPDATE "ctm"."ctm_runtime_goal_attempts" SET
          status = $1, end_revision = $2, end_revision_identity_json = $3,
          candidate_answer_ref = $4, stop_kind = $5,
          progress_fingerprint = $6, result_json = $7, finished_at_ms = $8
        WHERE goal_id = $9 AND attempt_no = $10 AND status = 'running'
      `;
const EVIDENCE_SOURCE_FINGERPRINT = `
        SELECT goal_id, source_fingerprint
        FROM "ctm"."ctm_runtime_goal_evidence"
        WHERE goal_id = $1 AND source_event_id = $2
      `;
const INSERT_EVIDENCE = `
        INSERT INTO "ctm"."ctm_runtime_goal_evidence" (
          evidence_id, goal_id, attempt_no, source_event_id, kind, authority,
          requirement_ids_json, workspace_revision, subject_json, result, digest,
          transcript_ref, source_fingerprint, created_at_ms
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
      `;
const INSERT_VERIFICATION = `
        INSERT INTO "ctm"."ctm_runtime_goal_verifications" (
          verification_id, goal_id, attempt_no, workspace_revision, status,
          plan_json, result_json, reason, created_at_ms
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      `;
const ATTEMPT_VERIFICATION_UPDATE = `
        UPDATE "ctm"."ctm_runtime_goal_attempts"
        SET verification_plan_json = $1, verification_result_json = $2
        WHERE goal_id = $3 AND attempt_no = $4
      `;
const ATTEMPT_EVALUATION_UPDATE = `
        UPDATE "ctm"."ctm_runtime_goal_attempts" SET evaluation_json = $1
        WHERE goal_id = $2 AND attempt_no = $3
      `;
const INTERRUPT_ATTEMPT_ON_PAUSE = `UPDATE "ctm"."ctm_runtime_goal_attempts"
          SET status = 'interrupted', stop_kind = 'user_interrupt', finished_at_ms = $1
          WHERE goal_id = $2 AND status = 'running'`;
const ATTEMPT_PROGRESS_FINGERPRINT_UPDATE = `
          UPDATE "ctm"."ctm_runtime_goal_attempts" SET progress_fingerprint = $1
          WHERE goal_id = $2 AND attempt_no = $3
        `;
const CONTROLLER_DECISION_GOAL_SET = `
        status = $1, phase = $2, status_reason = $3, no_progress_streak = $4,
        progress_fingerprint = $5, lease_owner = $6, lease_token = $7,
        lease_expires_at_ms = $8, terminal_at_ms = $9,
        version = version + 1, updated_at_ms = $10
      `;
const RECOVER_EXPIRED_ATTEMPT_UPDATE = `
        UPDATE "ctm"."ctm_runtime_goal_attempts"
        SET status = 'interrupted', stop_kind = 'user_interrupt', finished_at_ms = $1
        WHERE goal_id = $2 AND attempt_no = $3 AND status = 'running'
      `;
const RECOVER_ATTEMPT_GOAL_SET = `
        phase = 'continuing', lease_owner = '', lease_token = '', lease_expires_at_ms = 0,
        version = version + 1, updated_at_ms = $1
      `;
const ATTEMPT_BY_NUMBER = `SELECT * FROM "ctm"."ctm_runtime_goal_attempts"
        WHERE goal_id=$1 AND attempt_no=$2`;
const INTERACTION_GOAL_PHASE_SET = `phase=$1,status_reason=$2,lease_owner='',lease_token='',
        lease_expires_at_ms=0,version=version+1,updated_at_ms=$3`;
const INTERACTION_RESOLVED_GOAL_SET = `phase='continuing',status_reason='interaction_resolved',lease_owner='',
        lease_token='',lease_expires_at_ms=0,version=version+1,updated_at_ms=$1`;
const ATTEMPT_STATUS_BY_NUMBER = `SELECT status FROM "ctm"."ctm_runtime_goal_attempts"
        WHERE goal_id=$1 AND attempt_no=$2`;
const PRIOR_DELIVERY_ATTEMPT_STATUS = `SELECT status FROM "ctm"."ctm_runtime_goal_attempts"
          WHERE goal_id=$1 AND attempt_no=$2`;
const TERMINATE_GOAL_BLOCK_SET = `status='blocked',phase='idle',status_reason=$1,lease_owner='',lease_token='',
        lease_expires_at_ms=0,version=version+1,updated_at_ms=$2`;
const LATEST_ATTEMPT_RESULT = `SELECT attempt_no,result_json FROM "ctm"."ctm_runtime_goal_attempts"
        WHERE goal_id=$1 ORDER BY attempt_no DESC LIMIT 1`;
const RESOLVE_WAIT_GOAL_SET = `phase='continuing',status_reason='wait_resolved',lease_owner='',lease_token='',
        lease_expires_at_ms=0,version=version+1,updated_at_ms=$1`;
const TRANSITION_INTERRUPT_ATTEMPT = `UPDATE "ctm"."ctm_runtime_goal_attempts"
          SET status = 'interrupted', stop_kind = 'user_interrupt', finished_at_ms = $1
          WHERE goal_id = $2 AND status = 'running'`;
const TRANSITION_GOAL_SET = `
        status = $1, phase = $2, status_reason = $3,
        lease_owner = $4, lease_token = $5, lease_expires_at_ms = $6, terminal_at_ms = $7,
        version = version + 1, updated_at_ms = $8
      `;
const EVIDENCE_FOR_GOAL = `
      SELECT * FROM "ctm"."ctm_runtime_goal_evidence"
      WHERE goal_id = $1 ORDER BY attempt_no ASC, created_at_ms ASC, evidence_id ASC
    `;
const ATTEMPTS_FOR_GOAL = `
      SELECT * FROM "ctm"."ctm_runtime_goal_attempts"
      WHERE goal_id = $1 ORDER BY attempt_no ASC
    `;
const VERIFICATIONS_FOR_GOAL = `
      SELECT * FROM "ctm"."ctm_runtime_goal_verifications"
      WHERE goal_id = $1 ORDER BY attempt_no ASC, created_at_ms ASC, verification_id ASC
    `;

module.exports = {
  ATTEMPTS_FOR_GOAL,
  ATTEMPT_BY_NUMBER,
  ATTEMPT_EVALUATION_UPDATE,
  ATTEMPT_PROGRESS_FINGERPRINT_UPDATE,
  ATTEMPT_STATUS_BY_NUMBER,
  ATTEMPT_VERIFICATION_UPDATE,
  CANCEL_GOAL_SET,
  CONTROLLER_DECISION_GOAL_SET,
  EVIDENCE_FOR_GOAL,
  EVIDENCE_SOURCE_FINGERPRINT,
  FINISH_ATTEMPT_UPDATE,
  GOAL_BY_ID_FOR_SESSION,
  INSERT_ATTEMPT,
  INSERT_EVIDENCE,
  INSERT_GOAL,
  INSERT_OBJECTIVE_VERSION,
  INSERT_REQUIREMENT,
  INSERT_VERIFICATION,
  INTERACTION_GOAL_PHASE_SET,
  INTERACTION_RESOLVED_GOAL_SET,
  INTERRUPT_ATTEMPT_ON_PAUSE,
  INTERRUPT_RUNNING_ATTEMPT,
  LATEST_ATTEMPT_RESULT,
  LATEST_GOAL_FOR_SESSION,
  OBJECTIVE_VERSION_BY_ID,
  OBJECTIVE_VERSION_GOAL_SET,
  OBJECTIVE_VERSION_NUMBERS,
  OPEN_GOAL_FOR_SESSION,
  PRIOR_DELIVERY_ATTEMPT_STATUS,
  RECOVERABLE_GOALS,
  RECOVER_ATTEMPT_GOAL_SET,
  RECOVER_EXPIRED_ATTEMPT_UPDATE,
  REQUIREMENTS_FOR_VERSION,
  RESOLVE_WAIT_GOAL_SET,
  RESUME_GOAL_SET,
  TERMINATE_GOAL_BLOCK_SET,
  TRANSITION_GOAL_SET,
  TRANSITION_INTERRUPT_ATTEMPT,
  VERIFICATIONS_FOR_GOAL,
  casSql,
  goalByIdSql,
};
