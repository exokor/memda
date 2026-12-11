// @a4-section chat/1-has-successful-write -- moved verbatim from ../chat.js (V lines 1221-1913) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let _allowChatProviderFallback, _cancelledError, _chatProviderModelCircuit, _chatToolCallHistoryForActionGuard,
  _clientOverride, _createChatProvider, _fallbackErrorType, _hasSuccessfulChange, _isUserCancellation,
  _knownUnavailableCapabilityIds, _providerRowHasRuntimeAccess, _providerRuntimeConfig, _providerRuntimeType,
  _routingPolicySettings, _telemetry, _toolArtifactSummary, approveEnvelope, decorateProviderError, errorSink,
  extractTextToolCalls, getDefaultModelForProvider, hasVerificationEvidence, inputForExternalActionEnvelope,
  isAttempted, looksLikePrematureToolFollowupReply, markAttempted, normalizeToolCallEvidence, readApi,
  resolveCompatibleModel, resolveModelSelection, reviewExternalAction, writeBrain;
srv.$mirrors({
  _allowChatProviderFallback: (v) => { _allowChatProviderFallback = v; },
  _cancelledError: (v) => { _cancelledError = v; },
  _chatProviderModelCircuit: (v) => { _chatProviderModelCircuit = v; },
  _chatToolCallHistoryForActionGuard: (v) => { _chatToolCallHistoryForActionGuard = v; },
  _clientOverride: (v) => { _clientOverride = v; }, _createChatProvider: (v) => { _createChatProvider = v; },
  _fallbackErrorType: (v) => { _fallbackErrorType = v; },
  _hasSuccessfulChange: (v) => { _hasSuccessfulChange = v; },
  _isUserCancellation: (v) => { _isUserCancellation = v; },
  _knownUnavailableCapabilityIds: (v) => { _knownUnavailableCapabilityIds = v; },
  _providerRowHasRuntimeAccess: (v) => { _providerRowHasRuntimeAccess = v; },
  _providerRuntimeConfig: (v) => { _providerRuntimeConfig = v; },
  _providerRuntimeType: (v) => { _providerRuntimeType = v; },
  _routingPolicySettings: (v) => { _routingPolicySettings = v; }, _telemetry: (v) => { _telemetry = v; },
  _toolArtifactSummary: (v) => { _toolArtifactSummary = v; }, approveEnvelope: (v) => { approveEnvelope = v; },
  decorateProviderError: (v) => { decorateProviderError = v; }, errorSink: (v) => { errorSink = v; },
  extractTextToolCalls: (v) => { extractTextToolCalls = v; },
  getDefaultModelForProvider: (v) => { getDefaultModelForProvider = v; },
  hasVerificationEvidence: (v) => { hasVerificationEvidence = v; },
  inputForExternalActionEnvelope: (v) => { inputForExternalActionEnvelope = v; },
  isAttempted: (v) => { isAttempted = v; },
  looksLikePrematureToolFollowupReply: (v) => { looksLikePrematureToolFollowupReply = v; },
  markAttempted: (v) => { markAttempted = v; },
  normalizeToolCallEvidence: (v) => { normalizeToolCallEvidence = v; }, readApi: (v) => { readApi = v; },
  resolveCompatibleModel: (v) => { resolveCompatibleModel = v; },
  resolveModelSelection: (v) => { resolveModelSelection = v; },
  reviewExternalAction: (v) => { reviewExternalAction = v; }, writeBrain: (v) => { writeBrain = v; },
});
// @a4-prelude-end

function _hasSuccessfulWrite(toolCalls = []) {
  return (toolCalls || []).some(call => (
    call
    && (call.tool === 'write_file' || call.name === 'write_file')
    && normalizeToolCallEvidence(call).ok === true
  ));
}

function _hasSuccessfulScreenshotAfterLastWrite(toolCalls = []) {
  let lastWriteIndex = -1;
  for (let i = 0; i < (toolCalls || []).length; i++) {
    const call = toolCalls[i];
    if (
      call
      && (call.tool === 'write_file' || call.name === 'write_file')
      && normalizeToolCallEvidence(call).ok === true
    ) {
      lastWriteIndex = i;
    }
  }
  if (lastWriteIndex < 0) return false;
  return hasVerificationEvidence(_chatToolCallHistoryForActionGuard((toolCalls || []).slice(lastWriteIndex + 1)));
}

// The "treat as incomplete until X succeeds"
// message must never name a verifier whose gating capability is a KNOWN
// unavailable one (e.g. browser_screenshot when browser.headless is
// unavailable) — naming an impossible verifier teaches the model the
// harness's own instructions are unreliable. `tests`/`build`/`check_url`
// have no registered gating capability today, so they always stay named.
const _POST_TOOL_VERIFIER_CAPABILITY_ID = { browser_screenshot: 'browser.headless' };
const _POST_TOOL_VERIFIER_NAMES = ['tests', 'build', 'check_url', 'browser_screenshot'];

function _joinWithOr(items) {
  const list = (items || []).filter(Boolean);
  if (list.length === 0) return '';
  if (list.length === 1) return list[0];
  if (list.length === 2) return `${list[0]} or ${list[1]}`;
  return `${list.slice(0, -1).join(', ')}, or ${list[list.length - 1]}`;
}

function _availablePostToolVerifierNames(unavailableCapabilities) {
  const knownUnavailable = unavailableCapabilities || _knownUnavailableCapabilityIds();
  return _POST_TOOL_VERIFIER_NAMES.filter((name) => {
    const capId = _POST_TOOL_VERIFIER_CAPABILITY_ID[name];
    return !capId || !knownUnavailable.has(capId);
  });
}

function _postToolProgressFailureReply(toolCalls = [], opts = {}) {
  if (_hasSuccessfulWrite(toolCalls)) {
    if (_hasSuccessfulScreenshotAfterLastWrite(toolCalls)) {
      return `Completed the requested changes.${_toolArtifactSummary(toolCalls)}\n\nVerified with tool evidence; detailed tool output is preserved in the activity panel.`;
    }
    const verifiers = _joinWithOr(_availablePostToolVerifierNames(opts.unavailableCapabilities));
    return `I made file changes, but final answer generation failed before successful verification evidence was captured.${_toolArtifactSummary(toolCalls)}\n\nThe detailed tool outputs are preserved in the activity panel. Please treat this as incomplete until ${verifiers} succeeds.`;
  }
  return `I ran the requested tools, but final answer generation kept returning progress/tool-control text instead of a clean final answer.${_toolArtifactSummary(toolCalls)}\n\nThe detailed tool outputs are preserved in the activity panel.`;
}

function _postToolCodingActionFailureReply(toolCalls = [], opts = {}) {
  if (_hasSuccessfulChange(toolCalls)) return _postToolProgressFailureReply(toolCalls, opts);
  return `I could not complete the requested code change. I ran tools, but no successful file change was captured before final answer generation kept returning progress/tool-control text.${_toolArtifactSummary(toolCalls)}\n\nThe detailed tool outputs are preserved in the activity panel.`;
}

function _postToolFinalizationFailureReply(opts = {}, toolCalls = []) {
  if (typeof opts.finalizationFailureReply === 'string') {
    return opts.finalizationFailureReply;
  }
  if (opts.codingActionRequested) return _postToolCodingActionFailureReply(toolCalls, opts);
  return _postToolProgressFailureReply(toolCalls, opts);
}

function _protocolFinalFallback(opts = {}, toolCalls = []) {
  if (Array.isArray(toolCalls) && toolCalls.length > 0) {
    return _postToolFinalizationFailureReply(opts, toolCalls);
  }
  return 'I completed the action but couldn\'t generate a summary. Check the setup page for API key configuration.';
}

function _sanitizeProtocolFinalText(text, opts = {}, toolCalls = []) {
  const value = String(text || '').replace(/<thinking>[\s\S]*?<\/thinking>\s*/g, '').trim();
  if (!value) {
    return { text: '', changed: false, finalizationFailed: false };
  }

  const parsed = extractTextToolCalls({ content: value, toolCalls: [] });
  const hasProtocolMarkup = Boolean(parsed.textToolCallFormat || parsed.incompleteTextToolCallMarkup);
  if (!hasProtocolMarkup) {
    return { text: value, changed: false, finalizationFailed: false };
  }

  const stripped = String(parsed.content || '').trim();
  if (stripped && !looksLikePrematureToolFollowupReply(stripped)) {
    return { text: stripped, changed: true, finalizationFailed: false };
  }

  return {
    text: _protocolFinalFallback(opts, toolCalls),
    changed: true,
    finalizationFailed: true,
  };
}

function _externalActionApprovalList(approvals) {
  if (!approvals) return [];
  if (Array.isArray(approvals)) return approvals;
  if (approvals instanceof Map) return [...approvals.values()];
  if (typeof approvals === 'object') return Object.values(approvals);
  return [];
}

function _approvalEnvelope(approval = {}) {
  return approval.envelope || approval.action || approval.externalAction || approval.external_action || null;
}

function _approvalForEnvelope(approval = {}, envelope = {}) {
  return {
    ...approval,
    id: approval.actionId || approval.action_id || approval.id || envelope.id,
    actionId: approval.actionId || approval.action_id || envelope.id,
    payloadHash: approval.payloadHash || approval.payload_hash || envelope.payloadHash,
    decision: approval.decision || 'allow',
    source: approval.source || 'external_action_approval',
  };
}

function _externalActionVerb(envelope = {}, tense = 'past') {
  const operation = envelope.operation || '';
  if (operation === 'send_email') return tense === 'past' ? 'sent email' : 'send email';
  if (operation === 'reply_email') return tense === 'past' ? 'replied to email' : 'reply to email';
  if (operation === 'create_event') return tense === 'past' ? 'created calendar event' : 'create calendar event';
  if (operation === 'send_message') return tense === 'past' ? 'sent message' : 'send message';
  if (operation === 'create_reminder') return tense === 'past' ? 'created reminder' : 'create reminder';
  if (operation === 'send_notification') return tense === 'past' ? 'sent notification' : 'send notification';
  return tense === 'past' ? 'executed external action' : 'execute external action';
}

function _externalActionTargetLabel(envelope = {}) {
  const target = envelope.target || {};
  const payload = envelope.payload || {};
  if (envelope.toolName === 'mail_send') return (target.to || []).join(', ');
  if (envelope.toolName === 'mail_reply') return target.messageId || payload.subject || 'source message';
  if (envelope.toolName === 'calendar_create') return payload.title || target.calendar || 'calendar';
  if (envelope.toolName === 'slack_send_message') return target.channel || 'Slack';
  if (envelope.toolName === 'reminder_create') return payload.title || target.list || 'reminder';
  if (envelope.toolName === 'notification') return payload.title || target.device || 'notification';
  return payload.title || target.target || '';
}

function _externalActionLine(envelope = {}, result = {}) {
  const verb = _externalActionVerb(envelope, 'past');
  const target = _externalActionTargetLabel(envelope);
  const suffix = target ? `: ${target}` : '';
  if (result.alreadyExecuted) return `Already ${verb}${suffix}; I did not run it again.`;
  if (result.error) return `Failed to ${_externalActionVerb(envelope, 'present')}${suffix}: ${result.error}`;
  if (_externalActionResultVerified(result)) return `Approved action ${verb} and verified${suffix}.`;
  const verifyReason = result?.verification?.reason || result?.verification?.error || 'no read-after-write verification evidence was returned';
  return `Approved action ${verb}${suffix}, but verification did not confirm it: ${verifyReason}`;
}

function _externalActionResultVerified(result = {}) {
  if (!result || result.error || result.ok === false || result.success === false) return false;
  return result.verified === true || result.verification?.ok === true || result.alreadyExecuted === true;
}

function _progressToolResultPayload(result, resultStr) {
  if (result && result.external_action === true && result.action) {
    return resultStr;
  }
  return resultStr.slice(0, 2000);
}

async function _executeApprovedExternalActions({
  approvals,
  userMessage,
  sessionId,
  onProgress,
  senders,
} = {}) {
  const approved = _externalActionApprovalList(approvals)
    .filter((approval) => approval && (approval.decision || 'allow') === 'allow' && _approvalEnvelope(approval));
  if (approved.length === 0) return null;

  const lines = [];
  const results = [];

  for (const approval of approved) {
    const originalEnvelope = _approvalEnvelope(approval);
    const input = inputForExternalActionEnvelope(originalEnvelope);
    const review = reviewExternalAction({
      toolName: originalEnvelope.toolName,
      input,
      userMessage,
      approvals: [_approvalForEnvelope(approval, originalEnvelope)],
    });
    const envelope = review.envelope || originalEnvelope;
    const progressId = `approved-${envelope.id || Date.now()}`;
    const validationIssues = envelope.validation?.issues || [];

    onProgress({
      type: 'tool_call',
      id: progressId,
      tool: envelope.toolName,
      input,
      summary: `Executing approved ${_externalActionVerb(envelope, 'present')}`,
    });

    // The durable door owns the send now — no direct runTool, no setKv
    // idempotency record, no confidence bookkeeping. The outcome maps onto the
    // result `_externalActionLine`/`_externalActionResultVerified` already read
    // (camelCase `alreadyExecuted`, `error`, `verified`).
    let result;
    if (!review.admitted) {
      result = { error: 'Approved action envelope no longer matches the staged payload.' };
    } else if (validationIssues.length > 0) {
      result = { error: validationIssues.map((issue) => issue.message || issue.code).join('; ') };
    } else {
      const outcome = await approveEnvelope(envelope, { origin: 'chat:' + sessionId, senders });
      if (outcome.outcome === 'sent' && outcome.alreadyExecuted) {
        result = { ...(outcome.result || {}), alreadyExecuted: true };
      } else if (outcome.outcome === 'sent') {
        result = { ...(outcome.result || {}) };
      } else if (outcome.outcome === 'denied') {
        result = { error: 'An action policy denies this target.' };
      } else {
        result = { error: outcome.error || (outcome.result && outcome.result.error) || `external action did not complete (${String(outcome.outcome)})` };
      }
    }

    const failed = !!(result && (result.error || result.ok === false || result.success === false));
    const verified = _externalActionResultVerified(result || {});

    onProgress({
      type: 'tool_result',
      id: progressId,
      tool: envelope.toolName,
      result: JSON.stringify(result || {}),
      summary: result?.alreadyExecuted
        ? 'Approved action was already executed'
        : failed
        ? 'Approved action failed'
        : verified
        ? 'Approved action executed and verified'
        : 'Approved action executed without verification',
      error: failed ? (result.error || 'External action failed') : null,
    });
    lines.push(_externalActionLine(envelope, result || {}));
    results.push({ envelope, input, result });
  }

  return {
    reply: lines.join('\n'),
    results,
  };
}

function _compactToolInputForHistory(name, input = {}) {
  if (!input || typeof input !== 'object') return input;
  const compacted = { ...input };
  if (name === 'write_file' && typeof compacted.content === 'string' && compacted.content.length > 1200) {
    const bytes = Buffer.byteLength(compacted.content, 'utf8');
    compacted.content = `[MEMDA_HISTORY_COMPACTED_WRITE_FILE_CONTENT: ${bytes} bytes omitted for ${compacted.file_path || compacted.path || 'target file'}; do not use this marker as file content]`;
  }
  for (const key of ['old_string', 'new_string', 'patch_text', 'reasoning', 'command']) {
    if (typeof compacted[key] === 'string' && compacted[key].length > 4000) {
      compacted[key] = `${compacted[key].slice(0, 1200)}\n...[omitted ${compacted[key].length - 2400} chars]...\n${compacted[key].slice(-1200)}`;
    }
  }
  if (Array.isArray(compacted.edits)) {
    compacted.edits = compacted.edits.map((edit) => _compactToolInputForHistory('edit_file', edit));
  }
  return compacted;
}

function _isHistoryCompactionPlaceholder(value) {
  return typeof value === 'string'
    && /^\[(?:MEMDA_HISTORY_COMPACTED_WRITE_FILE_CONTENT:|omitted \d+ bytes already supplied to write_file for )/i.test(value.trim());
}

function _missingRequiredToolFields(call = {}) {
  const input = call.input && typeof call.input === 'object' ? call.input : {};
  const required = {
    run_shell: ['command'],
    read_file: ['file_path'],
    write_file: ['file_path', 'content'],
    edit_file: ['file_path', 'old_string', 'new_string'],
    multi_edit: ['file_path', 'edits'],
    apply_patch: ['patch_text'],
    browser_screenshot: ['url'],
    glob: ['pattern'],
    grep_files: ['pattern'],
  }[call.name] || [];
  const missing = required.filter((field) => {
    const value = input[field];
    if (Array.isArray(value)) return value.length === 0;
    return value == null || value === '';
  });
  if (call.name === 'write_file' && _isHistoryCompactionPlaceholder(input.content)) {
    missing.push('content (history compaction placeholder)');
  }
  return missing;
}

function _formatInvalidToolCallNotice(invalid = []) {
  return invalid
    .map(({ call, missing }) => `${call.name || 'unknown'} missing/invalid ${missing.join(', ')}`)
    .join('; ');
}

function _selectFallbackModel(registry, runtimeType) {
  if (registry?.preferredEntry?.model_id) return registry.preferredEntry.model_id;
  if (registry?.first_model_id) return registry.first_model_id;
  return getDefaultModelForProvider(runtimeType);
}

// Candidates are the stored
// fallback list (readApi('chatFallbackRegistry') already filters to it), in stored
// order. No rank table — a provider absent from the stored list gets zero automatic
// chat traffic, and one present in it is offered in the order the list stores it.
async function _listChatFallbackRows({ attemptedRoutes, providerAvailability, taskType = 'chat' }) {
  const registryRows = await readApi('chatFallbackRegistry', { taskType }).catch((err) => {
    // REPORT: no fallback providers are offered this turn, but the reason must not vanish.
    console.warn('[chat] chatFallbackRegistry read failed, no fallback providers offered:', err?.code || '', err?.message || err);
    return [];
  });
  const candidates = [];
  for (const registry of registryRows) {
    const row = registry.provider;
    if (!row || !_providerRowHasRuntimeAccess(row)) continue;
    const runtimeType = _providerRuntimeType(row);
    if (!runtimeType) continue;
    if (isAttempted(attemptedRoutes, { providerId: row.id, type: row.type, runtimeType, preferredForType: registry.preferred_for_type === true })) continue;
    const modelCount = registry.model_count || 0;
    if (modelCount === 0 && runtimeType !== 'ollama' && runtimeType !== 'mlx') continue;
    if (providerAvailability?.isProviderUsable) {
      if (!providerAvailability.isProviderUsable(row.id) || !providerAvailability.isProviderUsable(runtimeType)) continue;
    }
    const model = resolveCompatibleModel(
      _selectFallbackModel(registry, runtimeType),
      runtimeType,
    );
    // Row identity first — matches client.js:502-505 — so an open
    // circuit on one row never hides a healthy sibling row of the same type.
    const circuit = await _chatProviderModelCircuit([row.id, runtimeType, row.type], model, { allowProbe: false });
    if (circuit) continue;
    candidates.push({ row, runtimeType, modelCount, model });
  }
  return candidates;
}

async function _listChatProviderFallbacks({ attemptedRoutes, providerError, taskType, opts, providerAvailability }) {
  if (!_allowChatProviderFallback(opts)) return null;
  if (!_fallbackErrorType(providerError)) return null;
  const fallbacks = [];
  for (const { row, runtimeType, model: fallbackModel } of await _listChatFallbackRows({ attemptedRoutes, providerAvailability, taskType })) {
    const model = fallbackModel || resolveCompatibleModel(
      getDefaultModelForProvider(runtimeType),
      runtimeType,
    );
    try {
      fallbacks.push({
        provider: _createChatProvider(runtimeType, _providerRuntimeConfig(row), opts),
        providerId: row.id,
        providerType: runtimeType,
        model,
      });
    } catch { /* expected: _createChatProvider for a fallback registry row — throws when the row's runtime config is incomplete (missing API key/base URL); that row is skipped and the remaining fallback rows are still offered */ }
  }
  return fallbacks;
}

function _allowFinalizationProviderFallback(opts = {}) {
  if (_clientOverride) return false;
  if (typeof opts.finalizationFailureReply === 'string') return false;
  if (opts.disableProviderFallback === true || opts.providerFallback === false) return false;
  if (opts.allowFinalizationFallback === false || opts.providerPinned === true) return false;
  const policy = _routingPolicySettings();
  if (policy.finalization_fallback === false || policy.mode === 'strict') return false;
  return true;
}

async function _listChatFinalizationFallbacks({ attemptedRoutes, taskType, opts, providerAvailability }) {
  if (!_allowFinalizationProviderFallback(opts)) return [];
  const fallbacks = [];
  const explicitCandidates = Array.isArray(opts.finalizationModelCandidates)
    ? opts.finalizationModelCandidates.filter(Boolean)
    : [];
  if (explicitCandidates.length > 0) {
    for (const candidate of explicitCandidates) {
      try {
        const route = await resolveModelSelection(candidate);
        const providerType = route.provider;
        if (!providerType || !route.model || route.ambiguous) continue;
        if (isAttempted(attemptedRoutes, { providerId: route.providerId || null, type: providerType })) continue;
        fallbacks.push({
          provider: _createChatProvider(providerType, route.providerConfig || {}, opts),
          providerId: route.providerId || null,
          providerType,
          model: route.model,
          modelRegistryId: route.registryId || null,
        });
      } catch (err) {
        console.warn('[chat] Skipping unresolved finalization fallback candidate:', err.message);
      }
    }
    return fallbacks;
  }
  for (const { row, runtimeType, model: fallbackModel } of await _listChatFallbackRows({ attemptedRoutes, providerAvailability, taskType })) {
    const model = fallbackModel || resolveCompatibleModel(
      getDefaultModelForProvider(runtimeType),
      runtimeType,
    );
    try {
      fallbacks.push({
        provider: _createChatProvider(runtimeType, _providerRuntimeConfig(row), opts),
        providerId: row.id,
        providerType: runtimeType,
        model,
      });
    } catch { /* expected: _createChatProvider for a fallback registry row — throws when the row's runtime config is incomplete (missing API key/base URL); that row is skipped and the remaining fallback rows are still offered */ }
  }
  return fallbacks;
}

function _finalizationResponseIsProtocol(responseLike, text) {
  return Boolean(
    responseLike?.textToolCallFormat
    || responseLike?.incompleteTextToolCallMarkup
    || (Array.isArray(responseLike?.droppedTextToolCalls) && responseLike.droppedTextToolCalls.length > 0)
    || looksLikePrematureToolFollowupReply(text)
  );
}

async function _tryProviderFinalizationFallback({
  messages,
  systemPrompt,
  attemptedRoutes,
  providerAvailability,
  opts = {},
  taskType = 'chat',
  resetFinalizationTimeout,
  resolveCurrentReasoningOptions,
  signal,
  getSignal,
  fromProvider,
  fromModel,
  failureReason = 'finalization_failed',
  fromWasEmpty = false,
  onProgress,
} = {}) {
  const fallbacks = await _listChatFinalizationFallbacks({
    attemptedRoutes,
    taskType,
    opts,
    providerAvailability,
  });
  if (!fallbacks.length) return null;

  const finalizerPrompt = [
    'You are the final-answer synthesizer for Memda.',
    'Memda has already run the tools and their results are in the conversation.',
    'Do not call tools, emit tool markup, or say you will inspect/search/check next.',
    'Answer the original user request directly from the existing evidence.',
    'If the evidence is insufficient, state the exact missing information and the next exact action.',
  ].join(' ');

  for (const fallback of fallbacks) {
    if (isAttempted(attemptedRoutes, { providerId: fallback.providerId, type: fallback.providerType })) continue;
    markAttempted(attemptedRoutes, { providerId: fallback.providerId, types: [fallback.providerType, fallback.provider?.type] });
    try {
      const fallbackStartedAt = Date.now();
      resetFinalizationTimeout?.();
      const activeSignal = typeof getSignal === 'function' ? getSignal() : signal;
      const reasoning = typeof resolveCurrentReasoningOptions === 'function'
        ? resolveCurrentReasoningOptions(fallback.provider, fallback.model)
        : {};
      try {
        onProgress?.({
          type: 'model_selected',
          provider: fallback.providerType,
          model: fallback.model,
          providerId: fallback.providerId || null,
          reason: 'finalization_provider_fallback',
          fallback: true,
          fromProvider: fromProvider || null,
          fromModel: fromModel || null,
          source: 'memda.chat',
        });
      } catch { /* expected: caller-supplied onProgress('model_selected') listener — a throwing listener (closed SSE/WS sink) must not abort the fallback turn; the route is still recorded in the returned finalResponseMeta */ }
      const response = await fallback.provider.chat({
        model: fallback.model,
        maxTokens: 2048,
        system: systemPrompt,
        messages: [
          ...messages,
          { role: 'user', content: finalizerPrompt },
        ],
        tools: [],
        ...reasoning,
        thinking: 'disabled',
        promptCache: true,
        signal: activeSignal,
      });
      const parsed = extractTextToolCalls(response);
      const text = String(parsed.content || response.content || '').trim();
      if (text && !_finalizationResponseIsProtocol(parsed, text)) {
        try {
          if (fallback.providerId) providerAvailability?.recordSuccess?.(fallback.providerId);
        } catch (recordError) {
          errorSink.report('chat', 'circuit-breaker-record-success', recordError, {
            provider_id: fallback.providerId,
          });
        }
        try {
          _telemetry.track('chat_finalization_provider_fallback', {
            status: 'success',
            from_provider: fromProvider || '',
            from_model: fromModel || '',
            to_provider: fallback.providerType,
            to_model: fallback.model,
          });
        } catch { /* expected: anonymous telemetry track() — it only buffers in memory and flushes asynchronously, so a synchronous throw comes from its local error-log write and must never abort the chat turn */ }
        return {
          text,
          response,
          meta: {
            model: response.model || fallback.model,
            provider: response.provider || fallback.provider?.type || fallback.providerType,
            usage: response.usage || null,
            stopReason: response.stopReason || null,
            finalizationProviderFallback: true,
            finalizationProviderFallbackFrom: fromProvider || null,
            finalizationProviderFallbackFromModel: fromModel || null,
            finalizationProviderFallbackReason: failureReason,
            finalizationProviderFallbackFromWasEmpty: fromWasEmpty,
            finalizationProviderFallbackDurationMs: Date.now() - fallbackStartedAt,
          },
        };
      }
      try {
        _telemetry.track('chat_finalization_provider_fallback', {
          status: 'protocol_text',
          from_provider: fromProvider || '',
          from_model: fromModel || '',
          to_provider: fallback.providerType,
          to_model: fallback.model,
        });
      } catch { /* expected: anonymous telemetry track() — it only buffers in memory and flushes asynchronously, so a synchronous throw comes from its local error-log write and must never abort the chat turn */ }
    } catch (err) {
      if (_isUserCancellation(opts, err)) throw _cancelledError();
      try {
        if (fallback.providerId) providerAvailability?.recordFailure?.(fallback.providerId, err.message);
      } catch (recordError) {
        errorSink.report('chat', 'circuit-breaker-record-failure', recordError, {
          provider_id: fallback.providerId,
        });
      }
      try {
        _telemetry.track('chat_finalization_provider_fallback', {
          status: 'error',
          from_provider: fromProvider || '',
          from_model: fromModel || '',
          to_provider: fallback.providerType,
          to_model: fallback.model,
          error_type: err.name || err.code || 'error',
        });
      } catch { /* expected: anonymous telemetry track() — it only buffers in memory and flushes asynchronously, so a synchronous throw comes from its local error-log write and must never abort the chat turn */ }
      const decorated = decorateProviderError(err, {
        provider: fallback.providerType,
        model: fallback.model,
        providerId: fallback.providerId || null,
      });
      await writeBrain('recordProviderFailureAlert', [decorated.providerError]);
      console.warn('[chat] Finalization provider fallback failed, trying next candidate:', fallback.providerType, decorated.providerError.type);
    }
  }
  return null;
}

function _truncateFinalizationEvidence(value, maxChars) {
  const text = String(value || '').trim();
  if (text.length <= maxChars) return text;
  return text.slice(0, Math.max(0, maxChars - 80)).trimEnd() + '\n[... evidence truncated ...]';
}

function _jsonForFinalizationEvidence(value, maxChars = 4000) {
  try {
    return _truncateFinalizationEvidence(JSON.stringify(value, null, 2), maxChars);
  } catch {
    return _truncateFinalizationEvidence(String(value || ''), maxChars);
  }
}

function _mailMessageLine(message = {}) {
  const parts = [];
  if (message.subject) parts.push(`Subject: ${message.subject}`);
  if (message.from) parts.push(`From: ${message.from}`);
  if (message.to) parts.push(`To: ${message.to}`);
  if (message.date) parts.push(`Date: ${message.date}`);
  if (message.messageId) parts.push(`Message ID: ${message.messageId}`);
  if (message.snippet) parts.push(`Snippet: ${message.snippet}`);
  return parts.join(' | ');
}

function _finalizationEvidenceForToolCall(call, index) {
  const name = call?.name || call?.tool || 'tool';
  const result = call?.result;
  const evidence = normalizeToolCallEvidence(call);
  const ok = evidence.ok === true;
  const lines = [`Tool ${index + 1}: ${name} (${ok ? 'ok' : 'error'})`];
  if (call?.args || call?.input) {
    lines.push(`Input: ${_jsonForFinalizationEvidence(call.args || call.input, 1200)}`);
  }
  if (!result) return lines.join('\n');

  if (name === 'mail_search') {
    if (result.count != null) lines.push(`Count: ${result.count}`);
    if (result.query) lines.push(`Query: ${result.query}`);
    if (Array.isArray(result.accounts) && result.accounts.length) {
      lines.push(`Accounts searched: ${result.accounts.join(', ')}`);
    }
    if (Array.isArray(result.messages) && result.messages.length) {
      lines.push('Messages:');
      for (const message of result.messages.slice(0, 6)) {
        lines.push(`- ${_mailMessageLine(message)}`);
      }
      if (result.messages.length > 6) lines.push(`- ... ${result.messages.length - 6} more message(s) omitted`);
    }
    if (result.error) lines.push(`Error: ${result.error}`);
    return _truncateFinalizationEvidence(lines.join('\n'), 6500);
  }

  if (name === 'mail_read') {
    for (const field of ['account', 'mailbox', 'subject', 'from', 'to', 'cc', 'date', 'messageId', 'threadId']) {
      if (result[field]) lines.push(`${field}: ${result[field]}`);
    }
    if (result.content) {
      lines.push('Content:');
      lines.push(_truncateFinalizationEvidence(result.content, 10000));
    } else if (result.snippet) {
      lines.push(`Snippet: ${result.snippet}`);
    }
    if (result.error) lines.push(`Error: ${result.error}`);
    return _truncateFinalizationEvidence(lines.join('\n'), 12000);
  }

  if (name === 'web_fetch') {
    if (result.url) lines.push(`URL: ${result.url}`);
    if (result.title) lines.push(`Title: ${result.title}`);
    if (result.error) lines.push(`Error: ${result.error}`);
    const body = result.text || result.content || result.body || result.markdown || result.html;
    if (body) {
      lines.push('Fetched content:');
      lines.push(_truncateFinalizationEvidence(body, 7000));
    }
    return _truncateFinalizationEvidence(lines.join('\n'), 8500);
  }

  if (result.error) lines.push(`Error: ${result.error}`);
  lines.push(`Result: ${_jsonForFinalizationEvidence(result, 5000)}`);
  return _truncateFinalizationEvidence(lines.join('\n'), 6500);
}

function _buildEvidenceOnlyFinalizationMessages({ originalRequest, toolCalls = [] }) {
  const parts = [];
  let used = 0;
  const maxTotal = 22000;
  for (const [index, call] of toolCalls.entries()) {
    const block = _finalizationEvidenceForToolCall(call, index);
    if (!block.trim()) continue;
    if (used + block.length > maxTotal && parts.length > 0) {
      parts.push('[... additional tool evidence omitted to keep finalization focused ...]');
      break;
    }
    parts.push(block);
    used += block.length;
  }
  const evidence = parts.join('\n\n');
  return [{
    role: 'user',
    content: [
      'Original user request:',
      String(originalRequest || '').trim(),
      '',
      'Tool evidence already gathered:',
      evidence || 'No structured tool evidence is available.',
      '',
      'Write the final answer now. Use only this evidence. Do not mention tool calls, JSON, protocols, activity panels, or future inspection. If the request asks for drafts, write the drafts directly.',
    ].join('\n'),
  }];
}
// @a4-epilogue-begin
srv.$provide({
  get _postToolProgressFailureReply() { return _postToolProgressFailureReply; },
  get _postToolFinalizationFailureReply() { return _postToolFinalizationFailureReply; },
  get _sanitizeProtocolFinalText() { return _sanitizeProtocolFinalText; },
  get _progressToolResultPayload() { return _progressToolResultPayload; },
  get _executeApprovedExternalActions() { return _executeApprovedExternalActions; },
  get _compactToolInputForHistory() { return _compactToolInputForHistory; },
  get _missingRequiredToolFields() { return _missingRequiredToolFields; },
  get _formatInvalidToolCallNotice() { return _formatInvalidToolCallNotice; },
  get _listChatFallbackRows() { return _listChatFallbackRows; },
  get _listChatProviderFallbacks() { return _listChatProviderFallbacks; },
  get _finalizationResponseIsProtocol() { return _finalizationResponseIsProtocol; },
  get _tryProviderFinalizationFallback() { return _tryProviderFinalizationFallback; },
  get _buildEvidenceOnlyFinalizationMessages() { return _buildEvidenceOnlyFinalizationMessages; },
}, 'fffffffffffff');
}; // @a4-epilogue-end
