'use strict';
const EventEmitter = require('events');

class MemdaEventBus extends EventEmitter {
  constructor() {
    super();
    // Headroom for multiple concurrent SSE subscribers (e.g. Integrations tabs)
    // plus the existing message/webhook consumers.
    this.setMaxListeners(50);
  }

  emitMessage(channel, text, sender) {
    this.emit('message', { channel, text, sender, ts: Date.now() });
  }

  emitHighImportance(memoryId, content) {
    this.emit('high_importance', { memoryId, content, ts: Date.now() });
  }

  emitWebhook(source, payload) {
    this.emit('webhook', { source, payload, ts: Date.now() });
  }

  // OAuth / account connection progress. Carries the flow-manager response shape
  // (flowId, status, email, …) plus optional sync sub-states ('syncing'/'synced').
  // Consumed by the Setup → Integrations SSE stream so the UI updates the moment a
  // sign-in completes instead of waiting on the 2s poll.
  emitAuthFlow(payload) {
    this.emit('auth_flow', { ...(payload || {}), ts: Date.now() });
  }
}

module.exports = new MemdaEventBus();
