'use strict';

function publicHistoryMessage(message) {
  const snapshot = message?.metadata?.contextSnapshot;
  if (!snapshot || !Object.prototype.hasOwnProperty.call(snapshot, 'messages')) return message;
  const publicSnapshot = { ...snapshot };
  delete publicSnapshot.messages;
  return {
    ...message,
    metadata: { ...message.metadata, contextSnapshot: publicSnapshot },
  };
}

module.exports = { publicHistoryMessage };
