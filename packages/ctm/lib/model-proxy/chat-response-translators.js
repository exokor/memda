'use strict';

// Pure nonstream response codecs. Dependencies are supplied by chat-upstream
// so these adapters stay independent of upstream dialing and stream state.
const { makeTranslatedFunctionCall } = require('./collaboration-codec');
const { anthropicOverflowMessage, overflowNumbers } = require('./upstream-outcome');

function createChatResponseTranslators({ normalizeUpstreamOutcome, firstString, reasoningFieldsFor, randId, customToolInputFromArgs, responsesTerminalFor } = {}) {
  function chatUsageToAnthropic(usage) {
    const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0;
    return {
      input_tokens: Math.max(0, (usage?.prompt_tokens ?? 0) - cached),
      output_tokens: usage?.completion_tokens ?? 0,
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: 0,
    };
  }

  function anthropicErrorType(kind) {
    if (kind === 'invalid_prompt' || kind === 'context_length_exceeded') return 'invalid_request_error';
    if (kind === 'rate_limit_exceeded') return 'rate_limit_error';
    if (kind === 'insufficient_quota') return 'billing_error';
    if (kind === 'server_is_overloaded') return 'overloaded_error';
    // Same two mappings as anthropic-face.js (HTTP 400 / 403 respectively).
    if (kind === 'model_not_invocable') return 'invalid_request_error';
    if (kind === 'model_access_denied') return 'permission_error';
    // `model_not_found` maps exactly as `invalid_prompt` did, so a client that
    // saw `invalid_request_error` on an upstream 404 still sees it.
    if (kind === 'model_not_found') return 'invalid_request_error';
    return 'api_error';
  }

  function failedResponsesResult(model, outcome, usage = {}) {
    const inputTokens = Number.isSafeInteger(usage?.prompt_tokens) ? usage.prompt_tokens : 0;
    const outputTokens = Number.isSafeInteger(usage?.completion_tokens) ? usage.completion_tokens : 0;
    const cachedTokens = Number.isSafeInteger(usage?.prompt_tokens_details?.cached_tokens) ? usage.prompt_tokens_details.cached_tokens : 0;
    // The Responses face reports reasoning output in its own OpenAI-shaped slot.
    const reasoningTokens = Number.isSafeInteger(usage?.completion_tokens_details?.reasoning_tokens) ? usage.completion_tokens_details.reasoning_tokens : 0;
    return {
      id: randId('resp'), object: 'response', status: 'failed', model, output: [], error: { ...outcome.error },
      usage: { input_tokens: inputTokens, input_tokens_details: { cached_tokens: cachedTokens }, output_tokens: outputTokens, output_tokens_details: { reasoning_tokens: reasoningTokens }, total_tokens: inputTokens + outputTokens },
    };
  }

  function chatResponseToAnthropic(chatJson, { model, route } = {}) {
    if (!chatJson || typeof chatJson !== 'object' || chatJson.error) {
      const outcome = normalizeUpstreamOutcome({ body: chatJson });
      // A 200 whose body is an error carries the CLI's own overflow sentence; the type
      // (`invalid_request_error` for context_length_exceeded) and the status are unchanged.
      const message = outcome.kind === 'context_length_exceeded'
        ? anthropicOverflowMessage(overflowNumbers(chatJson))
        : outcome.message;
      return { type: 'error', error: { type: anthropicErrorType(outcome.kind), message } };
    }
    const choice = (chatJson.choices && chatJson.choices[0]) || {};
    const message = choice.message || {};
    const reasoningText = firstString(message, reasoningFieldsFor(route));
    const content = [];
    if (typeof reasoningText === 'string' && reasoningText.length > 0) content.push({ type: 'thinking', thinking: reasoningText });
    if (typeof message.content === 'string' && message.content.length > 0) content.push({ type: 'text', text: message.content });
    if (Array.isArray(message.tool_calls)) {
      for (const tc of message.tool_calls) {
        let input = {};
        try { input = tc.function && tc.function.arguments ? JSON.parse(tc.function.arguments) : {}; } catch { input = {}; }
        content.push({ type: 'tool_use', id: tc.id, name: tc.function && tc.function.name, input });
      }
    }
    const stopReason = { tool_calls: 'tool_use', stop: 'end_turn', length: 'max_tokens' }[choice.finish_reason] || 'stream_interrupted';
    return {
      id: chatJson.id ? `msg_${chatJson.id}` : randId('msg'), type: 'message', role: 'assistant', model: model || chatJson.model,
      content, stop_reason: stopReason, stop_sequence: null, usage: chatUsageToAnthropic(chatJson.usage),
    };
  }

  function chatResponseToResponses(chatJson, { model, route, toolNamespaceMap, toolWireNames, customToolNames } = {}) {
    if (!chatJson || typeof chatJson !== 'object' || chatJson.error) {
      return failedResponsesResult(model || chatJson?.model, normalizeUpstreamOutcome({ body: chatJson }), chatJson?.usage);
    }
    const choice = (chatJson.choices && chatJson.choices[0]) || {};
    if (!Array.isArray(chatJson.choices) || !chatJson.choices.length) {
      return failedResponsesResult(model || chatJson.model, normalizeUpstreamOutcome({ kind: 'server_error', interrupted: true }), chatJson.usage);
    }
    const message = choice.message || {};
    const reasoningText = firstString(message, reasoningFieldsFor(route));
    const customNames = customToolNames instanceof Set ? customToolNames : new Set(Array.isArray(customToolNames) ? customToolNames : []);
    const output = [];
    if (typeof reasoningText === 'string' && reasoningText.length > 0) {
      output.push({ type: 'reasoning', id: randId('rs'), summary: [], content: [{ type: 'reasoning_text', text: reasoningText }] });
    }
    if (typeof message.content === 'string' && message.content.length > 0) {
      output.push({ type: 'message', id: randId('msg'), status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: message.content, annotations: [] }] });
    }
    if (Array.isArray(message.tool_calls)) {
      for (const tc of message.tool_calls) {
        const name = tc.function && tc.function.name;
        const args = (tc.function && tc.function.arguments) || '{}';
        if (customNames.has(name)) {
          output.push({ type: 'custom_tool_call', id: randId('ctc'), call_id: tc.id, name, input: customToolInputFromArgs(args), status: 'completed' });
          continue;
        }
        // Requirement 4: a call named with a QUALIFIED wire name is emitted back to
        // Codex with the ORIGINAL bare member name and its namespace; a
        // non-qualified name keeps today's lookup.
        const qualified = toolWireNames && toolWireNames[name];
        // The shared constructor, so a translated collaboration call is
        // marked as readable plaintext here exactly as it is on every SSE surface.
        output.push(makeTranslatedFunctionCall({
          id: randId('fc'),
          callId: tc.id,
          name: qualified ? qualified.name : name,
          arguments: args,
          status: 'completed',
          namespace: qualified ? qualified.namespace : (toolNamespaceMap && toolNamespaceMap[name]),
        }));
      }
    }
    const usage = chatJson.usage || {};
    const inputTokens = usage.prompt_tokens || 0;
    const outputTokens = usage.completion_tokens || 0;
    const cachedTokens = usage.prompt_tokens_details?.cached_tokens ?? 0;
    // reasoning_tokens rides the Responses face only (never chatUsageToAnthropic).
    const reasoningTokens = Number.isSafeInteger(usage.completion_tokens_details?.reasoning_tokens) ? usage.completion_tokens_details.reasoning_tokens : 0;
    const terminal = responsesTerminalFor(choice.finish_reason);
    if (terminal.status === 'stream_interrupted') {
      return failedResponsesResult(model || chatJson.model, normalizeUpstreamOutcome({ kind: 'server_error', interrupted: true }), usage);
    }
    return {
      id: chatJson.id ? `resp_${chatJson.id}` : randId('resp'), object: 'response', status: terminal.status,
      ...(terminal.incomplete_details ? { incomplete_details: terminal.incomplete_details } : {}), model: model || chatJson.model, output,
      usage: { input_tokens: inputTokens, input_tokens_details: { cached_tokens: cachedTokens }, output_tokens: outputTokens, output_tokens_details: { reasoning_tokens: reasoningTokens }, total_tokens: inputTokens + outputTokens },
    };
  }

  return { chatUsageToAnthropic, chatResponseToAnthropic, chatResponseToResponses, failedResponsesResult, anthropicErrorType };
}

module.exports = { createChatResponseTranslators };
