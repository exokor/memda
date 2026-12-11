'use strict';
const S = require('../state');
const crypto = require('node:crypto');
const REDRIVE_MAX_ATTEMPTS = 5;



function requiredFunction(container, name, owner) {
  if (!container || typeof container[name] !== 'function') {
    throw new S.GoalControllerAdapterError(`${owner} must implement ${name}()`);
  }
}

function revisionNumber(value) {
  const revision = Number.isSafeInteger(value) ? value : value?.sequence;
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new TypeError('workspace revision must be a non-negative integer or a snapshot with sequence');
  }
  return revision;
}

function revisionIdentity(value) {
  if (Number.isSafeInteger(value) && value >= 0) return { sequence: value };
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('workspace revision identity must be an object');
  }
  return JSON.parse(JSON.stringify(value));
}

function revisionIdentityKey(value) {
  const canonicalize = (entry) => {
    if (Array.isArray(entry)) return entry.map(canonicalize);
    if (entry && typeof entry === 'object') {
      return Object.fromEntries(Object.keys(entry).sort().map((key) => [key, canonicalize(entry[key])]));
    }
    return entry;
  };
  return crypto.createHash('sha256')
    .update(JSON.stringify(canonicalize(revisionIdentity(value))), 'utf8')
    .digest('hex');
}

function sameRevisionIdentity(left, right) {
  if (!left || !right) return false;
  return revisionIdentityKey(left) === revisionIdentityKey(right);
}

function latestAttempt(snapshot) {
  return [...(snapshot.attempts || [])].sort((a, b) => a.attemptNo - b.attemptNo).at(-1) || null;
}

function currentContract(snapshot) {
  const version = snapshot.goal.contractVersion;
  const stored = (snapshot.objectiveVersions || []).find((item) => item.contractVersion === version)?.contract;
  return S.parseObjectiveContract(stored || snapshot.goal.contract);
}

function contractAtVersion(snapshot, contractVersion) {
  const stored = (snapshot.objectiveVersions || [])
    .find((item) => item.contractVersion === contractVersion)?.contract;
  if (!stored) throw new S.GoalControllerAdapterError(`objective contract version ${contractVersion} is unavailable`);
  return S.parseObjectiveContract(stored);
}

function latestVerification(snapshot, attemptNo) {
  return [...(snapshot.verificationFacts || [])]
    .filter((item) => item.attemptNo === attemptNo)
    .sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0))
    .at(-1)?.result || null;
}

function projectedOutcomeLabel(status, reason) {
  if (status === S.GoalStatus.COMPLETED) return 'Completed';
  if (status === S.GoalStatus.CANCELLED) return 'Cancelled by you';
  if (status === S.GoalStatus.PAUSED) return 'Paused by you';
  if (status === S.GoalStatus.BLOCKED && reason === 'verification_unavailable') return 'Blocked: verifier unavailable';
  if (status === S.GoalStatus.BLOCKED && reason === 'verification_failed') return 'Verification failed';
  if (status === S.GoalStatus.BLOCKED) return 'Blocked';
  if (status === S.GoalStatus.ACTIVE && reason === 'user_input_required') return 'Needs you';
  return 'Working';
}

function latestRequirementVerdicts(snapshot) {
  return latestAttempt(snapshot)?.evaluation?.requirementVerdicts || [];
}

function firstNextAction(verdict) {
  const first = (verdict?.requirementVerdicts || []).find((item) => item.verdict !== 'satisfied');
  if (first) {
    const diagnostics = (verdict?.hostProofDiagnostics || [])
      .filter((item) => !item.requirementId || item.requirementId === first.requirementId)
      .map((item) => item.reason).filter((reason) => typeof reason === 'string');
    const detail = diagnostics.length ? ` Host proof: ${[...new Set(diagnostics)].join(', ')}.` : '';
    return `Continue requirement ${first.requirementId}: ${first.reason}.${detail}`;
  }
  if (verdict?.needsVerification) return 'Run the required verification plan and address any failures.';
  return 'Continue working from the persisted objective and evidence.';
}

function budgetBlocker(goal, now) {
  const usedTokens = Number(goal.tokensUsed || 0);
  const usedCost = Number(goal.costUsd || 0);
  if (goal.tokenBudget != null && usedTokens >= goal.tokenBudget) return 'token_budget';
  if (goal.costBudgetUsd != null && usedCost >= goal.costBudgetUsd) return 'cost_budget';
  if (goal.attemptBudget != null && Number(goal.attemptCount || 0) >= goal.attemptBudget) return 'attempt_budget';
  if (goal.deadlineAtMs != null && now >= goal.deadlineAtMs) return 'time_budget';
  return null;
}

function controllerBlocker(code, detail) {
  return {
    code,
    detail,
    recoveryActions: ['Extend the goal budget or resolve the blocker', 'Resume the same goal'],
    resolved: false,
  };
}

function providerRunId(goalId, attemptNo, factory) {
  return String(factory('provider', attemptNo) || `provider-${goalId}-${attemptNo}`);
}

function isVersionConflict(error) {
  return error?.code === 'GOAL_VERSION_CONFLICT' || error?.code === 'VERSION_CONFLICT';
}

function isLeaseFenceConflict(error) {
  return error?.code === 'GOAL_LEASE_CONFLICT';
}

function controllerCancelledError() {
  const error = new Error('durable goal was cancelled');
  error.name = 'GoalControllerCancelledError';
  error.code = 'GOAL_CONTROLLER_CANCELLED';
  return error;
}

// AWS "full jitter" backoff: random(0, min(cap, base * 2**attempts)). `attempts` is
// the count of prior automatic redrives for this goal, so the window widens each time
// the redriven attempt blocks again. `random` is injected so tests are deterministic.
function fullJitterRedriveDelayMs(random, attempts) {
  const exponent = Math.max(0, Number(attempts) || 0);
  const cap = Math.min(S.REDRIVE_MAX_MS, S.REDRIVE_BASE_MS * (2 ** exponent));
  return Math.floor(random() * cap);
}

/**
 * Pure eligibility check for automatic redrive. Reads recoverability from the
 * persisted blocker code (goal.statusReason) via the same table continuation-policy
 * classified it with originally — never re-derived. A null/absent nextRedriveAtMs
 * means the backoff timer has not been armed yet; `advanceBlockedGoal` arms it as a
 * separate step and this function reports "not yet eligible" until it sees a real
 * timestamp that has elapsed.
 */
function redriveEligible(goal, now = Date.now()) {
  if (!goal || goal.status !== S.GoalStatus.BLOCKED) return false;
  if (!S.isRecoverableBlockerCode(goal.statusReason)) return false;
  if ((goal.redriveAttempts || 0) >= REDRIVE_MAX_ATTEMPTS) return false;
  if (goal.nextRedriveAtMs == null) return false;
  return now >= goal.nextRedriveAtMs;
}
exports.requiredFunction = requiredFunction;
exports.revisionNumber = revisionNumber;
exports.revisionIdentity = revisionIdentity;
exports.revisionIdentityKey = revisionIdentityKey;
exports.sameRevisionIdentity = sameRevisionIdentity;
exports.latestAttempt = latestAttempt;
exports.currentContract = currentContract;
exports.contractAtVersion = contractAtVersion;
exports.latestVerification = latestVerification;
exports.projectedOutcomeLabel = projectedOutcomeLabel;
exports.latestRequirementVerdicts = latestRequirementVerdicts;
exports.firstNextAction = firstNextAction;
exports.budgetBlocker = budgetBlocker;
exports.controllerBlocker = controllerBlocker;
exports.providerRunId = providerRunId;
exports.isVersionConflict = isVersionConflict;
exports.isLeaseFenceConflict = isLeaseFenceConflict;
exports.controllerCancelledError = controllerCancelledError;
exports.fullJitterRedriveDelayMs = fullJitterRedriveDelayMs;
exports.redriveEligible = redriveEligible;
