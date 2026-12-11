'use strict';

const { newId, textFromContent } = require('./message-primitives');
const { normalizeResponse } = require('./provider-response');
const { recoverAllowedTextToolCalls } = require('./text-tool-calls');
const { createReasoningStateEvent } = require('@memda/shared/reasoning-events');

async function* streamFromChat(provider, request) {
  const offeredTools = Array.isArray(request.tools)
    ? request.tools.map((tool) => ({ name: typeof tool?.name === 'string' ? tool.name : '' }))
    : [];
  const response = normalizeResponse(
    recoverAllowedTextToolCalls(await provider.chat(request), offeredTools),
    { provider, model: request.model },
  );
  const messageId = newId('assistant');
  if (response.reasoningParts.length) {
    for (const part of response.reasoningParts) {
      const sectionId = newId('reasoning');
      if (part.redacted || part.visibility === 'redacted') {
        yield createReasoningStateEvent({
          availability: 'enabled', visibility: 'redacted', evidence: 'provider_block',
          source: 'provider', messageId, sectionId,
        });
      } else {
        const visibility = part.visibility === 'summary' || part.visibility === 'raw'
          ? part.visibility
          : response.reasoningVisibility;
        yield {
          type: 'reasoning_delta', messageId, sectionId, partId: sectionId,
          visibility: visibility === 'summary' || visibility === 'raw' ? visibility : 'unknown',
          data: {
            text: part.text,
            visibility: visibility === 'summary' || visibility === 'raw' ? visibility : 'unknown',
            messageId,
            sectionId,
          },
        };
      }
    }
  } else if (response.reasoningContent) {
    const sectionId = newId('reasoning');
    const visibility = response.reasoningVisibility === 'summary' || response.reasoningVisibility === 'raw'
      ? response.reasoningVisibility
      : 'unknown';
    yield {
      type: 'reasoning_delta', messageId, sectionId, partId: sectionId, visibility,
      data: { text: response.reasoningContent, visibility, messageId, sectionId },
    };
  }
  if (response.content) {
    yield { type: 'text_delta', messageId, partId: newId('text'), data: { text: textFromContent(response.content) } };
  }
  for (const call of response.toolCalls || []) {
    yield { type: 'tool_call', messageId, partId: newId('tool'), toolCallId: call.id, data: call };
  }
  yield {
    type: 'finish',
    messageId,
    data: {
      stopReason: response.stopReason,
      usage: response.usage,
      model: response.model,
      provider: response.provider,
      latencyMs: response.latencyMs,
      response,
    },
  };
}

function withStreamFallback(provider) {
  if (!provider || typeof provider.chat !== 'function') return provider;
  const nativeStreaming = typeof provider.chatStream === 'function' && provider.chatStream.synthetic !== true;
  const capabilities = { ...(provider.capabilities || {}), streaming: nativeStreaming };
  if (nativeStreaming) return { ...provider, capabilities };
  async function* syntheticChatStream(opts = {}) { yield* streamFromChat(provider, opts); }
  syntheticChatStream.synthetic = true;
  return { ...provider, capabilities, chatStream: syntheticChatStream };
}

module.exports = { streamFromChat, withStreamFallback };
