'use strict';

const {
  ObjectiveMode,
  ProofPolicy,
  RequirementStatus,
  parseObjectiveContract,
} = require('./objective-contract');
const {
  GoalStatus,
  GoalPhase,
  GoalVerdictAction,
  RequirementVerdict,
  VerificationStatus,
  createGoalState,
  createAttemptResult,
  createVerificationResult,
  createBlocker,
  createGoalVerdict,
} = require('./goal-state');
const { decideVerificationApplicability } = require('./artifact-manifest'); const { createFinalizationFromGoalEvaluation: adaptFinalization } = require('./finalization-adapter');

const POSITIVE_EVIDENCE_RESULTS = new Set(['passed', 'observed']);
const EVIDENCE_RESULTS = new Set(['passed', 'failed', 'observed']);
const EVIDENCE_AUTHORITIES = new Set(['authoritative', 'informative']);

function isPlainRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requiredString(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value;
}

function safeRevision(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError('revision must be a non-negative safe integer');
  }
  return value;
}

function normalizeEvidence(raw, index, { durable = false, goalId = null } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError(`evidence[${index}] must be an object`);
  }
  if (typeof raw.evidenceId !== 'string' || raw.evidenceId.trim().length === 0) {
    throw new TypeError(`evidence[${index}].evidenceId must be a non-empty string`);
  }
  if (typeof raw.kind !== 'string' || raw.kind.trim().length === 0) {
    throw new TypeError(`evidence[${index}].kind must be a non-empty string`);
  }
  if (!EVIDENCE_AUTHORITIES.has(raw.authority)) {
    throw new TypeError(`unknown EvidenceAuthority: ${String(raw.authority)}`);
  }
  if (!EVIDENCE_RESULTS.has(raw.result)) {
    throw new TypeError(`unknown EvidenceResult: ${String(raw.result)}`);
  }
  if (!Array.isArray(raw.requirementIds)
    || raw.requirementIds.some((id) => typeof id !== 'string' || id.trim().length === 0)) {
    throw new TypeError(`evidence[${index}].requirementIds must contain non-empty strings`);
  }
  let provenance = null;
  if (raw.subject != null) {
    if (!raw.subject || typeof raw.subject !== 'object' || Array.isArray(raw.subject)) {
      throw new TypeError(`evidence[${index}].subject must be an object`);
    }
    if (raw.subject.provenance != null) {
      const value = raw.subject.provenance;
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`evidence[${index}].subject.provenance must be an object`);
      }
      if (!Number.isSafeInteger(value.contractVersion) || value.contractVersion < 1) {
        throw new TypeError(`evidence[${index}] provenance contractVersion must be a positive safe integer`);
      }
      if (typeof value.objectiveHash !== 'string' || !/^[0-9a-f]{64}$/.test(value.objectiveHash)) {
        throw new TypeError(`evidence[${index}] provenance objectiveHash must be sha256`);
      }
      provenance = {
        source: value.source,
        goalId: value.goalId,
        attemptNo: value.attemptNo,
        providerRunId: value.providerRunId,
        sourceEventId: value.sourceEventId,
        sourceDigest: value.sourceDigest,
        contractVersion: value.contractVersion,
        objectiveHash: value.objectiveHash,
      };
    }
  }
  if (durable) {
    const recordGoalId = requiredString(raw.goalId, `evidence[${index}].goalId`);
    if (recordGoalId !== goalId) throw new TypeError(`cross-goal evidence[${index}].goalId does not match durableEvidence.goalId`);
    if (!Number.isSafeInteger(raw.attemptNo) || raw.attemptNo < 1) {
      throw new TypeError(`evidence[${index}].attemptNo must be a positive safe integer`);
    }
    requiredString(raw.sourceEventId, `evidence[${index}].sourceEventId`);
    requiredString(raw.transcriptRef, `evidence[${index}].transcriptRef`);
    if (typeof raw.digest !== 'string' || !/^[0-9a-f]{64}$/.test(raw.digest)) {
      throw new TypeError(`evidence[${index}].digest must be sha256`);
    }
    if (provenance == null) throw new TypeError(`evidence[${index}] durable provenance is required`);
    if (provenance.source !== 'attempt_runtime_event') {
      throw new TypeError(`evidence[${index}] durable provenance source is invalid`);
    }
    if (provenance.goalId !== goalId || provenance.goalId !== recordGoalId) {
      throw new TypeError(`cross-goal evidence[${index}] provenance goalId does not match durableEvidence.goalId`);
    }
    if (provenance.attemptNo !== raw.attemptNo) {
      throw new TypeError(`evidence[${index}] provenance attemptNo does not match record`);
    }
    requiredString(provenance.providerRunId, `evidence[${index}] provenance providerRunId`);
    if (provenance.sourceEventId !== raw.sourceEventId) {
      throw new TypeError(`evidence[${index}] provenance sourceEventId does not match record`);
    }
    if (typeof provenance.sourceDigest !== 'string' || !/^[0-9a-f]{64}$/.test(provenance.sourceDigest)) {
      throw new TypeError(`evidence[${index}] provenance sourceDigest must be sha256`);
    }
  }
  return {
    evidenceId: raw.evidenceId,
    kind: raw.kind,
    authority: raw.authority,
    requirementIds: [...raw.requirementIds],
    workspaceRevision: safeRevision(raw.workspaceRevision),
    result: raw.result,
    provenance,
    ...(durable ? { goalId: raw.goalId } : {}),
  };
}

function normalizeDurableEvidenceEnvelope(raw, { goalId }) {
  if (!isPlainRecord(raw)) throw new TypeError('durableEvidence must be an object envelope');
  const envelopeGoalId = requiredString(raw.goalId, 'durableEvidence.goalId');
  if (envelopeGoalId !== goalId) {
    throw new TypeError('durableEvidence.goalId must match goal.goalId');
  }
  if (!Array.isArray(raw.records)) throw new TypeError('durableEvidence.records must be an array');
  return raw.records.map((record, index) => normalizeEvidence(record, index, {
    durable: true,
    goalId: envelopeGoalId,
  }));
}

function normalizeFinalizationFacts(raw = {}) {
  if (!isPlainRecord(raw)) {
    throw new TypeError('finalizationFacts must be an object');
  }
  const gate = (value, name, fields) => {
    if (!isPlainRecord(value)) {
      throw new TypeError(`finalizationFacts.${name} must be an object`);
    }
    const normalized = {};
    for (const field of fields) {
      if (typeof value[field] !== 'boolean') {
        throw new TypeError(`finalizationFacts.${name}.${field} must be boolean`);
      }
      normalized[field] = value[field];
    }
    return normalized;
  };
  const acceptanceValidators = gate(raw.acceptanceValidators, 'acceptanceValidators', ['passed']);
  const ownershipGate = gate(raw.ownershipGate, 'ownershipGate', ['passed']);
  const reviewGate = gate(raw.reviewGate, 'reviewGate', ['required', 'passed']);
  const pendingApprovalIds = raw.pendingApprovalIds == null ? [] : raw.pendingApprovalIds;
  const pendingUserInputIds = raw.pendingUserInputIds == null ? [] : raw.pendingUserInputIds;
  if (!Array.isArray(pendingApprovalIds) || !Array.isArray(pendingUserInputIds)) {
    throw new TypeError('pending approval/input ids must be arrays');
  }
  if (pendingApprovalIds.some((id) => typeof id !== 'string' || id.trim().length === 0)
    || pendingUserInputIds.some((id) => typeof id !== 'string' || id.trim().length === 0)) {
    throw new TypeError('pending approval/input ids must contain non-empty strings');
  }
  return {
    acceptancePassed: acceptanceValidators.passed,
    ownershipPassed: ownershipGate.passed,
    reviewRequired: reviewGate.required,
    reviewPassed: reviewGate.passed,
    pendingApprovalIds: [...pendingApprovalIds],
    pendingUserInputIds: [...pendingUserInputIds],
  };
}

function normalizedScope(value) {
  return String(value).replace(/\\/g, '/').replace(/\/+$/, '');
}

function projectScopeMatches(projectRoot, cwdHint) {
  if (cwdHint == null) return true;
  const root = normalizedScope(projectRoot);
  const hint = normalizedScope(cwdHint).replace(/^\.\//, '');
  if (hint.startsWith('/') || /^[a-z]:\//i.test(hint)) return root === hint;
  return root === hint || root.endsWith(`/${hint}`);
}

function verificationProvesRequirement(contract, requirement, verification, revision) {
  if (verification == null
    || verification.status !== VerificationStatus.PASSED
    || verification.workspaceRevision !== revision) return false;
  const boundChecks = verification.checks.filter((check) => (
    check.requirementIds.includes(requirement.requirementId) && check.exitCode === 0
  ));
  const explicitCommands = contract.explicitVerificationCommands.filter((command) => (
    command.requirementId === requirement.requirementId
  ));
  if (explicitCommands.length === 0) return boundChecks.length > 0;
  return explicitCommands.every((expected) => boundChecks.some((check) => (
    check.command === expected.command && projectScopeMatches(check.projectRoot, expected.cwdHint)
  )));
}

function evidenceSatisfiesPolicy(requirement, item) {
  if (item.kind !== requirement.proofPolicy) return false;
  switch (requirement.proofPolicy) {
    case ProofPolicy.RUNTIME_CHECK:
      return item.result === 'passed';
    case ProofPolicy.ARTIFACT: case ProofPolicy.EXTERNAL_ACTION:
    case ProofPolicy.READ_EVIDENCE:
      return item.result === 'passed' || item.result === 'observed';
    case ProofPolicy.EXPLICIT_USER_ACK:
      return item.result === 'observed';
    default:
      return false;
  }
}

function requirementRequiresBoundVerification(contract, requirement) {
  return requirement.proofPolicy === ProofPolicy.RUNTIME_CHECK
    || contract.explicitVerificationCommands.some((command) => (
      command.requirementId === requirement.requirementId
    ));
}

function requirementVerdicts(contract, evidence, revision, verification, { requireDurableProvenance = false } = {}) {
  return contract.requirements
    .filter((requirement) => requirement.status === RequirementStatus.CURRENT)
    .map((requirement) => {
      const bound = evidence.filter((item) => (
        item.authority === 'authoritative'
        && item.workspaceRevision === revision
        && ((!requireDurableProvenance && item.provenance == null) || (
          item.provenance.contractVersion === contract.contractVersion
          && item.provenance.objectiveHash === contract.objectiveHash
        ))
        && item.requirementIds.includes(requirement.requirementId)
      ));
      const failed = bound.some((item) => item.result === 'failed');
      const positive = bound.filter((item) => (
        POSITIVE_EVIDENCE_RESULTS.has(item.result) && evidenceSatisfiesPolicy(requirement, item)
      ));
      const requiresBoundVerification = requirementRequiresBoundVerification(contract, requirement);
      const verificationSatisfied = !requiresBoundVerification
        || verificationProvesRequirement(contract, requirement, verification, revision);
      if (!failed && positive.length > 0 && verificationSatisfied) {
        return {
          requirementId: requirement.requirementId,
          verdict: RequirementVerdict.SATISFIED,
          reason: 'authoritative_current_evidence',
          evidenceIds: positive.map((item) => item.evidenceId),
        };
      }
      return {
        requirementId: requirement.requirementId,
        verdict: RequirementVerdict.UNSATISFIED,
        reason: failed
          ? 'authoritative_failure'
          : (positive.length > 0 && !verificationSatisfied
            ? 'missing_current_bound_verification'
            : 'missing_current_authoritative_evidence'),
        evidenceIds: bound.map((item) => item.evidenceId),
      };
    });
}

function verdict(input, action, reason, requirementResults, needsVerification, blocker = null) {
  return createGoalVerdict({
    action,
    reason,
    contractVersion: input.contract.contractVersion,
    workspaceRevision: input.revision,
    requirementVerdicts: requirementResults,
    needsVerification,
    blocker,
  });
}

function evaluateLegacyRequirementEvidence({
  contract: rawContract,
  evidence: rawEvidence = [],
  revision: rawRevision,
  verification: rawVerification = null,
} = {}) {
  const contract = parseObjectiveContract(rawContract);
  if (!Array.isArray(rawEvidence)) throw new TypeError('evidence must be an array');
  const evidence = rawEvidence.map(normalizeEvidence);
  const revision = safeRevision(rawRevision);
  const verification = rawVerification == null ? null : createVerificationResult(rawVerification);
  return requirementVerdicts(contract, evidence, revision, verification);
}

function evaluateDurableRequirementEvidence({
  goalId,
  contract: rawContract,
  durableEvidence,
  revision: rawRevision,
  verification: rawVerification = null,
} = {}) {
  const contract = parseObjectiveContract(rawContract);
  const cleanGoalId = requiredString(goalId, 'goalId');
  const evidence = normalizeDurableEvidenceEnvelope(durableEvidence, { goalId: cleanGoalId });
  const revision = safeRevision(rawRevision);
  const verification = rawVerification == null ? null : createVerificationResult(rawVerification);
  return requirementVerdicts(contract, evidence, revision, verification, { requireDurableProvenance: true });
}

function evaluateGoalCompletion(raw = {}) {
  const goal = createGoalState(raw.goal);
  const contract = parseObjectiveContract(raw.contract);
  if (Object.hasOwn(raw, 'evidence')) {
    throw new TypeError('durable completion requires durableEvidence; legacy evidence is not accepted');
  }
  const evidence = normalizeDurableEvidenceEnvelope(raw.durableEvidence, { goalId: goal.goalId });
  const revision = safeRevision(raw.revision);
  const attempt = createAttemptResult(raw.attempt);
  if (attempt.goalId !== goal.goalId) {
    throw new TypeError('attempt.goalId must match goal.goalId');
  }
  const verification = raw.verification == null ? null : createVerificationResult(raw.verification);
  const artifactManifest = raw.artifactManifest == null ? null : raw.artifactManifest;
  const artifactApplicability = decideVerificationApplicability({ artifactManifest });
  const facts = normalizeFinalizationFacts(raw.finalizationFacts);
  const blockerInput = raw.blockers == null ? [] : raw.blockers;
  if (!Array.isArray(blockerInput)) throw new TypeError('blockers must be an array');
  const blockers = blockerInput.map(createBlocker).filter((blocker) => !blocker.resolved);
  const requirementResults = requirementVerdicts(
    contract,
    evidence,
    revision,
    verification,
    { requireDurableProvenance: true }
  );

  const hasCurrentRuntimeCheck = contract.requirements.some((requirement) => (
    requirement.status === RequirementStatus.CURRENT
    && requirement.proofPolicy === ProofPolicy.RUNTIME_CHECK
  ));
  const verificationCurrent = verification != null && verification.workspaceRevision === revision;
  const authoritativeNotRequired = artifactApplicability?.reason === 'not_required'
    && artifactManifest?.workspaceRevision === revision
    && artifactManifest.artifacts?.some((artifact) => artifact.authority === 'authoritative' && artifact.intentional === true)
    && verificationCurrent
    && verification.required === false
    && verification.status === VerificationStatus.NOT_RUN
    && verification.reason === 'not_required';
  const verificationRequired = contract.explicitVerificationCommands.length > 0
    || hasCurrentRuntimeCheck
    || verification?.required === true
    || (contract.mode !== ObjectiveMode.READ_ONLY && !authoritativeNotRequired);
  const verificationFactPassed = verification != null
    && verification.status === VerificationStatus.PASSED
    && verificationCurrent;
  const boundVerificationCovered = contract.requirements
    .filter((requirement) => requirement.status === RequirementStatus.CURRENT)
    .filter((requirement) => requirementRequiresBoundVerification(contract, requirement))
    .every((requirement) => verificationProvesRequirement(contract, requirement, verification, revision));
  const verificationPassed = authoritativeNotRequired || (verificationFactPassed && boundVerificationCovered);
  const needsVerification = verificationRequired && !verificationPassed;

  if (facts.pendingApprovalIds.length > 0 || attempt.stopKind === 'waiting_approval') {
    return verdict(
      { contract, revision },
      GoalVerdictAction.WAIT_FOR_APPROVAL,
      'approval_required',
      requirementResults,
      needsVerification
    );
  }
  if (facts.pendingUserInputIds.length > 0 || attempt.stopKind === 'waiting_input') {
    return verdict(
      { contract, revision },
      GoalVerdictAction.WAIT_FOR_INPUT,
      'user_input_required',
      requirementResults,
      needsVerification
    );
  }
  if (blockers.length > 0) {
    return verdict(
      { contract, revision },
      GoalVerdictAction.BLOCK,
      'unresolved_blocker',
      requirementResults,
      needsVerification,
      blockers[0]
    );
  }
  if (goal.status !== GoalStatus.ACTIVE) {
    return verdict({ contract, revision }, GoalVerdictAction.CONTINUE, 'goal_not_active', requirementResults, needsVerification);
  }
  if (goal.contractVersion !== contract.contractVersion) {
    return verdict({ contract, revision }, GoalVerdictAction.CONTINUE, 'stale_contract_version', requirementResults, needsVerification);
  }
  if (goal.phase !== GoalPhase.EVALUATING) {
    return verdict({ contract, revision }, GoalVerdictAction.CONTINUE, 'goal_not_evaluating', requirementResults, needsVerification);
  }
  if (contract.residualText.length > 0) {
    return verdict({ contract, revision }, GoalVerdictAction.CONTINUE, 'residual_objective_text', requirementResults, needsVerification);
  }
  if (requirementResults.length === 0 || requirementResults.some((item) => item.verdict !== RequirementVerdict.SATISFIED)) {
    return verdict({ contract, revision }, GoalVerdictAction.CONTINUE, 'requirements_unsatisfied', requirementResults, needsVerification);
  }
  if (verificationRequired && verification == null) {
    return verdict({ contract, revision }, GoalVerdictAction.CONTINUE, 'verification_required', requirementResults, true);
  }
  if (verificationRequired && !verificationCurrent) {
    return verdict({ contract, revision }, GoalVerdictAction.CONTINUE, 'verification_stale', requirementResults, verificationRequired);
  }
  if (verificationRequired && verification.status !== VerificationStatus.PASSED) {
    return verdict({ contract, revision }, GoalVerdictAction.CONTINUE, 'verification_not_passed', requirementResults, true);
  }
  if (!facts.acceptancePassed) {
    return verdict({ contract, revision }, GoalVerdictAction.CONTINUE, 'acceptance_failed', requirementResults, needsVerification);
  }
  if (!facts.ownershipPassed) {
    return verdict({ contract, revision }, GoalVerdictAction.CONTINUE, 'ownership_failed', requirementResults, needsVerification);
  }
  if (facts.reviewRequired && !facts.reviewPassed) {
    return verdict({ contract, revision }, GoalVerdictAction.CONTINUE, 'review_required', requirementResults, needsVerification);
  }
  return verdict(
    { contract, revision },
    GoalVerdictAction.COMPLETE,
    'objective_proven_complete',
    requirementResults,
    false
  );
}

class CompletionEvaluator {
  evaluate(input) {
    return evaluateGoalCompletion(input);
  }
}
module.exports = {
  CompletionEvaluator,
  evaluateDurableRequirementEvidence,
  evaluateLegacyRequirementEvidence,
  evaluateGoalCompletion,
  createFinalizationFromGoalEvaluation: (raw, options) => adaptFinalization(raw, evaluateGoalCompletion(raw), options),
};
