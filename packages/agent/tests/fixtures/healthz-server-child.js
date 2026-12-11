'use strict';

// cold-start-http.test.js's fixture pattern, adapted for /healthz —
// boots the real server in a child process (env already set by the parent
// test, notably MEMDA_LIVE_DATA_DIR pointing at a per-case fixture dir) and
// prints its JSON /healthz response body to stdout for the parent to assert
// on. A separate process per case keeps each scenario's env/fixture-dir
// isolated without needing to reset any in-process module cache.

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

function getJson(port, pathname, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: pathname,
      method: 'GET',
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => resolve({ statusCode: res.statusCode, body: raw }));
    });
    req.setTimeout(timeoutMs, () => {
      const error = new Error(`healthz request exceeded ${timeoutMs}ms`);
      req.destroy(error);
    });
    req.once('error', reject);
    req.end();
  });
}

async function main() {
  const port = await reservePort();
  process.env.MEMDA_PORT = String(port);
  process.env.MEMDA_HOST = '127.0.0.1';
  process.env.MEMDA_MCP_AUTO_CONFIG = '0';
  process.env.MEMDA_DISABLE_PORTKEY_SYNC = '1';
  process.env.MEMDA_MCP_GATEWAY = '0';
  process.env.MEMDA_FOREGROUND_CONTRACT = 'throw';

  const { startServer } = require('../../server');
  const server = startServer({ maxRetries: 0, onBindFailure(error) { throw error; } });
  await server.ready;

  let response = null;
  let error = null;
  try {
    response = await getJson(port, '/healthz');
  } catch (caught) {
    error = { code: caught.code || '', message: caught.message || String(caught) };
  }
  await new Promise((resolve) => server.close(resolve));
  process.stdout.write(`${JSON.stringify({ response, error })}\n`);
}

main().catch((error) => {
  process.stdout.write(`${JSON.stringify({ fatal: error.message, stack: error.stack })}\n`);
  process.exitCode = 1;
});
