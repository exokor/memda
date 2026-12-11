(function (root, factory) {
  const shared = typeof module === 'object' && module.exports
    ? require('./shared-memda-handlers')
    : root.CtmWsSharedMemdaHandlers;
  const api = factory(shared);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CtmWsLiveDispatch = api;
})(typeof self !== 'undefined' ? self : this, function (shared) {
  'use strict';

  const LIVE_MEMDA_TYPES = Object.freeze([
    'memda-user',
    'memda-progress',
    'work-state',
    'memda-permission-ack',
    'memda-cancel-ack',
    'memda-response',
    'memda-history',
    'memda-history-reproject-result',
    'memda-resume-context-downgraded',
    'memda-transcript-append',
    'memda-turn-terminal',
    'memda-model',
    'model-change-result',
    'lead-model-request',
    'delegate-pref-changed',
    'memda-error',
  ]);

  function dispatchLiveMemda(context, message) {
    const type = String(message?.type || '');
    switch (type) {
      case 'memda-user':
        context.handlePromptSubmission(message);
        context.callMemda('handleUser', message);
        return true;
      case 'memda-progress':
        context.callMemda('handleProgress', message);
        return true;
      case 'work-state':
        context.callMemdaOptional('handleWorkState', message);
        return true;
      case 'memda-permission-ack':
        context.callMemdaOptional('handlePermissionAck', message);
        return true;
      case 'memda-cancel-ack':
        // Exactly one acknowledgement per cancel request; without this handler
        // the frame is silently dropped and the live Cancel affordance wedges.
        context.callMemdaOptional('handleCancelAck', message);
        return true;
      case 'model-change-result':
        // Per-request verdict for a Memda 'model-change' (client_request_id); the picker's
        // Apply waits on it before touching any local model state.
        context.callMemdaOptional('handleModelChangeResult', message);
        return true;
      case 'lead-model-request':
        // A Claude/Codex lead-model switch changed state (lib/lead-model-switch.js): the chip decorates
        // it and toasts the outcome. Not a Memda frame; it rides this dispatcher like model-change-result.
        context.handleLeadModelRequest(message);
        return true;
      case 'delegate-pref-changed':
        // A delegate pref was written from some page (CTM's /api/models proxy saw the 2xx): every cached
        // delegate chip answer is stale. Same frame on desktop and phone; both call one picker function.
        context.handleDelegatePrefChanged(message);
        return true;
      case 'hub-bridge-pending':
      case 'hub-bridge-pending-cleared': {
        // The hub-bridge ask fan-out. Not a Memda frame; it rides this dispatcher like
        // lead-model-request. The Machines page owns the session toolbar banner and the Access block,
        // and publishes itself as globalThis.CtmHubBridgeAccess; the frame is still consumed here when
        // no page is loaded, so index.html's switch stays net zero.
        const hubBridge = globalThis.CtmHubBridgeAccess;
        if (hubBridge && typeof hubBridge.onFrame === 'function') hubBridge.onFrame(message);
        return true;
      }
      case 'owner-asks-merged': {
        // The hub's merged
        // owner-ask set changed (same shape as GET /api/owner-asks). Not a Memda frame; it rides this
        // dispatcher like hub-bridge-pending, so index.html's switch stays net zero. Deliberately NOT in
        // LIVE_MEMDA_TYPES above — that registry feeds the checked-in live WS golden.
        const ownerAsks = globalThis.CtmOwnerAsks;
        if (ownerAsks && typeof ownerAsks.onFrame === 'function') ownerAsks.onFrame(message);
        return true;
      }
      case 'phone-access-changed': {
        // The hub's phone-pairing
        // push set changed for one machine, so the Phone access page re-polls now instead of waiting for
        // its next tick. Not a Memda frame; it rides this dispatcher like owner-asks-merged, so
        // index.html's switch stays net zero. Deliberately NOT in LIVE_MEMDA_TYPES above — that registry
        // feeds the checked-in live WS golden. The page publishes itself as globalThis.CtmPhoneAccess.
        const phoneAccess = globalThis.CtmPhoneAccess;
        if (phoneAccess && typeof phoneAccess.onChanged === 'function') phoneAccess.onChanged(message);
        return true;
      }
      case 'memda-turn-terminal':
        // Broadcast companion to subscribed progress: inactive or recently
        // unsubscribed Memda tabs still learn that the canonical turn ended.
        context.callMemda('handleMemdaTurnTerminal', message);
        return true;
      case 'memda-error':
        if (!message.providerError && message.error
            && (message.error.includes('API key') || message.error.includes('ANTHROPIC_API_KEY'))) {
          message.error = 'Memda needs an API key configured. Go to Settings to add one.';
        }
        context.callMemda('handleError', message);
        return true;
      default:
        return shared.dispatchSharedMemda(context, message);
    }
  }

  return { dispatchLiveMemda, LIVE_MEMDA_TYPES };
});
