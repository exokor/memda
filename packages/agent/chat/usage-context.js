'use strict';
const usageUtil = require('../lib/usage');
const { withUsageContext } = require('../llm/usage-accounting');

function providerTypeOf(provider) { return !provider ? '' : (typeof provider === 'string' ? provider : (provider.type || provider.provider || provider.id || '')); }
function calculateCost(model, usage, providerType) { return usageUtil.costFor(usage, model, providerType); }
function withChatUsageContext(message, opts, operation) {
  const durablePrompt = opts.origin_prompt_id || opts.originPromptId || opts.clientMessageId || opts.sourceMessageId || opts.currentMessageId || opts.messageId || null;
  return withUsageContext({ session_id: opts.session_id || opts.sessionId || null, origin_prompt_id: durablePrompt,
    execution_id: opts.execution_id || opts.executionId, feature: opts.feature || 'chat', channel: opts.channel,
    content_generation: opts.content_generation || opts.contentGeneration, rootPrompt: !durablePrompt }, () => operation(message, opts));
}
module.exports = { calculateCost, providerTypeOf, withChatUsageContext };
