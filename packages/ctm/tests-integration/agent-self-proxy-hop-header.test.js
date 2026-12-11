'use strict';

// Self-proxy loop guard, request-time layer with the config-time verdict OFF: CTM's router listens on
// one port while the agent bridge port is a DIFFERENT one — the alias/hostname spelling a port
// comparison misses, and the case a config-time check cannot see (an ephemeral bind).
//
// The hop header is what closes that gap: proxyHttp stamps `x-ctm-proxy-hop: 1` on everything it
// forwards, so a request arriving back at this process already carrying it is our own loop and is
// refused with 508 before any dial. Here the refusal comes from lib/api/memda-bridge.js handleProxy's
// per-request guard (lib/memda-client.js proxyLoopReason), reached because MEMDA_PORT != CTM_PORT.
//
// A companion file (agent-self-proxy-loop.test.js) covers the MEMDA_PORT == CTM_PORT config and its
// connection-count assertion; the unit level is tests/memda-client-self-proxy.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { pickPortNumber } = require('../tests/helpers/server-fixture');
const { waitFor } = require('../../../tools/wait-for');

// Absence window for the storm poll (see the companion loop test): a hang guard for polling "a second
// connection appeared", never a sleep — the refusal is immediate and continuous if it is missing.
const STORM_WINDOW_MS = 1500;

let server = null;
let port = 0;
let agentPort = 0;
let connections = 0;
const _savedEnv = {};

function getSelf(pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
  });
}

test.before(async () => {
  port = await pickPortNumber();
  agentPort = port + 1; // distinct on purpose; never dialed by this file (see the test body)
  for (const name of ['CTM_PORT', 'MEMDA_PORT']) _savedEnv[name] = process.env[name];
  process.env.CTM_PORT = String(port);
  process.env.MEMDA_PORT = String(agentPort);

  // Lazy requires: lib/server-config.js resolves its port env at module load.
  const memdaBridge = require('../lib/api/memda-bridge');
  const apiRouter = require('../lib/api-router');

  memdaBridge.configure({
    memdaPort: agentPort,
    memdaClient: require('../lib/memda-client'),
    getMemdaSupervisorStatus: () => ({ running: false }),
    onModelProviderMutation: () => {},
    onDelegatePrefMutation: () => {},
    sendJsonResponse: (res, status, payload) => {
      const body = JSON.stringify(payload);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    },
    errorSink: { report: () => {} },
    now: () => 1,
  });
  memdaBridge.register();

  server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    Promise.resolve(apiRouter.dispatchApi(req, res, url))
      .then((handled) => {
        if (!handled && !res.writableEnded) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end('{"error":"not_found"}');
        }
      })
      .catch(() => {
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end('{"error":"dispatch_failed"}');
        }
      });
  });
  server.on('connection', () => { connections += 1; });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
});

test.after(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  for (const name of ['CTM_PORT', 'MEMDA_PORT']) {
    if (_savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = _savedEnv[name];
  }
});

test('a request already carrying the hop header is refused with 508, not proxied onward', async () => {
  const before = connections;
  const answer = await getSelf('/api/models/pricing', { 'x-ctm-proxy-hop': '1' });
  assert.equal(answer.status, 508);
  assert.deepEqual(JSON.parse(answer.body), { error: 'agent_self_proxy', code: 'CTM_MEMDA_SELF_PROXY', reason: 'hop_header' });
  assert.equal(connections - before, 1, 'one request must cost exactly one accepted connection');

  let stormed = false;
  await waitFor(() => {
    if (connections - before > 2) { stormed = true; return true; }
    return false;
  }, { timeoutMs: STORM_WINDOW_MS, intervalMs: 25, label: 'no self-proxy storm' })
    .catch(() => { /* expected: the window elapsing without a storm is this test's pass path */ });
  assert.equal(stormed, false, `the request was forwarded onward: ${connections - before} accepted connections`);
});
