'use strict';

// Persisted-row to domain-object mappers.

const {
  GoalStoreCorruptionError,
} = require('./errors');
const {
  normalizeInteractionLifecycle, normalizeProtectedFallbackPayload,
} = require('./interaction-validation');
const {
  parsePersistedJson, projectAttemptContinuation, revealWaitInput,
} = require('./primitives');

function interactionFromRow(row, keyring = null, { includeProtectedContinuation = false,
  includeProtectedFallbackPayload = false, includeProtectedActionOutcome = false } = {}) {
  if (!row) return null;
  const interaction = {
    interactionId: row.interaction_id,
    goalId: row.goal_id,
    ctmSessionId: row.ctm_session_id,
    attemptNo: Number(row.attempt_no),
    contractVersion: Number(row.contract_version),
    providerTurnId: row.provider_turn_id,
    toolCallId: row.tool_call_id,
    requestId: row.request_id,
    kind: row.kind,
    source: row.source,
    origin: row.origin,
    displayUrl: row.display_url,
    message: row.message,
    browser: parsePersistedJson(row.browser_json, 'ctm_runtime_external_interactions', row.interaction_id, 'browser_json'),
    completion: parsePersistedJson(row.completion_json, 'ctm_runtime_external_interactions', row.interaction_id, 'completion_json'),
    question: parsePersistedJson(row.question_json || '{}',
      'ctm_runtime_external_interactions', row.interaction_id, 'question_json'),
    allowedActions: parsePersistedJson(row.allowed_actions_json, 'ctm_runtime_external_interactions', row.interaction_id, 'allowed_actions_json'),
    status: row.status,
    version: Number(row.version),
    deadlineAtMs: row.deadline_at_ms == null ? null : Number(row.deadline_at_ms),
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
    resolvedAtMs: Number(row.resolved_at_ms),
    deliveryStatus: row.delivery_status || 'none',
    deliveryAttemptNo: Number(row.delivery_attempt_no || 0),
    deliveryClaimedAtMs: Number(row.delivery_claimed_at_ms || 0),
    deliveryAckedAtMs: Number(row.delivery_acked_at_ms || 0),
  };
  interaction.lifecycle = normalizeInteractionLifecycle(parsePersistedJson(row.lifecycle_json || '{}',
    'ctm_runtime_external_interactions', row.interaction_id, 'lifecycle_json'), row.interaction_id);
  if (includeProtectedActionOutcome && keyring && row.protected_fallback_payload_json
    && interaction.lifecycle?.actionOutcome) {
    const protectedOutcome = keyring.reveal(parsePersistedJson(row.protected_fallback_payload_json,
      'ctm_runtime_external_interactions', row.interaction_id, 'protected_fallback_payload_json'), row.goal_id);
    const normalized = normalizeProtectedFallbackPayload(protectedOutcome, interaction.lifecycle.actionOutcome.source);
    if (normalized.contentDigest !== interaction.lifecycle.actionOutcome.contentDigest) {
      throw new GoalStoreCorruptionError('ctm_runtime_external_interactions', row.interaction_id,
        'protected_fallback_payload_json');
    }
    interaction.lifecycle.actionOutcome = { ...interaction.lifecycle.actionOutcome, content: normalized.content };
  }
  if (interaction.lifecycle.browser) interaction.browser = { ...interaction.browser, ...interaction.lifecycle.browser };
  if (keyring && row.protected_resolution_json) {
    interaction.resolution = keyring.reveal(parsePersistedJson(
      row.protected_resolution_json, 'ctm_runtime_external_interactions', row.interaction_id,
      'protected_resolution_json',
    ), row.goal_id);
  }
  if (includeProtectedContinuation && keyring && row.protected_continuation_json && interaction.resolution?.continuation) {
    const continuation = keyring.reveal(parsePersistedJson(row.protected_continuation_json,
      'ctm_runtime_external_interactions', row.interaction_id, 'protected_continuation_json'), row.goal_id);
    interaction.resolution.continuation = { ...interaction.resolution.continuation, ...continuation };
  }
  if (includeProtectedFallbackPayload && keyring && row.protected_fallback_payload_json
    && interaction.resolution?.fallbackPayload) {
    const fallback = keyring.reveal(parsePersistedJson(row.protected_fallback_payload_json,
      'ctm_runtime_external_interactions', row.interaction_id, 'protected_fallback_payload_json'), row.goal_id);
    const normalized = normalizeProtectedFallbackPayload(fallback, interaction.resolution.fallbackPayload.source);
    if (normalized.contentDigest !== interaction.resolution.fallbackPayload.contentDigest) {
      throw new GoalStoreCorruptionError('ctm_runtime_external_interactions', row.interaction_id,
        'protected_fallback_payload_json');
    }
    interaction.resolution.fallbackPayload = { ...interaction.resolution.fallbackPayload, content: normalized.content };
  }
  return interaction;
}

function goalFromRow(row) {
  if (!row) return null;
  return {
    goalId: row.goal_id,
    ctmSessionId: row.ctm_session_id,
    sourceRuntimeTurnId: row.source_runtime_turn_id,
    currentActivationTurnId: row.current_activation_turn_id,
    status: row.status,
    phase: row.phase,
    statusReason: row.status_reason,
    objectiveText: row.objective_text,
    objectiveHash: row.objective_hash,
    contractVersion: Number(row.contract_version),
    contract: parsePersistedJson(
      row.contract_json, 'ctm_runtime_goals', row.goal_id, 'contract_json',
    ),
    version: Number(row.version),
    attemptCount: Number(row.attempt_count),
    noProgressStreak: Number(row.no_progress_streak),
    progressFingerprint: row.progress_fingerprint || '',
    tokensUsed: Number(row.tokens_used),
    costUsd: Number(row.cost_usd),
    tokenBudget: row.token_budget == null ? null : Number(row.token_budget),
    costBudgetUsd: row.cost_budget_usd == null ? null : Number(row.cost_budget_usd),
    attemptBudget: row.attempt_budget == null ? null : Number(row.attempt_budget),
    deadlineAtMs: row.deadline_at_ms == null ? null : Number(row.deadline_at_ms),
    leaseOwner: row.lease_owner,
    leaseToken: row.lease_token || '',
    leaseExpiresAtMs: Number(row.lease_expires_at_ms),
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
    terminalAtMs: Number(row.terminal_at_ms),
    redriveAttempts: Number(row.redrive_attempts || 0),
    nextRedriveAtMs: row.next_redrive_at_ms == null ? null : Number(row.next_redrive_at_ms),
  };
}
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
  goalFromRow,
  interactionFromRow,
  objectiveVersionFromRow,
  requirementFromRow,
  verificationFactFromRow,
};
