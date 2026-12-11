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

function request(port, options = {}) {
  return new Promise((resolve, reject) => {
    const body = options.body || '';
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: options.path || '/api/models/providers',
      method: options.method || 'GET',
      headers: body ? {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      } : {},
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.once('end', () => resolve({ statusCode: res.statusCode, raw }));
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

  const { startServer } = require('../../server');
  const server = startServer({
    maxRetries: 0,
    modelAdminBrainService: {
      async readApi(operation, payload) {
        const body = JSON.stringify({
          ok: true,
          operation,
          path: payload.path,
        });
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body,
        };
      },
      async writeBrain(operation, [payload]) {
        const body = JSON.stringify({
          ok: true,
          operation,
          path: payload.path,
          requestBody: JSON.parse(payload.body),
        });
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body,
        };
      },
    },
    onBindFailure(error) { throw error; },
  });
  await server.ready;

  const readResponse = await request(port);
  const writeResponse = await request(port, {
    path: '/api/models/local-runtime/toggle',
    method: 'POST',
    body: JSON.stringify({ enabled: true }),
  });
  const foreground = require('../../lib/foreground-contract')
    .getForegroundContract()
    .snapshot();
  await new Promise((resolve) => server.close(resolve));
  process.stdout.write(`${JSON.stringify({
    readResponse,
    writeResponse,
    violations: foreground.violations,
  })}\n`);
}

main().catch((error) => {
  process.stdout.write(`${JSON.stringify({
    fatal: error.message,
    code: error.code || null,
  })}\n`);
  process.exitCode = 1;
});
