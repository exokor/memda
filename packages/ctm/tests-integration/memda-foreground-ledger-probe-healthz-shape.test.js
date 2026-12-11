'use strict';
// Live-replay regression: the first cut read `parsed.gatewayConfig.running`, but memda's /healthz
// nests that field under `readiness` (packages/agent/server.js: `readiness: { ..., gatewayConfig:
// probeSafe(...) }`), so the probe reported gatewayRunning:false against a live dev Memda
// whose gateway was up, and no gateway_ready lifecycle row was ever written. The unit test
// faked `gatewayRunning:true` at the supervisor seam and could not see this. This test serves
// a REAL healthz-shaped body over HTTP and pins the path.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { probeForegroundLedger } = require('../lib/memda-foreground-ledger-probe');

function serve(body, t) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body));
    });
    server.listen(0, '127.0.0.1', () => {
      t.after(() => server.close());
      resolve(server.address().port);
    });
  });
}

test('gatewayRunning is read from readiness.gatewayConfig.running (memda /healthz shape)', async (t) => {
  const port = await serve({
    ok: true,
    pid: 4242,
    readiness: { gateway: 'ok', gatewayConfig: { running: true, configMissing: false, configError: null } },
    code: { bootSha: 'abc' },
    schema: { version: 62 },
  }, t);
  const status = await probeForegroundLedger(port, '');
  assert.equal(status.ok, true);
  assert.equal(status.gatewayRunning, true);
  assert.deepEqual(status.code, { bootSha: 'abc' });
  assert.deepEqual(status.schema, { version: 62 });
});

test('gatewayRunning is false when readiness.gatewayConfig.running is false or absent', async (t) => {
  const down = await serve({ ok: true, readiness: { gatewayConfig: { running: false } } }, t);
  assert.equal((await probeForegroundLedger(down, '')).gatewayRunning, false);
  const absent = await serve({ ok: true, readiness: {} }, t);
  assert.equal((await probeForegroundLedger(absent, '')).gatewayRunning, false);
});
