'use strict';
// LINT FIXTURE for tools/test-hygiene-lint.js -- NOT a real test.
// The in-tree write pattern below appears only in a comment/string, so it
// must NOT fire once comments/strings are masked:
// fs.writeFileSync(path.join(__dirname, 'scratch.json'), '{}');
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('h7 masked-comment fixture', () => {
  const note = "fs.writeFileSync(path.join(__dirname, 'scratch.json'), '{}')";
  assert.ok(note.length > 0);
});
