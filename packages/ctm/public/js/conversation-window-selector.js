(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMConversationWindowSelector = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  // The resident window is a slice of TURNS from the timeline store: no record
  // sorting, no per-record ordering. The selector returns the resident turns and the two edge
  // booleans the store reports from the last server verdict.
  const MAX_RENDERED_TURNS = 400;

  function selectConversationWindow(store, options = {}) {
    const maxTurns = Math.min(MAX_RENDERED_TURNS, Math.max(1, Number(options.maxTurns) || MAX_RENDERED_TURNS));
    const requestedAnchor = String(options.anchorTurnId || '').trim();
    const anchorTurnId = !options.followTail && requestedAnchor && store.turnById(requestedAnchor)
      ? requestedAnchor : '';
    const turns = store.turnWindow({ maxTurns, ...(anchorTurnId ? { anchorTurnId } : {}) });
    return Object.freeze({
      revision: Math.max(0, Number(options.revision) || 0),
      anchor: {
        messageId: String(options.anchorId || options.messageId || '').trim() || null,
        turnId: anchorTurnId || null,
        pixelOffset: Number(options.pixelOffset) || 0,
        followTail: options.followTail === true,
      },
      hasOlder: store.hasOlder(),
      turns: Object.freeze(turns),
      hasNewer: store.hasNewer(),
    });
  }

  return { MAX_RENDERED_TURNS, selectConversationWindow };
});
