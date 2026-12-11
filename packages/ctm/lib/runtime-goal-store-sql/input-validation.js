'use strict';

// Pure input normalizers for the store's mutating commands.

const crypto = require('node:crypto');
const { validateDurableVerificationFact } = require('../runtime-goal-verification-contract');
const {
  GoalStoreConflictError,
} = require('./errors');
const {
  boundedInteractionString, externalInteractionActionRequestDigest, normalizeInteractionBrowser, normalizeProtectedFallbackPayload, rejectSensitiveInteractionMetadata, rejectUnknownInteractionFields,
} = require('./interaction-validation');
const {
  commandHash, ensureEnum, finiteNumber, leaseAuthorizationHash, normalizeContract, optionalLeaseAuthorization,
  optionalString, plainSerializable, requiredString, safeInteger, stableJson,
} = require('./primitives');
const {
  ACTIVE_LEASE_RELEASE_PHASES, ATTEMPT_STATUSES, EXTERNAL_INTERACTION_ACTION_STATES, GOAL_STATUSES, TERMINAL_STATUSES, VERIFICATION_STATUSES,
} = require('./store-values');
function normalizeCreateOrResumeInput(input) {
  const goalId = requiredString(input.goalId, 'goalId');
  const ctmSessionId = requiredString(input.ctmSessionId, 'ctmSessionId');
  const sourceRuntimeTurnId = requiredString(input.sourceRuntimeTurnId, 'sourceRuntimeTurnId');
  const currentActivationTurnId = optionalString(input.currentActivationTurnId, 'currentActivationTurnId');
  const expectedVersion = safeInteger(input.expectedVersion, 'expectedVersion');
  if (expectedVersion !== 0) throw new GoalStoreConflictError(goalId, expectedVersion, 0);
  const idempotencyKey = requiredString(input.idempotencyKey, 'idempotencyKey');
  const normalized = normalizeContract(input.contract, 1);
  const tokenBudget = input.tokenBudget == null ? null : safeInteger(input.tokenBudget, 'tokenBudget');
  const costBudgetUsd = input.costBudgetUsd == null ? null : finiteNumber(input.costBudgetUsd, 'costBudgetUsd');
  const attemptBudget = input.attemptBudget == null ? null : safeInteger(input.attemptBudget, 'attemptBudget');
  const deadlineAtMs = input.deadlineAtMs == null ? null : safeInteger(input.deadlineAtMs, 'deadlineAtMs');
  const payload = {
    ctmSessionId,
    sourceRuntimeTurnId,
    currentActivationTurnId,
    contract: normalized.contract,
    tokenBudget,
    costBudgetUsd,
    attemptBudget,
    deadlineAtMs,
  };
  const idempotencyHash = commandHash('createOrResume', goalId, payload);

  return { goalId, ctmSessionId, sourceRuntimeTurnId, currentActivationTurnId, expectedVersion, idempotencyKey, normalized, tokenBudget, costBudgetUsd, attemptBudget, deadlineAtMs, payload, idempotencyHash };
}
function normalizeAddObjectiveVersionInput(goalId, input) {
  const cleanGoalId = requiredString(goalId, 'goalId');
  const idempotencyKey = requiredString(input.idempotencyKey, 'idempotencyKey');
  const normalized = normalizeContract(input.contract);
  const payload = { contract: normalized.contract };
  const idempotencyHash = commandHash('addObjectiveVersion', cleanGoalId, payload);
  return { cleanGoalId, idempotencyKey, normalized, payload, idempotencyHash };
}
function normalizeResumeGoalInput(goalId, input) {
  const cleanGoalId = requiredString(goalId, 'goalId');
  const activationTurnId = requiredString(input.activationTurnId, 'activationTurnId');
  const idempotencyKey = requiredString(input.idempotencyKey, 'idempotencyKey');
  const idempotencyHash = commandHash('resumeGoal', cleanGoalId, { activationTurnId });
  return { cleanGoalId, activationTurnId, idempotencyKey, idempotencyHash };
}
function normalizeArmRedriveInput(goalId, input) {
  const cleanGoalId = requiredString(goalId, 'goalId');
  const nextRedriveAtMs = safeInteger(input.nextRedriveAtMs, 'nextRedriveAtMs', { min: 0 });
  const idempotencyKey = requiredString(input.idempotencyKey, 'idempotencyKey');
  const idempotencyHash = commandHash('armGoalRedrive', cleanGoalId, { nextRedriveAtMs });
  return { cleanGoalId, nextRedriveAtMs, idempotencyKey, idempotencyHash };
}
function normalizeRedriveGoalInput(goalId, input) {
  const cleanGoalId = requiredString(goalId, 'goalId');
  const idempotencyKey = requiredString(input.idempotencyKey, 'idempotencyKey');
  const idempotencyHash = commandHash('redriveGoal', cleanGoalId, {});
  return { cleanGoalId, idempotencyKey, idempotencyHash };
}
function normalizeCancelGoalInput(goalId, input) {
  const cleanGoalId = requiredString(goalId, 'goalId');
  const reason = optionalString(input.reason, 'reason') || 'user_cancelled';
  const idempotencyKey = requiredString(input.idempotencyKey, 'idempotencyKey');
  const idempotencyHash = commandHash('cancelGoal', cleanGoalId, { reason });
  return { cleanGoalId, reason, idempotencyKey, idempotencyHash };
}
function normalizeAcquireLeaseInput(goalId, input) {
  const cleanGoalId = requiredString(goalId, 'goalId');
  const owner = requiredString(input.owner, 'owner');
  const ttlMs = safeInteger(input.ttlMs, 'ttlMs', { min: 1 });
  const idempotencyKey = requiredString(input.idempotencyKey, 'idempotencyKey');
  const payload = { owner, ttlMs };
  const idempotencyHash = commandHash('acquireLease', cleanGoalId, payload);
  return { cleanGoalId, owner, ttlMs, idempotencyKey, payload, idempotencyHash };
}
function normalizeRenewLeaseInput(goalId, input) {
  const cleanGoalId = requiredString(goalId, 'goalId');
  const owner = requiredString(input.owner, 'owner');
  const leaseToken = requiredString(input.leaseToken, 'leaseToken');
  const ttlMs = safeInteger(input.ttlMs, 'ttlMs', { min: 1 });
  const idempotencyKey = requiredString(input.idempotencyKey, 'idempotencyKey');
  const idempotencyHash = commandHash('renewLease', cleanGoalId, { ttlMs });
  const idempotencyAuthHash = leaseAuthorizationHash(cleanGoalId, owner, leaseToken);
  return { cleanGoalId, owner, leaseToken, ttlMs, idempotencyKey, idempotencyHash, idempotencyAuthHash };
}
function normalizeStartAttemptInput(goalId, input) {
  const cleanGoalId = requiredString(goalId, 'goalId');
  const leaseOwner = requiredString(input.leaseOwner, 'leaseOwner');
  const leaseToken = requiredString(input.leaseToken, 'leaseToken');
  const activationTurnId = requiredString(input.activationTurnId, 'activationTurnId');
  const providerRunId = optionalString(input.providerRunId, 'providerRunId');
  const startRevision = safeInteger(input.startRevision, 'startRevision');
  const idempotencyKey = requiredString(input.idempotencyKey, 'idempotencyKey');
  const startRevisionIdentity = input.startRevisionIdentity == null
    ? { sequence: startRevision }
    : plainSerializable(input.startRevisionIdentity, 'startRevisionIdentity');
  const payload = { activationTurnId, providerRunId, startRevision, startRevisionIdentity };
  const idempotencyHash = commandHash('startAttempt', cleanGoalId, payload);
  const idempotencyAuthHash = leaseAuthorizationHash(cleanGoalId, leaseOwner, leaseToken);
  return { cleanGoalId, leaseOwner, leaseToken, activationTurnId, providerRunId, startRevision, idempotencyKey, startRevisionIdentity, payload, idempotencyHash, idempotencyAuthHash };
}
function normalizeFinishAttemptInput(goalId, input) {
  const cleanGoalId = requiredString(goalId, 'goalId');
  const leaseOwner = requiredString(input.leaseOwner, 'leaseOwner');
  const leaseToken = requiredString(input.leaseToken, 'leaseToken');
  const attemptNo = safeInteger(input.attemptNo, 'attemptNo', { min: 1 });
  const status = ensureEnum(input.status, ATTEMPT_STATUSES, 'attempt status');
  if (status === 'running') throw new TypeError('finishAttempt status cannot be running');
  const endRevision = safeInteger(input.endRevision, 'endRevision');
  const endRevisionIdentity = input.endRevisionIdentity == null
    ? { sequence: endRevision }
    : plainSerializable(input.endRevisionIdentity, 'endRevisionIdentity');
  const candidateAnswerRef = optionalString(input.candidateAnswerRef, 'candidateAnswerRef');
  const stopKind = optionalString(input.stopKind, 'stopKind');
  const progressFingerprint = optionalString(input.progressFingerprint, 'progressFingerprint');
  const resultValue = input.result == null ? {} : plainSerializable(input.result, 'result');
  const usage = resultValue.usage && typeof resultValue.usage === 'object' ? resultValue.usage : {};
  const inputTokens = usage.inputTokens == null ? 0 : safeInteger(usage.inputTokens, 'result.usage.inputTokens');
  const outputTokens = usage.outputTokens == null ? 0 : safeInteger(usage.outputTokens, 'result.usage.outputTokens');
  const costUsd = usage.costUsd == null ? 0 : finiteNumber(usage.costUsd, 'result.usage.costUsd');
  const tokenDelta = inputTokens + outputTokens;
  if (!Number.isSafeInteger(tokenDelta)) throw new TypeError('result usage token total must be a safe integer');
  const idempotencyKey = requiredString(input.idempotencyKey, 'idempotencyKey');
  const payload = {
    attemptNo, status, endRevision, endRevisionIdentity,
    candidateAnswerRef, stopKind,
    progressFingerprint, result: resultValue,
  };
  const idempotencyHash = commandHash('finishAttempt', cleanGoalId, payload);
  const idempotencyAuthHash = leaseAuthorizationHash(cleanGoalId, leaseOwner, leaseToken);
  return { cleanGoalId, leaseOwner, leaseToken, attemptNo, status, endRevision, endRevisionIdentity, candidateAnswerRef, stopKind, progressFingerprint, resultValue, usage, inputTokens, outputTokens, costUsd, tokenDelta, idempotencyKey, payload, idempotencyHash, idempotencyAuthHash };
}
function normalizeAppendEvidenceInput(goalId, input) {
  const cleanGoalId = requiredString(goalId, 'goalId');
  const leaseOwner = requiredString(input.leaseOwner, 'leaseOwner');
  const leaseToken = requiredString(input.leaseToken, 'leaseToken');
  const evidence = plainSerializable(input.evidence, 'evidence');
  const evidenceId = requiredString(evidence.evidenceId, 'evidence.evidenceId');
  const attemptNo = safeInteger(evidence.attemptNo, 'evidence.attemptNo', { min: 1 });
  const sourceEventId = requiredString(evidence.sourceEventId, 'evidence.sourceEventId');
  const kind = requiredString(evidence.kind, 'evidence.kind');
  const authority = ensureEnum(evidence.authority, new Set(['authoritative', 'informative']), 'evidence authority');
  if (!Array.isArray(evidence.requirementIds)) throw new TypeError('evidence.requirementIds must be an array');
  const workspaceRevision = safeInteger(evidence.workspaceRevision, 'evidence.workspaceRevision');
  const result = ensureEnum(evidence.result, new Set(['passed', 'failed', 'observed']), 'evidence result');
  const digest = requiredString(evidence.digest, 'evidence.digest');
  const transcriptRef = requiredString(evidence.transcriptRef, 'evidence.transcriptRef');
  const subject = evidence.subject == null ? {} : plainSerializable(evidence.subject, 'evidence.subject');
  const sourceFingerprint = commandHash('evidenceSource', cleanGoalId, {
    attemptNo,
    sourceEventId,
    kind,
    authority,
    requirementIds: evidence.requirementIds,
    workspaceRevision,
    subject,
    result,
    digest,
    transcriptRef,
  });
  const idempotencyKey = requiredString(input.idempotencyKey, 'idempotencyKey');
  const payload = { evidence };
  const idempotencyHash = commandHash('appendEvidence', cleanGoalId, payload);
  const idempotencyAuthHash = leaseAuthorizationHash(cleanGoalId, leaseOwner, leaseToken);
  return { cleanGoalId, leaseOwner, leaseToken, evidence, evidenceId, attemptNo, sourceEventId, kind, authority, workspaceRevision, result, digest, transcriptRef, subject, sourceFingerprint, idempotencyKey, payload, idempotencyHash, idempotencyAuthHash };
}
function normalizeRecordVerificationInput(goalId, input) {
  const cleanGoalId = requiredString(goalId, 'goalId');
  const leaseOwner = requiredString(input.leaseOwner, 'leaseOwner');
  const leaseToken = requiredString(input.leaseToken, 'leaseToken');
  const verification = validateDurableVerificationFact(
    plainSerializable(input.verification, 'verification'),
  );
  const verificationId = requiredString(verification.verificationId, 'verification.verificationId');
  const attemptNo = safeInteger(verification.attemptNo, 'verification.attemptNo', { min: 1 });
  const workspaceRevision = safeInteger(verification.workspaceRevision, 'verification.workspaceRevision');
  const status = ensureEnum(verification.status, VERIFICATION_STATUSES, 'verification status');
  const plan = verification.plan == null ? {} : plainSerializable(verification.plan, 'verification.plan');
  const result = verification.result;
  const reason = optionalString(verification.reason, 'verification.reason');
  const idempotencyKey = requiredString(input.idempotencyKey, 'idempotencyKey');
  const payload = { verification };
  const idempotencyHash = commandHash('recordVerification', cleanGoalId, payload);
  const idempotencyAuthHash = leaseAuthorizationHash(cleanGoalId, leaseOwner, leaseToken);
  return { cleanGoalId, leaseOwner, leaseToken, verification, verificationId, attemptNo, workspaceRevision, status, plan, result, reason, idempotencyKey, payload, idempotencyHash, idempotencyAuthHash };
}
function normalizeRecordEvaluationInput(goalId, input) {
  const cleanGoalId = requiredString(goalId, 'goalId');
  const leaseOwner = requiredString(input.leaseOwner, 'leaseOwner');
  const leaseToken = requiredString(input.leaseToken, 'leaseToken');
  const attemptNo = safeInteger(input.attemptNo, 'attemptNo', { min: 1 });
  const evaluation = plainSerializable(input.evaluation, 'evaluation');
  const idempotencyKey = requiredString(input.idempotencyKey, 'idempotencyKey');
  const payload = { attemptNo, evaluation };
  const idempotencyHash = commandHash('recordEvaluation', cleanGoalId, payload);
  const idempotencyAuthHash = leaseAuthorizationHash(cleanGoalId, leaseOwner, leaseToken);
  return { cleanGoalId, leaseOwner, leaseToken, attemptNo, evaluation, idempotencyKey, payload, idempotencyHash, idempotencyAuthHash };
}
function normalizeControllerDecisionInput(goalId, input) {
  const cleanGoalId = requiredString(goalId, 'goalId');
  const status = ensureEnum(input.status, GOAL_STATUSES, 'goal status');
  const phase = optionalString(input.phase, 'phase') || 'idle';
  const statusReason = optionalString(input.statusReason, 'statusReason');
  const attemptNo = safeInteger(input.attemptNo, 'attemptNo');
  const noProgressStreak = safeInteger(input.noProgressStreak, 'noProgressStreak');
  const progressFingerprint = optionalString(input.progressFingerprint, 'progressFingerprint');
  const eventType = requiredString(input.eventType, 'eventType');
  const payloadValue = input.payload == null ? {} : plainSerializable(input.payload, 'payload');
  const leaseAuthorization = optionalLeaseAuthorization(cleanGoalId, input.leaseOwner, input.leaseToken);
  const leaseOwner = leaseAuthorization?.owner || '';
  const leaseToken = leaseAuthorization?.leaseToken || '';
  const releaseLease = input.releaseLease === true || TERMINAL_STATUSES.has(status)
    || status === 'paused' || status === 'blocked' || ACTIVE_LEASE_RELEASE_PHASES.has(phase);
  const idempotencyKey = requiredString(input.idempotencyKey, 'idempotencyKey');
  const payload = {
    status, phase, statusReason, attemptNo, noProgressStreak, progressFingerprint,
    eventType, payload: payloadValue, releaseLease, leaseScoped: Boolean(leaseAuthorization),
  };
  const idempotencyHash = commandHash('applyControllerDecision', cleanGoalId, payload);
  const idempotencyAuthHash = leaseOwner && leaseToken
    ? leaseAuthorizationHash(cleanGoalId, leaseOwner, leaseToken) : '';
  return { cleanGoalId, status, phase, statusReason, attemptNo, noProgressStreak, progressFingerprint, eventType, payloadValue, leaseAuthorization, leaseOwner, leaseToken, releaseLease, idempotencyKey, payload, idempotencyHash, idempotencyAuthHash };
}
function normalizeRecoverExpiredAttemptInput(goalId, input) {
  const cleanGoalId = requiredString(goalId, 'goalId');
  const leaseOwner = requiredString(input.leaseOwner, 'leaseOwner');
  const leaseToken = requiredString(input.leaseToken, 'leaseToken');
  const attemptNo = safeInteger(input.attemptNo, 'attemptNo', { min: 1 });
  const idempotencyKey = requiredString(input.idempotencyKey, 'idempotencyKey');
  const idempotencyHash = commandHash('recoverExpiredAttempt', cleanGoalId, { attemptNo });
  const idempotencyAuthHash = leaseAuthorizationHash(cleanGoalId, leaseOwner, leaseToken);
  return { cleanGoalId, leaseOwner, leaseToken, attemptNo, idempotencyKey, idempotencyHash, idempotencyAuthHash };
}
function normalizeCreateInteractionInput(goalId, input) {
  const cleanGoalId = requiredString(goalId, 'goalId');
  const idempotencyKey = requiredString(input.idempotencyKey, 'idempotencyKey');
  return { cleanGoalId, idempotencyKey };
}
function normalizeRecordInteractionActionInput(interactionId, input) {
  const cleanId = requiredString(interactionId, 'interactionId');
  const sessionId = requiredString(input.ctmSessionId, 'ctmSessionId');
  const action = requiredString(input.action, 'action');
  const state = ensureEnum(requiredString(input.state, 'state'),
    EXTERNAL_INTERACTION_ACTION_STATES, 'interaction action state');
  const browser = normalizeInteractionBrowser(input.browser);
  const pendingReason = boundedInteractionString(input.pendingReason, 'pendingReason', 512, { optional: true });
  const idempotencyKey = requiredString(input.idempotencyKey, 'idempotencyKey');
  const digest = externalInteractionActionRequestDigest(cleanId, input);
  const actionOutcome = normalizeProtectedFallbackPayload(input.fallbackPayload);
  return { cleanId, sessionId, action, state, browser, pendingReason, idempotencyKey, digest, actionOutcome };
}
function normalizeResolveInteractionInput(interactionId, input) {
  const cleanId = requiredString(interactionId, 'interactionId');
  const sessionId = requiredString(input.ctmSessionId, 'ctmSessionId');
  const action = requiredString(input.action, 'action');
  const text = optionalString(input.text, 'text');
  if (text.length > 16_384) throw new TypeError('interaction resolution text exceeds 16384 characters');
  const source = requiredString(input.source, 'source');
  const fallbackPayload = normalizeProtectedFallbackPayload(input.fallbackPayload, source);
  const metadata = input.metadata == null ? {} : plainSerializable(input.metadata, 'metadata');
  rejectSensitiveInteractionMetadata(metadata, 'metadata');
  const digest = commandHash('resolveExternalInteraction', cleanId, {
    action, textDigest: crypto.createHash('sha256').update(text).digest('hex'), source, metadata,
    fallbackPayload: fallbackPayload ? { source: fallbackPayload.source, revision: fallbackPayload.revision,
      byteLength: fallbackPayload.byteLength, contentDigest: fallbackPayload.contentDigest } : null,
  });
  const idempotencyKey = requiredString(input.idempotencyKey, 'idempotencyKey');
  return { cleanId, sessionId, action, text, source, fallbackPayload, metadata, digest, idempotencyKey };
}
function normalizeClaimDeliveryInput(goalId, input) {
  const cleanGoalId = requiredString(goalId, 'goalId');
  const interactionId = requiredString(input.interactionId, 'interactionId');
  const attemptNo = safeInteger(input.attemptNo, 'attemptNo', { min: 1 });
  return { cleanGoalId, interactionId, attemptNo };
}
function normalizeContinuationCompletionInput(goalId, input) {
  const cleanGoalId = requiredString(goalId, 'goalId');
  const interactionId = requiredString(input.interactionId, 'interactionId');
  const attemptNo = safeInteger(input.attemptNo, 'attemptNo', { min: 1 });
  const result = plainSerializable(input.result, 'result');
  const resultText = requiredString(result.text, 'result.text', { preserve: true });
  if (resultText.length > 16_384) throw new TypeError('continuation result text exceeds 16384 characters');
  const resultSource = requiredString(result.source || 'registered_continuation', 'result.source');
  const receipt = plainSerializable(input.receipt, 'receipt');
  rejectUnknownInteractionFields(receipt,
    new Set(['idempotencyKey', 'receiptId', 'operationName', 'argsDigest', 'resultDigest']), 'receipt');
  const receiptIdempotencyKey = requiredString(receipt.idempotencyKey, 'receipt.idempotencyKey');
  const receiptId = requiredString(receipt.receiptId, 'receipt.receiptId');
  const receiptOperationName = requiredString(receipt.operationName, 'receipt.operationName');
  const receiptArgsDigest = requiredString(receipt.argsDigest, 'receipt.argsDigest');
  const receiptResultDigest = requiredString(receipt.resultDigest, 'receipt.resultDigest');
  if (receiptId.length > 512 || receiptIdempotencyKey.length > 512) throw new TypeError('continuation receipt exceeds bounds');
  const resultDigest = crypto.createHash('sha256').update(stableJson({ text: resultText, source: resultSource })).digest('hex');
  if (receiptResultDigest !== resultDigest) throw new TypeError('receipt.resultDigest does not match result');
  return { cleanGoalId, interactionId, attemptNo, result, resultText, resultSource, receipt, receiptIdempotencyKey, receiptId, receiptOperationName, receiptArgsDigest, receiptResultDigest, resultDigest };
}
function normalizeAckDeliveryInput(goalId, input) {
  const cleanGoalId = requiredString(goalId, 'goalId');
  const interactionId = requiredString(input.interactionId, 'interactionId');
  const attemptNo = safeInteger(input.attemptNo, 'attemptNo', { min: 1 });
  return { cleanGoalId, interactionId, attemptNo };
}
function normalizeTerminateInteractionInput(interactionId, input) {
  const cleanId = requiredString(interactionId, 'interactionId');
  const sessionId = requiredString(input.ctmSessionId, 'ctmSessionId');
  return { cleanId, sessionId };
}
function normalizeResolveWaitInput(goalId, input) {
  const cleanGoalId = requiredString(goalId, 'goalId');
  const kind = requiredString(input.kind, 'kind');
  const requestId = requiredString(input.requestId, 'requestId');
  const text = requiredString(input.text, 'text');
  const source = requiredString(input.source, 'source');
  if (!['input', 'approval'].includes(kind)) throw new TypeError('wait kind must be input or approval');
  if (text.length > 16_384) throw new TypeError('wait resolution text exceeds 16384 characters');
  const eventType = kind === 'approval' ? 'goal.approval_resolved' : 'goal.input_received';
  const idempotencyKey = requiredString(input.idempotencyKey, 'idempotencyKey');
  const semantic = { kind, requestId, textDigest: crypto.createHash('sha256').update(text).digest('hex'), source };
  const idempotencyHash = commandHash('resolveWait', cleanGoalId, semantic);
  return { cleanGoalId, kind, requestId, text, source, eventType, idempotencyKey, semantic, idempotencyHash };
}
function normalizeTransitionGoalInput(goalId, input) {
  const cleanGoalId = requiredString(goalId, 'goalId');
  const status = ensureEnum(input.status, GOAL_STATUSES, 'goal status');
  const phase = optionalString(input.phase, 'phase') || 'idle';
  const statusReason = optionalString(input.statusReason, 'statusReason');
  const eventType = requiredString(input.eventType, 'eventType');
  const payloadValue = input.payload == null ? {} : plainSerializable(input.payload, 'payload');
  const releaseLease = TERMINAL_STATUSES.has(status)
    || status === 'paused'
    || status === 'blocked'
    || (status === 'active' && ACTIVE_LEASE_RELEASE_PHASES.has(phase))
    || input.releaseLease === true;
  const leaseAuthorization = optionalLeaseAuthorization(cleanGoalId, input.leaseOwner, input.leaseToken);
  const leaseOwner = leaseAuthorization?.owner || '';
  const leaseToken = leaseAuthorization?.leaseToken || '';
  const idempotencyKey = requiredString(input.idempotencyKey, 'idempotencyKey');
  const payload = {
    status, phase, statusReason, eventType, payload: payloadValue,
    releaseLease, leaseScoped: Boolean(leaseAuthorization),
  };
  const idempotencyHash = commandHash('transitionGoal', cleanGoalId, payload);
  const idempotencyAuthHash = leaseOwner && leaseToken
    ? leaseAuthorizationHash(cleanGoalId, leaseOwner, leaseToken) : '';
  return { cleanGoalId, status, phase, statusReason, eventType, payloadValue, releaseLease, leaseAuthorization, leaseOwner, leaseToken, idempotencyKey, payload, idempotencyHash, idempotencyAuthHash };
}

module.exports = {
  normalizeAckDeliveryInput,
  normalizeAcquireLeaseInput,
  normalizeAddObjectiveVersionInput,
  normalizeAppendEvidenceInput,
  normalizeArmRedriveInput,
  normalizeCancelGoalInput,
  normalizeClaimDeliveryInput,
  normalizeContinuationCompletionInput,
  normalizeControllerDecisionInput,
  normalizeCreateInteractionInput,
  normalizeCreateOrResumeInput,
  normalizeFinishAttemptInput,
  normalizeRecordEvaluationInput,
  normalizeRecordInteractionActionInput,
  normalizeRecordVerificationInput,
  normalizeRecoverExpiredAttemptInput,
  normalizeRedriveGoalInput,
  normalizeRenewLeaseInput,
  normalizeResolveInteractionInput,
  normalizeResolveWaitInput,
  normalizeResumeGoalInput,
  normalizeStartAttemptInput,
  normalizeTerminateInteractionInput,
  normalizeTransitionGoalInput,
};
