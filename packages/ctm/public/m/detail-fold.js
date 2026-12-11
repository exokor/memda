/* ===================================================================
   CtmPhoneDetailFold — the session header's one disclosure for the model
   chip and the session actions (Dismiss / Restore).

   Design: phone session header fold. Two always-visible rows
   (~25% of a 390x844 screen) sat between the header and the transcript:
   #detail-model-control (model-sheet.js) and the "Session" block
   (renderDetailControls in app.js). Both now live behind ONE toggle — the
   header's meta line itself (#detail-meta inside #detail-meta-toggle) —
   collapsed by default, remembered per viewer.

   This file owns ONLY the fold behaviour:
     - the stored preference (localStorage key ctm.m.detailFoldOpen, '1' open,
       default closed; every read/write wrapped for private mode),
     - the toggle's aria-expanded / disabled / chevron state,
     - the empty-fold rule: when the fold has nothing visible (the model
       control is hidden and #detail-session-actions has no buttons) the
       chevron hides, the toggle disables and drops aria-expanded /
       aria-controls so it reads as plain text, and the fold stays hidden
       whatever the stored preference says,
     - one MutationObserver on #detail-fold (childList, subtree, attributes
       hidden) keeps that rule current — no timers.
   app.js sets #detail-session-actions.innerHTML and model-sheet.js sets
   #detail-model-control.hidden; neither knows this file exists.
   =================================================================== */
(function(root) {
  'use strict';

  var STORAGE_KEY = 'ctm.m.detailFoldOpen';

  function readStoredOpen() {
    try { return root.localStorage.getItem(STORAGE_KEY) === '1'; } catch { /* expected: privacy mode may deny localStorage reads */ }
  }

  function writeStoredOpen(open) {
    try { root.localStorage.setItem(STORAGE_KEY, open ? '1' : '0'); } catch { /* expected: privacy mode may deny localStorage writes */ }
  }

  function hasButtons(node) {
    return !!(node && node.querySelector && node.querySelector('button'));
  }

  function create() {
    var toggle = document.getElementById('detail-meta-toggle');
    var fold = document.getElementById('detail-fold');
    var modelControl = document.getElementById('detail-model-control');
    var actions = document.getElementById('detail-session-actions');
    if (!toggle || !fold) return null;

    var empty = true;
    var open = false;

    function foldHasContent() {
      if (modelControl && !modelControl.hidden) return true;
      return hasButtons(actions);
    }

    function applyEmptyState() {
      // Empty fold: the toggle reads as plain text — no chevron, no expanded
      // state, no aria target — and the fold stays hidden whatever the
      // stored preference says.
      toggle.disabled = true;
      toggle.removeAttribute('aria-expanded');
      toggle.removeAttribute('aria-controls');
      toggle.setAttribute('aria-label', 'Session details');
      var chevron = toggle.querySelector('.detail-meta-chevron');
      if (chevron) chevron.hidden = true;
      open = false;
      if (fold.hidden !== true) fold.hidden = true;
    }

    function applyToggleState() {
      if (empty) { applyEmptyState(); return; }
      toggle.disabled = false;
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      toggle.setAttribute('aria-controls', 'detail-fold');
      toggle.setAttribute('aria-label', `Session details: model and actions${open ? ', expanded' : ', collapsed'}`);
      var chevron = toggle.querySelector('.detail-meta-chevron');
      if (chevron) chevron.hidden = false;
      // Write fold.hidden ONLY when it changes: the DOM queues a mutation
      // record even for a same-value setAttribute, and this observer watches
      // hidden on the fold's whole subtree — an unconditional write makes
      // sync() re-observe its own write forever and wedges the page in an
      // endless microtask drain.
      var foldHidden = !open;
      if (fold.hidden !== foldHidden) fold.hidden = foldHidden;
    }

    function sync() {
      var nextEmpty = !foldHasContent();
      var wasEmpty = empty;
      // A fold that empties while open collapses now; the stored preference
      // is kept so reopening the session restores the viewer's choice.
      if (nextEmpty && open) open = false;
      // First content after the page shipped (or after an empty session):
      // the viewer's stored choice decides, applied in THIS pass.
      if (!nextEmpty && wasEmpty) open = readStoredOpen();
      empty = nextEmpty;
      applyToggleState();
    }

    function setOpen(nextOpen) {
      if (empty) return;
      open = !!nextOpen;
      writeStoredOpen(open);
      applyToggleState();
    }

    toggle.addEventListener('click', function() { setOpen(!open); });

    // Apply the empty-fold rule and the stored preference to the markup the page
    // shipped with (aria-expanded="false", chevron visible) before any mutation.
    sync();

    var observer = new MutationObserver(function() { sync(); });
    observer.observe(fold, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });

    return {
      sync: sync,
      setOpen: setOpen,
      isOpen: function() { return open; },
      isEmpty: function() { return empty; },
      destroy: function() { observer.disconnect(); },
    };
  }

  var api = {
    create: create,
    mount: function() {
      if (api.instance) return api.instance;
      api.instance = create();
      return api.instance;
    },
    instance: null,
  };

  root.CtmPhoneDetailFold = api;
  // The toggle and the fold are static index.html elements above this script tag,
  // so the fold wires itself; app.js only fills #detail-session-actions and
  // model-sheet.js only toggles #detail-model-control.hidden.
  api.mount();
})(window);
