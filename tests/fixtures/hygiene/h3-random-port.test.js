'use strict';
// LINT FIXTURE for tools/test-hygiene-lint.js -- NOT a real test.
// Must fail H-3 (random-port) only.
const { test } = require('node:test');

test('h3 fixture', () => {
  const port = 3000 + Math.floor(Math.random() * 1000);
  void port;
});
