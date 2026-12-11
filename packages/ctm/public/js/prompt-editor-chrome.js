'use strict';

// ============================================================
// Prompt editor "chrome" helpers — pure logic for the decluttered
// editor (three tiers: inline toolbar + on-selection bubble +
// overflow menu, plus a Details popover for per-prompt metadata).
// No DOM access here so it can be unit-tested
// (tests/prompt-editor-chrome.test.js); also loaded in the browser
// as window.PromptEditorChrome.
// ============================================================
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.PromptEditorChrome = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {

  // Single source of truth for where each control lives after the redesign.
  // 'inline'  → always-visible persistent toolbar
  // 'bubble'  → floating toolbar shown only on a text selection (rich mode)
  // 'overflow'→ the "…" menu for rarely-used controls
  // 'details' → the metadata popover next to the title
  const CONTROL_TIERS = {
    // inline — the few things used constantly
    'mode': 'inline',
    'submode': 'inline',
    'insert-var': 'inline',
    'insert-snippet': 'inline',
    'insert-file': 'inline',
    'overflow-trigger': 'inline',
    'token-meter': 'inline',
    // bubble — common formatting, surfaced on selection
    'bold': 'bubble',
    'italic': 'bubble',
    'strike': 'bubble',
    'code': 'bubble',
    'h1': 'bubble',
    'h2': 'bubble',
    'h3': 'bubble',
    // overflow — rare controls
    'bullet-list': 'overflow',
    'ordered-list': 'overflow',
    'indent': 'overflow',
    'outdent': 'overflow',
    'blockquote': 'overflow',
    'codeblock': 'overflow',
    'hr': 'overflow',
    'image': 'overflow',
    'screenshot': 'overflow',
    'undo': 'overflow',
    'redo': 'overflow',
    'font': 'overflow',
    'zoom': 'overflow',
    'improve': 'overflow',
    'similar': 'overflow',
    // details — per-prompt metadata, tucked behind the Details popover
    'context-type': 'details',
    'lifecycle': 'details',
    'tags': 'details',
    'star': 'details',
    'history': 'details',
    'map': 'details',
    'usage': 'details',
  };

  function controlTier(id) {
    if (!id) return null;
    return Object.prototype.hasOwnProperty.call(CONTROL_TIERS, id) ? CONTROL_TIERS[id] : null;
  }

  // The selection bubble appears only for a non-collapsed text selection that
  // lives inside the rich-mode editor. Markdown mode (a <textarea>) never gets it.
  function shouldShowBubble(opts) {
    const o = opts || {};
    return o.mode === 'rich'
      && o.hasSelection === true
      && o.selectionInEditor === true
      && o.isCollapsed === false;
  }

  // Position the bubble centered above the selection rect, flipping below when
  // there isn't room above, and clamping to the viewport on both axes.
  function clampBubblePosition(opts) {
    const o = opts || {};
    const rect = o.rect || { top: 0, bottom: 0, left: 0, right: 0, width: 0 };
    const bubbleW = o.bubbleW || 0;
    const bubbleH = o.bubbleH || 0;
    const viewportW = o.viewportW || 0;
    const viewportH = o.viewportH || 0;
    const gap = 8;
    const margin = 8;

    const centerX = rect.left + rect.width / 2;
    let left = centerX - bubbleW / 2;
    const maxLeft = viewportW - bubbleW - margin;
    if (left > maxLeft) left = maxLeft;
    if (left < margin) left = margin;

    let top = rect.top - bubbleH - gap;
    if (top < margin) top = rect.bottom + gap; // flip below
    const maxTop = viewportH - bubbleH - margin;
    if (maxTop >= margin && top > maxTop) top = maxTop;
    if (top < margin) top = margin;

    return { left, top };
  }

  return { controlTier, shouldShowBubble, clampBubblePosition, CONTROL_TIERS };
});
