'use strict';

// The shared /healthz probe carries Memda's own pid (packages/agent/lib/health.js composeHealthz ->
// `pid: process.pid`), so the code-98 duplicate-instance adoption reads the port owner from the
// same response instead of a second lsof/ps read.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { probeForegroundLedger } = require('../lib/memda-foreground-ledger-probe');

async function withHealthz(body, fn) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await fn(server.address().port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('the /healthz probe passes the daemon pid through', async () => {
  const result = await withHealthz({ pid: 4242, code: { buildHash: 'a'.repeat(64) } }, (port) => probeForegroundLedger(port, null));
  assert.equal(result.ok, true);
  assert.equal(result.pid, 4242);
  assert.equal(result.code.buildHash, 'a'.repeat(64));
});

test('a missing or malformed pid reads as null, never a guess', async () => {
  for (const pid of [undefined, 0, -1, '4242', 1.5]) {
    const result = await withHealthz(pid === undefined ? {} : { pid }, (port) => probeForegroundLedger(port, null));
    assert.equal(result.ok, true);
    assert.equal(result.pid, null, `pid ${JSON.stringify(pid)}`);
  }
});
