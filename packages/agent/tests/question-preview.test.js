'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeQuestion,
  sanitizePreview,
  unsafeHtmlFragmentReason,
} = require('../tools/question-manager');

test('question previews keep markdown and safe HTML fragments', () => {
  const question = normalizeQuestion({
    question: 'Choose a layout',
    preview: { type: 'markdown', content: '**A** or **B**' },
    options: [
      { label: 'A', preview: { type: 'html', content: '<section><h2>A</h2><p>Clean.</p></section>' } },
      { label: 'B', preview: { type: 'markdown', content: 'Second option' } },
    ],
  });

  assert.equal(question.preview.type, 'markdown');
  assert.equal(question.options[0].preview.type, 'html');
  assert.match(question.options[0].preview.content, /<section>/);
  assert.equal(question.options[1].preview.type, 'markdown');
});

test('question HTML previews reject active or document-level content', () => {
  assert.match(unsafeHtmlFragmentReason('<script>alert(1)</script>'), /blocked tag/);
  assert.match(unsafeHtmlFragmentReason('<button onclick="x()">x</button>'), /event handler/);
  assert.match(unsafeHtmlFragmentReason('<a href="javascript:alert(1)">x</a>'), /javascript/);
  assert.match(unsafeHtmlFragmentReason('<svg><circle /></svg>'), /unsupported tag/);
  assert.match(unsafeHtmlFragmentReason('<p style="position:fixed">x</p>'), /unsupported attribute/);

  const rejected = sanitizePreview({ type: 'html', content: '<style>body{}</style>' });
  assert.equal(rejected.type, 'rejected');
  assert.match(rejected.error, /blocked tag/);
});
