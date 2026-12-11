'use strict';
// LINT FIXTURE for tools/test-hygiene-lint.js -- NOT a real test.
// Must fail H-5 (pure-source-lint) only: reads server.js as text, never imports it.
const fs = require('node:fs');
const { test } = require('node:test');

test('h5 fixture', () => {
  const src = fs.readFileSync('../../server.js', 'utf8');
  void src;
});
