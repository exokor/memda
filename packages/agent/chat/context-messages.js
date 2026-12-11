'use strict';

const { buildTurnContext } = require('../conversation/turn-context');

function normalizeContextMessagesForChat(messages, currentMessage = '', options = {}) {
  return buildTurnContext({
    mode: 'chat',
    contextMessages: messages,
    currentMessage,
    parentUuid: options.parentUuid,
    currentMessageId: options.currentMessageId,
    contextTokenBudget: options.contextTokenBudget,
    allowUnverifiedClientContext: true,
  }).providerMessages;
}

module.exports = { normalizeContextMessagesForChat };
