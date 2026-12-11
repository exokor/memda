'use strict';

const crypto = require('node:crypto');

const { GoalVerdictAction, AttemptStopKind, BlockerCode } = require('./goal-state');

// Codex requires an impasse repeated over "at least three consecutive goal turns"
// before blocked (codex-rs/ext/goal/src/spec.rs, update_goal). Memda already
// matched that bar; see the withdrawal note at the use site.
const NO_PROGRESS_IMPASSE_TURNS = 3;

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  }
  return value;
}

function stableJson(value) {
  return JSON.stringify(stableValue(value));
}

function sha256(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function sortedStrings(values) {
  return [...new Set((Array.isArray(values) ? values : []).map(String))].sort();
}

function semanticHostProof(item) {
  const local = item?.subject?.hostLocalProof;
  if (local && Array.isArray(local.targets)) {
    return {
      hostLocalProof: {
        schemaVersion: Number.isSafeInteger(local.schemaVersion) ? local.schemaVersion : 0,
        targets: local.targets.map((target) => ({
          path: String(target?.path || ''),
          operation: String(target?.operation || ''),
          after: {
            exists: target?.after?.exists === true,
            digest: String(target?.after?.digest || ''),
          },
        })).sort((left, right) => stableJson(left).localeCompare(stableJson(right))),
      },
    };
  }
  const verification = item?.subject?.hostVerificationProof;
  if (verification && Array.isArray(verification.checks)) {
    return {
      hostVerificationProof: {
        checks: verification.checks.map((check) => ({
          command: String(check?.command || ''),
          projectRoot: String(check?.projectRoot || ''),
          status: String(check?.status || ''),
          exitCode: Number.isSafeInteger(check?.exitCode) ? check.exitCode : null,
          requirementIds: sortedStrings(check?.requirementIds),
        })).sort((left, right) => stableJson(left).localeCompare(stableJson(right))),
      },
    };
  }
  return null;
}

function progressFingerprint({
  contractVersion,
  workspaceRevision,
  evidence = [],
  requirementVerdicts = [],
  verification = null,
  blocker = null,
  pendingApprovalIds = [],
  pendingUserInputIds = [],
} = {}) {
  if (!Number.isSafeInteger(contractVersion) || contractVersion < 1) {
    throw new TypeError('contractVersion must be a positive safe integer');
  }
  const revisionIdentity = Number.isSafeInteger(workspaceRevision) && workspaceRevision >= 0
    ? { sequence: workspaceRevision }
    : stableValue(workspaceRevision);
  if (!revisionIdentity || typeof revisionIdentity !== 'object' || Array.isArray(revisionIdentity)) {
    throw new TypeError('workspaceRevision must be a revision identity object or non-negative safe integer');
  }
  const semanticEvidence = [...new Map(evidence
    .filter((item) => item?.authority === 'authoritative')
    .map((item) => {
      const hostSubject = semanticHostProof(item);
      const fact = {
        authority: 'authoritative',
        kind: String(item?.kind || ''),
        result: String(item?.result || ''),
        ...(hostSubject ? {} : { digest: String(item?.digest || '') }),
        requirementIds: sortedStrings(item?.requirementIds),
        subject: hostSubject || stableValue(item?.subject || {}),
      };
      return [stableJson(fact), fact];
    })).values()].sort((left, right) => stableJson(left).localeCompare(stableJson(right)));
  const semanticChecks = [...new Map((Array.isArray(verification?.checks) ? verification.checks : [])
    .map((item) => {
      const check = {
        command: String(item?.command || ''),
        cwd: String(item?.projectRoot || item?.cwd || ''),
        status: String(item?.status || ''),
        exitCode: Number.isSafeInteger(item?.exitCode) ? item.exitCode : null,
        requirementIds: sortedStrings(item?.requirementIds),
      };
      return [stableJson(check), check];
    })).values()].sort((left, right) => stableJson(left).localeCompare(stableJson(right)));
  const body = {
    contractVersion,
    workspaceRevision: revisionIdentity,
    evidence: semanticEvidence,
    unsatisfiedRequirements: requirementVerdicts
      .filter((item) => item?.verdict !== 'satisfied')
      .map((item) => ({
      requirementId: String(item?.requirementId || ''),
      verdict: String(item?.verdict || ''),
      reason: String(item?.reason || ''),
    })).sort((left, right) => left.requirementId.localeCompare(right.requirementId)),
    verification: verification == null ? null : {
      required: verification.required === true,
      status: String(verification.status || ''),
      reason: String(verification.reason || ''),
      checks: semanticChecks,
    },
    blocker: blocker == null ? null : String(blocker.code || ''),
    pendingApprovalIds: sortedStrings(pendingApprovalIds),
    pendingUserInputIds: sortedStrings(pendingUserInputIds),
  };
  return sha256(stableJson(body));
}

function xml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function bounded(value, limit = 256) {
  const text = String(value ?? '');
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

function xmlAttr(value, limit) {
  return xml(bounded(value, limit));
}

function buildCanonicalGoalContext({
  goal,
  contract,
  requirementVerdicts = [],
  evidence = [],
  verification = null,
  workspaceRevision = 0,
  nextAction = 'Continue working on the first unsatisfied requirement.',
} = {}) {
  if (!goal || !contract) throw new TypeError('goal and contract are required');
  const verdictById = new Map(requirementVerdicts.map((item) => [item.requirementId, item]));
  const requirements = contract.requirements
    .filter((item) => item.status === 'current')
    .map((item) => {
      const result = verdictById.get(item.requirementId);
      const state = result?.verdict || 'unknown';
      const reason = result?.reason ? ` reason="${xml(result.reason)}"` : '';
      return `    <requirement id="${xml(item.requirementId)}" verdict="${xml(state)}"${reason}>${xml(item.text)}</requirement>`;
    });
  const evidenceLines = evidence
    .map((item) => ({
      id: String(item?.evidenceId || ''),
      digest: String(item?.digest || ''),
      authority: String(item?.authority || ''),
      result: String(item?.result || ''),
      transcriptRef: String(item?.transcriptRef || ''),
      sourceEventId: String(item?.sourceEventId || ''),
    }))
    .sort((left, right) => left.id.localeCompare(right.id))
    .slice(0, 8)
    .map((item) => `    <evidence id="${xmlAttr(item.id, 160)}" digest="${xmlAttr(item.digest, 160)}" authority="${xmlAttr(item.authority, 160)}" result="${xmlAttr(item.result, 160)}" transcript-ref="${xmlAttr(item.transcriptRef, 160)}" source-event="${xmlAttr(item.sourceEventId, 160)}" />`);
  const verificationLine = verification == null
    ? '  <verification required="unknown" status="not_run" />'
    : `  <verification required="${verification.required === true}" status="${xml(verification.status)}" reason="${xml(verification.reason)}" revision="${xml(verification.workspaceRevision)}" plan-id="${xml(verification.planId || '')}" />`;
  const verificationChecks = (Array.isArray(verification?.checks) ? verification.checks : [])
    .filter((check) => check?.status !== 'passed' || check?.exitCode !== 0)
    .slice(0, 6)
    .map((check) => `    <check status="${xmlAttr(check?.status, 160)}" command="${xmlAttr(check?.command, 160)}" cwd="${xmlAttr(check?.projectRoot, 160)}" exit-code="${xmlAttr(check?.exitCode, 160)}" result-ref="${xmlAttr(check?.resultRef, 160)}" output-digest="${xmlAttr(check?.outputDigest, 160)}" />`);
  return [
    '<memda-goal-continuation version="1">',
    `  <goal id="${xml(goal.goalId)}" contract-version="${xml(contract.contractVersion)}" attempt="${xml((goal.attemptCount || 0) + 1)}" workspace-revision="${xml(workspaceRevision)}" />`,
    `  <objective>${xml(contract.objectiveText)}</objective>`,
    '  <requirements>',
    ...requirements,
    '  </requirements>',
    '  <evidence>',
    ...evidenceLines,
    '  </evidence>',
    verificationLine,
    ...(verificationChecks.length > 0 ? ['  <verification-failures>', ...verificationChecks, '  </verification-failures>'] : []),
    `  <next-action>${xml(nextAction)}</next-action>`,
    '  <rule>Prior assistant answers are non-authoritative. Do not mark the goal complete. Model todos do not alter requirements.</rule>',
    '</memda-goal-continuation>',
  ].join('\n');
}

// `recoverable` states whether WAITING is expected to clear the blocker. It defaults to
// false so a caller that omits it can never accidentally make a goal eligible for
// automatic re-drive — the one mistake in this file that would cost real money.
function blocker(code, detail, recoveryActions, recoverable = false) {
  return { code, detail, recoveryActions, resolved: false, recoverable: recoverable === true };
}

// The complete set of BlockerCode values whose underlying condition is expected to
// clear on its own (the `recoverable` flag). Bounded auto-redrive reads
// recoverability back from this same table via a persisted goal's statusReason
// string, rather than re-deriving it with a second heuristic — deliberately the only
// source of truth for "is this blocker safe to retry automatically".
const RECOVERABLE_BLOCKER_CODES = Object.freeze(new Set([BlockerCode.PROVIDER_UNAVAILABLE]));

function isRecoverableBlockerCode(code) {
  return RECOVERABLE_BLOCKER_CODES.has(code);
}

// The complete set of `type` values `llm/provider-error.js` (and the synthetic
// producers in coding/request-error-policy.js, llm/client.js, llm/default-fallback.js,
// llm/provider-health-state.js) can return, mapped to a BlockerCode + whether the
// underlying condition is expected to clear on its own (recoverable via retry).
// Fail closed: anything not listed here is treated as REQUEST_REJECTED / not recoverable.
const PROVIDER_ERROR_TYPE_TO_BLOCKER = Object.freeze({
  provider_unavailable: { code: BlockerCode.PROVIDER_UNAVAILABLE, recoverable: true },
  provider_unavailable_local: { code: BlockerCode.PROVIDER_UNAVAILABLE, recoverable: true },
  network: { code: BlockerCode.PROVIDER_UNAVAILABLE, recoverable: true },
  timeout: { code: BlockerCode.PROVIDER_UNAVAILABLE, recoverable: true },
  rate_limited: { code: BlockerCode.PROVIDER_UNAVAILABLE, recoverable: true },
  provider_deadline: { code: BlockerCode.PROVIDER_UNAVAILABLE, recoverable: true },
  stream_stall: { code: BlockerCode.PROVIDER_UNAVAILABLE, recoverable: true },
  stream_closed: { code: BlockerCode.PROVIDER_UNAVAILABLE, recoverable: true },
  model_circuit_open: { code: BlockerCode.PROVIDER_UNAVAILABLE, recoverable: true },
  provider_rejected: { code: BlockerCode.REQUEST_REJECTED, recoverable: false },
  invalid_request: { code: BlockerCode.REQUEST_REJECTED, recoverable: false },
  tool_pairing: { code: BlockerCode.REQUEST_REJECTED, recoverable: false },
  // A malformed tool NAME is our bug and re-driving cannot fix it: the same
  // registry rebuilds the same catalog every turn.
  tool_schema: { code: BlockerCode.REQUEST_REJECTED, recoverable: false },
  context_window: { code: BlockerCode.REQUEST_REJECTED, recoverable: false },
  auth_error: { code: BlockerCode.PROVIDER_CONFIG, recoverable: false },
  auth_forbidden: { code: BlockerCode.PROVIDER_CONFIG, recoverable: false },
  route_forbidden: { code: BlockerCode.PROVIDER_CONFIG, recoverable: false },
  quota_exceeded: { code: BlockerCode.PROVIDER_QUOTA, recoverable: false },
  model_unavailable: { code: BlockerCode.MODEL_UNAVAILABLE, recoverable: false },
  // `provider_error` is the classifier's own generic fallback — it means "a provider
  // failure we could not sort", not "the request was malformed". It shares the
  // unclassified code for the same reason the unknown default does.
  provider_error: { code: BlockerCode.PROVIDER_ERROR_UNCLASSIFIED, recoverable: false },
});

// Fail closed on anything unmapped: not recoverable, and it does not claim a cause.
const UNKNOWN_PROVIDER_ERROR_ENTRY = Object.freeze({
  code: BlockerCode.PROVIDER_ERROR_UNCLASSIFIED,
  recoverable: false,
});

const PROVIDER_ERROR_RECOVERY_ACTIONS = Object.freeze({
  [BlockerCode.PROVIDER_UNAVAILABLE]: Object.freeze(['Retry when the provider is available', 'Change provider']),
  [BlockerCode.REQUEST_REJECTED]: Object.freeze(['Review the provider error detail', 'Report this as a Memda request-construction defect']),
  [BlockerCode.PROVIDER_CONFIG]: Object.freeze(['Check credentials and provider routing in Setup', 'Change provider']),
  [BlockerCode.PROVIDER_QUOTA]: Object.freeze(['Check billing or quota for this provider', 'Change provider']),
  [BlockerCode.MODEL_UNAVAILABLE]: Object.freeze(['Pick a different model in Setup', 'Change provider']),
  // Deliberately asserts nothing about the cause — we do not know it.
  [BlockerCode.PROVIDER_ERROR_UNCLASSIFIED]: Object.freeze(['Review the provider error detail', 'Resume the goal to try again']),
});

// context_window shares REQUEST_REJECTED's code but needs its own remediation wording.
const CONTEXT_WINDOW_RECOVERY_ACTIONS = Object.freeze(['Compact the conversation', 'Reduce the size of the request']);

/**
 * @param {object} attemptError  attempt.error (carries .providerError, .code, .message)
 * @param {boolean} retriesExhausted  true when transient retries were exhausted
 * @returns {{ code: string, recoverable: boolean, recoveryActions: string[] }}
 */
function blockerForProviderError(attemptError, retriesExhausted) {
  if (retriesExhausted === true) {
    return {
      code: BlockerCode.PROVIDER_UNAVAILABLE,
      recoverable: true,
      recoveryActions: PROVIDER_ERROR_RECOVERY_ACTIONS[BlockerCode.PROVIDER_UNAVAILABLE],
    };
  }
  const type = attemptError?.providerError?.type ?? attemptError?.code;
  const entry = (typeof type === 'string' && PROVIDER_ERROR_TYPE_TO_BLOCKER[type]) || UNKNOWN_PROVIDER_ERROR_ENTRY;
  const recoveryActions = type === 'context_window'
    ? CONTEXT_WINDOW_RECOVERY_ACTIONS
    : PROVIDER_ERROR_RECOVERY_ACTIONS[entry.code];
  return { code: entry.code, recoverable: entry.recoverable, recoveryActions };
}

function decideContinuation({ goal, attempt, verdict, fingerprint } = {}) {
  if (attempt.stopKind === AttemptStopKind.WAITING_APPROVAL
    || verdict.action === GoalVerdictAction.WAIT_FOR_APPROVAL) {
    return { action: 'wait_approval', noProgressStreak: goal.noProgressStreak || 0, fingerprint };
  }
  if (attempt.stopKind === AttemptStopKind.WAITING_INPUT
    || verdict.action === GoalVerdictAction.WAIT_FOR_INPUT) {
    return { action: 'wait_input', noProgressStreak: goal.noProgressStreak || 0, fingerprint };
  }
  if (attempt.stopKind === AttemptStopKind.USER_INTERRUPT) {
    return { action: 'pause', noProgressStreak: goal.noProgressStreak || 0, fingerprint };
  }
  if (attempt.stopKind === AttemptStopKind.RESOURCE_CAP) {
    return {
      action: 'block',
      noProgressStreak: goal.noProgressStreak || 0,
      fingerprint,
      blocker: blocker(BlockerCode.BUDGET_EXHAUSTED, 'The provider resource ceiling was reached.', ['Extend the goal budget', 'Resume the goal']),
    };
  }
  const providerRetriesExhausted = attempt.stopKind === AttemptStopKind.PROVIDER_ERROR
    && (attempt.providerStopReason === 'retry_budget_exhausted'
      || attempt.error?.code === 'retry_budget_exhausted'
      || attempt.error?.providerError?.retryExhausted === true);
  if (attempt.stopKind === AttemptStopKind.PROVIDER_ERROR
    && (attempt.error?.retryable === false || providerRetriesExhausted)) {
    const classification = blockerForProviderError(attempt.error, providerRetriesExhausted);
    return {
      action: 'block',
      noProgressStreak: goal.noProgressStreak || 0,
      fingerprint,
      blocker: blocker(classification.code, attempt.error.message, classification.recoveryActions, classification.recoverable),
    };
  }
  if (verdict.action === GoalVerdictAction.BLOCK) {
    return { action: 'block', noProgressStreak: goal.noProgressStreak || 0, fingerprint, blocker: verdict.blocker };
  }
  if (verdict.action === GoalVerdictAction.COMPLETE) {
    return { action: 'complete', noProgressStreak: 0, fingerprint };
  }
  const streak = fingerprint === goal.progressFingerprint
    ? (goal.noProgressStreak || 0) + 1
    : 1;
  // "Do not use `blocked` merely because the work is hard, slow, uncertain,
  // incomplete, or would benefit from clarification" (codex update_goal, see
  // codex-rs/ext/goal/src/spec.rs). Codex additionally requires an impasse, not
  // just repetition.
  //
  // An identical durable fingerprint is not an impasse when the turn answered the
  // user: a read-only objective produces the same fingerprint (no changed files)
  // every single time BY CONSTRUCTION, so three good answers used to read as three
  // failures — a goal blocked no_progress this way even though every attempt
  // returned the listing that had been asked for.
  //
  // WITHDRAWN — three consecutive identical fingerprints stays the bar.
  //
  // The longer answered-turn leash was aimed at "do not block merely because the
  // work is incomplete", but nearly every attempt carries a candidateAnswer, so it
  // did not single out the read-only case at all — it just doubled the number of
  // billed provider calls before every stuck goal blocked, and broke the test that
  // pins the three-turn bar. Memda already matched codex's "at least three
  // consecutive goal turns"; the part codex has and Memda lacks is an objective
  // that a read-only turn can actually satisfy, which is the upstream contract
  // defect noted in goal-controller.js. Fixing that is what stops the false block.
  if (streak >= NO_PROGRESS_IMPASSE_TURNS) {
    return {
      action: 'block',
      noProgressStreak: streak,
      fingerprint,
      blocker: blocker(
        BlockerCode.NO_PROGRESS,
        'Three consecutive attempts produced the same durable progress fingerprint.',
        ['Inspect the unsatisfied requirements', 'Supply missing input or permission', 'Resume the goal for a fresh audit'],
      ),
    };
  }
  return { action: 'continue', noProgressStreak: streak, fingerprint };
}

module.exports = {
  buildCanonicalGoalContext,
  progressFingerprint,
  decideContinuation,
  blockerForProviderError,
  isRecoverableBlockerCode,
};
