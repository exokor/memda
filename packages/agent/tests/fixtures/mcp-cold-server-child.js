'use strict';

const http = require('node:http');
const path = require('node:path');
const { pickPortNumber } = require('../helpers/reserved-ports');

delete process.env.CTM_PROCESS_ROLE;

const memdaRoot = path.resolve(__dirname, '..', '..');
const mcpServerPath = path.join(memdaRoot, 'mcp-server.js');

// server.js's PORT const is read from MEMDA_PORT once at require() time
// below and can't be told "pick an OS ephemeral port" (its `|| 3457`
// fallback treats MEMDA_PORT=0 as unset) -- the number must exist before
// that require. Lease it instead of bind-then-close.
function reservePort() {
  return pickPortNumber();
}

function postJson(port, message, timeoutMs = 1000) {
  const body = JSON.stringify(message);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/mcp',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'MCP-Protocol-Version': '2025-06-18',
      },
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: raw }));
    });
    req.setTimeout(timeoutMs, () => {
      const error = new Error(`cold MCP request exceeded ${timeoutMs}ms`);
      error.code = 'COLD_MCP_TIMEOUT';
      req.destroy(error);
    });
    req.once('error', reject);
    req.end(body);
  });
}

async function main() {
  const port = await reservePort();
  process.env.MEMDA_PORT = String(port);
  process.env.MEMDA_HOST = '127.0.0.1';
  process.env.MEMDA_MCP_AUTO_CONFIG = '0';
  process.env.MEMDA_DISABLE_PORTKEY_SYNC = '1';
  process.env.MEMDA_FOREGROUND_CONTRACT = 'throw';

  const cacheWasCold = !require.cache[mcpServerPath];
  const unhandled = [];
  process.on('unhandledRejection', (error) => {
    unhandled.push({ code: error?.code || '', message: error?.message || String(error) });
  });

  const { startServer } = require('../../server');
  const server = startServer({ maxRetries: 0, onBindFailure(error) { throw error; } });
  await server.ready;

  const startedAt = performance.now();
  let response = null;
  let error = null;
  try {
    response = await postJson(port, {
      jsonrpc: '2.0',
      id: 1,
      method: process.argv[2] || 'initialize',
      params: process.argv[2] === 'tools/list' ? {} : {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'cold-start-test', version: '1.0.0' },
      },
    });
  } catch (caught) {
    error = { code: caught.code || '', message: caught.message || String(caught) };
  }
  const elapsedMs = performance.now() - startedAt;
  // The "foreground tripwire" this fixture's tests are named for is
  // lib/foreground-contract.js's installSyncTripwires (armed above via
  // MEMDA_FOREGROUND_CONTRACT='throw'): it flags synchronous fs/blocking
  // calls made while handling a request. Report its own verdict so the test
  // can assert THAT structurally, instead of inferring "no sync IO blocked
  // this request" from a wall-clock ms budget.
  let tripwireViolations = null;
  try {
    tripwireViolations = require('../../lib/foreground-contract')
      .getForegroundContract()
      .snapshot({ compact: true }).violation_count;
  } catch { /* expected: contract snapshot best-effort — report null rather than fail the fixture */ }
  await new Promise((resolve) => server.close(resolve));
  process.stdout.write(`${JSON.stringify({
    cacheWasCold,
    response,
    error,
    elapsedMs,
    tripwireViolations,
    unhandled,
  })}\n`);
}

main().catch((error) => {
  process.stdout.write(`${JSON.stringify({ fatal: error.message, stack: error.stack })}\n`);
  process.exitCode = 1;
});
