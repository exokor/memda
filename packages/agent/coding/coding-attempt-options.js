'use strict';

const path = require('node:path');
const { strFlag } = require('../lib/env-flags');

function resolveCodingCwd(request = {}) {
  return request.cwd || request.context?.cwd || request.context?.projectPath || process.cwd();
}

function requestProviderPinned(request) {
  if (request.providerPinned === true || request.provider_pinned === true) return true;
  if (request.allowProviderFallback === true || request.allow_provider_fallback === true) return false;
  if (Object.hasOwn(request, 'modelPinned') || Object.hasOwn(request, 'model_pinned')) {
    return request.modelPinned === true || request.model_pinned === true;
  }
  return Boolean(request.provider);
}

// Keep request-body fields behind this explicit exchange whitelist. Durable
// and ordinary coding turns share the same resolved runtime policy without
// allowing arbitrary request keys into the privileged agent exchange.
function buildCodingAttemptOptions(request = {}, runtime = {}) {
  const providerRoute = runtime.providerRoute || {};
  const options = {
    cwd: runtime.cwd || resolveCodingCwd(request),
    model: providerRoute.model || request.model,
    provider: providerRoute.providerClient || undefined,
    thinking: request.thinking,
    reasoningEffort: request.reasoningEffort ?? request.reasoning_effort,
    providerPinned: requestProviderPinned(request),
    modelPinned: request.modelPinned === true || request.model_pinned === true || Boolean(request.model),
    timeoutMs: request.timeoutMs || request.timeout_ms,
    maxTurns: request.maxTurns || request.max_turns,
    mode: request.mode || 'build',
    channel: request.channel || 'ctm-session',
    agentMode: request.agentMode || request.agent_mode || 'coding',
    agentKind: request.agentKind || request.agent_kind || 'memda-coding',
    taskType: request.taskType || request.task_type || 'coding',
    session_id: request.session_id || request.chatSessionId || runtime.codingRunId,
    ctmSessionId: request.ctmSessionId || request.ctm_session_id || '',
    agentSessionId: request.agentSessionId || request.agent_session_id || runtime.codingRunId,
    chatSessionId: request.chatSessionId || request.chat_session_id || request.session_id || '',
    persistTranscript: request.persistTranscript,
    transcript: request.transcript,
    contextMessages: request.contextMessages || request.context_messages,
    resumeContextTokens: Number(request.resumeContextTokens ?? request.resume_context_tokens) || undefined,
    parentUuid: request.parentUuid ?? request.parent_uuid ?? null,
    currentMessageId: request.currentMessageId || request.current_message_id || '',
    projectionRequested: request.projectionRequested === true || request.branchEdit === true || request.branch_edit === true,
    contextPolicy: request.contextPolicy || request.context_policy || '',
    branchId: request.branchId || request.branch_id || '',
    forkedFromMessageId: request.forkedFromMessageId || request.forked_from_message_id || '',
    contextSnapshot: runtime.contextSnapshot ?? request.contextSnapshot ?? request.context_snapshot ?? null,
    attachments: runtime.attachments || [],
    transcriptMessageOwner: request.transcriptMessageOwner || request.transcript_message_owner,
    externalTranscriptMessages: request.externalTranscriptMessages ?? request.external_transcript_messages,
    skipTranscriptMessages: request.skipTranscriptMessages ?? request.skip_transcript_messages,
    promptCapabilities: request.promptCapabilities,
    promptCapabilityHints: request.promptCapabilityHints,
    permissionService: request.permissionService,
    headlessPolicy: request.headlessPolicy,
    benchmark: request.benchmark,
    headless: request.headless,
    interactive: request.interactive,
    snapshotService: request.snapshotService,
    journalDispatcher: request.journalDispatcher,
    awaitTerminalJournal: request.awaitTerminalJournal,
    journalNarrativeEnabled: request.journalNarrativeEnabled == null
      && request.journal_narrative_enabled == null
      ? strFlag('MEMDA_CODING_JOURNAL_NARRATIVE', '') !== '0'
      : (request.journalNarrativeEnabled ?? request.journal_narrative_enabled) !== false,
    journalNarrativeModel: request.journalNarrativeModel || request.journal_narrative_model,
    journalNarrativeTimeoutMs: request.journalNarrativeTimeoutMs || request.journal_narrative_timeout_ms,
    brainOwnerClient: request.brainOwnerClient || runtime.brainOwnerClient || undefined,
    abortSignal: runtime.signal || null,
    onProgress: runtime.onProgress,
    runSessionId: runtime.runSessionId,
    runId: runtime.codingRunId,
    inputQueue: runtime.inputQueue,
    // CTM's chrome-door
    // descriptor is a first-class exchange field, so it survives this whitelist without the
    // privileged agent exchange accepting arbitrary request keys. Absent -> undefined (no field).
    chrome_door: request.chrome_door || undefined,
  };
  if (runtime.objectiveContract !== undefined) options.objectiveContract = runtime.objectiveContract;
  if (runtime.turnRecorder !== undefined) options.turnRecorder = runtime.turnRecorder;
  return options;
}

const RECOVERY_CONTEXT_MESSAGE = 'Recovery requires an explicit workspace and model route; send a new prompt or specify both.';

function recoveryText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// Durable recovery never infers runtime context: the goal does not persist the
// original workspace or model route, so the caller must name both. Returns the
// normalized request (explicit cwd + route fields only) or throws a 409.
function resolveRecoveryRuntimeSelection(extra = {}) {
  const cwd = [extra.cwd, extra.context?.cwd, extra.context?.projectPath]
    .map(recoveryText).find((value) => value && path.isAbsolute(value));
  const registryId = recoveryText(extra.registryId || extra.model_registry_id || extra.modelRegistryId);
  const model = recoveryText(extra.model);
  const provider = recoveryText(extra.provider);
  const providerId = recoveryText(extra.providerId || extra.model_provider_id || extra.modelProviderId);
  if (!cwd || !(registryId || (model && (provider || providerId)))) {
    throw Object.assign(new Error(RECOVERY_CONTEXT_MESSAGE), {
      code: 'MEMDA_CODING_RECOVERY_CONTEXT_REQUIRED',
      status: 409,
    });
  }
  return {
    ...extra,
    cwd,
    model: model || undefined,
    provider: provider || undefined,
    model_registry_id: registryId || undefined,
    model_provider_id: providerId || undefined,
  };
}

// Recovery uses the ordinary durable attempt-option whitelist, but only with a
// caller-named workspace and route. The goal's original protected session id
// (when its contract exposes one) keeps the attempt in the same Memda session.
async function recoverDurableGoal(controller, goalId, extra, { sessionId, codingRunId, resolveProvider, brainOwnerClient }) {
  const request = resolveRecoveryRuntimeSelection(extra);
  const providerRoute = await resolveProvider(request);
  const snapshot = await controller.store.getSnapshot?.(goalId);
  const runSessionId = recoveryText(snapshot?.goal?.contract?.createdFrom?.sessionId) || sessionId;
  return controller.drive(goalId, {
    recovery: true,
    cwd: request.cwd,
    signal: extra.signal,
    inputQueue: extra.inputQueue,
    onProgress: extra.onProgress,
    attemptOptions: buildCodingAttemptOptions(request, {
      cwd: request.cwd,
      providerRoute,
      signal: extra.signal,
      onProgress: extra.onProgress,
      runSessionId,
      codingRunId,
      inputQueue: extra.inputQueue,
      brainOwnerClient,
    }),
  });
}

module.exports = { buildCodingAttemptOptions, resolveCodingCwd, resolveRecoveryRuntimeSelection, recoverDurableGoal };
