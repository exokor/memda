'use strict';
// LINT FIXTURE for tools/test-hygiene-lint.js -- NOT a real test.
// Must pass all six hygiene rules.
const assert = require('node:assert');
const { test } = require('node:test');

test('clean fixture', () => {
  assert.strictEqual(1 + 1, 2);
});
