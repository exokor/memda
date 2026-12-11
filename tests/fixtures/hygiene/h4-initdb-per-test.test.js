'use strict';
// LINT FIXTURE for tools/test-hygiene-lint.js -- NOT a real test.
// Must fail H-4 (initdb-per-test) only: initDb() called inside beforeEach().
const { test, beforeEach } = require('node:test');

function initDb() {}

beforeEach(() => {
  initDb();
});

test('h4 fixture', () => {});
