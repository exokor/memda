'use strict';
// LINT FIXTURE for tools/test-hygiene-lint.js -- NOT a real test.
// The .listen(0) pattern below appears only in a comment/string, so it must
// NOT fire once comments/strings are masked:
// server.listen(0, () => {});
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('h8 masked-comment fixture', () => {
  const note = 'server.listen(0, () => {})';
  assert.ok(note.length > 0);
});
