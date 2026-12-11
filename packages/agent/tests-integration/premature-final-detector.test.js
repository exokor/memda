'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { looksLikePrematureToolFollowupReply } = require('../chat');

test('a reply ending on a promise to inspect is premature', () => {
  // Synthetic reply (same shape as the defect, not a real capture): the model
  // narrates, ends with "Let me check X", and never calls the tool.
  const tail = 'The remaining gap: the image has no @error handler, so a broken URL '
    + 'misaligns the row. Now let me verify the build works. Let me check the lint scripts.';
  assert.equal(looksLikePrematureToolFollowupReply(tail), true);
});

test('a "let me know" closing courtesy is NOT premature', () => {
  const reply = 'The alignment fix is applied in ProductGrid.vue and the placeholder now '
    + 'renders for missing images. Let me know if you would like me to check the other views as well.';
  assert.equal(looksLikePrematureToolFollowupReply(reply), false);
});

test('a long final analysis that mentions findings stays final', () => {
  const reply = 'Summary of findings: the grid misalignment came from a collapsed image slot. '
    + 'I found the root cause in ProductGrid.vue and the fix is already in place via the '
    + 'placeholder fallback. The recommended next step, if you want me to continue, is a visual check '
    + 'of the search view, but the requested change itself is complete and verified.'
    + ' '.repeat(10) + 'All four product slots now render consistently across breakpoints.';
  assert.equal(looksLikePrematureToolFollowupReply(reply), false);
});
