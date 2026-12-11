'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');

const {
  controlTier,
  shouldShowBubble,
  clampBubblePosition,
  CONTROL_TIERS,
} = require('../public/js/prompt-editor-chrome.js');

describe('controlTier', () => {
  it('keeps the minimal set inline', () => {
    for (const id of ['mode', 'submode', 'insert-var', 'insert-snippet', 'insert-file', 'overflow-trigger', 'token-meter']) {
      assert.strictEqual(controlTier(id), 'inline', `${id} should be inline`);
    }
  });

  it('routes common formatting to the selection bubble', () => {
    for (const id of ['bold', 'italic', 'strike', 'code', 'h1', 'h2', 'h3']) {
      assert.strictEqual(controlTier(id), 'bubble', `${id} should be in bubble`);
    }
  });

  it('routes rare controls to overflow', () => {
    for (const id of ['bullet-list', 'ordered-list', 'indent', 'outdent', 'blockquote', 'codeblock',
                      'hr', 'image', 'screenshot', 'undo', 'redo', 'font', 'zoom', 'improve', 'similar']) {
      assert.strictEqual(controlTier(id), 'overflow', `${id} should be in overflow`);
    }
  });

  it('routes per-prompt metadata to the details popover', () => {
    for (const id of ['context-type', 'lifecycle', 'tags', 'star', 'history', 'map', 'usage']) {
      assert.strictEqual(controlTier(id), 'details', `${id} should be in details`);
    }
  });

  it('returns null for an unknown control', () => {
    assert.strictEqual(controlTier('nope'), null);
    assert.strictEqual(controlTier(''), null);
    assert.strictEqual(controlTier(undefined), null);
  });

  it('every catalogued control maps to a known tier (completeness)', () => {
    const valid = new Set(['inline', 'bubble', 'overflow', 'details']);
    for (const id of Object.keys(CONTROL_TIERS)) {
      assert.ok(valid.has(CONTROL_TIERS[id]), `${id} → ${CONTROL_TIERS[id]} not a valid tier`);
    }
  });
});

describe('shouldShowBubble', () => {
  const base = { mode: 'rich', hasSelection: true, selectionInEditor: true, isCollapsed: false };

  it('shows for a ranged selection inside the rich editor', () => {
    assert.strictEqual(shouldShowBubble(base), true);
  });

  it('hides in markdown mode', () => {
    assert.strictEqual(shouldShowBubble({ ...base, mode: 'markdown' }), false);
  });

  it('hides when the selection is collapsed (caret only)', () => {
    assert.strictEqual(shouldShowBubble({ ...base, isCollapsed: true }), false);
  });

  it('hides when there is no selection', () => {
    assert.strictEqual(shouldShowBubble({ ...base, hasSelection: false }), false);
  });

  it('hides when the selection is outside the editor', () => {
    assert.strictEqual(shouldShowBubble({ ...base, selectionInEditor: false }), false);
  });

  it('is safe with an empty/missing argument', () => {
    assert.strictEqual(shouldShowBubble(), false);
    assert.strictEqual(shouldShowBubble({}), false);
  });
});

describe('clampBubblePosition', () => {
  const vp = { viewportW: 1000, viewportH: 800 };

  it('centers horizontally and sits above the selection by default', () => {
    const pos = clampBubblePosition({
      rect: { top: 300, bottom: 320, left: 100, right: 200, width: 100 },
      bubbleW: 200, bubbleH: 40, ...vp,
    });
    assert.deepStrictEqual(pos, { left: 50, top: 252 }); // centerX 150 - 100; 300 - 40 - 8
  });

  it('flips below when placing above would clip the top', () => {
    const pos = clampBubblePosition({
      rect: { top: 20, bottom: 40, left: 100, right: 200, width: 100 },
      bubbleW: 200, bubbleH: 40, ...vp,
    });
    assert.strictEqual(pos.top, 48); // rect.bottom 40 + gap 8
  });

  it('clamps to the left margin near the left edge', () => {
    const pos = clampBubblePosition({
      rect: { top: 300, bottom: 320, left: 0, right: 20, width: 20 },
      bubbleW: 200, bubbleH: 40, ...vp,
    });
    assert.strictEqual(pos.left, 8);
  });

  it('clamps to the right margin near the right edge', () => {
    const pos = clampBubblePosition({
      rect: { top: 300, bottom: 320, left: 980, right: 1000, width: 20 },
      bubbleW: 200, bubbleH: 40, ...vp,
    });
    assert.strictEqual(pos.left, 792); // 1000 - 200 - 8
  });
});
