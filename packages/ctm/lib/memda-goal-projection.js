'use strict';

const PROJECTION_CONTRACT_VERSION = 1;
const MAX_OBJECTIVE_CHARS = 800;
const MAX_REASON_CHARS = 160;
const MAX_FAILED_REQUIREMENTS = 12;
const MAX_RECOVERY_ACTIONS = 8;
const MAX_ATTEMPTS = 12;
const SAFE_INTERACTION_ACTIONS = new Set([
  'approve', 'deny', 'take_control', 'hand_back', 'retry', 'paste', 'upload', 'cancel',
  'attach_external', 'revoke_external',
]);
const TERMINAL_INTERACTION_STATUSES = new Set(['resolved', 'cancelled', 'expired']);

function cleanText(value, max = 200) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function finiteInteger(value, fallback = 0) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : fallback;
}

function currentAttempts(snapshot, objectiveVersion) {
  return (Array.isArray(snapshot?.attempts) ? snapshot.attempts : [])
    .filter((attempt) => finiteInteger(attempt?.contractVersion, objectiveVersion) === objectiveVersion)
    .sort((left, right) => finiteInteger(left?.attemptNo) - finiteInteger(right?.attemptNo));
}

function requirementVerdicts(attempt) {
  const evaluation = asObject(attempt?.evaluation);
  return Array.isArray(evaluation.requirementVerdicts) ? evaluation.requirementVerdicts : [];
}

function requirementText(entry) {
  const requirement = asObject(entry?.requirement);
  return cleanText(requirement.text || entry?.text || entry?.requirementId, 240);
}

function projectRequirements(snapshot, latestAttempt, canProjectVerificationFailed = false) {
  const requirements = Array.isArray(snapshot?.requirements) ? snapshot.requirements : [];
  const verdicts = new Map(requirementVerdicts(latestAttempt).map((verdict) => [
    cleanText(verdict?.requirementId, 200),
    verdict,
  ]));
  const failed = [];
  let satisfied = 0;
  for (const entry of requirements) {
    const requirementId = cleanText(entry?.requirementId, 200);
    const verdict = verdicts.get(requirementId);
    if (String(verdict?.verdict || '').toLowerCase() === 'satisfied') {
      satisfied += 1;
      continue;
    }
    if (verdict && failed.length < MAX_FAILED_REQUIREMENTS) {
      failed.push({
        requirementId,
        text: requirementText(entry),
        reason: cleanText(verdict.reason || 'unsatisfied', MAX_REASON_CHARS) === 'verification_failed'
          && !canProjectVerificationFailed ? 'verification_unavailable'
          : cleanText(verdict.reason || 'unsatisfied', MAX_REASON_CHARS),
      });
    }
  }
  return { satisfied, total: requirements.length, failed };
}

function executedVerificationFailure(fact) {
  return fact?.status === 'failed' && Array.isArray(fact?.result?.checks)
    && fact.result.checks.some((check) => check?.status === 'failed'
      && typeof check.command === 'string' && check.command.trim()
      && Number.isSafeInteger(check.exitCode) && check.exitCode !== 0);
}

function projectVerification(snapshot, latestAttempt) {
  const attemptNo = finiteInteger(latestAttempt?.attemptNo);
  const facts = (Array.isArray(snapshot?.verificationFacts) ? snapshot.verificationFacts : [])
    .filter((fact) => !attemptNo || finiteInteger(fact?.attemptNo) === attemptNo)
    .sort((left, right) => finiteInteger(left?.createdAtMs) - finiteInteger(right?.createdAtMs));
  const latest = facts[facts.length - 1] || null;
  if (!latest) return { status: 'not_run', reason: '', attemptNo, executedFailure: false };
  const executedFailure = executedVerificationFailure(latest);
  if (cleanText(latest.status, 40).toLowerCase() === 'failed' && !executedFailure) {
    return { status: 'not_run', reason: 'verification_evidence_unavailable',
      attemptNo: finiteInteger(latest.attemptNo, attemptNo), executedFailure: false };
  }
  return {
    status: cleanText(latest.status || 'not_run', 40).toLowerCase(),
    reason: cleanText(latest.reason, MAX_REASON_CHARS),
    attemptNo: finiteInteger(latest.attemptNo, attemptNo),
    executedFailure,
  };
}

// A goal blocked by a transient provider failure now re-admits itself on
// the next drive once its backoff has elapsed (see goal-controller advanceBlockedGoal).
// Without surfacing that, the strip looks identical to a permanently blocked goal and
// the user has no way to tell "this will retry" from "this is stuck until you act" —
// which is the confusion the whole taxonomy chain exists to remove. Null unless a
// retry is genuinely armed, so no other goal state grows a field.
function projectRedrive(goal) {
  if (!goal || goal.status !== 'blocked') return null;
  const nextAtMs = finiteInteger(goal.nextRedriveAtMs);
  if (!nextAtMs) return null;
  return {
    nextAtMs,
    attempts: finiteInteger(goal.redriveAttempts) || 0,
  };
}

function projectBlocker(goal, latestAttempt, canProjectVerificationFailed = false) {
  const evaluation = asObject(latestAttempt?.evaluation);
  const blocker = asObject(evaluation.blocker);
  let code = cleanText(blocker.code || (goal.status === 'blocked' ? goal.statusReason : ''), MAX_REASON_CHARS);
  if (code === 'verification_failed' && !canProjectVerificationFailed) code = 'verification_unavailable';
  const recoveryActions = (Array.isArray(blocker.recoveryActions) ? blocker.recoveryActions : [])
    .map((action) => cleanText(action, 80))
    .filter(Boolean)
    .slice(0, MAX_RECOVERY_ACTIONS);
  return code ? { code, recoveryActions } : null;
}

function projectExternalInteraction(raw) {
  const interaction = asObject(raw);
  const interactionId = cleanText(interaction.interactionId, 200);
  const goalId = cleanText(interaction.goalId, 200);
  const kind = cleanText(interaction.kind, 60).toLowerCase();
  if (!/^[a-zA-Z0-9._:-]{1,200}$/.test(interactionId)
    || !/^[a-zA-Z0-9._:-]{1,200}$/.test(goalId)
    || !['external_auth', 'pending_origin_consent', 'approval'].includes(kind)) return null;
  const browser = asObject(interaction.browser);
  const lifecycle = asObject(interaction.lifecycle);
  const controlOwner = ['agent', 'user', 'none'].includes(String(browser.controlOwner))
    ? String(browser.controlOwner) : 'none';
  const state = cleanText(lifecycle.actionState || interaction.status || 'requested', 60).toLowerCase();
  const browserMode = String(browser.mode || 'managed');
  const sensitiveText = /(?:\bbearer\s+\S+|\b(?:cookie|password|secret|token|api[ _-]*key)\b\s*(?:=|:|\bis\b)\s*\S+)/i;
  const rawMessage = cleanText(interaction.message, 1_000);
  const rawPendingReason = cleanText(lifecycle.pendingReason, MAX_REASON_CHARS);
  const kindActions = kind === 'approval' ? new Set(['approve', 'deny', 'cancel']) : SAFE_INTERACTION_ACTIONS;
  let safeOrigin = '';
  try {
    const parsed = new URL(cleanText(interaction.origin, 2_048));
    if (parsed.protocol === 'https:' && !parsed.username && !parsed.password && parsed.origin === parsed.href.replace(/\/$/, '')) {
      safeOrigin = parsed.origin;
    }
  } catch { /* expected: corrupt/non-URL origin is omitted from the browser-safe projection */ }
  return {
    contractVersion: 1,
    interactionId,
    goalId,
    kind,
    source: cleanText(interaction.source, 128),
    origin: safeOrigin,
    message: sensitiveText.test(rawMessage) ? 'External access needs your attention.' : rawMessage,
    status: cleanText(interaction.status, 60).toLowerCase(),
    state,
    pendingReason: sensitiveText.test(rawPendingReason) ? '' : rawPendingReason,
    version: finiteInteger(interaction.version),
    deadlineAtMs: finiteInteger(interaction.deadlineAtMs),
    updatedAtMs: finiteInteger(interaction.updatedAtMs),
    allowedActions: (Array.isArray(interaction.allowedActions) ? interaction.allowedActions : [])
      .map((action) => cleanText(action, 40).toLowerCase())
      .filter((action, index, values) => kindActions.has(action) && values.indexOf(action) === index),
    browser: {
      mode: browserMode === 'external_attachment' ? 'external' : 'managed',
      controlOwner,
      sensitive: state === 'user_operating_sensitive' || controlOwner === 'user',
    },
  };
}

function projectCurrentInteraction(snapshot, goalId) {
  const interactions = (Array.isArray(snapshot?.interactions) ? snapshot.interactions : [])
    .filter((item) => cleanText(item?.goalId, 200) === goalId
      && ['external_auth', 'pending_origin_consent', 'approval'].includes(cleanText(item?.kind, 60).toLowerCase()))
    .sort((left, right) => finiteInteger(left?.updatedAtMs) - finiteInteger(right?.updatedAtMs));
  const pending = interactions.filter((item) => !TERMINAL_INTERACTION_STATUSES.has(
    cleanText(item?.status, 60).toLowerCase(),
  ));
  return projectExternalInteraction((pending.length ? pending : interactions).at(-1));
}

function projectRuntimeGoalSnapshot(snapshot) {
  const goal = asObject(snapshot?.goal);
  const goalId = cleanText(goal.goalId, 200);
  if (!goalId) return null;
  const objectiveVersion = Math.max(1, finiteInteger(goal.contractVersion, 1));
  const attempts = currentAttempts(snapshot, objectiveVersion);
  const latestAttempt = attempts[attempts.length - 1] || null;
  const attemptNumber = finiteInteger(latestAttempt?.attemptNo, finiteInteger(goal.attemptCount));
  const verification = projectVerification(snapshot, latestAttempt);
  const canProjectVerificationFailed = verification.executedFailure === true;
  const publicVerification = { status: verification.status, reason: verification.reason, attemptNo: verification.attemptNo };
  let statusReason = cleanText(goal.statusReason, MAX_REASON_CHARS);
  if (statusReason === 'verification_failed' && !canProjectVerificationFailed) statusReason = 'verification_unavailable';
  const projected = {
    contractVersion: PROJECTION_CONTRACT_VERSION,
    goalId,
    sessionId: cleanText(goal.ctmSessionId, 200),
    activationTurnId: cleanText(goal.currentActivationTurnId, 200),
    version: finiteInteger(goal.version),
    objectiveVersion,
    status: cleanText(goal.status || 'active', 40).toLowerCase(),
    phase: cleanText(goal.phase || 'idle', 60).toLowerCase(),
    statusReason,
    objective: cleanText(goal.objectiveText, MAX_OBJECTIVE_CHARS),
    requirements: projectRequirements(snapshot, latestAttempt, canProjectVerificationFailed),
    attempts: attempts.slice(-MAX_ATTEMPTS).map((attempt) => ({
      number: finiteInteger(attempt?.attemptNo),
      status: cleanText(attempt?.status || 'unknown', 40).toLowerCase(),
      stopKind: cleanText(attempt?.stopKind, 80).toLowerCase(),
      objectiveVersion: finiteInteger(attempt?.contractVersion, objectiveVersion),
    })),
    attempt: {
      number: attemptNumber,
      count: finiteInteger(goal.attemptCount, attempts.length),
      status: cleanText(latestAttempt?.status || (attemptNumber ? 'running' : 'not_started'), 40).toLowerCase(),
      stopKind: cleanText(latestAttempt?.stopKind, 80).toLowerCase(),
    },
    verification: publicVerification,
    blocker: projectBlocker(goal, latestAttempt, canProjectVerificationFailed),
    redrive: projectRedrive(goal),
    updatedAtMs: finiteInteger(goal.updatedAtMs),
  };
  const interaction = projectCurrentInteraction(snapshot, goalId);
  if (interaction) projected.interaction = interaction;
  return projected;
}

async function loadRuntimeGoalProjectionForSession(store, sessionId, options = {}) {
  if (!store || typeof store.getSnapshot !== 'function') return null;
  const cleanSessionId = cleanText(sessionId, 200);
  if (!cleanSessionId) return null;
  let goalId = cleanText(options.goalId, 200);
  if (!goalId) {
    if (typeof store.getLatestGoalForSession !== 'function') return null;
    const latest = await store.getLatestGoalForSession(cleanSessionId);
    goalId = cleanText(latest?.goalId, 200);
  }
  if (!goalId) return null;
  const snapshot = await store.getSnapshot(goalId);
  const projection = projectRuntimeGoalSnapshot(snapshot);
  if (projection && typeof options.onDivergence === 'function'
    && cleanText(snapshot?.goal?.statusReason, MAX_REASON_CHARS) === 'verification_failed'
    && projection.statusReason !== 'verification_failed') {
    options.onDivergence(Object.freeze({ surface: 'api',
      reason: 'verification_failure_without_executed_check' }));
  }
  return projection;
}

function runtimeTurnProjectionForGoal(projection) {
  const goal = asObject(projection);
  const status = cleanText(goal.status, 40).toLowerCase();
  if (status === 'active') {
    return { status: 'open', terminal: false, completionStatus: 'attempt_finished' };
  }
  if (status === 'cancelled' || status === 'canceled') {
    return { status: 'cancelled', terminal: true, completionStatus: 'cancelled' };
  }
  if (status === 'completed') {
    return { status: 'closed', terminal: true, completionStatus: 'completed' };
  }
  if (status === 'paused' || status === 'blocked') {
    return { status: 'closed', terminal: true, completionStatus: status };
  }
  return { status: 'open', terminal: false, completionStatus: 'attempt_finished' };
}

module.exports = {
  PROJECTION_CONTRACT_VERSION,
  loadRuntimeGoalProjectionForSession,
  projectRuntimeGoalSnapshot,
  projectExternalInteraction,
  runtimeTurnProjectionForGoal,
};
