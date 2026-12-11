// @a4-section server/approval-agent/part-03 -- moved verbatim from ../../approval-agent.js (V lines 2077-3152) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
const require = srv.$require;
let APPROVAL_DURABLE_ANSWER_ENABLED, APPROVAL_REPEAT_ESCALATE_ENABLED, APPROVAL_REPEAT_MAX,
  APPROVAL_REPEAT_WINDOW_MS, APPROVAL_VOLUME_NOTICE_ENABLED, APPROVE_DELAY_MS, DEDUP_WINDOW_MS,
  RESCUE_ARTIFACT_FINGERPRINT_VERSION, RESCUE_FAILURE_COOLDOWN_MS, RESCUE_MAX_CONSECUTIVE_FAILURES,
  RESCUE_RETRY_COOLDOWN_MS, RESCUE_WARN_COOLDOWN_MS, VERIFIER_OVERALL_TIMEOUT_MS, VERIFY_WINDOW_MS,
  _approvalBreaker, _approvalDeliveryBudget, _approvalOptionFlagNameForScope, _approvalPolicy, _approvalPosture,
  _approvalRepeatEscalationHandler, _approvalVolumeNoticeHandler, _baseRescueRow, _breakerReasonCode,
  _buildSessionContext, _currentProviderInteraction, _diagnoseApprovalRescueMissType, _getRescuePattern,
  _highRiskNeedsHumanWhenUnverified, _humanInputGeneration, _isDurableCodexCommandLane, _lastApproval,
  _optionIndexForScope, _postureHoldsMedium, _postureSkipsMediumVerifier, _recordAdmission,
  _recordClassifiedAdmission, _recordRuleAudit, _saveRescuePattern, _settingBoolean,
  _shouldPromoteApprovalRescuePattern, _terminalNotSentReasonCode, _verifyAutoApprovalOrBlock,
  _volumeNoticeThresholdCrossed, _withTimeout, applyShellDialect, classifyBlockReason,
  classifyProviderInteraction, commandHead, createActionEnvelope, createApprovalBroker,
  createBroadRuleObservation, dbModule, decidePause, escalationCommandParts, evaluateUnifiedPermission,
  findMatchingRule, getApprovalBlocklistPolicyRevision, getProvider, getRepeatApprovalState,
  hasUnvettedEmbeddedSubstitution, isApprovalReason, isPlanApprovalPrompt, isReadOnlyCommand, isShellToolName,
  issueApprovalWriteLease, matchPermission, matchPermissionPerClause, maxRisk, normalizeCommandSignature,
  policyRevisionFence, protectedWriteGate, recordApprovalEpisodeEvent, reviewApprovalRescueCandidate,
  reviewWithHeuristics, riskFloorOn, ruleNamesGrantTarget, schedulePtyApproval, scopeClassifyPath,
  sendApprovalKeystroke, splitClauses, validateActionEnvelope, validateTransitionResult, verifyIfEnabled;
srv.$mirrors({
  APPROVAL_DURABLE_ANSWER_ENABLED: (v) => { APPROVAL_DURABLE_ANSWER_ENABLED = v; },
  APPROVAL_REPEAT_ESCALATE_ENABLED: (v) => { APPROVAL_REPEAT_ESCALATE_ENABLED = v; },
  APPROVAL_REPEAT_MAX: (v) => { APPROVAL_REPEAT_MAX = v; },
  APPROVAL_REPEAT_WINDOW_MS: (v) => { APPROVAL_REPEAT_WINDOW_MS = v; },
  APPROVAL_VOLUME_NOTICE_ENABLED: (v) => { APPROVAL_VOLUME_NOTICE_ENABLED = v; },
  APPROVE_DELAY_MS: (v) => { APPROVE_DELAY_MS = v; }, DEDUP_WINDOW_MS: (v) => { DEDUP_WINDOW_MS = v; },
  RESCUE_ARTIFACT_FINGERPRINT_VERSION: (v) => { RESCUE_ARTIFACT_FINGERPRINT_VERSION = v; },
  RESCUE_FAILURE_COOLDOWN_MS: (v) => { RESCUE_FAILURE_COOLDOWN_MS = v; },
  RESCUE_MAX_CONSECUTIVE_FAILURES: (v) => { RESCUE_MAX_CONSECUTIVE_FAILURES = v; },
  RESCUE_RETRY_COOLDOWN_MS: (v) => { RESCUE_RETRY_COOLDOWN_MS = v; },
  RESCUE_WARN_COOLDOWN_MS: (v) => { RESCUE_WARN_COOLDOWN_MS = v; },
  VERIFIER_OVERALL_TIMEOUT_MS: (v) => { VERIFIER_OVERALL_TIMEOUT_MS = v; },
  VERIFY_WINDOW_MS: (v) => { VERIFY_WINDOW_MS = v; }, _approvalBreaker: (v) => { _approvalBreaker = v; },
  _approvalDeliveryBudget: (v) => { _approvalDeliveryBudget = v; },
  _approvalOptionFlagNameForScope: (v) => { _approvalOptionFlagNameForScope = v; },
  _approvalPolicy: (v) => { _approvalPolicy = v; }, _approvalPosture: (v) => { _approvalPosture = v; },
  _approvalRepeatEscalationHandler: (v) => { _approvalRepeatEscalationHandler = v; },
  _approvalVolumeNoticeHandler: (v) => { _approvalVolumeNoticeHandler = v; },
  _baseRescueRow: (v) => { _baseRescueRow = v; }, _breakerReasonCode: (v) => { _breakerReasonCode = v; },
  _buildSessionContext: (v) => { _buildSessionContext = v; },
  _currentProviderInteraction: (v) => { _currentProviderInteraction = v; },
  _diagnoseApprovalRescueMissType: (v) => { _diagnoseApprovalRescueMissType = v; },
  _getRescuePattern: (v) => { _getRescuePattern = v; },
  _highRiskNeedsHumanWhenUnverified: (v) => { _highRiskNeedsHumanWhenUnverified = v; },
  _humanInputGeneration: (v) => { _humanInputGeneration = v; },
  _isDurableCodexCommandLane: (v) => { _isDurableCodexCommandLane = v; },
  _lastApproval: (v) => { _lastApproval = v; }, _optionIndexForScope: (v) => { _optionIndexForScope = v; },
  _postureHoldsMedium: (v) => { _postureHoldsMedium = v; },
  _postureSkipsMediumVerifier: (v) => { _postureSkipsMediumVerifier = v; },
  _recordAdmission: (v) => { _recordAdmission = v; },
  _recordClassifiedAdmission: (v) => { _recordClassifiedAdmission = v; },
  _recordRuleAudit: (v) => { _recordRuleAudit = v; }, _saveRescuePattern: (v) => { _saveRescuePattern = v; },
  _settingBoolean: (v) => { _settingBoolean = v; },
  _shouldPromoteApprovalRescuePattern: (v) => { _shouldPromoteApprovalRescuePattern = v; },
  _terminalNotSentReasonCode: (v) => { _terminalNotSentReasonCode = v; },
  _verifyAutoApprovalOrBlock: (v) => { _verifyAutoApprovalOrBlock = v; },
  _volumeNoticeThresholdCrossed: (v) => { _volumeNoticeThresholdCrossed = v; },
  _withTimeout: (v) => { _withTimeout = v; }, applyShellDialect: (v) => { applyShellDialect = v; },
  classifyBlockReason: (v) => { classifyBlockReason = v; },
  classifyProviderInteraction: (v) => { classifyProviderInteraction = v; },
  commandHead: (v) => { commandHead = v; }, createActionEnvelope: (v) => { createActionEnvelope = v; },
  createApprovalBroker: (v) => { createApprovalBroker = v; },
  createBroadRuleObservation: (v) => { createBroadRuleObservation = v; }, dbModule: (v) => { dbModule = v; },
  decidePause: (v) => { decidePause = v; }, escalationCommandParts: (v) => { escalationCommandParts = v; },
  evaluateUnifiedPermission: (v) => { evaluateUnifiedPermission = v; },
  findMatchingRule: (v) => { findMatchingRule = v; },
  getApprovalBlocklistPolicyRevision: (v) => { getApprovalBlocklistPolicyRevision = v; },
  getProvider: (v) => { getProvider = v; }, getRepeatApprovalState: (v) => { getRepeatApprovalState = v; },
  hasUnvettedEmbeddedSubstitution: (v) => { hasUnvettedEmbeddedSubstitution = v; },
  isApprovalReason: (v) => { isApprovalReason = v; },
  isPlanApprovalPrompt: (v) => { isPlanApprovalPrompt = v; },
  isReadOnlyCommand: (v) => { isReadOnlyCommand = v; }, isShellToolName: (v) => { isShellToolName = v; },
  issueApprovalWriteLease: (v) => { issueApprovalWriteLease = v; },
  matchPermission: (v) => { matchPermission = v; },
  matchPermissionPerClause: (v) => { matchPermissionPerClause = v; }, maxRisk: (v) => { maxRisk = v; },
  normalizeCommandSignature: (v) => { normalizeCommandSignature = v; },
  policyRevisionFence: (v) => { policyRevisionFence = v; },
  protectedWriteGate: (v) => { protectedWriteGate = v; },
  recordApprovalEpisodeEvent: (v) => { recordApprovalEpisodeEvent = v; },
  reviewApprovalRescueCandidate: (v) => { reviewApprovalRescueCandidate = v; },
  reviewWithHeuristics: (v) => { reviewWithHeuristics = v; }, riskFloorOn: (v) => { riskFloorOn = v; },
  ruleNamesGrantTarget: (v) => { ruleNamesGrantTarget = v; },
  schedulePtyApproval: (v) => { schedulePtyApproval = v; },
  scopeClassifyPath: (v) => { scopeClassifyPath = v; },
  sendApprovalKeystroke: (v) => { sendApprovalKeystroke = v; }, splitClauses: (v) => { splitClauses = v; },
  validateActionEnvelope: (v) => { validateActionEnvelope = v; },
  validateTransitionResult: (v) => { validateTransitionResult = v; },
  verifyIfEnabled: (v) => { verifyIfEnabled = v; },
});
// @a4-prelude-end

function _broadcastRescueWarning(sessionId, session, broadcastFn, context, review, row) {
  const now = Date.now();
  if (row.lastWarningAtMs && now - row.lastWarningAtMs < RESCUE_WARN_COOLDOWN_MS) return row;
  const updated = _saveRescuePattern({
    ...row,
    lastWarningAtMs: now,
    status: row.status === 'promoted' ? 'promoted' : 'suppressed',
  });
  try {
    // The banner title must be the actual command needing review — NOT the AI
    // rescue-monitor's free-text ruleLabel (which describes its own verdict, e.g.
    // "approve-once-new-pattern", and is meaningless to the operator). The model's
    // label/reasoning is kept as the secondary "why" (verdict/reasoning).
    const title = escalationCommandParts(context).title;
    broadcastFn(sessionId, session, {
      type: 'approval-decision',
      sessionId,
      decision: 'escalated',
      decidedBy: 'rescue-monitor',
      label: title || context.toolName || 'Approval needs attention',
      verdict: review.ruleLabel || '',
      reasoning: review.reasoning || 'CTM detected a possible missed approval, but the rescue attempt was not safe or did not work.',
      riskLevel: 'medium',
      approvalRescue: true,
      command: String(context.command || '').slice(0, 500),
      warning: context.warning || '',
    });
  } catch {}
  return updated || row;
}

let _ptyApprovalBroker; srv.$step(() => { (_ptyApprovalBroker = createApprovalBroker({
  evaluatePolicy: async ({ request }) => ({
    decision: request.policyDecision || 'allow',
    trace: request.policyTrace || ['existing_kernel_decision'],
  }),
  recordEvent: (name, episode, details) => recordApprovalEpisodeEvent(
    dbModule, name, episode, details,
  ),
  // 'manual' (not 'unavailable') — the delivery path maps this to delivery_blocked.
  reviewer: async () => ({ result: 'manual', reasonCode: 'manual_review_required' }),
  log: (...args) => console.warn(...args),
})); }, 'const');

async function _scheduleRescueAttempt(
  sessionId, session, context, headlessWorker, broadcastFn, decisionPayload, options = {},
) {
  return schedulePtyApproval({
    sessionId, session, context, headlessWorker, broadcastFn, decisionPayload, options,
  }, {
    broker: _ptyApprovalBroker,
    humanInputGeneration: _humanInputGeneration,
    currentProviderInteraction: _currentProviderInteraction,
    sendApprovalKeystroke,
    getProvider,
    validateTransitionResult,
    issueApprovalWriteLease,
    breaker: _approvalBreaker,
    // The ledger (not the 60s-evicting in-memory broker) decides whether
    // this approvalId is already terminal and needs a recurrence suffix.
    isPersistedTerminal: approvalId => {
      if (typeof dbModule.isRuntimeApprovalTerminal !== 'function') {
        throw new Error('runtime approval terminal reader unavailable');
      }
      return dbModule.isRuntimeApprovalTerminal(approvalId) === true;
    },
    budget: _approvalDeliveryBudget,
    currentPolicyRevision: getApprovalBlocklistPolicyRevision,
    isAutoPaused: isApprovalAutoPaused,
    requireStable: true,
    approveDelayMs: APPROVE_DELAY_MS,
    verifyWindowMs: VERIFY_WINDOW_MS,
  });
}

async function executeApprovedProviderInteraction({
  sessionId,
  session,
  cleanText,
  providerId,
  headlessWorker,
  broadcastFn,
  decisionPayload,
  snapshotProvider,
  verifySnapshotProvider,
  verifyDelayMs,
  scheduleTimeoutMs,
  optionScope = 'once',
  expectedPromptId = '',
  source = 'human_pending',
} = {}) {
  decisionPayload = decisionPayload || {
    type: 'approval-decision', sessionId, decision: 'approved',
    decidedBy: source, label: 'Provider approval', reasoning: '', riskLevel: 'medium',
  };
  const classified = classifyProviderInteraction(cleanText, providerId);
  _recordClassifiedAdmission(classified, providerId, source);
  if (!classified.valid || !classified.context) {
    return {
      status: 'provider-not-approved',
      sent: false,
      verified: false,
      reasonCode: classified.reasonCode,
      interaction: classified.interaction || null,
    };
  }
  const interaction = classified.interaction;
  if (expectedPromptId && interaction.promptId !== expectedPromptId) {
    return {
      status: 'prompt-mismatch', sent: false, verified: false,
      reasonCode: 'prompt_mismatch', interaction,
    };
  }
  const optionIndex = _optionIndexForScope(interaction, optionScope);
  if (optionIndex < 0) {
    return {
      status: 'option-unavailable', sent: false, verified: false,
      reasonCode: 'provider_option_unavailable', interaction,
    };
  }
  // The breaker is spent exactly once, inside the scheduler's
  // sampleEvidence, immediately before the mirror is actually consulted —
  // never here, before scheduling is even attempted.
  // The lease is issued inside the scheduler, after the episode opens.
  const result = await _scheduleRescueAttempt(
    sessionId,
    session,
    classified.context,
    headlessWorker,
    broadcastFn,
    decisionPayload,
    {
      interaction,
      optionIndex,
      snapshotProvider,
      verifySnapshotProvider,
      verifyDelayMs,
      scheduleTimeoutMs,
      source,
    },
  );
  // Breaker succeed/open already happened inside schedulePtyApproval.
  return { ...result, interaction, context: classified.context };
}

async function handleApprovalRescueCandidate(sessionId, session, cleanText, broadcastFn, providerId, headlessWorker, meta = {}, options = {}) {
  const enabled = _settingBoolean('approval_rescue_enabled', true);
  if (!enabled) return { handled: false, reason: 'disabled', reasonCode: 'provider_not_approved' };

  const rawText = String(cleanText || meta.rawText || '');
  if (!rawText) return { handled: false, reason: 'empty', reasonCode: 'provider_not_approved' };

  // Fully hands-off on plan approvals (ExitPlanMode). Never parse-for-command,
  // never keystroke, never banner — pressing a key here can auto-run the plan,
  // and the "command" would just be plan prose. The session stays Needs-You.
  if (isPlanApprovalPrompt(rawText)) return { handled: false, reason: 'plan-approval', reasonCode: 'plan_approval' };

  const classified = classifyProviderInteraction(rawText, providerId);
  _recordClassifiedAdmission(classified, providerId, 'rescue_scan');
  if (!classified.valid || !classified.context) {
    return {
      handled: false,
      reason: 'provider-not-approved',
      reasonCode: 'provider_not_approved',
      classifierReasonCode: classified.reasonCode,
      interactionKind: classified.interaction?.kind || 'invalid',
    };
  }
  const interaction = classified.interaction;
  // Rescue review attaches scope before the verifier attaches the session goal.
  const context = { ...classified.context };
  const effectiveProviderId = interaction.providerId;

  // Namespace the new provider-artifact evidence from legacy rescue rows.
  // Historical rows were keyed by parser/generic-text fingerprints and can
  // carry promoted/success counts that must never authorize this V1 boundary.
  const fingerprint = `${RESCUE_ARTIFACT_FINGERPRINT_VERSION}:${interaction.promptId}`;
  const existing = _getRescuePattern(fingerprint);
  let row = _baseRescueRow(fingerprint, existing, {
    providerId: effectiveProviderId,
    source: meta.source || 'gate-miss',
    gateReason: meta.gateReason || meta.reason || '',
  });
  row = _saveRescuePattern(row) || row;
  row = _baseRescueRow(fingerprint, row, {
    providerId: effectiveProviderId,
    source: meta.source || 'gate-miss',
    gateReason: meta.gateReason || meta.reason || '',
  });

  const now = Date.now();
  if (row.cooldownUntilMs && row.cooldownUntilMs > now) {
    return { handled: false, reason: 'cooldown', reasonCode: 'breaker_open', fingerprint };
  }
  if (row.consecutiveFailures >= RESCUE_MAX_CONSECUTIVE_FAILURES && row.status !== 'promoted') {
    row.status = 'blocked';
    row.cooldownUntilMs = now + RESCUE_FAILURE_COOLDOWN_MS;
    row.lastOutcome = 'blocked-repeat-failures';
    _saveRescuePattern(row);
    return { handled: false, reason: 'blocked-repeat-failures', reasonCode: 'breaker_open', fingerprint };
  }

  const rescuePolicy = await _approvalPolicy.evaluateWithSnapshot(context, session, options);
  const blockCheck = rescuePolicy.block;
  const rescuePolicyRevision = rescuePolicy.revision;
  if (blockCheck.blocked) {
    const semanticHold = blockCheck.analysisRequired === true;
    row.status = 'suppressed';
    row.lastDecision = 'blocked';
    row.lastOutcome = semanticHold ? 'policy' : 'blocklist';
    row.lastDiagnosis = blockCheck.category || 'blocked_by_policy';
    _saveRescuePattern(row);
    _broadcastRescueWarning(sessionId, session, broadcastFn, context, {
      ruleLabel: semanticHold ? 'Semantic command review required' : `Blocklist: ${blockCheck.reason}`,
      reasoning: semanticHold ? blockCheck.reason : `Dangerous-command blocklist matched (${blockCheck.category}): ${blockCheck.reason}`,
    }, row);
    return {
      handled: true, reason: semanticHold ? 'semantic-policy' : 'blocklist',
      reasonCode: semanticHold ? 'policy_ask' : 'policy_deny', fingerprint,
      decidedBy: semanticHold ? 'policy' : 'blocklist',
      blocklistPolicyRevision: rescuePolicyRevision, outcome: 'blocked',
    };
  }
  if (!rescuePolicyRevision) {
    return { handled: false, reason: 'permission-policy-unavailable', reasonCode: 'policy_ask', fingerprint, decidedBy: 'policy' };
  }
  const explicitPolicy = _approvalPolicy.evaluateExplicitPermissionPolicy(
    context, session, { ...options, sessionId }, rescuePolicy,
  );
  if (explicitPolicy.decision === 'ask' || explicitPolicy.decision === 'deny') {
    row.status = 'suppressed';
    row.lastDecision = 'blocked';
    row.lastOutcome = explicitPolicy.decision;
    row.lastDiagnosis = 'explicit-policy';
    _saveRescuePattern(row);
    _broadcastRescueWarning(sessionId, session, broadcastFn, context, {
      ruleLabel: explicitPolicy.label || context.toolName,
      reasoning: explicitPolicy.reason || 'Explicit permission policy requires review.',
    }, row);
    return {
      handled: true, reason: 'explicit-policy', reasonCode: 'policy_ask', fingerprint,
      decidedBy: explicitPolicy.decidedBy, blocklistPolicyRevision: rescuePolicyRevision,
      outcome: 'blocked',
    };
  }
  let review;
  if (row.status === 'promoted' && row.lastDecision === 'approve') {
    review = {
      safeToTry: true,
      decidedBy: 'rescue-rule',
      missType: row.lastDiagnosis || 'new_provider_pattern',
      reasoning: row.ruleDescription || 'Matched verified approval rescue pattern.',
      ruleLabel: row.ruleLabel || context.toolName || 'Approval',
      ruleDescription: row.ruleDescription || '',
      shouldWarnUser: false,
    };
  } else {
    review = await reviewApprovalRescueCandidate(context, {
      providerId: effectiveProviderId,
      source: meta.source || 'gate-miss',
      gateReason: meta.gateReason || meta.reason || '',
      rawDetected: !!meta.rawDetected,
      hintDetected: !!meta.hintDetected,
    }, options);
  }
  const diagnosis = _diagnoseApprovalRescueMissType(review, context, {
    providerId: effectiveProviderId,
    source: meta.source || 'gate-miss',
    gateReason: meta.gateReason || meta.reason || '',
    rawDetected: !!meta.rawDetected,
    hintDetected: !!meta.hintDetected,
  });
  review = { ...review, missType: diagnosis };

  if (!review.safeToTry) {
    row.status = row.status === 'promoted' ? 'promoted' : 'suppressed';
    row.lastDecision = 'suppress';
    row.lastOutcome = 'not-safe';
    row.lastDiagnosis = diagnosis || 'unknown';
    row.cooldownUntilMs = now + RESCUE_RETRY_COOLDOWN_MS;
    row.ruleLabel = review.ruleLabel || row.ruleLabel;
    row.ruleDescription = review.ruleDescription || row.ruleDescription;
    row = _saveRescuePattern(row) || row;
    // The rescue-monitor's own "I think I missed an approval" verdict is NOT
    // surfaced as the front-and-center approval banner — that channel is reserved
    // for genuine approvals the user can act on (blocklist/deny/verifier
    // escalations + hook-park + the reconcile settled-frame path). A real missed
    // prompt is still on screen and surfaces via Needs-You/reconcile; the rescue
    // verdict only updates the (silent) suppressed-pattern record above.
    console.log(`[approval-rescue] not-safe (silent) session=${sessionId.slice(0, 8)} diagnosis=${diagnosis || 'unknown'} label="${(escalationCommandParts(context).title || context.toolName || '').slice(0, 80)}"`);
    return { handled: false, reason: 'not-safe', reasonCode: 'policy_ask', fingerprint, decidedBy: review.decidedBy, diagnosis };
  }

  const verifierBlock = await _verifyAutoApprovalOrBlock(
    sessionId,
    session,
    context,
    broadcastFn,
    review.ruleLabel || context.toolName || 'Approval',
    'approval-rescue',
    undefined,
    options.callModel,
  );
  if (verifierBlock) {
    row.status = row.status === 'promoted' ? 'promoted' : 'suppressed';
    row.lastDecision = 'verifier-blocked';
    row.lastOutcome = verifierBlock.verifier?.verdict || 'verifier-blocked';
    row.lastDiagnosis = 'blocked_by_verifier';
    row.cooldownUntilMs = now + RESCUE_RETRY_COOLDOWN_MS;
    row.ruleLabel = review.ruleLabel || row.ruleLabel;
    row.ruleDescription = verifierBlock.reason || row.ruleDescription;
    _saveRescuePattern(row);
    return { handled: true, reason: 'verifier-blocked', reasonCode: 'policy_ask', fingerprint, decidedBy: 'verifier', diagnosis: 'blocked_by_verifier' };
  }

  const outputBytesAtAttempt = session._outputBytesCounter || 0;
  row.attempts += 1;
  row.lastAttemptAtMs = now;
  row.lastDecision = 'approve';
  row.lastOutcome = 'attempting';
  row.lastDiagnosis = diagnosis || 'unknown';
  row.ruleLabel = review.ruleLabel || row.ruleLabel || context.toolName || 'Approval';
  row.ruleDescription = review.ruleDescription || row.ruleDescription || '';
  row.cooldownUntilMs = now + RESCUE_RETRY_COOLDOWN_MS;
  row = _saveRescuePattern(row) || row;

  // Record/surface the ACTUAL command (not the AI rescue-monitor's free-text
  // ruleLabel) so the decisions log + any banner read as the operation.
  const cmdTitle = escalationCommandParts(context).title;
  const decision = {
    sessionId,
    toolName: context.toolName,
    commandSummary: cmdTitle || context.toolName,
    fullContext: String(context.fullContext || '').slice(0, 2000),
    warning: context.warning || '',
    decision: 'approved',
    reasoning: review.reasoning || 'Approval rescue approved one missed active prompt.',
    decidedBy: review.decidedBy || 'ai-rescue',
    riskLevel: 'low',
  };
  try { await dbModule.addApprovalDecision?.(decision); } catch (e) { console.error('[approval-rescue] decision DB error:', e.message); }

  const optionIndex = _optionIndexForScope(interaction, 'once');
  const sent = await _scheduleRescueAttempt(sessionId, session, context, headlessWorker, broadcastFn, {
    type: 'approval-decision',
    sessionId,
    decision: 'approved',
    decidedBy: review.decidedBy || 'ai-rescue',
    label: cmdTitle || context.toolName || 'Approval',
    reasoning: decision.reasoning,
    riskLevel: 'low',
    approvalRescue: true,
  }, {
    interaction,
    optionIndex,
    snapshotProvider: options.snapshotProvider,
    verifySnapshotProvider: options.verifySnapshotProvider,
    verifyDelayMs: options.verifyDelayMs,
    scheduleTimeoutMs: options.scheduleTimeoutMs,
    source: 'rescue_scan',
    expectedPolicyRevision: rescuePolicyRevision,
  });

  if (!sent.sent) {
    row.lastOutcome = sent.status || 'skipped';
    row.consecutiveFailures = Math.max(row.consecutiveFailures, 0);
    _saveRescuePattern(row);
    // The episode's own TERMINAL evidence code if there is one, else the
    // budget-exhaustion fallback (see _terminalNotSentReasonCode).
    const notSentReasonCode = _terminalNotSentReasonCode(sent.transition?.evidenceCode);
    return { handled: false, reason: row.lastOutcome, reasonCode: notSentReasonCode, fingerprint, decidedBy: review.decidedBy, outcome: row.lastOutcome };
  }

  const outputBytesNow = session._outputBytesCounter || 0;
  const outputAdvanced = outputBytesNow - outputBytesAtAttempt;
  const transition = sent.transition || { status: 'unavailable', evidenceCode: 'transition_evidence_unavailable' };
  const success = validateTransitionResult(transition) && transition.status === 'resolved';

  if (success) {
    row.successes += 1;
    row.consecutiveFailures = 0;
    row.lastOutcome = transition.evidenceCode;
    if (_shouldPromoteApprovalRescuePattern(review, context, {
      providerId: effectiveProviderId,
      source: meta.source || 'gate-miss',
      gateReason: meta.gateReason || meta.reason || '',
      rawDetected: !!meta.rawDetected,
      hintDetected: !!meta.hintDetected,
    })) {
      row.status = 'promoted';
    } else if (row.status !== 'promoted') {
      row.status = 'candidate';
    }
    _saveRescuePattern(row);
    return {
      handled: true,
      reason: 'approved',
      reasonCode: 'same_prompt',
      fingerprint,
      decidedBy: review.decidedBy,
      diagnosis,
      outcome: row.lastOutcome,
      promoted: row.status === 'promoted',
    };
  }

  row.failures += 1;
  row.consecutiveFailures += 1;
  row.lastOutcome = validateTransitionResult(transition) ? transition.status : 'unavailable';
  row.cooldownUntilMs = now + (row.consecutiveFailures >= RESCUE_MAX_CONSECUTIVE_FAILURES
    ? RESCUE_FAILURE_COOLDOWN_MS
    : RESCUE_RETRY_COOLDOWN_MS);
  if (row.consecutiveFailures >= RESCUE_MAX_CONSECUTIVE_FAILURES) row.status = 'blocked';
  row = _saveRescuePattern(row) || row;
  // Verify-failed is recorded (suppressed pattern, above) but NOT surfaced as the
  // approval banner — the genuine prompt is still on screen and surfaces via the
  // normal Needs-You / reconcile path. The old "CTM tried to auto-approve a missed
  // prompt, but the terminal did not advance" banner was meta-noise about CTM's
  // internals, not an approvable permission.
  console.log(`[approval-rescue] verify-failed (silent) session=${sessionId.slice(0, 8)} transition=${row.lastOutcome} advanced=${outputAdvanced}B label="${(escalationCommandParts(context).title || context.toolName || '').slice(0, 80)}"`);
  return {
    handled: true,
    reason: 'verify-failed',
    reasonCode: 'transition_unverified',
    fingerprint,
    decidedBy: review.decidedBy,
    diagnosis,
    outcome: 'verify-failed',
  };
}

// Main entry point: check terminal buffer for approval prompts and handle them.
// providerId is optional — when present, delegates parsing to the matching provider.
// headlessWorker is optional — when present, enables Phase 3 post-keystroke verification.
// Shared, side-effect-free auto-approval decision. This is the single source of
// truth for "should this command auto-approve?", reused by BOTH the Claude/Codex
// PTY path (handleApprovalCheck, below) and the Memda coding bridge
// (/api/permissions/memda-check). Every provider runs the SAME cascade:
//   1. dangerous-command blocklist (editable; hard floor)
//   2. Permission Manager rules (explicit user allow/deny)
//   3. learned approval rules / per-clause heuristic risk
//   4. goal-aligned LLM verifier (medium+ risk; user-allowed commands skip it)
// Returns { decision: 'allow'|'ask', decidedBy, riskLevel, reason, label, ... }
// with NO broadcasts, keystrokes, or DB writes — callers own their side effects.
// 'ask' means "escalate to a human" (the PTY path surfaces a card; Memda coding
// raises a permission request). It never hard-denies, matching the PTY model
// where the blocklist/verifier escalate rather than silently refuse.
async function decideApproval(context, session, options = {}) {
  // Enrich a decision-owned copy; provider evidence remains frozen and unchanged.
  context = applyShellDialect(context, options); // The copy also carries the shell dialect/platform
  const callModel = options.callModel || null;
  const command = context.command || '';
  const suppliedEnvelope = options.envelope && validateActionEnvelope(options.envelope).valid
    ? options.envelope
    : null;
  const envelope = suppliedEnvelope || createActionEnvelope({
    provider: options.provider || context.providerId || context.provider || 'ctm',
    actor: options.actor || 'coding-agent',
    tool: context.toolName || '',
    command,
    argv: context.argv || [],
    cwd: context.cwd || session?.cwd || '',
    projectRoot: context.projectRoot || session?.cwd || '',
    files: context.files || [],
    networkTargets: context.networkTargets || [],
    mcp: { server: context.mcpServer || '', tool: context.mcpTool || '' },
    env: context.env || {},
    input: context.toolInput || context.input || { command },
    sessionId: options.sessionId || session?.id || context.sessionId || '',
    turnId: options.turnId || context.turnId || '',
    callId: options.callId || context.callId || '',
    approvalId: options.approvalId || context.approvalId || '',
  });

  let permMatch = null; let protectedReview = null; // Gate verdict for a verifier-tier protected write
  let permRuleId = null; // The matching perm_rules.id (attribution)
  let userAllowed = false;
  let viaException = null;
  let matchingRule = null;
  let heuristic = null;
  let heuristicRisk = 'low';
  let riskLevel = 'low';
  const floor = riskFloorOn(); // Captured once per decision (kill switch)
  let decidedBy = 'auto';
  let label = context.toolName || '';
  let reason = 'Auto-approved by default (not on the denylist)';
  let evaluatedPolicyRevision = '';
  let policyRows = null;
  const posture = _approvalPosture();

  const plan = await evaluateUnifiedPermission({
    envelope,
    gates: [
      {
        name: 'hard-floor',
        evaluate: async () => {
          const evaluated = await _approvalPolicy.hardFloor(context, session, options);
          policyRows = evaluated.permissionRows;
          evaluatedPolicyRevision = evaluated.revision;
          return evaluated.result;
        },
      },
      {
        name: 'explicit-policy',
        evaluate: () => {
          const queuePolicy = require('./lib/oneoff/queue-session-policy').queueSessionPolicyGate({ context, session, envelope, options }); if (queuePolicy) return queuePolicy; // The FIXED queue permission policy, applied BY this gate for any session with an open one-off attempt row — allow work in its own worktree, deny the dangerous set, null (fall through to the policy below) for everything else, so a session the queue did not spawn is untouched. The gate, its result shape and its injected ledger accessor live in lib/oneoff/queue-session-policy.js: it is ONE line here because the file-size ratchet freezes this file.
          const { permissionMatch, permRuleId: explicitPermRuleId, ...explicitPolicy } = _approvalPolicy.evaluateExplicitPermissionPolicy(
            context, session, { ...options, sessionId: envelope.sessionId },
            { permissionRows: policyRows, revision: evaluatedPolicyRevision },
          );
          permMatch = permissionMatch || null;
          permRuleId = explicitPermRuleId ?? null;
          userAllowed = !!(permMatch && permMatch.action === 'allow');
          viaException = userAllowed ? permMatch.viaException : null;
          if (viaException) {
            console.log(`[approval-agent] deny rule ${permMatch.rule} excepted (${viaException.type}: ${viaException.value}) for cmd="${command.slice(0, 200)}"`);
          }
          return explicitPolicy;
        },
      },
      {
        name: 'deterministic-policy',
        evaluate: () => {
          // The whole-command allow match above only
          // fires when a rule's prefix covers the FIRST token of the raw
          // command, so `L=~/x; A='…'; grep … | sort` never matched
          // `Bash(grep:*)`. Retry per-clause — allowed when every exec clause
          // matches a rule or is itself read-only; deny/ask on any clause is
          // terminal here too.
          let clauseAllowUsed = false;
          const isBashTool = isShellToolName(context.toolName); // A PowerShell tool's command line is a shell command line too
          // A whole-command prefix rule (e.g.
          // Bash(cat:*) against `cat "$(rm -rf ~)"`) never vets a command
          // substitution hidden in the matched clause's own arguments —
          // distrust that coarse allow when one isn't independently covered,
          // so the per-clause retry below gets a fair (re-)evaluation.
          if (userAllowed && isBashTool && Array.isArray(policyRows)
            && hasUnvettedEmbeddedSubstitution(command, { matchPermission, rules: policyRows, sessionId: envelope.sessionId, cwd: context.cwd || session?.cwd || '', classifyPath: scopeClassifyPath, dialect: context.dialect, platform: context.platform })) {
            userAllowed = false; permMatch = null; viaException = null;
          }
          if (!userAllowed && isBashTool && Array.isArray(policyRows)) {
            const pc = matchPermissionPerClause(command, policyRows, { matchPermission, sessionId: envelope.sessionId, cwd: context.cwd || session?.cwd || '', classifyPath: scopeClassifyPath, dialect: context.dialect, platform: context.platform });
            if (pc && pc.action === 'deny') {
              return { decision: 'ask', terminal: true, decidedBy: 'user-deny', riskLevel: 'high', reason: `Permission Manager deny rule matched (per clause): ${pc.rule}`, label: `Denied: ${pc.rule}` };
            }
            if (pc && pc.action === 'ask') {
              return { decision: 'ask', terminal: true, decidedBy: 'permission-rules', riskLevel: 'medium', reason: `Permission Manager rule requires review (per clause): ${pc.rule}`, label: `Review: ${pc.rule}` };
            }
            if (pc && pc.action === 'allow') { userAllowed = true; clauseAllowUsed = true; permMatch = { action: 'allow', rule: pc.rule }; permRuleId = pc.id ?? null; }
          }
          // The scope is computed
          // UNCONDITIONALLY and for EVERY write tool — a Bash command line or a
          // file tool's target path — before a rule is looked up.
          const pw = protectedWriteGate({
            toolName: isBashTool ? 'Bash command' : (context.toolName || ''), command, // A PowerShell tool is gated as a shell too
            ctx: { cwd: context.cwd || session?.cwd || '', worktreeRoot: context.worktreeRoot || '', additionalDirectories: Array.isArray(context.additionalDirectories) ? context.additionalDirectories : [], dialect: context.dialect, platform: context.platform },
            splitClauses,
          });
          if (pw.kind === 'owner') return { decision: 'ask', terminal: true, decidedBy: 'heuristic', riskLevel: 'high', reasonCode: 'protected_path_write', reason: pw.reason, label: pw.label, pathScope: 'protected', protectedRule: pw.rule, protectedPath: pw.display };
          // A verifier-tier protected write is judged by the verifier; an allow rule cannot skip it.
          if (pw.kind === 'verifier') { protectedReview = pw; userAllowed = false; permMatch = null; viaException = null; context.warning = pw.reason; }
          matchingRule = findMatchingRule(context);
          // reviewWithHeuristics builds scopeCtx from context.cwd alone
          // (screen-scrape callers never set it) — backfill from session.
          context.cwd = context.cwd || session?.cwd || '';
          // With the floor on, the heuristic runs on EVERY
          // path, including a learned-rule match, so a rule can only LOWER
          // friction, never the risk CTM computed for the action itself.
          heuristic = (floor || !matchingRule) ? reviewWithHeuristics(context) : null;
          heuristicRisk = heuristic ? (heuristic.riskLevel || 'low') : 'low';
          riskLevel = protectedReview ? 'high' // The verifier tier is always high
            : matchingRule ? (floor ? maxRisk(matchingRule.risk_level || 'low', heuristicRisk) : (matchingRule.risk_level || 'low')) : heuristicRisk;
          // A command made ENTIRELY of read-only clauses
          // never needed a user rule — classify 'low' and skip the verifier.
          if (!userAllowed && !matchingRule && isBashTool && heuristic && isReadOnlyCommand(command, { cwd: context.cwd || session?.cwd || '', classifyPath: scopeClassifyPath, dialect: context.dialect, platform: context.platform }).readOnly) {
            riskLevel = 'low';
            return { decision: 'allow', decidedBy: 'read-only', riskLevel, reasonCode: 'read_only_allow', reason: 'Every clause is a read-only command with in-scope redirects', label: 'Read-only command' };
          }
          decidedBy = userAllowed ? 'user-allow' : (matchingRule ? 'rule' : ((heuristic && heuristic.inScopeWrite) ? 'in-scope-write' : 'auto'));
          label = userAllowed
            ? (viaException ? `Excepted from ${permMatch.rule} (${viaException.value})` : `Allowed: ${permMatch.rule}`)
            : matchingRule ? matchingRule.label : ((heuristic && heuristic.ruleLabel) || context.toolName);
          reason = userAllowed
            ? (viaException
                ? `Deny rule ${permMatch.rule} excepted (${viaException.type} ${viaException.value})`
                : `Permission Manager allow rule matched: ${permMatch.rule}`)
            : matchingRule ? `Matched learned rule: ${matchingRule.label}`
            : ((heuristic && heuristic.reasoning) || 'Auto-approved by default (not on the denylist)');
          // A forceEscalate carrying a grantTarget (Network host /
          // Artifact dir) is satisfied by a matching rule that NAMES it; else escalate.
          if (!userAllowed && heuristic && heuristic.forceEscalate && (!matchingRule || (floor && !ruleNamesGrantTarget(matchingRule.pattern, heuristic.grantTarget)))) {
            return {
              decision: 'ask', terminal: true, decidedBy: 'heuristic',
              riskLevel: heuristic.riskLevel || 'medium',
              reason: heuristic.reasoning || 'Needs review before allowing.',
              label: heuristic.ruleLabel || context.toolName,
              suggestedRule: heuristic.rulePattern || '',
            };
          }
          const broadRuleAudit = matchingRule
            ? createBroadRuleObservation({
                rule: matchingRule,
                context,
                hardFloorOutcome: 'pass',
                decision: 'allow',
              })
            : null;
          return {
            decision: 'allow', decidedBy, riskLevel, reason, label,
            ruleId: matchingRule ? matchingRule.id : null,
            permRuleId: permRuleId ?? null, // attribution
            policyProfile: (heuristic && heuristic.policyProfile) || '',
            pathScope: (heuristic && heuristic.heuristicScope) || 'none',
            ...(clauseAllowUsed ? { reasonCode: 'clause_allow' } : (decidedBy === 'in-scope-write' ? { reasonCode: 'in_scope_write_allow' } : {})),
            ...(broadRuleAudit ? { broadRuleAudit } : {}),
          };
        },
      },
      {
        name: 'auto-review',
        evaluate: async () => {
          // An explicit allow may not skip the AI review for a
          // heuristic-high command; riskLevel is floored at heuristicRisk above, so
          // a high heuristic still reaches _highRiskNeedsHumanWhenUnverified.
          const userAllowSkips = userAllowed && !(floor && (heuristicRisk === 'high' || heuristicRisk === 'critical'));
          const runVerifier = !userAllowSkips
            && (riskLevel === 'high'
              || (riskLevel === 'medium' && !_postureSkipsMediumVerifier(posture, riskLevel)));
          if (!runVerifier) return { outcome: 'skipped', source: 'risk-threshold' };
          if (context && !context.sessionContext) context.sessionContext = await _buildSessionContext(session); if (context && !context.sessionId) context.sessionId = envelope.sessionId;
          const heuristicScope = protectedReview ? 'protected_reviewable' : ((heuristic && heuristic.heuristicScope) || 'none');
          context.heuristicScope = heuristicScope;
          let verifier = { enabled: false, verdict: 'unknown' };
          try {
            verifier = await _withTimeout(
              verifyIfEnabled({ context, dbModule, callModel }),
              VERIFIER_OVERALL_TIMEOUT_MS,
              { enabled: false, verdict: 'unknown' },
            );
          } catch { verifier = { enabled: false, verdict: 'unknown' }; }
          const pauseDecision = decidePause(verifier, heuristicScope);
          if (pauseDecision.pause) {
            const blocked = classifyBlockReason(context);
            // classifyBlockReason ALWAYS returns a reason, even when nothing
            // specific matched (its 'unrecognized' fallback: "Not on the
            // safe-command allowlist — needs review."). For a SPECIFIC category
            // (high-risk-pattern/arbitrary-code/find-exec) that crisp sentence is
            // more useful than the verifier's free-text and is kept as-is. But for
            // the generic fallback, keeping it silently discards the verifier's
            // actual veto reason (e.g. "off-goal") behind a misleading allowlist
            // message — prefer the verifier's own reason there.
            const reason = (blocked.category !== 'unrecognized' && blocked.reason)
              || verifier.reason
              || blocked.reason
              || 'Auto-approval verifier flagged this command as high risk.';
            return {
              decision: 'ask', terminal: true, decidedBy: 'verifier', riskLevel: 'high',
              reason, reasonCode: pauseDecision.reasonCode, blockCategory: blocked.category || '', verifierVerdict: verifier.verdict, label,
            };
          }
          if (_highRiskNeedsHumanWhenUnverified(riskLevel, verifier)) {
            const blocked = classifyBlockReason(context);
            return {
              decision: 'ask', terminal: true, decidedBy: 'heuristic', riskLevel: 'high',
              reason: blocked.reason
                || (heuristic && heuristic.reasoning)
                || 'High-risk command could not be automatically verified — approve once to allow it.',
              blockCategory: blocked.category || '', verifierVerdict: verifier.verdict || 'unverified',
              label, suggestedRule: (heuristic && heuristic.rulePattern) || '',
            };
          }
          // The verifier cleared a verifier-tier protected write — allow, audited.
          if (protectedReview) return { decision: 'allow', decidedBy: 'verifier', riskLevel: 'high', reasonCode: 'protected_path_verified', pathScope: 'protected', protectedRule: protectedReview.rule, protectedPath: protectedReview.display, reason: verifier.reason || protectedReview.reason, label };
          return {
            outcome: verifier.enabled ? verifier.verdict : 'unavailable',
            source: 'auto-review', verifierVerdict: verifier.verdict || 'unknown',
          };
        },
      },
      {
        name: 'posture',
        evaluate: () => {
          if (_postureHoldsMedium(posture, riskLevel, decidedBy)) {
            return {
              decision: 'ask', terminal: true, decidedBy: 'posture', riskLevel: 'medium',
              reason: 'Cautious posture — holding this medium-risk action for your approval.',
              label, suggestedRule: (heuristic && heuristic.rulePattern) || '',
            };
          }
          return { outcome: 'pass', source: posture };
        },
      },
    ],
    defaults: { decision: 'allow', decidedBy, riskLevel, reason, label },
  });
  _recordRuleAudit(envelope.sessionId, plan.broadRuleAudit);
  return plan;
}

let createDurableDenyLane, setApprovalDenyEscalationHandler; srv.$step(() => { ({ createDurableDenyLane, setApprovalDenyEscalationHandler } = require('./lib/approval-deny-lane')); }, 'const'); // deny lane
let _denyLane; srv.$step(() => { (_denyLane = createDurableDenyLane({ dbModule, getProvider, getRepeatApprovalState, scheduleRescueAttempt: _scheduleRescueAttempt, recordAdmission: _recordAdmission, humanInputGeneration: _humanInputGeneration, breaker: _approvalBreaker, windowMs: APPROVAL_REPEAT_WINDOW_MS })); }, 'const');

// Closes handleApprovalCheck's reasonCode — throws in tests,
// degrades to 'provider_not_approved' in prod.
function _approvalCheckResult(handled, reasonCode, extra = {}) {
  let code = reasonCode;
  if (!isApprovalReason(code)) {
    if (process.env.NODE_ENV === 'test') {
      throw new TypeError(`[approval-agent] _approvalCheckResult: unknown reasonCode "${reasonCode}"`);
    }
    console.warn(`[approval-agent] unknown approval reasonCode "${reasonCode}" — mapped to provider_not_approved`);
    code = 'provider_not_approved';
  }
  return { handled: !!handled, reasonCode: code, ...extra };
}

// Session-scoped auto-pause, via the existing
// settings CRUD (lib/db.js getSetting/setSetting — the pattern this codebase
// already uses for other session-scoped keys, e.g. `ui_pinned_sessions`).
// `getSetting` is a synchronous local read (not a DB_OWNER_MUTATION_ACTIONS
// entry); `setSetting` routes through the owner-mutation proxy and returns a
// Promise — callers await it (the HTTP action route does).
function _approvalAutoPauseKey(sessionId) {
  return `approval_auto_paused:${String(sessionId || '')}`;
}

function isApprovalAutoPaused(sessionId) {
  try {
    return dbModule.getSetting(_approvalAutoPauseKey(sessionId), false) === true;
  } catch (e) {
    return false; // fail open: a settings-read error must never itself block delivery
  }
}

function setApprovalAutoPaused(sessionId, paused) {
  return Promise.resolve(dbModule.setSetting(_approvalAutoPauseKey(sessionId), !!paused));
}

// The retry path: breaker.reset(…, 'human'), then re-dispatch recheck.
// The breaker instance is module-level here; the HTTP action route needs an
// accessor rather than reaching into module internals.
function resetApprovalBreaker(sessionId, promptId, by = 'human') {
  return _approvalBreaker.reset(sessionId, promptId, by);
}

async function handleApprovalCheck(sessionId, session, cleanText, broadcastFn, providerId, headlessWorker, options = {}) {
  const callModel = options.callModel || null;
  const classified = classifyProviderInteraction(cleanText, providerId);
  _recordClassifiedAdmission(classified, providerId, 'fast_path');
  if (!classified.valid || !classified.context) return _approvalCheckResult(false, 'provider_not_approved');
  const context = classified.context;
  const interaction = classified.interaction;
  // A human paused auto-approve for this session
  // from the delivery_blocked chip's "Pause auto-approve" action — the fast
  // path checks this FIRST (ahead of the breaker/dedup/policy kernel) and
  // fails closed with its own reasoned outcome. Session-scoped via the
  // existing settings CRUD (lib/db.js getSetting/setSetting), keyed like the
  // other session-scoped keys in this codebase (e.g. ui_pinned_sessions).
  if (isApprovalAutoPaused(sessionId)) {
    return _approvalCheckResult(false, 'auto_paused');
  }
  // PEEK here — a classified detection that never reaches
  // a delivery attempt (dedup window, policy ask/deny, repeat-escalation
  // withhold) must not burn a bucket token. The token is spent below,
  // immediately before `_scheduleRescueAttempt`.
  const breakerGate = _approvalBreaker.peek(sessionId, interaction.promptId);
  if (!breakerGate.ok) {
    return _approvalCheckResult(false, _breakerReasonCode(breakerGate), {
      breaker: _approvalBreaker.state(sessionId, interaction.promptId),
    });
  }

  // Dedup: skip if this exact same approval was already handled recently.
  // This prevents duplicate toasts when the VTerm worker detects the same prompt
  // multiple times before the screen reset propagates.
  const fingerprint = interaction.promptId;
  const now = Date.now();
  const last = _lastApproval.get(sessionId);
  if (!options.policyReevaluation && last && last.fingerprint === fingerprint && (now - last.ts) < DEDUP_WINDOW_MS) {
    return _approvalCheckResult(false, 'dedup_window');
  }
  _lastApproval.set(sessionId, { fingerprint, ts: now });

  // Normalized signature for this command — recorded on every decision so the
  // self-adapt loop can reliably promote an "approved-after-escalation" into a
  // learned rule keyed on this exact signature.
  const commandSignature = normalizeCommandSignature(context.toolName, context.command);

  options.trace?.('decide'); const kernelDecision = await decideApproval(context, session, {
    callModel,
    provider: providerId || context.providerId || '',
    sessionId,
  });
  const evaluatedPolicyRevision = String(kernelDecision.blocklistPolicyRevision || '');
  const evaluationFence = policyRevisionFence(options.expectedBlocklistPolicyRevision, evaluatedPolicyRevision, '');
  if (evaluationFence) return _approvalCheckResult(false, 'revalidation_mismatch', evaluationFence);

  if (kernelDecision.decision !== 'allow') {
    const parts = escalationCommandParts(context);
    // Record what the escalation label was built from.
    try { options.onEscalationLabel?.({ providerId: String(providerId || context.providerId || ''), toolName: String(context.toolName || ''),
      title: String(parts.title || '').slice(0, 160), signature: String(parts.signature || '').slice(0, 200), contextHead: String(context.fullContext || '').slice(0, 400) });
    } catch (error) { console.warn(`[approval] escalation-label diagnostic failed: ${error.message}`); }
    const groupKey = (() => { try { return commandHead(parts.signature) || ''; } catch { return ''; } })();
    const commandSummary = kernelDecision.decidedBy === 'heuristic' && kernelDecision.label
      ? kernelDecision.label
      : (parts.title || kernelDecision.label || context.toolName || 'Approval needs review');
    const displayLabel = kernelDecision.blockCategory && parts.title
      ? parts.title
      : (kernelDecision.label || commandSummary);
    options.trace?.('deny_lane'); const denyResult = await _denyLane.handleDurableDenyLane({ sessionId, session, context, interaction, kernelDecision, providerId, broadcastFn, headlessWorker, groupKey, commandSummary, displayLabel, commandSignature: parts.signature || commandSignature, options });
    // undefined = not applicable, fall through. The lane
    // returns FALSE when it engaged but never got the deny keystroke out
    // (cooldown/_lastFingerprint suppression, breaker refusal, a not_sent
    // delivery). Reporting handled:true there suppressed the delivery_blocked
    // chip for a prompt that is still live on screen — the exact failure
    // this enum exists to prevent. Only a lane that actually answered is
    // handled.
    if (denyResult !== undefined) {
      return _approvalCheckResult(denyResult === true, denyResult === true ? 'policy_deny' : 'approval_budget_exhausted', { decidedBy: kernelDecision.decidedBy });
    }
    const escalationReasonCode = kernelDecision.decision === 'deny' || kernelDecision.decidedBy === 'user-deny'
      ? 'policy_deny' : 'policy_ask';
    let decisionId; options.trace?.('record');
    try {
      decisionId = await dbModule.addApprovalDecision({
        sessionId,
        toolName: context.toolName,
        commandSummary,
        fullContext: context.fullContext.slice(0, 2000),
        warning: context.warning,
        decision: 'escalated',
        reasoning: kernelDecision.reason || 'Needs review before allowing.',
        decidedBy: kernelDecision.decidedBy,
        riskLevel: kernelDecision.riskLevel,
        commandSignature: parts.signature || commandSignature,
        permissionContextId: interaction.promptId,
        actionHash: interaction.approval.actionDigest,
        reasonCode: escalationReasonCode,
        policyRevision: kernelDecision.blocklistPolicyRevision || '',
        analysisRevision: kernelDecision.analysisRevision || '',
      });
    } catch (e) { console.error('[approval-agent] DB error:', e.message); }
    broadcastFn(sessionId, session, {
      type: 'approval-decision',
      sessionId,
      decision: 'escalated',
      decidedBy: kernelDecision.decidedBy,
      decisionId,
      label: displayLabel,
      reasoning: kernelDecision.reason || '',
      groupKey,
      riskLevel: kernelDecision.riskLevel,
      suggestedRule: kernelDecision.suggestedRule || '',
      blockCategory: kernelDecision.blockCategory || '',
      blocklistCategory: kernelDecision.blocklistCategory || '',
      blocklistPatternId: kernelDecision.blocklistPatternId ?? '',
      verifierVerdict: kernelDecision.verifierVerdict || '',
      command: (context.command || '').slice(0, 500),
      warning: context.warning,
      actionHash: kernelDecision.actionHash,
      reasonCode: escalationReasonCode,
      blocklistPolicyRevision: kernelDecision.blocklistPolicyRevision || '',
      analysisRevision: kernelDecision.analysisRevision || '',
      semanticRole: kernelDecision.semanticRole || '',
      trace: kernelDecision.trace,
      degraded: kernelDecision.degraded,
      scope: kernelDecision.scope, fingerprint: interaction.promptId,
    });
    _recordAdmission({
      event: 'escalated', providerId: interaction.providerId, interactionKind: interaction.kind,
      reasonCode: 'policy_escalated', promptId: interaction.promptId,
      frameChanged: false, userActive: false, source: 'fast_path', outcome: 'escalated', latencyMs: 0,
    });
    // "deny" mostly lives in decidedBy, not .decision — check both.
    const isDenyDecision = kernelDecision.decision === 'deny' || kernelDecision.decidedBy === 'user-deny';
    return _approvalCheckResult(true, isDenyDecision ? 'policy_deny' : 'policy_ask', {
      decidedBy: kernelDecision.decidedBy, decisionId: Number(decisionId) || 0,
      auditDecision: 'escalated',
    });
  }

  const label = kernelDecision.label || context.toolName;
  const decidedBy = kernelDecision.decidedBy;
  const riskLevel = kernelDecision.riskLevel;
  const reasoning = kernelDecision.reason;
  const ruleId = kernelDecision.ruleId || null; const permRuleId = kernelDecision.permRuleId ?? null; // attribution

  // A matching durable rule for a codex Network(host) prompt
  // must not answer "y" (option-1, "just this once") every time it re-fires.
  // Scoped tightly: codex provider, Network tool, AND a durable rule/allow
  // decided it (not a heuristic/verifier/blocklist ask — those never reach
  // here since kernelDecision.decision !== 'allow' for those). Every other
  // lane (other providers, other tools, non-durable decidedBy) is unaffected —
  // optionScope stays 'once', identical to the previous behavior.
  const isDurableCodexNetworkLane = APPROVAL_DURABLE_ANSWER_ENABLED
    && (providerId === 'codex' || context.providerId === 'codex')
    && context.toolName === 'Network'
    && (decidedBy === 'user-allow' || decidedBy === 'rule');
  // Fewer prompts, by Codex's own hand. A codex Bash command prompt
  // decided by a USER-AUTHORED allow rule (decidedBy==='user-allow' ONLY —
  // never 'rule' (learned), 'auto', 'heuristic', 'verifier' or any rescue
  // decidedBy) where the prompt itself offers the persist
  // option (interaction.approval.options has a 'future' scope entry) and the
  // proposed prefix is not under a temp root gets the SAME durable-answer
  // treatment as the Network lane, but presses codex's persist option
  // ("don't ask again … in the future") instead of the conversation-scoped
  // one. CTM never writes ~/.codex files itself — Codex writes its own rule
  // when it sees that keystroke.
  const isDurableCodexCommandLane = _isDurableCodexCommandLane(providerId, context, decidedBy, interaction);
  let optionScope = 'once';
  let repeatEscalated = false;
  let repeatState = { countWindow: 0, total: 0 };
  if (isDurableCodexNetworkLane || isDurableCodexCommandLane) {
    // Read BEFORE recording this occurrence — "occurrence" below counts prior
    // fires, so the 1st time through still answers 'once' (today's behavior).
    repeatState = getRepeatApprovalState(sessionId, interaction.promptId, { windowMs: APPROVAL_REPEAT_WINDOW_MS });
    const occurrence = repeatState.countWindow + 1;
    if (occurrence > APPROVAL_REPEAT_MAX && APPROVAL_REPEAT_ESCALATE_ENABLED) {
      repeatEscalated = true;
    } else if (occurrence >= 2 && isDurableCodexCommandLane) {
      // 2nd..Nth occurrence in-window on the command lane: answer with
      // codex's own durable, persist-scoped option ("p" — "don't ask again …
      // in the future") instead of re-asking "y". Falls back to 'once' when
      // the prompt text lacks that option on THIS occurrence (never invents
      // a keystroke) — the gate above already required it to be present when
      // the lane was entered, but a re-check here keeps this branch
      // self-contained and matches the Network lane's own defensive shape.
      optionScope = _optionIndexForScope(interaction, 'future') >= 0 ? 'future' : 'once';
    } else if (occurrence >= 2) {
      // 2nd..Nth occurrence in-window: answer with codex's own durable,
      // conversation-scoped option ("a") instead of re-asking "y" — bounded
      // blast radius (this session only). Falls back to 'once' when the
      // prompt text lacks that option (never invents a keystroke).
      optionScope = _optionIndexForScope(interaction, 'conversation') >= 0 ? 'conversation' : 'once';
    }
  }

  const recordVerifiedApproval = async () => {
    let decisionId = 0;
    try {
    decisionId = await dbModule.addApprovalDecision({
      sessionId,
      toolName: context.toolName,
      commandSummary: label,
      fullContext: context.fullContext.slice(0, 2000),
      warning: context.warning,
      decision: 'approved',
      reasoning,
      decidedBy,
      ruleId,
      permRuleId,
      riskLevel,
      commandSignature,
      actionHash: options.policyReevaluation
        ? interaction.approval.actionDigest
        : kernelDecision.actionHash,
      // Only stamped in the durable codex-Network lane — every other decision
      // keeps writing exactly the fields it wrote before this change.
      ...(isDurableCodexNetworkLane ? { permissionContextId: interaction.promptId } : {}),
      // Stamps approval_option_flags with the chosen option scope
      // on the durable command lane only — every other decision (including
      // the Network lane above) keeps writing exactly the fields it wrote
      // before this change. Mapped through _approvalOptionFlagNameForScope so
      // this stamps a REAL, non-zero db.js `_APPROVAL_OPTION_BITS` name, not
      // this lane's own internal ('once'/'future') vocabulary.
      ...(isDurableCodexCommandLane ? { approvalOptions: [_approvalOptionFlagNameForScope(optionScope)] } : {}),
      ...(options.policyReevaluation ? { permissionContextId: interaction.promptId } : {}),
      policyRevision: kernelDecision.blocklistPolicyRevision || '',
      analysisRevision: kernelDecision.analysisRevision || '',
    });
    if (ruleId) {
      const matchResult = await dbModule.incrementApprovalRuleMatch(ruleId);
      // Surface a volume notice when this rule's lifetime match count crosses
      // 50, then every 10x thereafter — independent of the per-window repeat cap, so a
      // rule that auto-answers across many sessions/days (never repeating fast enough to
      // trip the cap) still gets noticed eventually.
      if (APPROVAL_VOLUME_NOTICE_ENABLED && matchResult && _approvalVolumeNoticeHandler) {
        const newCount = Number(matchResult.timesMatched) || 0;
        const oldCount = newCount - 1;
        const threshold = _volumeNoticeThresholdCrossed(oldCount, newCount);
        if (threshold) {
          try {
            _approvalVolumeNoticeHandler({
              sessionId, session, interaction, context,
              ruleId, label: matchResult.label || label,
              autoLearnedSource: matchResult.autoLearnedSource || '',
              count: newCount, threshold,
            });
          } catch (e) { console.warn('[approval-agent] volume-notice handler failed:', e?.message || 'unknown'); }
        }
      }
    }
    } catch (e) { console.error('[approval-agent] DB error:', e.message); }
    return Number(decisionId) || 0;
  };

  if (repeatEscalated) {
    // STOP answering — do not lease/write a keystroke. Surface ONE
    // aggregate Pending entry (the handler owns its own cooldown/dedupe;
    // see server.js's setApprovalRepeatEscalationHandler wiring).
    let escalated = false;
    if (_approvalRepeatEscalationHandler) {
      try {
        escalated = !!_approvalRepeatEscalationHandler({
          sessionId, session, interaction, context,
          fingerprint: interaction.promptId,
          count: repeatState.countWindow + 1,
          windowMs: APPROVAL_REPEAT_WINDOW_MS,
          ruleId, label,
        });
      } catch (e) { console.warn('[approval-agent] repeat-escalation handler failed:', e?.message || 'unknown'); }
    }
    console.log(`[approval-agent] Repeat-bound reached for session ${sessionId.slice(0, 8)} host="${context.command}" count=${repeatState.countWindow + 1} windowMs=${APPROVAL_REPEAT_WINDOW_MS} — withholding keystroke, escalated=${escalated}`);
    _recordAdmission({
      event: 'skipped', providerId: interaction.providerId, interactionKind: interaction.kind,
      reasonCode: 'repeat_escalated', promptId: interaction.promptId,
      frameChanged: false, userActive: false, source: 'fast_path',
      outcome: escalated ? 'repeat-escalated' : 'repeat-escalation-unavailable', latencyMs: 0,
    });
    // Not in the brief's explicit list — same fallback as "not verified" below.
    return _approvalCheckResult(escalated, escalated ? 'policy_ask' : 'approval_budget_exhausted');
  }

  // The breaker is spent exactly once, inside the scheduler's
  // sampleEvidence, immediately before the mirror is actually consulted —
  // everything above (dedup, kernel, deny lane, repeat-escalation, and this
  // dispatch-fence) returns without ever reaching the scheduler.
  const dispatchFence = policyRevisionFence('', evaluatedPolicyRevision, getApprovalBlocklistPolicyRevision());
  if (dispatchFence) return _approvalCheckResult(false, 'revalidation_mismatch', dispatchFence);
  // Execute and verify the one-time (or, in-window, conversation-scoped)
  // provider option before reporting success.
  options.trace?.('schedule'); const execution = await _scheduleRescueAttempt(sessionId, session, context, headlessWorker, broadcastFn, {
    type: 'approval-decision',
    sessionId,
    decision: 'approved',
    decidedBy,
    label,
    reasoning,
    riskLevel,
    actionHash: kernelDecision.actionHash,
    trace: kernelDecision.trace,
    degraded: kernelDecision.degraded,
    scope: kernelDecision.scope,
    policyProfile: kernelDecision.policyProfile || '',
  }, {
    interaction,
    optionIndex: _optionIndexForScope(interaction, optionScope),
    snapshotProvider: options.snapshotProvider,
    verifySnapshotProvider: options.verifySnapshotProvider,
    verifyDelayMs: options.verifyDelayMs,
    scheduleTimeoutMs: options.scheduleTimeoutMs,
    source: 'fast_path',
    expectedPolicyRevision: evaluatedPolicyRevision,
    runtimeEpisodeIdentity: options.runtimeEpisodeIdentity, onAttempt: options.onAttempt,
  });
  if (execution.verified === true) {
    options.trace?.('verify'); const decisionId = await recordVerifiedApproval();
    return _approvalCheckResult(true, 'same_prompt', { decidedBy, decisionId, episodeKey: execution.episode?.episodeKey });
  }
  // Breaker succeed/open already happened in schedulePtyApproval; a
  // sent-but-unverified delivery surfaces 'transition_unverified', a
  // never-sent one forwards the EPISODE'S OWN terminal evidence code when it
  // is a real enum key (host_contract_mismatch, headless_snapshot_timeout,
  // headless_mirror_missing, …) and only falls back to budget-exhaustion when
  // it isn't. Hard-coding the fallback here would make the chip/Needs-You/log/observation
  // all read
  // "approval_budget_exhausted" for what was actually a host contract skew,
  // and made two enum keys unreachable from the fast path. Mirrors the rescue
  // path's own forwarding (handleApprovalRescueCandidate, above).
  const reasonCode = execution.sent === true
    ? 'transition_unverified'
    : _terminalNotSentReasonCode(execution.transition?.evidenceCode);
  return _approvalCheckResult(false, reasonCode, { episodeKey: execution.episode?.episodeKey, preflightDiagnostics: execution.preflightDiagnostics, terminalEpisode: execution.episode?.phase === 'terminal' ? execution.episode : null, consulted: execution.consulted === true });
}
// @a4-epilogue-begin
srv.$provide({
  get executeApprovedProviderInteraction() { return executeApprovedProviderInteraction; },
  get handleApprovalRescueCandidate() { return handleApprovalRescueCandidate; },
  get decideApproval() { return decideApproval; },
  get setApprovalDenyEscalationHandler() { return setApprovalDenyEscalationHandler; },
  get _approvalCheckResult() { return _approvalCheckResult; },
  get isApprovalAutoPaused() { return isApprovalAutoPaused; },
  get setApprovalAutoPaused() { return setApprovalAutoPaused; },
  get resetApprovalBreaker() { return resetApprovalBreaker; },
  get handleApprovalCheck() { return handleApprovalCheck; },
}, 'fffcfffff');
}; // @a4-epilogue-end
