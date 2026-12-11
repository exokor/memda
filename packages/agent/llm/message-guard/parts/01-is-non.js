'use strict';
const S = require('../state');



function _isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function _wireContent(content, context = {}) {
  if (!Array.isArray(content)) return content;
  const provider = String(context.provider || '').toLowerCase();
  return content
    // Portable pre-fix transcripts may contain UI-only reasoning blocks. They
    // were never valid Anthropic replay state and have no signature to retain.
    .filter((block) => !(provider === 'anthropic' && block?.type === 'reasoning'))
    .map((block) => {
      if (!block || typeof block !== 'object' || Array.isArray(block)) return block;
      const wireBlock = {};
      for (const field of S.WIRE_BLOCK_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(block, field)) wireBlock[field] = block[field];
      }
      return wireBlock;
    });
}

function toWireMessages(messages, context = {}) {
  if (!Array.isArray(messages)) return messages;
  const provider = String(context.provider || '').toLowerCase();
  return messages.map((message, messageIndex) => {
    const nativeHistory = message?._memdaProviderHistory;
    const useNativeHistory = message?.role === 'assistant'
      && nativeHistory
      && typeof nativeHistory === 'object'
      && !Array.isArray(nativeHistory)
      && String(nativeHistory.provider || '').toLowerCase() === provider;
    let content = message?.content;
    if (useNativeHistory) {
      const prepared = S.prepareReplayArtifact(nativeHistory, {
        canonicalItem: message,
        capabilities: { provider: context.provider, model: context.model },
      });
      if (prepared.validation?.ok === false) {
        throw S.replayRequestInvariantError(prepared.validation.invariant, prepared.diagnostics);
      }
      for (const diagnostic of prepared.diagnostics) {
        context.onReplayDiagnostic?.({
          provider,
          phase: 'prepare',
          messageIndex,
          code: diagnostic.code,
          count: diagnostic.count,
        });
      }
      content = prepared.blocks;
    }
    return {
      role: message?.role,
      content: _wireContent(content, context),
    };
  }).filter((message) => !(
    provider === 'anthropic'
    && message.role === 'assistant'
    && Array.isArray(message.content)
    && message.content.length === 0
  ));
}

function _messageHasPayload(message) {
  if (!message || typeof message !== 'object') return false;
  const role = String(message.role || '').trim();
  if (role !== 'user' && role !== 'assistant') return false;
  const content = message.content;
  if (typeof content === 'string') return _isNonEmptyString(content);
  if (!Array.isArray(content)) return false;
  return content.some((part) => {
    if (!part || typeof part !== 'object') return false;
    if (part.type === 'text') return _isNonEmptyString(part.text);
    return Boolean(part.type);
  });
}

function _emptyMessagesError({ provider, model } = {}, detail = '') {
  const providerLabel = provider || 'unknown';
  const err = new Error(`Provider request aborted: messages must contain at least one non-empty chat message.${detail ? ` ${detail}` : ''}`);
  err.code = 'MEMDA_EMPTY_PROVIDER_MESSAGES';
  err.status = 400;
  err.providerError = {
    code: 'AI_PROVIDER_ERROR',
    type: 'request_invariant',
    severity: 'error',
    title: 'Memda request invariant failed',
    message: 'Memda refused to send an empty message list to the provider.',
    userMessage: `${providerLabel}${model ? ` (${model})` : ''}: Memda refused to send an empty model request. No provider call was made.`,
    rawMessage: 'empty provider messages',
    status: 400,
    provider: provider || null,
    model: model || null,
    providerId: null,
    registryId: null,
    routeLabel: null,
    connectionKind: null,
    actionLabel: null,
    actionUrl: null,
    createdAt: new Date().toISOString(),
  };
  return err;
}

function _invalidMessagesError({ provider, model } = {}, detail) {
  const providerLabel = provider || 'unknown';
  const err = new Error(`Provider request aborted: ${detail}`);
  err.code = 'MEMDA_INVALID_PROVIDER_MESSAGES';
  err.status = 400;
  err.providerError = {
    code: 'AI_PROVIDER_ERROR',
    type: 'request_invariant',
    severity: 'error',
    title: 'Memda request invariant failed',
    message: `Memda built an invalid provider request: ${detail} No provider call was made.`,
    userMessage: `${providerLabel}${model ? ` (${model})` : ''}: Memda refused to send an invalid model request. No provider call was made.`,
    rawMessage: detail,
    status: 400,
    provider: provider || null,
    model: model || null,
    providerId: null,
    registryId: null,
    routeLabel: null,
    connectionKind: null,
    actionLabel: null,
    actionUrl: null,
    createdAt: new Date().toISOString(),
  };
  return err;
}

function _assertBlockPayload(block, messageIndex, blockIndex, context) {
  const path = `messages[${messageIndex}].content[${blockIndex}]`;
  if (!block || typeof block !== 'object' || Array.isArray(block)) {
    throw _invalidMessagesError(context, `${path} must be a provider content block object.`);
  }
  if (!S.KNOWN_BLOCK_TYPES.has(block.type)) {
    throw _invalidMessagesError(context, `${path}.type "${String(block.type)}" is not a known provider content block type.`);
  }
  if (block.type === 'text' && !_isNonEmptyString(block.text)) {
    throw _emptyMessagesError(context, `${path}.text must be non-empty.`);
  }
  if (block.type === 'thinking' && !_isNonEmptyString(block.thinking)) {
    throw _emptyMessagesError(context, `${path}.thinking must be non-empty.`);
  }
  if (block.type === 'thinking'
      && String(context.provider || '').toLowerCase() === 'anthropic'
      && !_isNonEmptyString(block.signature)) {
    throw _invalidMessagesError(context, `${path}.signature must be a non-empty string for Anthropic thinking replay.`);
  }
  if (block.type === 'redacted_thinking') {
    if (String(context.provider || '').toLowerCase() !== 'anthropic') {
      throw _invalidMessagesError(context, `${path}.type "redacted_thinking" is only valid for Anthropic replay.`);
    }
    if (!_isNonEmptyString(block.data)) {
      throw _invalidMessagesError(context, `${path}.data must be a non-empty string.`);
    }
  }
  if (block.type === 'reasoning') {
    if (String(context.provider || '').toLowerCase() === 'anthropic') {
      throw _invalidMessagesError(context, `${path}.type "reasoning" is not an Anthropic content block; signed provider history is required.`);
    }
    const hasText = _isNonEmptyString(block.text);
    const hasContent = _isNonEmptyString(block.content);
    if (!hasText && !hasContent) {
      throw _emptyMessagesError(context, `${path} must carry non-empty text or content.`);
    }
  }
  if (block.type === 'tool_use') {
    if (!_isNonEmptyString(block.id)) {
      throw _invalidMessagesError(context, `${path}.id must be a non-empty string.`);
    }
    if (!_isNonEmptyString(block.name)) {
      throw _invalidMessagesError(context, `${path}.name must be a non-empty string.`);
    }
    if (!block.input || typeof block.input !== 'object' || Array.isArray(block.input)) {
      throw _invalidMessagesError(context, `${path}.input must be an object.`);
    }
  }
  if (block.type === 'tool_result') {
    if (!_isNonEmptyString(block.tool_use_id)) {
      throw _invalidMessagesError(context, `${path}.tool_use_id must be a non-empty string.`);
    }
    if (!Object.prototype.hasOwnProperty.call(block, 'content') || block.content == null) {
      throw _invalidMessagesError(context, `${path}.content must be present.`);
    }
  }
  if (block.type === 'image' || block.type === 'document' || block.type === 'audio') {
    const sourcePath = `${path}.source`;
    const source = block.source;
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
      throw _invalidMessagesError(context, `${sourcePath} must be an object.`);
    }
    if (!_isNonEmptyString(source.type)) {
      throw _invalidMessagesError(context, `${sourcePath}.type must be a non-empty string.`);
    }
    if (source.type === 'base64') {
      if (!_isNonEmptyString(source.media_type)) {
        throw _invalidMessagesError(context, `${sourcePath}.media_type must be a non-empty string.`);
      }
      if (!_isNonEmptyString(source.data)) {
        throw _invalidMessagesError(context, `${sourcePath}.data must be a non-empty string.`);
      }
    } else if (source.type === 'url') {
      if (!_isNonEmptyString(source.url)) {
        throw _invalidMessagesError(context, `${sourcePath}.url must be a non-empty string.`);
      }
    } else if (source.type === 'path') {
      if (!_isNonEmptyString(source.path)) {
        throw _invalidMessagesError(context, `${sourcePath}.path must be a non-empty string.`);
      }
    } else {
      throw _invalidMessagesError(context, `${sourcePath}.type "${source.type}" is not supported.`);
    }
  }
}

function assertProviderMessages(messages, context = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw _emptyMessagesError(context);
  }
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex];
    const path = `messages[${messageIndex}]`;
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      throw _invalidMessagesError(context, `${path} must be a provider message object.`);
    }
    if (!S.KNOWN_MESSAGE_ROLES.has(message.role)) {
      throw _invalidMessagesError(context, `${path}.role "${String(message.role)}" is not a known provider message role.`);
    }
    if (typeof message.content === 'string') {
      if (!_isNonEmptyString(message.content)) {
        throw _emptyMessagesError(context, `${path}.content must be non-empty.`);
      }
      continue;
    }
    if (!Array.isArray(message.content) || message.content.length === 0) {
      throw _emptyMessagesError(context, `${path}.content must be a non-empty string or block array.`);
    }
    for (let blockIndex = 0; blockIndex < message.content.length; blockIndex += 1) {
      _assertBlockPayload(message.content[blockIndex], messageIndex, blockIndex, context);
    }
  }
}

function assertWireMessages(messages, context = {}) {
  assertProviderMessages(messages, context);
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex];
    const path = `messages[${messageIndex}]`;
    for (const key of Object.keys(message)) {
      if (!S.WIRE_MESSAGE_FIELDS.includes(key)) {
        throw _invalidMessagesError(context, `${path}.${key} is not an API message key.`);
      }
    }
    if (!Array.isArray(message.content)) continue;
    for (let blockIndex = 0; blockIndex < message.content.length; blockIndex += 1) {
      const block = message.content[blockIndex];
      const blockPath = `${path}.content[${blockIndex}]`;
      for (const key of Object.keys(block)) {
        if (!S.WIRE_BLOCK_FIELDS.includes(key)) {
          throw _invalidMessagesError(context, `${blockPath}.${key} is not an API content-block key.`);
        }
      }
    }
  }
}
exports._isNonEmptyString = _isNonEmptyString;
exports._wireContent = _wireContent;
exports.toWireMessages = toWireMessages;
exports._messageHasPayload = _messageHasPayload;
exports._emptyMessagesError = _emptyMessagesError;
exports._invalidMessagesError = _invalidMessagesError;
exports._assertBlockPayload = _assertBlockPayload;
exports.assertProviderMessages = assertProviderMessages;
exports.assertWireMessages = assertWireMessages;
