'use strict';
// LINT FIXTURE for tools/test-hygiene-lint.js -- NOT a real test.
// Must fail H-7 (in-tree-write) only.
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

test('h7 fixture', () => {
  fs.writeFileSync(path.join(__dirname, 'scratch.json'), '{}');
});
