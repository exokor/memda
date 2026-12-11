'use strict';
// LINT FIXTURE for tools/test-hygiene-lint.js -- NOT a real test.
// Must fail H-8 (listen-zero-probe): binds an ephemeral port and never reads
// it back via .address() in this file (a probe-then-discard pattern).
const http = require('node:http');
const { test } = require('node:test');

test('h8 fixture', () => {
  const server = http.createServer();
  server.listen(0, () => {
    server.close();
  });
});
