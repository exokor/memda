'use strict';

const {
  newId,
  textFromContent,
  normalizeToolCall,
  normalizeProviderHistory,
} = require('../llm/message-primitives');

function assistantMessageFromResponse(response = {}) {
  const toolCalls = (response.toolCalls || []).map(normalizeToolCall);
  const providerHistory = normalizeProviderHistory(response.providerHistory);
  const content = [];
  // Provider-native reasoning is replay state, not portable conversation text.
  // The UI receives reasoning through stream events; the provider gets its own
  // signed/opaque blocks back through _memdaProviderHistory at the wire seam.
  if (response.reasoningContent && !providerHistory) {
    content.push({ type: 'reasoning', text: response.reasoningContent });
  }
  if (response.content) content.push({ type: 'text', text: textFromContent(response.content) });
  for (const call of toolCalls) {
    content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input });
  }
  return {
    role: 'assistant',
    content: content.length === 1 && content[0].type === 'text' ? content[0].text : content,
    ...(providerHistory ? { _memdaProviderHistory: providerHistory } : {}),
  };
}

function toolResultMessage(toolResults = []) {
  return {
    role: 'user',
    content: toolResults.map((result) => ({
      type: 'tool_result',
      tool_use_id: result.toolCallId || result.id,
      content: textFromContent(result.content ?? result.result ?? result.error ?? ''),
      is_error: Boolean(result.error),
    })),
  };
}

module.exports = {
  newId,
  textFromContent,
  normalizeToolCall,
  normalizeProviderHistory,
  assistantMessageFromResponse,
  toolResultMessage,
};
