'use strict';

function createSessionAttachmentAuthority({
  attachmentRegistry,
} = {}) {
  if (!attachmentRegistry
      || typeof attachmentRegistry.canConnect !== 'function'
      || typeof attachmentRegistry.isAttached !== 'function'
      || typeof attachmentRegistry.attachedSessionIds !== 'function'
      || typeof attachmentRegistry.observeConnected !== 'function'
      || typeof attachmentRegistry.observeDisconnected !== 'function') {
    throw new Error('SessionAttachmentAuthority requires the aggregate attachment registry');
  }

  function connectedEvent(client, sessionId, source) {
    return {
      sessionId: String(sessionId || ''),
      clientId: String(client?.clientId || ''),
      socketGeneration: Number(client?.socketGeneration || 0),
      source: String(source || 'unknown'),
    };
  }

  function isSubscribed(client, sessionId) {
    return attachmentRegistry.isAttached(sessionId, client);
  }

  function attachedSessionIds(client, options) {
    return attachmentRegistry.attachedSessionIds(client, options);
  }

  function subscribe(client, sessionId, { source = 'unknown' } = {}) {
    const event = connectedEvent(client, sessionId, source);
    if (!client || !event.sessionId || !attachmentRegistry.canConnect(event)) return false;
    void attachmentRegistry.observeConnected(event);
    return attachmentRegistry.isAttached(event.sessionId, client);
  }

  function subscribeOnCreate(session, creatorWs) {
    if (!session || !creatorWs) return false;
    return subscribe(creatorWs, session.id, { source: 'session-create-early' });
  }

  function createSubscriptionOptions() {
    return {};
  }

  return Object.freeze({
    attachedSessionIds,
    createSubscriptionOptions,
    isSubscribed,
    subscribe,
    subscribeOnCreate,
    observeConnected: event => attachmentRegistry.observeConnected(event),
    observeDisconnected: event => attachmentRegistry.observeDisconnected(event),
  });
}

module.exports = { createSessionAttachmentAuthority };
