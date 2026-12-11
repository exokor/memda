/* ===================================================================
   MemdaDraftPolicy — pure decision logic for the Memda composer's
   DB-backed draft persistence (root cause: renderSession used to tear
   down the whole composer subtree on every websocket event, which not
   only blurred focus but meant an unsent draft only ever lived in
   DOM/memory — a reload lost it). This module is intentionally free of
   any DOM/fetch access so it can run identically in the browser (client
   save/adopt decisions) and in Node (server-side unit tests + reuse).
   Dual-environment export pattern mirrors public/js/terminal-queue-plan.js.
   =================================================================== */
(function () {
  'use strict';

  // Debounce window for persisting composer keystrokes to the server. Kept
  // short enough that a reload shortly after typing rarely loses more than
  // this much text, long enough to avoid a PUT per keystroke.
  var DRAFT_SAVE_DEBOUNCE_MS = 600;

  // Adopt the server-stored draft only when the local composer is empty
  // (nothing the user is actively typing would ever be clobbered) AND the
  // server actually has non-empty text worth adopting. Whitespace-only local
  // text counts as "empty" (e.g. a stray space left behind), so it still
  // adopts. An empty server draft never overwrites anything — there is
  // nothing to adopt.
  function shouldAdoptServerDraft(opts) {
    var o = opts || {};
    var localText = typeof o.localText === 'string' ? o.localText : '';
    var serverText = typeof o.serverText === 'string' ? o.serverText : '';
    if (localText.trim() !== '') return false;
    if (serverText === '') return false;
    return true;
  }

  // Shape of the PUT body sent to /api/memda-draft/<id>.
  function draftSavePayload(text, now) {
    return {
      text: String(text || ''),
      updatedAt: now
    };
  }

  var api = {
    shouldAdoptServerDraft: shouldAdoptServerDraft,
    draftSavePayload: draftSavePayload,
    DRAFT_SAVE_DEBOUNCE_MS: DRAFT_SAVE_DEBOUNCE_MS
  };
  if (typeof window !== 'undefined') window.MemdaDraftPolicy = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
