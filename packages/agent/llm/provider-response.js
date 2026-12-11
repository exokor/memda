'use strict';

const { normalizeToolCall, normalizeProviderHistory } = require('./message-primitives');

function providerId(provider) {
  if (!provider) return 'unknown';
  if (typeof provider === 'string') return provider;
  return provider.type || provider.provider || provider.id || 'unknown';
}

function modelId(model, provider) {
  return model || provider?.model || '';
}

function normalizeResponse(response = {}, { provider, model } = {}) {
  const toolCalls = (response.toolCalls || []).map(normalizeToolCall);
  const responseReasoningVisibility = String(response.reasoningVisibility || '').toLowerCase();
  const providerHistory = normalizeProviderHistory(response.providerHistory);
  // `undefined` (adapter never set it — every non-openai adapter) must
  // stay undefined, never coerce to `null` — chat.js:2499 uses `??`, so
  // absent OR null both fall back to the caller's requested effort; only a
  // concrete string here is the applied truth the ledger records.
  return {
    content: response.content || '',
    reasoningContent: response.reasoningContent || '',
    reasoningVisibility: ['summary', 'raw'].includes(responseReasoningVisibility)
      ? responseReasoningVisibility
      : 'unknown',
    reasoningParts: Array.isArray(response.reasoningParts)
      ? response.reasoningParts.map((part) => {
        const visibility = part?.redacted === true
          ? 'redacted'
          : (['summary', 'raw'].includes(String(part?.visibility || '').toLowerCase())
            ? String(part.visibility).toLowerCase()
            : (['summary', 'raw'].includes(responseReasoningVisibility) ? responseReasoningVisibility : 'unknown'));
        return { text: String(part?.text || ''), redacted: part?.redacted === true, visibility };
      })
      : [],
    toolCalls,
    stopReason: response.stopReason || (toolCalls.length > 0 ? 'tool_use' : 'end_turn'),
    usage: response.usage || { input: 0, output: 0 },
    model: response.model || modelId(model, provider),
    provider: response.provider || providerId(provider),
    providerHistory,
    latencyMs: response.latencyMs || 0,
    raw: response.raw,
    ...(response.reasoningEffortApplied !== undefined ? { reasoningEffortApplied: response.reasoningEffortApplied } : {}),
    reasoningDegraded: response.reasoningDegraded || null,
    textToolCallFormat: response.textToolCallFormat || null,
    recoveredTextToolCalls: response.recoveredTextToolCalls || [],
    droppedTextToolCalls: response.droppedTextToolCalls || [],
    incompleteTextToolCallMarkup: Boolean(response.incompleteTextToolCallMarkup),
  };
}

module.exports = { providerId, modelId, normalizeResponse };
