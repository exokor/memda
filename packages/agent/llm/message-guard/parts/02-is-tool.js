'use strict';
const S = require('../state');
const isNon = require('./01-is-non');



function _isToolUseBlock(block) {
  return Boolean(block && block.type === 'tool_use' && block.id);
}

function _isToolResultBlock(block) {
  return Boolean(block && block.type === 'tool_result' && block.tool_use_id);
}

function _unpairedToolBlocksError({ provider, model } = {}, detail = '') {
  const providerLabel = provider || 'unknown';
  const err = new Error(`Provider request aborted: unpaired tool_use/tool_result blocks.${detail ? ` ${detail}` : ''}`);
  err.code = 'MEMDA_UNPAIRED_TOOL_BLOCKS';
  err.status = 400;
  err.providerError = {
    code: 'AI_PROVIDER_ERROR',
    type: 'request_invariant',
    severity: 'error',
    title: 'Memda request invariant failed',
    message: 'Memda built an invalid tool-call sequence (unpaired tool call). No provider call was made.',
    userMessage: `${providerLabel}${model ? ` (${model})` : ''}: Memda built an invalid tool-call sequence (unpaired tool call). No provider call was made.`,
    rawMessage: `unpaired tool_use/tool_result blocks${detail ? `: ${detail}` : ''}`,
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

function _toolPairingIssue(messages) {
  if (!Array.isArray(messages)) return null;
  const allUseIds = new Set();
  for (const message of messages) {
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (_isToolUseBlock(block)) allUseIds.add(String(block.id));
    }
  }

  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    const uses = message.content
      .map((block, blockIndex) => ({ block, blockIndex }))
      .filter(({ block }) => _isToolUseBlock(block));
    if (!uses.length) continue;
    const next = messages[i + 1];
    const answeredIds = new Set(
      (next && next.role === 'user' && Array.isArray(next.content) ? next.content : [])
        .filter(_isToolResultBlock)
        .map((block) => String(block.tool_use_id)),
    );
    for (const { block, blockIndex } of uses) {
      const id = String(block.id);
      if (!answeredIds.has(id)) {
        return `tool_use ${id} at messages[${i}].content[${blockIndex}] has no tool_result in the immediately following message.`;
      }
    }
  }

  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (!message || message.role !== 'user' || !Array.isArray(message.content)) continue;
    for (let blockIndex = 0; blockIndex < message.content.length; blockIndex += 1) {
      const block = message.content[blockIndex];
      if (_isToolResultBlock(block) && !allUseIds.has(String(block.tool_use_id))) {
        return `tool_result ${block.tool_use_id} at messages[${i}].content[${blockIndex}] has no matching tool_use.`;
      }
    }
  }
  return null;
}

function _pairRepairEnabled() {
  const value = String(process.env.MEMDA_PAIR_REPAIR ?? 'on').trim().toLowerCase();
  return !['0', 'off', 'false', 'no'].includes(value);
}

// Context assembly owns the cache-friendly repair pass. This provider-boundary
// check is the final backstop: production repairs a CLONE (never canonical
// history), while strict CI callers and the explicit feature-flag rollback keep
// the detector's throwing behavior.
function assertToolPairing(messages, context = {}) {
  const detail = _toolPairingIssue(messages);
  if (!detail) return messages;
  if (context.strict === true || !_pairRepairEnabled()) {
    throw _unpairedToolBlocksError(context, detail);
  }
  const repaired = S.repairToolPairing(messages);
  const residual = _toolPairingIssue(repaired);
  if (residual) throw _unpairedToolBlocksError(context, residual);
  return repaired;
}

function guardProviderFactory(factory) {
  if (typeof factory !== 'function' || factory.__memdaProviderFactoryGuarded === true) return factory;
  function guardedProviderFactory(...args) {
    return withProviderMessageGuard(factory.apply(this, args));
  }
  Object.defineProperty(guardedProviderFactory, '__memdaProviderFactoryGuarded', {
    value: true,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return guardedProviderFactory;
}

function _prepareProviderRequest(provider, opts) {
  const sanitize = process.env.MEMDA_WIRE_SANITIZE !== '0';
  const { onReplayDiagnostic, ...providerOpts } = opts;
  const context = {
    provider: opts.provider || provider.type,
    model: opts.model,
    onReplayDiagnostic,
  };
  const hasClaimedNativeHistory = Array.isArray(opts.messages) && opts.messages.some((message) => (
    message?.role === 'assistant'
    && message?._memdaProviderHistory
    && String(message._memdaProviderHistory.provider || '').toLowerCase()
      === String(context.provider || '').toLowerCase()
  ));
  const prepareWireMessages = sanitize || hasClaimedNativeHistory;
  const wireOpts = {
    ...providerOpts,
    messages: prepareWireMessages ? isNon.toWireMessages(opts.messages, context) : opts.messages,
  };
  if (prepareWireMessages) isNon.assertWireMessages(wireOpts.messages, context);
  else isNon.assertProviderMessages(wireOpts.messages, context);
  wireOpts.messages = assertToolPairing(wireOpts.messages, context);
  return wireOpts;
}

function withProviderMessageGuard(provider) {
  if (!provider || provider.__memdaMessageGuarded === true) return provider;
  const guarded = { ...provider, __memdaMessageGuarded: true };
  if (typeof provider.chat === 'function') {
    guarded.chat = async function guardedChat(opts = {}) {
      const wireOpts = _prepareProviderRequest(provider, opts);
      return provider.chat.call(provider, wireOpts);
    };
  }
  if (typeof provider.chatStream === 'function') {
    guarded.chatStream = async function* guardedChatStream(opts = {}) {
      const wireOpts = _prepareProviderRequest(provider, opts);
      yield* provider.chatStream.call(provider, wireOpts);
    };
  }
  return guarded;
}
exports._isToolUseBlock = _isToolUseBlock;
exports._isToolResultBlock = _isToolResultBlock;
exports._unpairedToolBlocksError = _unpairedToolBlocksError;
exports._toolPairingIssue = _toolPairingIssue;
exports._pairRepairEnabled = _pairRepairEnabled;
exports.assertToolPairing = assertToolPairing;
exports.guardProviderFactory = guardProviderFactory;
exports._prepareProviderRequest = _prepareProviderRequest;
exports.withProviderMessageGuard = withProviderMessageGuard;
