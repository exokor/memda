'use strict';
const S = require('../state');





{ const __split_t = require('../../workspace-revision-guard'); S.captureOrDegrade = __split_t.captureOrDegrade; S.captureStartOrCancel = __split_t.captureStartOrCancel; S.releaseAbortedDrive = __split_t.releaseAbortedDrive; }
{ const __split_t = require('../../objective-contract'); S.parseObjectiveContract = __split_t.parseObjectiveContract; }
{ const __split_t = require('../../evidence-ledger'); S.normalizeAttemptEvidence = __split_t.normalizeAttemptEvidence; }
{ const __split_t = require('../../controller-host-proof'); S.appendEvidenceRecords = __split_t.appendEvidenceRecords; S.bindAttemptProof = __split_t.bindAttemptProof; S.deriveGoalProofContext = __split_t.deriveGoalProofContext; S.durableEvidence = __split_t.durableEvidence; S.hostProofArtifactEntries = __split_t.hostProofArtifactEntries; S.latestStoredVerification = __split_t.latestStoredVerification; S.retainRawRuntimeEvidenceAsInformative = __split_t.retainRawRuntimeEvidenceAsInformative; S.verificationEvidence = __split_t.verificationEvidence; }
{ const __split_t = require('../../artifact-manifest'); S.createArtifactManifest = __split_t.createArtifactManifest; }
{ const __split_t = require('../../artifact-check-producer'); S.produceArtifactChecks = __split_t.produceArtifactChecks; }
{ const __split_t = require('../../goal-finalization-facts'); S.collectGoalFinalizationFacts = __split_t.collectGoalFinalizationFacts; }
{ const __split_t = require('../../workspace-revision'); S.captureWorkspaceRevision = __split_t.captureWorkspaceRevision; }
{ const __split_t = require('../../verification-planner'); S.planVerification = __split_t.planVerification; S.runVerificationPlan = __split_t.runVerificationPlan; }
{ const __split_t = require('../../completion-evaluator'); S.evaluateGoalCompletion = __split_t.evaluateGoalCompletion; }
{ const __split_t = require('../../goal-state'); S.GoalStatus = __split_t.GoalStatus; S.GoalPhase = __split_t.GoalPhase; S.GoalVerdictAction = __split_t.GoalVerdictAction; S.AttemptStopKind = __split_t.AttemptStopKind; S.AttemptErrorKind = __split_t.AttemptErrorKind; S.createAttemptResult = __split_t.createAttemptResult; S.createVerificationResult = __split_t.createVerificationResult; }
{ const __split_t = require('../../continuation-policy'); S.buildCanonicalGoalContext = __split_t.buildCanonicalGoalContext; S.progressFingerprint = __split_t.progressFingerprint; S.decideContinuation = __split_t.decideContinuation; S.isRecoverableBlockerCode = __split_t.isRecoverableBlockerCode; }
{ const __split_t = require('../../../input-queue'); S.InputQueue = __split_t.InputQueue; }
{ const __split_t = require('../../external-interaction-broker'); S.interactionRequest = __split_t.interactionRequest; }

S.SHARED_ACTIVE_GOAL_DRIVES = new Map();

S.REQUIRED_STORE_METHODS = Object.freeze([
  'applyControllerDecision',
  'recoverExpiredAttempt',
  'resumeGoal',
  'cancelGoal',
  'getSnapshot',
  'acquireLease',
  'renewLease',
  'startAttempt',
  'finishAttempt',
  'appendEvidence',
  'recordVerification',
  'recordEvaluation',
]);

S.DURABLE_CHECKPOINTS = Object.freeze([
  'after_lease',
  'after_attempt_started',
  'after_interaction_delivery_claimed',
  'after_interaction_continuation_receipted',
  'after_interaction_continuation_resolved',
  'after_attempt_finished',
  'after_interaction_delivery_acked',
  'after_evidence',
  'after_verification',
  'after_evaluation',
  'after_decision',
]);

S.GoalControllerAdapterError = class GoalControllerAdapterError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GoalControllerAdapterError';
    this.code = 'GOAL_CONTROLLER_ADAPTER_INVALID';
  }
};

S.GoalControllerCheckpointError = class GoalControllerCheckpointError extends Error {
  constructor(checkpoint, cause = null) {
    super(`goal controller stopped after durable checkpoint ${checkpoint}`);
    this.name = 'GoalControllerCheckpointError';
    this.code = 'GOAL_CONTROLLER_CHECKPOINT';
    this.checkpoint = checkpoint;
    this.cause = cause;
  }
};

S.GoalControllerWaitConflictError = class GoalControllerWaitConflictError extends Error {
  constructor(goalId, message, details = {}) {
    super(message);
    this.name = 'GoalControllerWaitConflictError';
    this.code = 'GOAL_WAIT_CONFLICT';
    this.status = 409;
    this.goalId = goalId;
    this.details = details;
  }
};

// Bounded auto-redrive. A goal blocked by a genuinely transient (recoverable)
// failure re-admits itself the next time anything drives it, instead of requiring an
// explicit user Resume. This is deliberately NOT a background poller: nothing wakes a
// blocked goal up on its own between drives. Recovery only happens on the
// next drive() call for that goal — see `advanceBlockedGoal` below.
// Ceiling on consecutive version/lease conflict retries inside a heartbeat guard.
// High enough that genuine contention still resolves, low enough that a
// pathological conflict fails with a diagnosable error instead of wedging the
// event loop. See guard.mutate()/ensureLease() for why an unbounded loop here is
// not merely slow but a hard freeze.


S.REDRIVE_BASE_MS = 5 * 60_000; // 5 min
S.REDRIVE_MAX_MS = 60 * 60_000; // 60 min
