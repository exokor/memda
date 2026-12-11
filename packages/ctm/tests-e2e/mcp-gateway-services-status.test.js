'use strict';
// CTM does not
// supervise the MCP gateway (Memda does) — this only proves the read-only
// /_healthz reachability probe that apiServicesStatus() attaches as a
// `mcpGateway` sibling block, same shape as the existing `memda` block.
//
// Does NOT boot the full CTM server (server.js has enormous module-load side
// effects) — slices the real fetchMcpGatewayStatus()/_mcpGatewayPort() source
// out of server.js and runs it in a vm sandbox against a real ephemeral HTTP
// server, same slice-and-sandbox idiom as
// tests/ack-stall-autoheal-wiring.test.js. Then a plain static-source check
// confirms apiServicesStatus() actually wires the result into the response
// under the `mcpGateway` key (the wiring a fresh reader could regress
// without a behavioral test noticing, since the slice above only proves the
// probe function in isolation).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { extractFunctionSource } = require('../tests/helpers/source-slice');

const serverPath = path.join(__dirname, '..', 'server.js');
const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');


function loadProbe(env) {
  const code = `${extractFunctionSource(source, '_mcpGatewayPort', { kind: 'function' }).text}\n${extractFunctionSource(source, 'fetchMcpGatewayStatus', { kind: 'function' }).text}\n`
    + 'module.exports = { fetchMcpGatewayStatus };';
  const sandbox = {
    module: { exports: {} },
    require: (name) => (name === 'http' ? http : require(name)),
    http, // server.js holds `http` as a module-scope const, not a local require
    process: { env },
    console,
  };
  sandbox.exports = sandbox.module.exports;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'fetchMcpGatewayStatus-slice.js' });
  return sandbox.module.exports.fetchMcpGatewayStatus;
}

// A test NEVER dials a primary
// port (3456/3457/3458), not even to watch a refusal — the shared network guard refuses that dial in a
// test context (CTM_PRIMARY_PORT_FROM_TEST). The default is a pure function, so slice it alone and call
// it with no http in the sandbox at all: there is nothing here that CAN reach the network.
function loadPortFn(env) {
  const code = `${extractFunctionSource(source, '_mcpGatewayPort', { kind: 'function' }).text}\n`
    + 'module.exports = { _mcpGatewayPort };';
  const sandbox = {
    module: { exports: {} },
    process: { env },
    console,
  };
  sandbox.exports = sandbox.module.exports;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: '_mcpGatewayPort-slice.js' });
  return sandbox.module.exports._mcpGatewayPort;
}

test('apiServicesStatus wires a mcpGateway sibling block from fetchMcpGatewayStatus()', () => {
  const fnBody = extractFunctionSource(source, 'apiServicesStatus', { kind: 'function' }).text;
  assert.match(fnBody, /await fetchMcpGatewayStatus\(\)/, 'apiServicesStatus must call the probe');
  assert.match(fnBody, /\bmcpGateway\b/, 'apiServicesStatus must reference mcpGateway');
  // Sibling shape to `memda`, not nested inside it — confirm it's a
  // top-level key of the JSON.stringify({...}) response object, not buried
  // inside the memda: {...} block.
  const responseStart = fnBody.indexOf('res.end(JSON.stringify({');
  assert.ok(responseStart >= 0, 'could not find the JSON response literal');
  const memdaIdx = fnBody.indexOf('memda:', responseStart);
  const mcpGatewayIdx = fnBody.indexOf('mcpGateway,', responseStart);
  assert.ok(memdaIdx >= 0 && mcpGatewayIdx >= 0 && mcpGatewayIdx > memdaIdx,
    'mcpGateway must be attached as a sibling after the memda block');
});

test('fetchMcpGatewayStatus() reports running:true when /_healthz answers 200', async () => {
  const healthzServer = http.createServer((req, res) => {
    if (req.url === '/_healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => healthzServer.listen(0, '127.0.0.1', resolve));
  const port = healthzServer.address().port;
  try {
    const fetchMcpGatewayStatus = loadProbe({ MEMDA_MCP_GATEWAY_PORT: String(port) });
    const status = await fetchMcpGatewayStatus(300);
    assert.equal(status.running, true);
    assert.equal(status.port, port);
    assert.equal(status.source, 'healthz');
  } finally {
    await new Promise((resolve) => healthzServer.close(resolve));
  }
});

test('fetchMcpGatewayStatus() reports running:false when nothing is listening (read-only, no throw)', async () => {
  // Port 1 is a privileged, essentially-never-bound port — connection refused.
  const fetchMcpGatewayStatus = loadProbe({ MEMDA_MCP_GATEWAY_PORT: '1' });
  const status = await fetchMcpGatewayStatus(300);
  assert.equal(status.running, false);
  assert.equal(status.port, 1);
  assert.equal(status.source, 'healthz');
});

test('_mcpGatewayPort() falls back to port 3458 when MEMDA_MCP_GATEWAY_PORT is unset', () => {
  assert.equal(loadPortFn({})(), 3458);
  assert.equal(loadPortFn({ MEMDA_MCP_GATEWAY_PORT: '4123' })(), 4123);
  // A non-numeric or non-positive override falls through to the same default the gateway ships with.
  assert.equal(loadPortFn({ MEMDA_MCP_GATEWAY_PORT: 'not-a-port' })(), 3458);
});
