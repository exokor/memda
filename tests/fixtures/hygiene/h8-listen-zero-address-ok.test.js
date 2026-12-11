'use strict';
// LINT FIXTURE for tools/test-hygiene-lint.js -- NOT a real test.
// Must NOT fail H-8: the file reads server.address() back, so this is an
// in-process server learning its own port, not a probe.
const http = require('node:http');
const { test } = require('node:test');

test('h8 exempt fixture', () => {
  const server = http.createServer();
  server.listen(0, () => {
    const { port } = server.address();
    void port;
    server.close();
  });
});
