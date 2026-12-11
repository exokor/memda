'use strict';

const GoalStatus = Object.freeze({
  ACTIVE: 'active',
  PAUSED: 'paused',
  BLOCKED: 'blocked',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
});

const GoalPhase = Object.freeze({
  IDLE: 'idle',
  RUNNING: 'running',
  EVALUATING: 'evaluating',
  VERIFYING: 'verifying',
  CONTINUING: 'continuing',
  WAITING_APPROVAL: 'waiting_approval',
  WAITING_INPUT: 'waiting_input',
});

const GoalEvent = Object.freeze({
  ADMIT: 'admit',
  ATTEMPT_STARTED: 'attempt_started',
  ATTEMPT_FINISHED: 'attempt_finished',
  VERIFICATION_STARTED: 'verification_started',
  VERIFICATION_FINISHED: 'verification_finished',
  CONTINUATION_SCHEDULED: 'continuation_scheduled',
  APPROVAL_REQUIRED: 'approval_required',
  APPROVAL_RESOLVED: 'approval_resolved',
  INPUT_REQUIRED: 'input_required',
  INPUT_RECEIVED: 'input_received',
  PAUSE: 'pause',
  BLOCK: 'block',
  COMPLETE: 'complete',
  RESUME: 'resume',
  CANCEL: 'cancel',
});

const AttemptStopKind = Object.freeze({
  NO_TOOL_ANSWER: 'no_tool_answer',
  WAITING_APPROVAL: 'waiting_approval',
  WAITING_INPUT: 'waiting_input',
  USER_INTERRUPT: 'user_interrupt',
  PROVIDER_ERROR: 'provider_error',
  RESOURCE_CAP: 'resource_cap',
});

const AttemptWaitKind = Object.freeze({
  APPROVAL: 'approval',
  INPUT: 'input',
});

const AttemptErrorKind = Object.freeze({
  PROVIDER_ERROR: 'provider_error',
  USER_INTERRUPT: 'user_interrupt',
  RESOURCE_CAP: 'resource_cap',
  RUNTIME_ERROR: 'runtime_error',
});

const VerificationStatus = Object.freeze({
  NOT_RUN: 'not_run',
  PASSED: 'passed',
  FAILED: 'failed',
});

const VerificationReason = Object.freeze({
  NOT_REQUIRED: 'not_required',
  NO_SAFE_VERIFIER: 'no_safe_verifier',
  COMMAND_FAILED: 'command_failed',
  PASSED: 'passed',
  STALE_AFTER_CHANGE: 'stale_after_change',
  INTERRUPTED: 'interrupted',
});


const GoalVerdictAction = Object.freeze({
  COMPLETE: 'complete',
  CONTINUE: 'continue',
  WAIT_FOR_APPROVAL: 'wait_for_approval',
  WAIT_FOR_INPUT: 'wait_for_input',
  BLOCK: 'block',
});

const RequirementVerdict = Object.freeze({
  SATISFIED: 'satisfied',
  UNSATISFIED: 'unsatisfied',
});

const BlockerCode = Object.freeze({
  NO_PROGRESS: 'no_progress',
  BUDGET_EXHAUSTED: 'budget_exhausted',
  PROVIDER_UNAVAILABLE: 'provider_unavailable',
  REQUEST_REJECTED: 'request_rejected',
  PROVIDER_CONFIG: 'provider_config',
  PROVIDER_QUOTA: 'provider_quota',
  MODEL_UNAVAILABLE: 'model_unavailable',
  // Fail-closed default for a provider failure we could not classify. It exists so
  // the unknown case does not have to borrow a code that ASSERTS a cause — calling an
  // unclassified exception `request_rejected` would be the same collapse this taxonomy
  // was written to remove, just one size smaller.
  PROVIDER_ERROR_UNCLASSIFIED: 'provider_error_unclassified',
  PERMISSION_DENIED: 'permission_denied',
  VERIFICATION_FAILED: 'verification_failed',
  VERIFICATION_UNAVAILABLE: 'verification_unavailable',
  ACCEPTANCE_FAILED: 'acceptance_failed',
  OWNERSHIP_FAILED: 'ownership_failed',
  REVIEW_FAILED: 'review_failed',
  UNRESOLVED_REQUIREMENT: 'unresolved_requirement',
  RESIDUAL_OBJECTIVE: 'residual_objective',
  STALE_EVIDENCE: 'stale_evidence',
});

const GOAL_STATUS_TRANSITIONS = Object.freeze({
  none: Object.freeze([GoalStatus.ACTIVE]),
  [GoalStatus.ACTIVE]: Object.freeze([
    GoalStatus.ACTIVE,
    GoalStatus.PAUSED,
    GoalStatus.BLOCKED,
    GoalStatus.COMPLETED,
    GoalStatus.CANCELLED,
  ]),
  [GoalStatus.PAUSED]: Object.freeze([GoalStatus.ACTIVE, GoalStatus.CANCELLED]),
  [GoalStatus.BLOCKED]: Object.freeze([GoalStatus.ACTIVE, GoalStatus.CANCELLED]),
  [GoalStatus.COMPLETED]: Object.freeze([]),
  [GoalStatus.CANCELLED]: Object.freeze([]),
});

function transitionKey(status, phase, event) {
  return `${status || 'none'}/${phase || '-'}:${event}`;
}

function buildGoalStateEventTransitions() {
  const entries = [
    [transitionKey(null, null, GoalEvent.ADMIT), { status: GoalStatus.ACTIVE, phase: GoalPhase.IDLE }],
    [transitionKey(GoalStatus.ACTIVE, GoalPhase.IDLE, GoalEvent.ATTEMPT_STARTED), { status: GoalStatus.ACTIVE, phase: GoalPhase.RUNNING }],
    [transitionKey(GoalStatus.ACTIVE, GoalPhase.CONTINUING, GoalEvent.ATTEMPT_STARTED), { status: GoalStatus.ACTIVE, phase: GoalPhase.RUNNING }],
    [transitionKey(GoalStatus.ACTIVE, GoalPhase.RUNNING, GoalEvent.ATTEMPT_FINISHED), { status: GoalStatus.ACTIVE, phase: GoalPhase.EVALUATING }],
    [transitionKey(GoalStatus.ACTIVE, GoalPhase.EVALUATING, GoalEvent.VERIFICATION_STARTED), { status: GoalStatus.ACTIVE, phase: GoalPhase.VERIFYING }],
    [transitionKey(GoalStatus.ACTIVE, GoalPhase.VERIFYING, GoalEvent.VERIFICATION_FINISHED), { status: GoalStatus.ACTIVE, phase: GoalPhase.EVALUATING }],
    [transitionKey(GoalStatus.ACTIVE, GoalPhase.EVALUATING, GoalEvent.CONTINUATION_SCHEDULED), { status: GoalStatus.ACTIVE, phase: GoalPhase.CONTINUING }],
    [transitionKey(GoalStatus.ACTIVE, GoalPhase.WAITING_APPROVAL, GoalEvent.APPROVAL_RESOLVED), { status: GoalStatus.ACTIVE, phase: GoalPhase.CONTINUING }],
    [transitionKey(GoalStatus.ACTIVE, GoalPhase.WAITING_INPUT, GoalEvent.INPUT_RECEIVED), { status: GoalStatus.ACTIVE, phase: GoalPhase.CONTINUING }],
    [transitionKey(GoalStatus.ACTIVE, GoalPhase.EVALUATING, GoalEvent.COMPLETE), { status: GoalStatus.COMPLETED, phase: null }],
    [transitionKey(GoalStatus.PAUSED, null, GoalEvent.RESUME), { status: GoalStatus.ACTIVE, phase: GoalPhase.CONTINUING }],
    [transitionKey(GoalStatus.BLOCKED, null, GoalEvent.RESUME), { status: GoalStatus.ACTIVE, phase: GoalPhase.CONTINUING }],
    [transitionKey(GoalStatus.PAUSED, null, GoalEvent.CANCEL), { status: GoalStatus.CANCELLED, phase: null }],
    [transitionKey(GoalStatus.BLOCKED, null, GoalEvent.CANCEL), { status: GoalStatus.CANCELLED, phase: null }],
  ];
  for (const phase of Object.values(GoalPhase)) {
    entries.push(
      [transitionKey(GoalStatus.ACTIVE, phase, GoalEvent.APPROVAL_REQUIRED), { status: GoalStatus.ACTIVE, phase: GoalPhase.WAITING_APPROVAL }],
      [transitionKey(GoalStatus.ACTIVE, phase, GoalEvent.INPUT_REQUIRED), { status: GoalStatus.ACTIVE, phase: GoalPhase.WAITING_INPUT }],
      [transitionKey(GoalStatus.ACTIVE, phase, GoalEvent.PAUSE), { status: GoalStatus.PAUSED, phase: null }],
      [transitionKey(GoalStatus.ACTIVE, phase, GoalEvent.BLOCK), { status: GoalStatus.BLOCKED, phase: null }],
      [transitionKey(GoalStatus.ACTIVE, phase, GoalEvent.CANCEL), { status: GoalStatus.CANCELLED, phase: null }]
    );
  }
  return deepFreeze(Object.fromEntries(entries));
}

const GOAL_STATE_EVENT_TRANSITIONS = buildGoalStateEventTransitions();

function assertEnum(enumName, enumObject, value) {
  if (!Object.values(enumObject).includes(value)) {
    throw new TypeError(`unknown ${enumName}: ${String(value)}`);
  }
  return value;
}

function requiredString(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value;
}

function optionalString(value, name) {
  if (value == null) return null;
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string or null`);
  return value;
}

function safeInteger(value, name, { min = 0 } = {}) {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new TypeError(`${name} must be a safe integer >= ${min}`);
  }
  return value;
}

function finiteNumber(value, name, { min = 0 } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
    throw new TypeError(`${name} must be a finite number >= ${min}`);
  }
  return value;
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function cloneSerializable(value, name = 'value', seen = new Set()) {
  if (value == null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${name} must contain only finite numbers`);
    return value;
  }
  if (typeof value !== 'object') throw new TypeError(`${name} must be JSON-serializable`);
  if (seen.has(value)) throw new TypeError(`${name} must not contain cycles`);
  seen.add(value);
  let cloned;
  if (Array.isArray(value)) {
    cloned = value.map((item, index) => cloneSerializable(item, `${name}[${index}]`, seen));
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`${name} must contain only plain objects`);
    }
    cloned = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new TypeError(`${name} contains unsafe prototype-pollution key: ${key}`);
      }
      cloned[key] = cloneSerializable(item, `${name}.${key}`, seen);
    }
  }
  seen.delete(value);
  return cloned;
}

function createGoalState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('GoalState must be an object');
  const status = assertEnum('GoalStatus', GoalStatus, raw.status);
  const phase = raw.phase == null ? null : assertEnum('GoalPhase', GoalPhase, raw.phase);
  if (status === GoalStatus.ACTIVE && phase == null) throw new TypeError('active GoalState requires a phase');
  if (status !== GoalStatus.ACTIVE && phase != null) throw new TypeError('non-active GoalState cannot have a phase');
  return deepFreeze({
    goalId: requiredString(raw.goalId, 'goalId'),
    status,
    phase,
    contractVersion: safeInteger(raw.contractVersion, 'contractVersion', { min: 1 }),
    version: safeInteger(raw.version, 'version', { min: 1 }),
  });
}

function createAttemptResult(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('AttemptResult must be an object');
  const candidateAnswer = raw.candidateAnswer == null ? null : {
    text: requiredString(raw.candidateAnswer.text, 'candidateAnswer.text'),
    transcriptRef: requiredString(raw.candidateAnswer.transcriptRef, 'candidateAnswer.transcriptRef'),
  };
  if (!Array.isArray(raw.toolEvents)) throw new TypeError('toolEvents must be an array');
  if (!Array.isArray(raw.changedFiles)) throw new TypeError('changedFiles must be an array');
  const artifacts = raw.artifacts == null ? [] : raw.artifacts;
  if (!Array.isArray(artifacts)) throw new TypeError('artifacts must be an array');
  if (!Array.isArray(raw.modelTodos)) throw new TypeError('modelTodos must be an array');
  const emittedEvents = raw.emittedEvents == null ? [] : raw.emittedEvents;
  if (!Array.isArray(emittedEvents)) throw new TypeError('emittedEvents must be an array');
  const providerStopReason = optionalString(raw.providerStopReason, 'providerStopReason');
  let waitState = null;
  if (raw.waitState != null) {
    if (!raw.waitState || typeof raw.waitState !== 'object' || Array.isArray(raw.waitState)) {
      throw new TypeError('waitState must be an object or null');
    }
    waitState = {
      kind: assertEnum('AttemptWaitKind', AttemptWaitKind, raw.waitState.kind),
      requestId: optionalString(raw.waitState.requestId, 'waitState.requestId'),
      detail: cloneSerializable(raw.waitState.detail ?? {}, 'waitState.detail'),
    };
  }
  let error = null;
  if (raw.error != null) {
    if (!raw.error || typeof raw.error !== 'object' || Array.isArray(raw.error)) {
      throw new TypeError('attempt error must be an object or null');
    }
    if (raw.error.retryable != null && typeof raw.error.retryable !== 'boolean') {
      throw new TypeError('attempt error.retryable must be boolean or null');
    }
    error = {
      kind: assertEnum('AttemptErrorKind', AttemptErrorKind, raw.error.kind),
      code: optionalString(raw.error.code, 'attempt error.code'),
      message: requiredString(raw.error.message, 'attempt error.message'),
      retryable: raw.error.retryable ?? null,
      providerError: raw.error.providerError == null
        ? null
        : cloneSerializable(raw.error.providerError, 'attempt error.providerError'),
    };
  }
  const usage = raw.usage || {};
  const modelTransitionProposal = raw.modelTransitionProposal == null ? null : raw.modelTransitionProposal;
  if (modelTransitionProposal !== null && modelTransitionProposal !== 'complete' && modelTransitionProposal !== 'blocked') {
    throw new TypeError(`unknown modelTransitionProposal: ${String(modelTransitionProposal)}`);
  }
  return deepFreeze({
    goalId: requiredString(raw.goalId, 'goalId'),
    attemptNo: safeInteger(raw.attemptNo, 'attemptNo', { min: 1 }),
    providerRunId: requiredString(raw.providerRunId, 'providerRunId'),
    stopKind: assertEnum('AttemptStopKind', AttemptStopKind, raw.stopKind),
    candidateAnswer,
    emittedEvents: cloneSerializable(emittedEvents, 'emittedEvents'),
    providerStopReason,
    waitState,
    error,
    toolEvents: cloneSerializable(raw.toolEvents, 'toolEvents'),
    changedFiles: raw.changedFiles.map((file, index) => requiredString(file, `changedFiles[${index}]`)),
    artifacts: cloneSerializable(artifacts, 'artifacts'),
    usage: {
      inputTokens: safeInteger(usage.inputTokens, 'usage.inputTokens'),
      outputTokens: safeInteger(usage.outputTokens, 'usage.outputTokens'),
      costUsd: finiteNumber(usage.costUsd, 'usage.costUsd'),
    },
    modelTodos: cloneSerializable(raw.modelTodos, 'modelTodos'),
    modelTransitionProposal,
    modelBlockerText: optionalString(raw.modelBlockerText, 'modelBlockerText'),
  });
}

function normalizeCheck(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError(`checks[${index}] must be an object`);
  }
  if (!Array.isArray(raw.requirementIds)) throw new TypeError(`checks[${index}].requirementIds must be an array`);
  const durableFields = ['status', 'outputDigest', 'timestamp', 'signal', 'timedOut', 'truncated'];
  const hasDurableFields = durableFields.some((field) => Object.hasOwn(raw, field));
  const normalized = {
    checkId: raw.checkId == null ? null : requiredString(raw.checkId, `checks[${index}].checkId`),
    requirementIds: raw.requirementIds.map((id, idIndex) => requiredString(id, `checks[${index}].requirementIds[${idIndex}]`)),
    projectRoot: requiredString(raw.projectRoot, `checks[${index}].projectRoot`),
    command: requiredString(raw.command, `checks[${index}].command`),
    exitCode: raw.exitCode == null ? null : safeInteger(raw.exitCode, `checks[${index}].exitCode`),
    resultRef: requiredString(raw.resultRef, `checks[${index}].resultRef`),
  };
  if (!hasDurableFields) {
    throw new TypeError(`checks[${index}] requires durable execution facts including status and outputDigest`);
  }
  for (const field of durableFields) {
    if (!Object.hasOwn(raw, field)) throw new TypeError(`checks[${index}].${field} is required for durable execution facts`);
  }
  const status = assertEnum(`checks[${index}].status`, VerificationStatus, raw.status);
  if ((status === VerificationStatus.PASSED || status === VerificationStatus.FAILED)
      && normalized.checkId == null) {
    throw new TypeError(`checks[${index}].checkId is required for an executed named check`);
  }
  if (typeof raw.outputDigest !== 'string' || !/^[0-9a-f]{64}$/.test(raw.outputDigest)) {
    throw new TypeError(`checks[${index}].outputDigest must be sha256`);
  }
  const timestamp = requiredString(raw.timestamp, `checks[${index}].timestamp`);
  const parsedTimestamp = new Date(timestamp);
  if (!Number.isFinite(parsedTimestamp.getTime()) || parsedTimestamp.toISOString() !== timestamp) {
    throw new TypeError(`checks[${index}].timestamp must be an ISO-8601 UTC timestamp`);
  }
  const signal = optionalString(raw.signal, `checks[${index}].signal`);
  if (typeof raw.timedOut !== 'boolean' || typeof raw.truncated !== 'boolean') {
    throw new TypeError(`checks[${index}] timedOut and truncated must be boolean`);
  }
  if (status === VerificationStatus.PASSED
    && (normalized.exitCode !== 0 || signal != null || raw.timedOut || raw.truncated)) {
    throw new TypeError(`checks[${index}] passed status contradicts exit/signal/timeout/truncation facts`);
  }
  if (status === VerificationStatus.FAILED
    && (normalized.exitCode == null || normalized.exitCode === 0 || signal != null || raw.timedOut || raw.truncated)) {
    throw new TypeError(`checks[${index}] failed status contradicts exit/signal/timeout/truncation facts`);
  }
  if (status === VerificationStatus.NOT_RUN
    && normalized.exitCode != null && signal == null && !raw.timedOut && !raw.truncated) {
    throw new TypeError(`checks[${index}] not_run status requires an interruption fact`);
  }
  return {
    ...normalized,
    status,
    outputDigest: raw.outputDigest,
    timestamp,
    signal,
    timedOut: raw.timedOut,
    truncated: raw.truncated,
  };
}

function createVerificationResult(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('VerificationResult must be an object');
  if (typeof raw.required !== 'boolean') throw new TypeError('verification.required must be boolean');
  const status = assertEnum('VerificationStatus', VerificationStatus, raw.status);
  const reason = assertEnum('VerificationReason', VerificationReason, raw.reason);
  if (!Array.isArray(raw.checks)) throw new TypeError('verification.checks must be an array');
  const planId = optionalString(raw.planId, 'verification.planId');
  const workspaceRevision = raw.workspaceRevision == null
    ? null
    : safeInteger(raw.workspaceRevision, 'verification.workspaceRevision');
  const checks = raw.checks.map((check, index) => normalizeCheck(check, index));
  if (status === VerificationStatus.PASSED && reason !== VerificationReason.PASSED) {
    throw new TypeError('passed verification requires reason passed');
  }
  if (status === VerificationStatus.FAILED && reason !== VerificationReason.COMMAND_FAILED) {
    throw new TypeError('failed verification requires reason command_failed');
  }
  if (status === VerificationStatus.NOT_RUN
    && (reason === VerificationReason.PASSED || reason === VerificationReason.COMMAND_FAILED)) {
    throw new TypeError('not_run verification requires a not-run reason');
  }
  if (raw.required && status === VerificationStatus.NOT_RUN && reason === VerificationReason.NOT_REQUIRED) {
    throw new TypeError('required not_run verification cannot use reason not_required');
  }
  if (!raw.required && (status !== VerificationStatus.NOT_RUN || reason !== VerificationReason.NOT_REQUIRED)) {
    throw new TypeError('non-required verification must be not_run/not_required');
  }
  if (status === VerificationStatus.PASSED) {
    if (!planId || workspaceRevision == null || checks.length === 0) {
      throw new TypeError('passed verification requires a plan, workspace revision, and at least one check');
    }
    if (checks.some((check) => check.exitCode !== 0)) {
      throw new TypeError('passed verification requires exit code 0 for every check');
    }
    if (checks.some((check) => check.status != null && check.status !== VerificationStatus.PASSED)) {
      throw new TypeError('passed verification requires passed status for every durable check');
    }
  }
  if (status === VerificationStatus.FAILED) {
    if (!planId || workspaceRevision == null || checks.length === 0) {
      throw new TypeError('failed verification requires a plan, workspace revision, and at least one check');
    }
    if (checks.some((check) => check.exitCode == null) || !checks.some((check) => check.exitCode !== 0)) {
      throw new TypeError('failed verification requires at least one nonzero exit code and no missing exit codes');
    }
    if (checks.some((check) => check.status != null && check.status === VerificationStatus.NOT_RUN)
      || !checks.some((check) => check.status == null || check.status === VerificationStatus.FAILED)) {
      throw new TypeError('failed verification durable checks cannot contain not_run facts');
    }
  }
  // The exact revision IDENTITY, not just its sequence number. This whitelist
  // previously dropped it, so a durable verification fact recorded only an integer —
  // and a restart comparing "same revision" could be satisfied by a different
  // workspace that happens to share a sequence.
  //
  // Added only when the caller actually supplied one, so the result shape is
  // byte-identical for every existing caller. Emitting `identity: null`
  // unconditionally is a shape change, and shape-pinning deepEqual assertions
  // (coding-project-verification) legitimately fail on it.
  const identity = raw.workspaceRevisionIdentity == null
    ? null
    : cloneSerializable(raw.workspaceRevisionIdentity, 'verification.workspaceRevisionIdentity');
  return deepFreeze({
    required: raw.required,
    status,
    reason,
    planId,
    workspaceRevision,
    ...(identity == null ? {} : { workspaceRevisionIdentity: identity }),
    checks,
  });
}

function createBlocker(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('blocker must be an object');
  if (raw.resolved != null && typeof raw.resolved !== 'boolean') throw new TypeError('blocker.resolved must be boolean');
  const recoveryActions = raw.recoveryActions == null ? [] : raw.recoveryActions;
  if (!Array.isArray(recoveryActions)) throw new TypeError('blocker.recoveryActions must be an array');
  return deepFreeze({
    code: assertEnum('BlockerCode', BlockerCode, raw.code),
    detail: requiredString(raw.detail, 'blocker.detail'),
    recoveryActions: recoveryActions.map((item, index) => requiredString(item, `blocker.recoveryActions[${index}]`)),
    resolved: raw.resolved === true,
  });
}

function createGoalVerdict(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('GoalVerdict must be an object');
  const action = assertEnum('GoalVerdictAction', GoalVerdictAction, raw.action);
  const requirementVerdicts = raw.requirementVerdicts == null ? [] : raw.requirementVerdicts;
  if (!Array.isArray(requirementVerdicts)) throw new TypeError('requirementVerdicts must be an array');
  const blocker = raw.blocker == null ? null : createBlocker(raw.blocker);
  if (action === GoalVerdictAction.BLOCK && blocker == null) throw new TypeError('block verdict requires a blocker');
  return deepFreeze({
    action,
    reason: requiredString(raw.reason, 'verdict.reason'),
    contractVersion: raw.contractVersion == null
      ? null
      : safeInteger(raw.contractVersion, 'verdict.contractVersion', { min: 1 }),
    workspaceRevision: raw.workspaceRevision == null
      ? null
      : safeInteger(raw.workspaceRevision, 'verdict.workspaceRevision'),
    requirementVerdicts: requirementVerdicts.map((item, index) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new TypeError(`requirementVerdicts[${index}] must be an object`);
      }
      const evidenceIds = item.evidenceIds == null ? [] : item.evidenceIds;
      if (!Array.isArray(evidenceIds)) throw new TypeError(`requirementVerdicts[${index}].evidenceIds must be an array`);
      return {
        requirementId: requiredString(item.requirementId, `requirementVerdicts[${index}].requirementId`),
        verdict: assertEnum('RequirementVerdict', RequirementVerdict, item.verdict),
        reason: requiredString(item.reason, `requirementVerdicts[${index}].reason`),
        evidenceIds: evidenceIds.map((id, idIndex) => requiredString(id, `requirementVerdicts[${index}].evidenceIds[${idIndex}]`)),
      };
    }),
    needsVerification: raw.needsVerification === true,
    blocker,
  });
}

function normalizeTransitionStatus(value, { allowNone = false } = {}) {
  if (value == null && allowNone) return 'none';
  return assertEnum('GoalStatus', GoalStatus, value);
}

function isGoalStatusTransitionAllowed(from, to) {
  const fromKey = normalizeTransitionStatus(from, { allowNone: true });
  const normalizedTo = normalizeTransitionStatus(to);
  return GOAL_STATUS_TRANSITIONS[fromKey].includes(normalizedTo);
}

function assertGoalStatusTransitionAllowed(from, to) {
  if (!isGoalStatusTransitionAllowed(from, to)) {
    throw new TypeError(`GoalStatus transition ${from || 'none'} -> ${to} is not allowed`);
  }
  return true;
}

function normalizeStateDescriptor(state) {
  if (state == null) return { status: null, phase: null };
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new TypeError('goal state descriptor must be an object or null');
  }
  const status = assertEnum('GoalStatus', GoalStatus, state.status);
  const phase = state.phase == null ? null : assertEnum('GoalPhase', GoalPhase, state.phase);
  if (status === GoalStatus.ACTIVE && phase == null) throw new TypeError('active goal state descriptor requires a phase');
  if (status !== GoalStatus.ACTIVE && phase != null) throw new TypeError('non-active goal state descriptor cannot have a phase');
  return { status, phase };
}

function getGoalStateTransition(from, event) {
  const normalizedEvent = assertEnum('GoalEvent', GoalEvent, event);
  const state = normalizeStateDescriptor(from);
  return GOAL_STATE_EVENT_TRANSITIONS[transitionKey(state.status, state.phase, normalizedEvent)] || null;
}

module.exports = {
  GoalStatus,
  GoalPhase,
  GoalEvent,
  AttemptStopKind,
  AttemptWaitKind,
  AttemptErrorKind,
  VerificationStatus,
  VerificationReason,
  GoalVerdictAction,
  RequirementVerdict,
  BlockerCode,
  GOAL_STATUS_TRANSITIONS,
  GOAL_STATE_EVENT_TRANSITIONS,
  createGoalState,
  createAttemptResult,
  createVerificationResult,
  createBlocker,
  createGoalVerdict,
  isGoalStatusTransitionAllowed,
  assertGoalStatusTransitionAllowed,
  getGoalStateTransition,
};
