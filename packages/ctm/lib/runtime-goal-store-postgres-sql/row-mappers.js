'use strict';

// Persisted-row to domain-object mappers (Postgres lane).

const {
  parsePersistedJson, projectAttemptContinuation, revealWaitInput,
} = require('../runtime-goal-store-sql/primitives');
function objectiveVersionFromRow(row) {
  return {
    goalId: row.goal_id,
    contractVersion: Number(row.contract_version),
    objectiveText: row.objective_text,
    objectiveHash: row.objective_hash,
    contract: parsePersistedJson(
      row.contract_json,
      'ctm_runtime_goal_objective_versions',
      `${row.goal_id}:${row.contract_version}`,
      'contract_json',
    ),
    createdAtMs: Number(row.created_at_ms),
  };
}
function requirementFromRow(row) {
  return {
    goalId: row.goal_id,
    contractVersion: Number(row.contract_version),
    requirementId: row.requirement_id,
    requirement: parsePersistedJson(
      row.requirement_json,
      'ctm_runtime_goal_requirements',
      `${row.goal_id}:${row.contract_version}:${row.requirement_id}`,
      'requirement_json',
    ),
    createdAtMs: Number(row.created_at_ms),
  };
}
function evidenceFromRow(row) {
  return {
    evidenceId: row.evidence_id,
    goalId: row.goal_id,
    attemptNo: Number(row.attempt_no),
    sourceEventId: row.source_event_id,
    kind: row.kind,
    authority: row.authority,
    requirementIds: parsePersistedJson(
      row.requirement_ids_json, 'ctm_runtime_goal_evidence', row.evidence_id, 'requirement_ids_json',
    ),
    workspaceRevision: Number(row.workspace_revision),
    subject: parsePersistedJson(
      row.subject_json, 'ctm_runtime_goal_evidence', row.evidence_id, 'subject_json',
    ),
    result: row.result,
    digest: row.digest,
    transcriptRef: row.transcript_ref,
    createdAtMs: Number(row.created_at_ms),
  };
}
function attemptFromRow(row, keyring, includeProtectedContinuation) {
  return {
    goalId: row.goal_id,
    attemptNo: Number(row.attempt_no),
    contractVersion: Number(row.contract_version || 1),
    activationTurnId: row.activation_turn_id,
    providerRunId: row.provider_run_id,
    status: row.status,
    startRevision: Number(row.start_revision),
    startRevisionIdentity: parsePersistedJson(
      row.start_revision_identity_json || '{}',
      'ctm_runtime_goal_attempts', `${row.goal_id}:${row.attempt_no}`, 'start_revision_identity_json',
    ),
    endRevision: Number(row.end_revision),
    endRevisionIdentity: parsePersistedJson(
      row.end_revision_identity_json || '{}',
      'ctm_runtime_goal_attempts', `${row.goal_id}:${row.attempt_no}`, 'end_revision_identity_json',
    ),
    candidateAnswerRef: row.candidate_answer_ref,
    stopKind: row.stop_kind,
    result: projectAttemptContinuation(keyring, parsePersistedJson(
      row.result_json || '{}', 'ctm_runtime_goal_attempts', `${row.goal_id}:${row.attempt_no}`, 'result_json',
    ), row.goal_id, includeProtectedContinuation),
    evaluation: parsePersistedJson(
      row.evaluation_json, 'ctm_runtime_goal_attempts', `${row.goal_id}:${row.attempt_no}`, 'evaluation_json',
    ),
    verificationPlan: parsePersistedJson(
      row.verification_plan_json,
      'ctm_runtime_goal_attempts',
      `${row.goal_id}:${row.attempt_no}`,
      'verification_plan_json',
    ),
    verificationResult: parsePersistedJson(
      row.verification_result_json,
      'ctm_runtime_goal_attempts',
      `${row.goal_id}:${row.attempt_no}`,
      'verification_result_json',
    ),
    progressFingerprint: row.progress_fingerprint,
    startedAtMs: Number(row.started_at_ms),
    finishedAtMs: Number(row.finished_at_ms),
  };
}
function verificationFactFromRow(row) {
  return {
    verificationId: row.verification_id,
    goalId: row.goal_id,
    attemptNo: Number(row.attempt_no),
    workspaceRevision: Number(row.workspace_revision),
    status: row.status,
    plan: parsePersistedJson(
      row.plan_json, 'ctm_runtime_goal_verifications', row.verification_id, 'plan_json',
    ),
    result: parsePersistedJson(
      row.result_json, 'ctm_runtime_goal_verifications', row.verification_id, 'result_json',
    ),
    reason: row.reason,
    createdAtMs: Number(row.created_at_ms),
  };
}
function eventFromRow(row, keyring) {
  return {
    goalId: row.goal_id,
    seq: Number(row.seq),
    eventId: row.event_id,
    eventType: row.event_type,
    attemptNo: row.attempt_no == null ? null : Number(row.attempt_no),
    payload: revealWaitInput(keyring, parsePersistedJson(
      row.payload_json, 'ctm_runtime_goal_events', `${row.goal_id}:${row.seq}`, 'payload_json',
    ), row.goal_id),
    createdAtMs: Number(row.created_at_ms),
  };
}

module.exports = {
  attemptFromRow,
  eventFromRow,
  evidenceFromRow,
  objectiveVersionFromRow,
  requirementFromRow,
  verificationFactFromRow,
};
