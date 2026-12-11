'use strict';
// The MCP protocol frontend, tested end-to-end with the SDK's own Client +
// StreamableHTTPClientTransport (real protocol, no hand-rolled JSON-RPC).
// Every server binds port 0; nothing here ever touches 3456/3457/3458.
//
// The backend throughout is the injectable stub fixture
// (tests/fixtures/mcp-gateway-stub-backend.js) — the real DownstreamManager
// is not exercised here. The hub itself (packages/agent/lib/mcp-gateway-hub.js)
// is exercised directly (not via the forked worker process) so assertions can
// read the backend's call log in-process; packages/agent/tests/mcp-gateway-process.test.js
// covers the real forked-worker wiring on top of the same hub.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createGatewayServer } = require('../workers/mcp-gateway-process');
const { createGatewayHub } = require('../lib/mcp-gateway-hub');
const createStubBackend = require('../tests/fixtures/mcp-gateway-stub-backend');
const { testFetch } = require('../../../tools/test-http');

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { ToolListChangedNotificationSchema } = require('@modelcontextprotocol/sdk/types.js');

async function startGateway({ backend, adoptUnknownSessions, port = 0 } = {}) {
  const hub = createGatewayHub({ backend, adoptUnknownSessions });
  const server = createGatewayServer({ port, token: '', startedAtMs: Date.now(), hub });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const boundPort = server.address().port;
  return {
    hub,
    server,
    port: boundPort,
    url: (serverName) => new URL(`http://127.0.0.1:${boundPort}/mcp/${serverName}`),
    // Keep-alive POST connections and open SSE/GET streams (client or
    // standalone) leave sockets attached to this server; http.Server#close()
    // only invokes its callback once every connection drains on its own,
    // which never happens for an idle keep-alive socket. closeAllConnections
    // (Node 18.2+) force-destroys them so close() resolves promptly instead
    // of hanging the test's t.after() forever.
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    }),
  };
}

async function connectClient(url, clientInfo = { name: 'test-client', version: '1.0.0' }) {
  const client = new Client(clientInfo);
  const transport = new StreamableHTTPClientTransport(url);
  await client.connect(transport);
  return { client, transport };
}

// StreamableHTTPClientTransport opens its standalone GET SSE stream itself,
// as an unawaited side effect somewhere in/after Client.connect() — verified
// empirically, not by reading a doc comment: instrumenting fetch() showed a
// GET fired right after the `notifications/initialized` POST, before
// connect() had even returned control to the caller. Because it is
// unawaited, a test that fires a server-initiated notification immediately
// after connect() resolves can race ahead of that GET actually reaching the
// server and registering the standalone stream — the notification would then
// be silently dropped (no eventStore is configured for replay).
//
// This makes the race deterministic instead of padding with a fixed delay:
// call the SAME private `_startOrAuthSse` seam ourselves. If the SDK's own
// auto-open already won, the server correctly 409s ("Only one SSE stream is
// allowed per session") — and BECAUSE that 409 is a real HTTP response, it
// proves the automatic GET's request already reached the server and
// registered the stream before we observed the 409. If ours wins instead, we
// opened it. Either way, once this resolves the stream is guaranteed live.
async function ensureNotificationStream(transport) {
  const savedOnerror = transport.onerror;
  transport.onerror = () => { /* expected: the SDK auto-open's own error path fires for the losing side of this race */ };
  try {
    await transport._startOrAuthSse({ resumptionToken: undefined });
  } catch (error) {
    if (!error || error.code !== 409) throw error;
  } finally {
    transport.onerror = savedOnerror;
  }
}

test('e2e round-trip: initialize -> tools/list -> tools/call, backend sees the right sessionId', async (t) => {
  const backend = createStubBackend();
  const gateway = await startGateway({ backend });
  t.after(() => gateway.close());

  const { client, transport } = await connectClient(gateway.url('codebase-memory-mcp'));
  t.after(() => client.close());

  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((tool) => tool.name), ['echo']);

  const result = await client.callTool({ name: 'echo', arguments: { value: 'hi' } });
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.serverName, 'codebase-memory-mcp');
  assert.equal(payload.sessionId, transport.sessionId);
  assert.deepEqual(payload.arguments, { value: 'hi' });

  assert.equal(backend.calls.length, 1);
  assert.equal(backend.calls[0].sessionId, transport.sessionId);
  assert.equal(backend.calls[0].serverName, 'codebase-memory-mcp');

  const status = gateway.hub.getStatus();
  assert.equal(status['codebase-memory-mcp'].sessions, 1);
  assert.equal(status['codebase-memory-mcp'].toolCalls, 1);
  assert.equal(status['codebase-memory-mcp'].adopted, 0);
});

test('two concurrent clients get distinct session ids and no cross-talk', async (t) => {
  const backend = createStubBackend();
  const gateway = await startGateway({ backend });
  t.after(() => gateway.close());

  const a = await connectClient(gateway.url('context7'));
  const b = await connectClient(gateway.url('context7'));
  t.after(() => { a.client.close(); b.client.close(); });

  assert.notEqual(a.transport.sessionId, b.transport.sessionId);

  // Interleave calls from both clients.
  const [resultA, resultB] = await Promise.all([
    a.client.callTool({ name: 'echo', arguments: { value: 'from-a' } }),
    b.client.callTool({ name: 'echo', arguments: { value: 'from-b' } }),
  ]);
  const payloadA = JSON.parse(resultA.content[0].text);
  const payloadB = JSON.parse(resultB.content[0].text);
  assert.equal(payloadA.sessionId, a.transport.sessionId);
  assert.equal(payloadA.arguments.value, 'from-a');
  assert.equal(payloadB.sessionId, b.transport.sessionId);
  assert.equal(payloadB.arguments.value, 'from-b');

  assert.equal(backend.calls.length, 2);
  const sessionIdsSeen = new Set(backend.calls.map((call) => call.sessionId));
  assert.equal(sessionIdsSeen.size, 2, 'each call must carry its own session id, no cross-talk');

  const status = gateway.hub.getStatus();
  assert.equal(status['context7'].sessions, 2);
});

test('DELETE ends the session; the next call with that id is adopted fresh', async (t) => {
  const backend = createStubBackend();
  const gateway = await startGateway({ backend });
  t.after(() => gateway.close());

  const { client, transport } = await connectClient(gateway.url('playwright'));
  const oldSessionId = transport.sessionId;
  assert.ok(oldSessionId);

  await transport.terminateSession();
  assert.equal(transport.sessionId, undefined, 'client transport forgets the session id after DELETE');
  assert.equal(gateway.hub.getStatus()['playwright'].sessions, 0);

  // Reusing the OLD session id after DELETE (raw fetch, since the client
  // transport itself no longer remembers it) must be treated as unknown and
  // adopted fresh, not silently merged with the deleted session's state.
  const response = await testFetch(gateway.url('playwright'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-session-id': oldSessionId,
      'mcp-protocol-version': '2025-11-25',
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: {} },
    }),
  });
  assert.equal(response.status, 200);
  await response.body?.cancel();

  const status = gateway.hub.getStatus()['playwright'];
  assert.equal(status.sessions, 1, 'the deleted id was re-adopted as a fresh session');
  assert.equal(status.adopted, 1);

  // expected: the client already terminated its own session above via
  // transport.terminateSession(); close() erroring on an already-closed
  // transport is not a test failure.
  await client.close().catch(() => {});
});

test('list_changed: both connected clients are notified and see the refreshed inventory', async (t) => {
  const backend = createStubBackend();
  const gateway = await startGateway({ backend });
  t.after(() => gateway.close());

  const a = await connectClient(gateway.url('example-helpers'));
  const b = await connectClient(gateway.url('example-helpers'));
  t.after(() => { a.client.close(); b.client.close(); });

  // See ensureNotificationStream's comment: without this, firing
  // backend.setTools() below can race the client's own (unawaited)
  // standalone-stream open and silently drop the notification.
  await ensureNotificationStream(a.transport);
  await ensureNotificationStream(b.transport);

  const notified = { a: false, b: false };
  const notificationA = new Promise((resolve) => {
    a.client.setNotificationHandler(ToolListChangedNotificationSchema, () => { notified.a = true; resolve(); });
  });
  const notificationB = new Promise((resolve) => {
    b.client.setNotificationHandler(ToolListChangedNotificationSchema, () => { notified.b = true; resolve(); });
  });

  backend.setTools([
    { name: 'echo', description: 'Echoes back serverName/sessionId/arguments', inputSchema: { type: 'object', properties: { value: { type: 'string' } } } },
    { name: 'echo-v2', description: 'A brand new tool that appeared after list_changed', inputSchema: { type: 'object', properties: {} } },
  ], 'example-helpers');

  await Promise.all([notificationA, notificationB]);
  assert.equal(notified.a, true);
  assert.equal(notified.b, true);

  const toolsA = await a.client.listTools();
  const toolsB = await b.client.listTools();
  assert.deepEqual(toolsA.tools.map((tool) => tool.name).sort(), ['echo', 'echo-v2']);
  assert.deepEqual(toolsB.tools.map((tool) => tool.name).sort(), ['echo', 'echo-v2']);
});

// restart-survival gate — the adoption guard. A gateway restart is simulated by
// closing the listening server and standing up a BRAND NEW hub (empty session
// map, same backend) on the exact same port: this is what a real Memda
// gateway-process restart looks like from a client's perspective (same URL,
// no state carried over except what adoption recovers).
test('restart-survival gate: old session id succeeds via adoption after a simulated restart', async (t) => {
  const backend = createStubBackend();
  const gateway1 = await startGateway({ backend });

  const { transport } = await connectClient(gateway1.url('codebase-memory-mcp'));
  const oldSessionId = transport.sessionId;
  assert.ok(oldSessionId);
  await transport.close();

  // Simulate a gateway restart: close the old listener, stand up a fresh hub
  // (empty session map) on the SAME port.
  await gateway1.close();
  const gateway2 = await startGateway({ backend, port: gateway1.port });
  t.after(() => gateway2.close());

  // The next call reuses the OLD session id WITHOUT re-initializing. Driven
  // with a raw fetch (not the SDK client): the SDK client transport forgets
  // its session id it never learned changed and would otherwise need its own
  // 404-recovery logic to retry — which neither shipping CLI implements
  // (the outage this reproduces, anthropics/claude-code#60949, openai/codex#22571)
  // and which this SDK's Client does not implement either. A raw fetch with
  // the stale Mcp-Session-Id header is exactly what a real CLI's next tool
  // call looks like on the wire after a gateway restart.
  const response = await testFetch(gateway2.url('codebase-memory-mcp'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-session-id': oldSessionId,
      'mcp-protocol-version': '2025-11-25',
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { value: 'post-restart' } },
    }),
  });
  assert.equal(response.status, 200, 'the stale session id must be adopted, not 404');
  const bodyText = await response.text();
  assert.match(bodyText, /post-restart/);

  const status = gateway2.hub.getStatus()['codebase-memory-mcp'];
  assert.equal(status.adopted, 1);
  assert.equal(status.sessions, 1);
});

// The failing-without-fix demonstration: the identical
// restart scenario, but with adoption turned off, must show the 404 that
// exists to prevent. `adoptUnknownSessions` defaults ON (the "every
// new flag defaults ON in source" rule) — this test is the one place it is
// deliberately set to false, to prove the guard is load-bearing.
test('GUARD: without adoption, the identical restart scenario 404s (proves adoption is load-bearing)', async (t) => {
  const backend = createStubBackend();
  const gateway1 = await startGateway({ backend, adoptUnknownSessions: false });

  const { transport } = await connectClient(gateway1.url('codebase-memory-mcp'));
  const oldSessionId = transport.sessionId;
  await transport.close();

  await gateway1.close();
  const gateway2 = await startGateway({ backend, adoptUnknownSessions: false, port: gateway1.port });
  t.after(() => gateway2.close());
  assert.equal(gateway2.hub.adoptUnknownSessions, false);

  const response = await testFetch(gateway2.url('codebase-memory-mcp'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-session-id': oldSessionId,
      'mcp-protocol-version': '2025-11-25',
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: {} },
    }),
  });
  assert.equal(response.status, 404, 'spec-pure behavior without adoption: the exact outage these upstream issues describe');
  await response.body?.cancel();

  const status = gateway2.hub.getStatus()['codebase-memory-mcp'];
  assert.equal(status.adopted, 0);
});

test('adoption also applies to GET (standalone SSE reconnection after restart)', async (t) => {
  const backend = createStubBackend();
  const gateway1 = await startGateway({ backend });

  const { transport } = await connectClient(gateway1.url('context7'));
  const oldSessionId = transport.sessionId;
  await transport.close();

  await gateway1.close();
  const gateway2 = await startGateway({ backend, port: gateway1.port });
  t.after(() => gateway2.close());

  const response = await testFetch(gateway2.url('context7'), {
    method: 'GET',
    headers: { accept: 'text/event-stream', 'mcp-session-id': oldSessionId },
  });
  assert.equal(response.status, 200);
  await response.body?.cancel();
  assert.equal(gateway2.hub.getStatus()['context7'].adopted, 1);
});

test('a fully unknown session id with no prior existence is also adopted (not just post-restart ones)', async (t) => {
  const backend = createStubBackend();
  const gateway = await startGateway({ backend });
  t.after(() => gateway.close());

  const fabricatedId = 'never-issued-by-this-gateway';
  const response = await testFetch(gateway.url('example-helpers'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-session-id': fabricatedId,
      'mcp-protocol-version': '2025-11-25',
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: {} },
    }),
  });
  assert.equal(response.status, 200);
  await response.body?.cancel();
  const status = gateway.hub.getStatus()['example-helpers'];
  assert.equal(status.adopted, 1);
  assert.equal(status.sessions, 1);
});
