'use strict';

// Pure event-spec builders for the goal event ledger.

function goalResumeNoopEvent({ idempotencyKey, goalId, normalized, idempotencyHash, now }) {
  return {
    operation: 'createOrResume',
    idempotencyKey,
    eventType: 'goal.resume_noop',
    payload: { proposedGoalId: goalId, contractVersion: normalized.contractVersion },
    idempotencyHash,
    now,
  };
}
function goalResumeNoopEvent2({ idempotencyKey, goalId, normalized, idempotencyHash, now }) {
  return {
    operation: 'createOrResume',
    idempotencyKey,
    eventType: 'goal.resume_noop',
    payload: { proposedGoalId: goalId, contractVersion: normalized.contractVersion },
    idempotencyHash,
    now,
  };
}
function goalCreatedEvent({ idempotencyKey, sourceRuntimeTurnId, idempotencyHash, now }) {
  return {
    operation: 'createOrResume',
    idempotencyKey,
    eventType: 'goal.created',
    payload: { contractVersion: 1, sourceRuntimeTurnId },
    idempotencyHash,
    now,
  };
}
function goalObjectiveVersionAddedEvent({ idempotencyKey, normalized, idempotencyHash, now }) {
  return {
    operation: 'addObjectiveVersion',
    idempotencyKey,
    eventType: 'goal.objective_version_added',
    payload: { contractVersion: normalized.contractVersion },
    idempotencyHash,
    now,
  };
}
function goalResumedEvent({ idempotencyKey, activationTurnId, idempotencyHash, now }) {
  return {
    operation: 'resumeGoal', idempotencyKey, eventType: 'goal.resumed',
    payload: { activationTurnId, freshAudit: true }, idempotencyHash, now,
  };
}
function goalRedriveArmedEvent({ idempotencyKey, nextRedriveAtMs, idempotencyHash, now }) {
  return {
    operation: 'armGoalRedrive', idempotencyKey, eventType: 'goal.redrive_armed',
    payload: { nextRedriveAtMs }, idempotencyHash, now,
  };
}
function goalRedrivenEvent({ idempotencyKey, idempotencyHash, now }) {
  return {
    operation: 'redriveGoal', idempotencyKey, eventType: 'goal.redriven',
    payload: {}, idempotencyHash, now,
  };
}
function goalCancelledEvent({ idempotencyKey, reason, idempotencyHash, now }) {
  return {
    operation: 'cancelGoal', idempotencyKey, eventType: 'goal.cancelled',
    payload: { reason }, idempotencyHash, now,
  };
}
function goalLeaseAcquiredEvent({ idempotencyKey, owner, expiresAt, idempotencyHash, now }) {
  return {
    operation: 'acquireLease',
    idempotencyKey,
    eventType: 'goal.lease_acquired',
    payload: { owner, leaseExpiresAtMs: expiresAt },
    idempotencyHash,
    now,
  };
}
function goalLeaseRenewedEvent({ idempotencyKey, owner, expiresAt, idempotencyHash, idempotencyAuthHash, now }) {
  return {
    operation: 'renewLease',
    idempotencyKey,
    eventType: 'goal.lease_renewed',
    payload: { owner, leaseExpiresAtMs: expiresAt },
    idempotencyHash,
    idempotencyAuthHash,
    now,
  };
}
function goalAttemptStartedEvent({ idempotencyKey, attemptNo, activationTurnId, providerRunId, startRevision, startRevisionIdentity, idempotencyHash, idempotencyAuthHash, now }) {
  return {
    operation: 'startAttempt',
    idempotencyKey,
    eventType: 'goal.attempt_started',
    attemptNo,
    payload: { activationTurnId, providerRunId, startRevision, startRevisionIdentity },
    idempotencyHash,
    idempotencyAuthHash,
    now,
  };
}
function goalAttemptFinishedEvent({ idempotencyKey, attemptNo, status, endRevision, endRevisionIdentity, candidateAnswerRef, stopKind, progressFingerprint, idempotencyHash, idempotencyAuthHash, now }) {
  return {
    operation: 'finishAttempt',
    idempotencyKey,
    eventType: 'goal.attempt_finished',
    attemptNo,
    payload: {
      status, endRevision, endRevisionIdentity, candidateAnswerRef, stopKind, progressFingerprint,
    },
    idempotencyHash,
    idempotencyAuthHash,
    now,
  };
}
function goalEvidenceDuplicateIgnoredEvent({ idempotencyKey, attemptNo, evidenceId, sourceEventId, idempotencyHash, idempotencyAuthHash, now }) {
  return {
    operation: 'appendEvidence',
    idempotencyKey,
    eventType: 'goal.evidence_duplicate_ignored',
    attemptNo,
    payload: { evidenceId, sourceEventId },
    idempotencyHash,
    idempotencyAuthHash,
    now,
  };
}
function goalEvidenceRecordedEvent({ idempotencyKey, attemptNo, evidenceId, sourceEventId, kind, workspaceRevision, result, idempotencyHash, idempotencyAuthHash, now }) {
  return {
    operation: 'appendEvidence',
    idempotencyKey,
    eventType: 'goal.evidence_recorded',
    attemptNo,
    payload: { evidenceId, sourceEventId, kind, workspaceRevision, result },
    idempotencyHash,
    idempotencyAuthHash,
    now,
  };
}
function goalVerificationRecordedEvent({ idempotencyKey, attemptNo, verificationId, workspaceRevision, status, reason, idempotencyHash, idempotencyAuthHash, now }) {
  return {
    operation: 'recordVerification',
    idempotencyKey,
    eventType: 'goal.verification_recorded',
    attemptNo,
    payload: { verificationId, workspaceRevision, status, reason },
    idempotencyHash,
    idempotencyAuthHash,
    now,
  };
}
function goalEvaluatedEvent({ idempotencyKey, attemptNo, evaluation, idempotencyHash, idempotencyAuthHash, now }) {
  return {
    operation: 'recordEvaluation',
    idempotencyKey,
    eventType: 'goal.evaluated',
    attemptNo,
    payload: { evaluation },
    idempotencyHash,
    idempotencyAuthHash,
    now,
  };
}
function applyControllerDecisionEvent({ idempotencyKey, eventType, attemptNo, payloadValue, idempotencyHash, now, idempotencyAuthHash }) {
  return {
    operation: 'applyControllerDecision', idempotencyKey, eventType,
    attemptNo: attemptNo || null, payload: payloadValue, idempotencyHash, now,
    idempotencyAuthHash,
  };
}
function goalAttemptRecoveredEvent({ idempotencyKey, attemptNo, idempotencyHash, now, idempotencyAuthHash }) {
  return {
    operation: 'recoverExpiredAttempt', idempotencyKey,
    eventType: 'goal.attempt_recovered', attemptNo,
    payload: { reason: 'expired_lease' }, idempotencyHash, now,
    idempotencyAuthHash,
  };
}
function interactionRequestedEvent({ idempotencyKey, normalized, now }) {
  return {
    operation: 'createExternalInteraction', idempotencyKey, eventType: 'interaction.requested',
    attemptNo: normalized.attemptNo,
    payload: {
      interactionId: normalized.interactionId, requestId: normalized.requestId,
      kind: normalized.kind, source: normalized.source,
      providerTurnId: normalized.providerTurnId, toolCallId: normalized.toolCallId,
    },
    idempotencyHash: normalized.semanticHash, now,
  };
}
function interactionActionRecordedEvent({ idempotencyKey, Number, row, cleanId, action, state, pendingReason, digest, now }) {
  return { operation: 'recordExternalInteractionAction', idempotencyKey,
  eventType: 'interaction.action_recorded', attemptNo: Number(row.attempt_no),
  payload: { interactionId: cleanId, action, state, pendingReason }, idempotencyHash: digest, now };
}
function interactionResolvedEvent({ idempotencyKey, Number, row, cleanId, protectedValue, digest, now }) {
  return {
    operation: 'resolveExternalInteraction', idempotencyKey,
    eventType: 'interaction.resolved', attemptNo: Number(row.attempt_no),
    payload: { interactionId: cleanId, requestId: row.request_id, attemptNo: Number(row.attempt_no),
      protectedInput: protectedValue }, idempotencyHash: digest, now,
  };
}
function _terminateExternalInteractionEvent({ status, idempotencyKey, Number, row, cleanId, commandHash, now }) {
  return { operation: `${status}ExternalInteraction`, idempotencyKey,
  eventType: `interaction.${status}`, attemptNo: Number(row.attempt_no), payload: { interactionId: cleanId },
  idempotencyHash: commandHash(`${status}ExternalInteraction`, cleanId, {}), now };
}
function resolveWaitEvent({ keyring, idempotencyKey, eventType, Number, row, kind, requestId, cleanGoalId, text, source, idempotencyHash, now }) {
  return {
    operation: 'resolveWait', idempotencyKey, eventType, attemptNo: Number(row.attempt_no),
    payload: { kind, requestId, attemptNo: Number(row.attempt_no), inputRef: `wait-input:${cleanGoalId}:${row.attempt_no}:${requestId}`,
      protectedInput: keyring.protect({ text, source }, cleanGoalId) },
    idempotencyHash, now,
  };
}
function transitionGoalEvent({ idempotencyKey, eventType, payloadValue, idempotencyHash, idempotencyAuthHash, now }) {
  return {
    operation: 'transitionGoal',
    idempotencyKey,
    eventType,
    payload: payloadValue,
    idempotencyHash,
    idempotencyAuthHash,
    now,
  };
}

module.exports = {
  _terminateExternalInteractionEvent,
  applyControllerDecisionEvent,
  goalAttemptFinishedEvent,
  goalAttemptRecoveredEvent,
  goalAttemptStartedEvent,
  goalCancelledEvent,
  goalCreatedEvent,
  goalEvaluatedEvent,
  goalEvidenceDuplicateIgnoredEvent,
  goalEvidenceRecordedEvent,
  goalLeaseAcquiredEvent,
  goalLeaseRenewedEvent,
  goalObjectiveVersionAddedEvent,
  goalRedriveArmedEvent,
  goalRedrivenEvent,
  goalResumeNoopEvent,
  goalResumeNoopEvent2,
  goalResumedEvent,
  goalVerificationRecordedEvent,
  interactionActionRecordedEvent,
  interactionRequestedEvent,
  interactionResolvedEvent,
  resolveWaitEvent,
  transitionGoalEvent,
};
