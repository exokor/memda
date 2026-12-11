'use strict';
// LINT FIXTURE for tools/test-hygiene-lint.js -- NOT a real test.
// Must fail H-6 (out-of-repo-read) only.
const fs = require('node:fs');
const { test } = require('node:test');

test('h6 fixture', () => {
  const data = fs.readFileSync('/etc/hosts', 'utf8');
  void data;
});
