'use strict';

// ctm_runtime_goals / goal_objective_versions / goal_requirements / goal_attempts /
// goal_evidence / goal_verifications query text.

const OPEN_GOAL_FOR_SESSION = `
      SELECT * FROM ctm_runtime_goals
      WHERE ctm_session_id = ? AND status IN ('active', 'paused', 'blocked')
      LIMIT 1
    `;
const LATEST_GOAL_FOR_SESSION = `
      SELECT * FROM ctm_runtime_goals
      WHERE ctm_session_id = ?
      ORDER BY updated_at_ms DESC, created_at_ms DESC, goal_id DESC
      LIMIT 1
    `;
const RECOVERABLE_GOALS = `
      SELECT * FROM ctm_runtime_goals
      WHERE status = 'active' AND attempt_count > 0 AND lease_expires_at_ms <= ?
      ORDER BY updated_at_ms ASC, goal_id ASC
    `;
const INSERT_GOAL = `
        INSERT INTO ctm_runtime_goals (
          goal_id, ctm_session_id, source_runtime_turn_id, current_activation_turn_id,
          status, phase, objective_text, objective_hash, contract_version, contract_json,
          version, token_budget, cost_budget_usd, attempt_budget, deadline_at_ms,
          created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, 'active', 'idle', ?, ?, 1, ?, 1, ?, ?, ?, ?, ?, ?)
      `;
const INSERT_OBJECTIVE_VERSION = `
      INSERT INTO ctm_runtime_goal_objective_versions (
        goal_id, contract_version, objective_text, objective_hash, contract_json, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?)
    `;
const INSERT_REQUIREMENT = `
      INSERT INTO ctm_runtime_goal_requirements (
        goal_id, contract_version, requirement_id, requirement_json, requirement_order, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?)
    `;
const OBJECTIVE_VERSION_BY_ID = `
      SELECT * FROM ctm_runtime_goal_objective_versions
      WHERE goal_id = ? AND contract_version = ?
    `;
const OBJECTIVE_VERSION_NUMBERS = `
      SELECT contract_version FROM ctm_runtime_goal_objective_versions
      WHERE goal_id = ? ORDER BY contract_version ASC
    `;
const REQUIREMENTS_FOR_VERSION = `
      SELECT * FROM ctm_runtime_goal_requirements
      WHERE goal_id = ? AND contract_version = ?
      ORDER BY requirement_order ASC
    `;
const OBJECTIVE_VERSION_GOAL_UPDATE = `
        UPDATE ctm_runtime_goals SET
          objective_text = ?, objective_hash = ?, contract_version = ?, contract_json = ?,
          phase = CASE WHEN ? > 0 THEN 'continuing' ELSE phase END,
          status_reason = CASE WHEN ? > 0 THEN 'objective_updated' ELSE status_reason END,
          version = version + 1, updated_at_ms = ?
        WHERE goal_id = ? AND version = ?
      `;
const RESUME_GOAL_UPDATE = `
        UPDATE ctm_runtime_goals SET status = 'active', phase = 'idle', status_reason = '',
          no_progress_streak = 0, progress_fingerprint = '', current_activation_turn_id = ?,
          lease_owner = '', lease_token = '', lease_expires_at_ms = 0,
          redrive_attempts = 0, next_redrive_at_ms = NULL,
          version = version + 1, updated_at_ms = ?
        WHERE goal_id = ? AND version = ?
      `;
const ARM_REDRIVE_UPDATE = `
        UPDATE ctm_runtime_goals SET next_redrive_at_ms = ?, version = version + 1, updated_at_ms = ?
        WHERE goal_id = ? AND version = ?
      `;
const REDRIVE_GOAL_UPDATE = `
        UPDATE ctm_runtime_goals SET status = 'active', phase = 'idle', status_reason = '',
          no_progress_streak = 0, progress_fingerprint = '',
          lease_owner = '', lease_token = '', lease_expires_at_ms = 0,
          redrive_attempts = redrive_attempts + 1, next_redrive_at_ms = NULL,
          version = version + 1, updated_at_ms = ?
        WHERE goal_id = ? AND version = ?
      `;
const INTERRUPT_RUNNING_ATTEMPT = `UPDATE ctm_runtime_goal_attempts SET status = 'interrupted',
        stop_kind = 'user_interrupt', finished_at_ms = ?
        WHERE goal_id = ? AND status = 'running'`;
const CANCEL_GOAL_UPDATE = `UPDATE ctm_runtime_goals SET status = 'cancelled', phase = 'idle',
        status_reason = ?, lease_owner = '', lease_token = '', lease_expires_at_ms = 0, terminal_at_ms = ?,
        version = version + 1, updated_at_ms = ? WHERE goal_id = ? AND version = ?`;
const ACQUIRE_LEASE_UPDATE = `
        UPDATE ctm_runtime_goals SET lease_owner = ?, lease_token = ?, lease_expires_at_ms = ?,
          version = version + 1, updated_at_ms = ?
        WHERE goal_id = ? AND version = ?
      `;
const RENEW_LEASE_UPDATE = `
        UPDATE ctm_runtime_goals SET lease_expires_at_ms = ?, version = version + 1, updated_at_ms = ?
        WHERE goal_id = ? AND version = ?
      `;
const INSERT_ATTEMPT = `
        INSERT INTO ctm_runtime_goal_attempts (
          goal_id, attempt_no, contract_version, activation_turn_id, provider_run_id, status,
          start_revision, start_revision_identity_json, started_at_ms
        ) VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?)
      `;
const START_ATTEMPT_GOAL_UPDATE = `
        UPDATE ctm_runtime_goals SET attempt_count = ?, current_activation_turn_id = ?,
          phase = 'running', version = version + 1, updated_at_ms = ?
        WHERE goal_id = ? AND version = ?
      `;
const FINISH_ATTEMPT_UPDATE = `
        UPDATE ctm_runtime_goal_attempts SET
          status = ?, end_revision = ?, end_revision_identity_json = ?,
          candidate_answer_ref = ?, stop_kind = ?, progress_fingerprint = ?,
          result_json = ?, finished_at_ms = ?
        WHERE goal_id = ? AND attempt_no = ? AND status = 'running'
      `;
const FINISH_ATTEMPT_GOAL_UPDATE = `
        UPDATE ctm_runtime_goals SET phase = 'evaluating', tokens_used = tokens_used + ?,
          cost_usd = cost_usd + ?, version = version + 1, updated_at_ms = ?
        WHERE goal_id = ? AND version = ?
      `;
const EVIDENCE_SOURCE_FINGERPRINT = `SELECT goal_id, source_fingerprint FROM ctm_runtime_goal_evidence
         WHERE goal_id = ? AND source_event_id = ?`;
const INSERT_EVIDENCE = `
        INSERT INTO ctm_runtime_goal_evidence (
          evidence_id, goal_id, attempt_no, source_event_id, kind, authority,
          requirement_ids_json, workspace_revision, subject_json, result, digest,
          transcript_ref, source_fingerprint, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `;
const EVIDENCE_GOAL_UPDATE = `
        UPDATE ctm_runtime_goals SET version = version + 1, updated_at_ms = ?
        WHERE goal_id = ? AND version = ?
      `;
const INSERT_VERIFICATION = `
        INSERT INTO ctm_runtime_goal_verifications (
          verification_id, goal_id, attempt_no, workspace_revision, status,
          plan_json, result_json, reason, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `;
const ATTEMPT_VERIFICATION_UPDATE = `
        UPDATE ctm_runtime_goal_attempts
        SET verification_plan_json = ?, verification_result_json = ?
        WHERE goal_id = ? AND attempt_no = ?
      `;
const VERIFICATION_GOAL_UPDATE = `
        UPDATE ctm_runtime_goals SET phase = 'verifying', version = version + 1, updated_at_ms = ?
        WHERE goal_id = ? AND version = ?
      `;
const ATTEMPT_EVALUATION_UPDATE = `
        UPDATE ctm_runtime_goal_attempts SET evaluation_json = ?
        WHERE goal_id = ? AND attempt_no = ?
      `;
const EVALUATION_GOAL_UPDATE = `
        UPDATE ctm_runtime_goals SET phase = 'evaluating', version = version + 1, updated_at_ms = ?
        WHERE goal_id = ? AND version = ?
      `;
const INTERRUPT_ATTEMPT_ON_PAUSE = `UPDATE ctm_runtime_goal_attempts SET status = 'interrupted',
          stop_kind = 'user_interrupt', finished_at_ms = ?
          WHERE goal_id = ? AND status = 'running'`;
const ATTEMPT_PROGRESS_FINGERPRINT_UPDATE = `
          UPDATE ctm_runtime_goal_attempts SET progress_fingerprint = ?
          WHERE goal_id = ? AND attempt_no = ?
        `;
const CONTROLLER_DECISION_GOAL_UPDATE = `
        UPDATE ctm_runtime_goals SET status = ?, phase = ?, status_reason = ?,
          no_progress_streak = ?, progress_fingerprint = ?, lease_owner = ?, lease_token = ?,
          lease_expires_at_ms = ?, terminal_at_ms = ?, version = version + 1,
          updated_at_ms = ? WHERE goal_id = ? AND version = ?
      `;
const RECOVER_EXPIRED_ATTEMPT_UPDATE = `
        UPDATE ctm_runtime_goal_attempts SET status = 'interrupted', stop_kind = 'user_interrupt',
          finished_at_ms = ? WHERE goal_id = ? AND attempt_no = ? AND status = 'running'
      `;
const RECOVER_ATTEMPT_GOAL_UPDATE = `
        UPDATE ctm_runtime_goals SET phase = 'continuing', lease_owner = '', lease_token = '',
          lease_expires_at_ms = 0, version = version + 1, updated_at_ms = ?
        WHERE goal_id = ? AND version = ?
      `;
const ATTEMPT_BY_NUMBER = `SELECT * FROM ctm_runtime_goal_attempts
        WHERE goal_id=? AND attempt_no=?`;
const INTERACTION_GOAL_PHASE_UPDATE = `UPDATE ctm_runtime_goals SET phase=?,status_reason=?,lease_owner='',lease_token='',
        lease_expires_at_ms=0,version=version+1,updated_at_ms=? WHERE goal_id=? AND version=?`;
const INTERACTION_RESOLVED_GOAL_UPDATE = `UPDATE ctm_runtime_goals SET phase='continuing',status_reason='interaction_resolved',
        lease_owner='',lease_token='',lease_expires_at_ms=0,version=version+1,updated_at_ms=?
        WHERE goal_id=? AND version=?`;
const ATTEMPT_STATUS_BY_NUMBER = `SELECT status FROM ctm_runtime_goal_attempts
        WHERE goal_id=? AND attempt_no=?`;
const PRIOR_DELIVERY_ATTEMPT_STATUS = `SELECT status FROM ctm_runtime_goal_attempts
          WHERE goal_id=? AND attempt_no=?`;
const TERMINATE_GOAL_BLOCK_UPDATE = `UPDATE ctm_runtime_goals SET status='blocked',phase='idle',status_reason=?,
        lease_owner='',lease_token='',lease_expires_at_ms=0,version=version+1,updated_at_ms=?
        WHERE goal_id=? AND version=?`;
const LATEST_ATTEMPT_RESULT = `SELECT attempt_no,result_json FROM ctm_runtime_goal_attempts
        WHERE goal_id=? ORDER BY attempt_no DESC LIMIT 1`;
const RESOLVE_WAIT_GOAL_UPDATE = `UPDATE ctm_runtime_goals SET phase='continuing',status_reason='wait_resolved',
        lease_owner='',lease_token='',lease_expires_at_ms=0,version=version+1,updated_at_ms=?
        WHERE goal_id=? AND version=?`;
const TRANSITION_INTERRUPT_ATTEMPT = `UPDATE ctm_runtime_goal_attempts SET status = 'interrupted',
          stop_kind = 'user_interrupt', finished_at_ms = ?
          WHERE goal_id = ? AND status = 'running'`;
const TRANSITION_GOAL_UPDATE = `
        UPDATE ctm_runtime_goals SET status = ?, phase = ?, status_reason = ?,
          lease_owner = ?, lease_token = ?, lease_expires_at_ms = ?, terminal_at_ms = ?,
          version = version + 1, updated_at_ms = ?
        WHERE goal_id = ? AND version = ?
      `;
const ATTEMPTS_FOR_GOAL = `
      SELECT * FROM ctm_runtime_goal_attempts WHERE goal_id = ? ORDER BY attempt_no ASC
    `;
const EVIDENCE_FOR_GOAL = `
      SELECT * FROM ctm_runtime_goal_evidence
      WHERE goal_id = ? ORDER BY attempt_no ASC, created_at_ms ASC, evidence_id ASC
    `;
const VERIFICATIONS_FOR_GOAL = `
      SELECT * FROM ctm_runtime_goal_verifications
      WHERE goal_id = ? ORDER BY attempt_no ASC, created_at_ms ASC, verification_id ASC
    `;

module.exports = {
  ACQUIRE_LEASE_UPDATE,
  ARM_REDRIVE_UPDATE,
  ATTEMPTS_FOR_GOAL,
  ATTEMPT_BY_NUMBER,
  ATTEMPT_EVALUATION_UPDATE,
  ATTEMPT_PROGRESS_FINGERPRINT_UPDATE,
  ATTEMPT_STATUS_BY_NUMBER,
  ATTEMPT_VERIFICATION_UPDATE,
  CANCEL_GOAL_UPDATE,
  CONTROLLER_DECISION_GOAL_UPDATE,
  EVALUATION_GOAL_UPDATE,
  EVIDENCE_FOR_GOAL,
  EVIDENCE_GOAL_UPDATE,
  EVIDENCE_SOURCE_FINGERPRINT,
  FINISH_ATTEMPT_GOAL_UPDATE,
  FINISH_ATTEMPT_UPDATE,
  INSERT_ATTEMPT,
  INSERT_EVIDENCE,
  INSERT_GOAL,
  INSERT_OBJECTIVE_VERSION,
  INSERT_REQUIREMENT,
  INSERT_VERIFICATION,
  INTERACTION_GOAL_PHASE_UPDATE,
  INTERACTION_RESOLVED_GOAL_UPDATE,
  INTERRUPT_ATTEMPT_ON_PAUSE,
  INTERRUPT_RUNNING_ATTEMPT,
  LATEST_ATTEMPT_RESULT,
  LATEST_GOAL_FOR_SESSION,
  OBJECTIVE_VERSION_BY_ID,
  OBJECTIVE_VERSION_GOAL_UPDATE,
  OBJECTIVE_VERSION_NUMBERS,
  OPEN_GOAL_FOR_SESSION,
  PRIOR_DELIVERY_ATTEMPT_STATUS,
  RECOVERABLE_GOALS,
  RECOVER_ATTEMPT_GOAL_UPDATE,
  RECOVER_EXPIRED_ATTEMPT_UPDATE,
  REDRIVE_GOAL_UPDATE,
  RENEW_LEASE_UPDATE,
  REQUIREMENTS_FOR_VERSION,
  RESOLVE_WAIT_GOAL_UPDATE,
  RESUME_GOAL_UPDATE,
  START_ATTEMPT_GOAL_UPDATE,
  TERMINATE_GOAL_BLOCK_UPDATE,
  TRANSITION_GOAL_UPDATE,
  TRANSITION_INTERRUPT_ATTEMPT,
  VERIFICATIONS_FOR_GOAL,
  VERIFICATION_GOAL_UPDATE,
};
