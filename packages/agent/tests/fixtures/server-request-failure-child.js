'use strict';

const http = require('node:http');
const { pickPortNumber } = require('../helpers/reserved-ports');

delete process.env.CTM_PROCESS_ROLE;

// server.js's PORT const is read from MEMDA_PORT once at require() time
// below and can't be told "pick an OS ephemeral port" (its `|| 3457`
// fallback treats MEMDA_PORT=0 as unset) -- the number must exist before
// that require. Lease it instead of bind-then-close.
function reservePort() {
  return pickPortNumber();
}

function request(port) {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    let statusCode = null;
    let raw = '';
    let terminal = 'none';
    const finish = () => resolve({ statusCode, raw, terminal, elapsedMs: performance.now() - startedAt });
    const req = http.request({ hostname: '127.0.0.1', port, path: '/mcp', method: 'POST' }, (res) => {
      statusCode = res.statusCode;
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.once('end', () => { terminal = 'end'; finish(); });
      res.once('aborted', () => { terminal = 'aborted'; finish(); });
      res.once('error', () => { terminal = 'error'; finish(); });
    });
    req.once('error', () => { terminal = 'error'; finish(); });
    req.end('{}');
  });
}

async function main() {
  const port = await reservePort();
  process.env.MEMDA_PORT = String(port);
  process.env.MEMDA_HOST = '127.0.0.1';
  process.env.MEMDA_MCP_AUTO_CONFIG = '0';
  process.env.MEMDA_DISABLE_PORTKEY_SYNC = '1';
  process.env.MEMDA_FOREGROUND_CONTRACT = 'throw';
  const unhandled = [];
  process.on('unhandledRejection', (error) => unhandled.push(error?.code || 'unknown'));

  const mode = process.argv[2];
  const handleMcp = mode === 'after_headers'
    ? async (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"partial":');
      throw Object.assign(new Error('after headers'), { code: 'AFTER_HEADERS' });
    }
    : async () => { throw Object.assign(new Error('before headers'), { code: 'BEFORE_HEADERS' }); };
  const { startServer } = require('../../server');
  const server = startServer({ handleMcp, maxRetries: 0, onBindFailure(error) { throw error; } });
  await server.ready;
  const result = await request(port);
  await new Promise((resolve) => setImmediate(resolve));
  // See tests/fixtures/mcp-cold-server-child.js for why this is reported:
  // MEMDA_FOREGROUND_CONTRACT='throw' above arms the real sync-IO tripwire
  // (lib/foreground-contract.js), so its own verdict is a structural stand-in
  // for "this request stayed off the blocking path" instead of an elapsed-ms
  // budget.
  let tripwireViolations = null;
  try {
    tripwireViolations = require('../../lib/foreground-contract')
      .getForegroundContract()
      .snapshot({ compact: true }).violation_count;
  } catch { /* expected: contract snapshot best-effort — report null rather than fail the fixture */ }
  await new Promise((resolve) => server.close(resolve));
  process.stdout.write(`${JSON.stringify({ result, unhandled, tripwireViolations })}\n`);
}

main().catch((error) => {
  process.stdout.write(`${JSON.stringify({ fatal: error.message })}\n`);
  process.exitCode = 1;
});
