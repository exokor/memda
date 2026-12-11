'use strict';
const S = require('../state');



// ============================================================
// Environment configuration
// ============================================================

/**
 * Build Anthropic client options from environment variables.
 * Reads: ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY,
 *        ANTHROPIC_CUSTOM_HEADERS_B64, ANTHROPIC_CUSTOM_HEADERS
 *
 * @returns {{ apiKey: string|undefined, baseURL: string|undefined, defaultHeaders: object }}
 */
function buildClientOptsFromEnv() {
  const opts = { defaultHeaders: {} };

  // API key vs OAuth token routing.
  //
  // Anthropic's @anthropic-ai/sdk distinguishes two auth fields:
  //   - apiKey    → sent as `X-Api-Key: <value>`
  //   - authToken → sent as `Authorization: Bearer <value>`
  //
  // Standard API keys (sk-ant-api03-…) belong in apiKey.
  // OAuth tokens issued by Claude Code's `claude.ai login` flow have the
  // `sk-ant-oat-` prefix and MUST go through Bearer (authToken) — putting
  // them in X-Api-Key gets rejected with "invalid x-api-key".
  //
  // ANTHROPIC_AUTH_TOKEN env var is always Bearer (matches SDK convention).
  // ANTHROPIC_API_KEY is auto-routed: oat-prefixed → authToken, otherwise apiKey.
  // OAuth token prefix is `sk-ant-oat<version>-…` (e.g. `sk-ant-oat01-…`).
  // Match `sk-ant-oat` followed by ANY non-hyphen-non-end (versions/digits)
  // so future `oat02-`, `oatNN-` variants stay covered.
  const isOAuthToken = (s) => typeof s === 'string' && /^sk-ant-oat\w*-/i.test(s);
  if (process.env.ANTHROPIC_AUTH_TOKEN) {
    opts.authToken = process.env.ANTHROPIC_AUTH_TOKEN;
  } else if (process.env.ANTHROPIC_API_KEY) {
    if (isOAuthToken(process.env.ANTHROPIC_API_KEY)) {
      opts.authToken = process.env.ANTHROPIC_API_KEY;
    } else {
      opts.apiKey = process.env.ANTHROPIC_API_KEY;
    }
  }

  if (process.env.ANTHROPIC_BASE_URL) {
    opts.baseURL = process.env.ANTHROPIC_BASE_URL;
  }

  // Parse custom headers — prefer base64 version (has all headers including virtual-key)
  let headerText = '';
  if (process.env.ANTHROPIC_CUSTOM_HEADERS_B64) {
    headerText = Buffer.from(process.env.ANTHROPIC_CUSTOM_HEADERS_B64, 'base64').toString();
  } else if (process.env.ANTHROPIC_CUSTOM_HEADERS) {
    headerText = process.env.ANTHROPIC_CUSTOM_HEADERS;
  }
  if (headerText) {
    for (const line of headerText.split('\n')) {
      const idx = line.indexOf(':');
      if (idx > 0) {
        opts.defaultHeaders[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
      }
    }
  }

  return opts;
}

function reasoningCaptureEnabled() {
  return process.env.MEMDA_REASONING_CAPTURE !== '0';
}

function portkeyMessagesUrl(baseUrl) {
  const root = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!root) return '/v1/messages';
  return /\/v1$/i.test(root) ? `${root}/messages` : `${root}/v1/messages`;
}

function portkeyMessagesHeaders(customHeaders = {}) {
  const headers = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    ...customHeaders, ...S.portkeyUsageMetadataHeader(customHeaders, S.getUsageContext()),
  };
  const authHeader = headers.authorization || headers.Authorization || '';
  const betaHeader = headers['anthropic-beta'] || headers['Anthropic-Beta'] || '';
  if (/^Bearer\s+sk-ant-oat/i.test(authHeader) && !/oauth-2025-04-20/.test(betaHeader)) {
    headers['anthropic-beta'] = betaHeader
      ? `${betaHeader},oauth-2025-04-20`
      : 'oauth-2025-04-20';
  }
  return headers;
}

function normalizeAnthropicUsage(usage = {}) {
  return {
    input: (usage.input_tokens || 0)
      + (usage.cache_read_input_tokens || 0)
      + (usage.cache_creation_input_tokens || 0),
    output: usage.output_tokens || 0,
    cacheRead: usage.cache_read_input_tokens || 0,
    cacheWrite: usage.cache_creation_input_tokens || 0,
  };
}

function markCompatibilityRepairAttempted(error) {
  const marked = error instanceof Error ? error : new Error(String(error || 'Anthropic request failed'));
  marked.compatibilityRepairAttempted = true;
  marked.providerError = {
    ...(marked.providerError || {}),
    compatibilityRepairAttempted: true,
  };
  return marked;
}

function captureAnthropicProviderResponse(content) {
  try {
    return S.captureReplayArtifact('anthropic', content);
  } catch (error) {
    error.providerError = {
      ...(error.providerError || {}),
      type: 'request_invariant',
      responseInvariant: true,
      providerCalled: true,
      toolExecutionAllowed: false,
      compactionAllowed: false,
      retryAllowed: false,
    };
    throw error;
  }
}

async function* parseAnthropicSse(body) {
  if (!body || typeof body[Symbol.asyncIterator] !== 'function') {
    throw new Error('Anthropic streaming response did not include a readable body');
  }
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    for (;;) {
      const match = buffer.match(/\r?\n\r?\n/);
      if (!match) break;
      const frame = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      const data = frame.split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n');
      if (!data || data === '[DONE]') continue;
      yield JSON.parse(data);
    }
  }
  buffer += decoder.decode();
  const data = buffer.split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).replace(/^ /, ''))
    .join('\n');
  if (data && data !== '[DONE]') yield JSON.parse(data);
}

async function* normalizeAnthropicStream(rawEvents, { model, startedAt = Date.now(), toolNameCodec = null } = {}) {
  const blocks = new Map();
  const decodedToolBlockIndexes = new Set();
  let messageId = '';
  let responseModel = model;
  let usage = {};
  let stopReason = '';
  for await (const event of rawEvents) {
    if (!event || !event.type) continue;
    if (event.type === 'error') {
      const detail = event.error && typeof event.error === 'object' ? event.error : event;
      const error = new Error(detail.message || 'Anthropic stream failed');
      error.code = detail.type || detail.code || 'ANTHROPIC_STREAM_ERROR';
      error.status = event.status || detail.status;
      // Carry the structured SSE error body forward instead of discarding it.
      // `error.error` mirrors the shape the Anthropic SDK's own APIError uses
      // (`err.error = { type, message, ... }`), which is exactly what
      // provider-error.js's buildRawMessage() and extractErrorType() already
      // read structurally — so a stream failure now classifies the same way
      // an SDK APIError would, instead of falling back to prose-scraping.
      // The thrown error's own `message`/`code`/`status` above are untouched.
      error.responseBody = detail;
      error.error = detail;
      throw error;
    }
    if (event.type === 'message_start') {
      messageId = event.message?.id || messageId;
      responseModel = event.message?.model || responseModel;
      usage = { ...usage, ...(event.message?.usage || {}) };
      yield { type: 'stream_open', messageId, data: { model: responseModel, provider: 'anthropic' } };
      continue;
    }
    if (event.type === 'ping') {
      yield { type: 'stream_ping', messageId, data: {} };
      continue;
    }
    if (event.type === 'content_block_start') {
      const block = {
        ...(event.content_block || {}),
        partialJson: '',
        reasoningSectionId: `${messageId || 'anthropic'}:reasoning:${event.index}`,
      };
      blocks.set(event.index, block);
      if (block.type === 'redacted_thinking' && reasoningCaptureEnabled()) {
        yield {
          type: 'reasoning_state',
          messageId,
          sectionId: block.reasoningSectionId,
          availability: 'enabled',
          visibility: 'redacted',
          source: 'provider',
          evidence: 'provider_block',
          data: {
            text: '', redacted: true, availability: 'enabled', visibility: 'redacted',
            source: 'provider', evidence: 'provider_block', messageId, sectionId: block.reasoningSectionId,
          },
        };
      }
      continue;
    }
    if (event.type === 'content_block_delta') {
      const block = blocks.get(event.index) || { partialJson: '' };
      const delta = event.delta || {};
      if (delta.type === 'text_delta') {
        block.text = String(block.text || '') + String(delta.text || '');
        blocks.set(event.index, block);
        yield { type: 'text_delta', messageId, data: { text: delta.text || '' } };
      } else if (delta.type === 'thinking_delta') {
        block.thinking = String(block.thinking || '') + String(delta.thinking || '');
        blocks.set(event.index, block);
        const sectionId = block.reasoningSectionId || `${messageId || 'anthropic'}:reasoning:${event.index}`;
        yield {
          type: 'reasoning_delta', messageId, sectionId, visibility: 'raw',
          data: { text: delta.thinking || '', visibility: 'raw', messageId, sectionId },
        };
      } else if (delta.type === 'signature_delta') {
        block.signature = String(block.signature || '') + String(delta.signature || '');
        blocks.set(event.index, block);
      } else if (delta.type === 'input_json_delta') {
        block.partialJson += delta.partial_json || '';
        blocks.set(event.index, block);
        yield {
          type: 'tool_input_delta',
          messageId,
          toolCallId: block.id,
          data: { delta: delta.partial_json || '' },
        };
      }
      continue;
    }
    if (event.type === 'content_block_stop') {
      const block = blocks.get(event.index);
      if (block?.type === 'tool_use') {
        let input = block.input || {};
        if (block.partialJson) {
          try { input = JSON.parse(block.partialJson); } catch { input = { _partial_json: block.partialJson }; }
        }
        block.input = input;
        if (toolNameCodec) {
          block.name = toolNameCodec.decodeResponseName(block.name);
          decodedToolBlockIndexes.add(event.index);
        }
        blocks.set(event.index, block);
        // In-stream tool execution starts as soon as this event is emitted.
        // Validate the completed provider-native block at that exact boundary,
        // before StreamProcessor can admit or execute it. Full-message capture
        // still runs at message_stop for replay history.
        captureAnthropicProviderResponse([block]);
        yield {
          type: 'tool_call',
          messageId,
          toolCallId: block.id,
          data: { id: block.id, name: block.name, input },
        };
      }
      continue;
    }
    if (event.type === 'message_delta') {
      stopReason = event.delta?.stop_reason || stopReason;
      usage = { ...usage, ...(event.usage || {}) };
      continue;
    }
    if (event.type === 'message_stop') {
      const normalizedUsage = normalizeAnthropicUsage(usage);
      const canonicalBlocks = [...blocks.entries()]
        .sort(([left], [right]) => left - right)
        .map(([index, block]) => {
          if (!toolNameCodec || block?.type !== 'tool_use' || decodedToolBlockIndexes.has(index)) return block;
          return { ...block, name: toolNameCodec.decodeResponseName(block.name) };
        });
      const providerHistory = captureAnthropicProviderResponse(
        canonicalBlocks,
      );
      yield {
        type: 'finish',
        messageId,
        data: {
          stopReason,
          usage: normalizedUsage,
          model: responseModel,
          provider: 'anthropic',
          latencyMs: Date.now() - startedAt,
          response: {
            stopReason,
            usage: normalizedUsage,
            model: responseModel,
            provider: 'anthropic',
            providerHistory,
          },
        },
      };
    }
  }
}
exports.buildClientOptsFromEnv = buildClientOptsFromEnv;
exports.reasoningCaptureEnabled = reasoningCaptureEnabled;
exports.portkeyMessagesUrl = portkeyMessagesUrl;
exports.portkeyMessagesHeaders = portkeyMessagesHeaders;
exports.normalizeAnthropicUsage = normalizeAnthropicUsage;
exports.markCompatibilityRepairAttempted = markCompatibilityRepairAttempted;
exports.captureAnthropicProviderResponse = captureAnthropicProviderResponse;
exports.parseAnthropicSse = parseAnthropicSse;
exports.normalizeAnthropicStream = normalizeAnthropicStream;
