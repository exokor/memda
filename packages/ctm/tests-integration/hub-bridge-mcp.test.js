'use strict';

// The hub-side MCP passthrough — lib/hub-bridge-mcp.js plus the `mcp.list` / `mcp.call` ops.
//
// It is an INTEGRATION test because it binds a real localhost port (the stub MCP server) and performs
// a real MCP handshake over Streamable HTTP (tools/tier-placement-lint.js / test hygiene H-8).
//
//   mcp.list of an allowlisted server lists the stub's `browser_navigate`.
//   mcp.call(playwright, browser_navigate, {url}) returns the URL the stub echoed.
//   Server 'shell' -> mcp_server_not_allowed.
//   A stopped / unresponsive server -> mcp_server_unavailable, bounded by connectTimeoutMs.
//   Tier gating: mcp.list is `read`:
//          without a read grant -> hub_grant_required tier 'read' (a `browser` grant does NOT satisfy
//          it); mcp.call stays `browser`. With the grants both ops run through the real lane.
//   The client is closed after idleMs, and by closeAll().
//
// NEVER the real gateway: the port here is a leased local port and the client is only ever pointed at
// the in-process stub (or at a lease with nothing listening). No real Chrome is launched: only the
// `transport: 'http'` config is exercised, never the `stdio` / chrome-devtools one.

const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');

const { waitFor } = require('../../../tools/wait-for');
const { pickPort } = require('../tests/helpers/server-fixture');
const access = require('../lib/hub-bridge-access');
const hubBridge = require('../lib/hub-bridge');
const hubBridgeMcp = require('../lib/hub-bridge-mcp');
const hubBridgeOps = require('../lib/hub-bridge-ops');

const MACHINE = 'box-instance-mcp';
const MACHINE_NAME = 'Box A';
const CALLER = 'caller-session-mcp';
const STUB_SERVER = 'playwright';

// The unresponsive-server case: the module's connect bound is the SUBJECT there, so the test
// supplies its own short value as an injected dependency (the shipped default is 15 s and is never
// touched). It is named rather than inlined so the case reads as "bounded by the injected bound",
// not as a production timeout shrunk to make a flaky assertion pass.
const UNRESPONSIVE_CONNECT_MS = 400;

let tmpRoot = '';

// ---------------------------------------------------------------------------------------------
// A leased local port with NOTHING bound to it (the probe pickPort() may itself be listening).
// ---------------------------------------------------------------------------------------------
async function leaseClosedPort() {
  const { port, server } = await pickPort();
  if (server) await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return port;
}

/** The in-process stub MCP server: one tool, `browser_navigate`, echoing the url it was given. */
async function startStubServer() {
  const port = await leaseClosedPort();
  const mcp = new McpServer({ name: 'ctm-hub-bridge-stub', version: '1.0.0' });
  // STATE (not stateless): one transport, one session — the same shape the Memda gateway serves.
  mcp.registerTool(
    'browser_navigate',
    { description: 'Navigate the stub browser to a url', inputSchema: { url: z.string() } },
    async (args) => ({ content: [{ type: 'text', text: String((args && args.url) || '') }] }),
  );
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID() });
  await mcp.connect(transport);
  const httpServer = http.createServer((req, res) => {
    transport.handleRequest(req, res).catch(() => {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    });
  });
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, '127.0.0.1', resolve);
  });
  return {
    port,
    url: `http://127.0.0.1:${port}/mcp`,
    async close() {
      // An MCP session holds a long-lived SSE connection open, so `server.close()` alone would wait
      // on it forever. Tear the transport down first, then drop any socket still attached.
      try { await transport.close(); } catch { /* expected: the transport may already be closed */ }
      try { await mcp.close(); } catch { /* expected: the server may already be closed */ }
      if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections();
      await new Promise((resolve) => httpServer.close(resolve));
    },
  };
}

/** A server that ACCEPTS the TCP connection and then never answers — the connect-timeout case. */
async function startBlackHoleServer() {
  const port = await leaseClosedPort();
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    port,
    url: `http://127.0.0.1:${port}/mcp`,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** A minimal fake timer pair so the idle close can be driven without waiting ten minutes. */
function fakeTimers() {
  const pending = new Map();
  let seq = 0;
  return {
    setTimeout(fn) {
      seq += 1;
      pending.set(seq, fn);
      return seq;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    fireAll() {
      const fns = [...pending.values()];
      pending.clear();
      for (const fn of fns) fn();
    },
    get count() {
      return pending.size;
    },
  };
}

/** Point the module at a stub url under one server name. */
function stubConfig(url, name = STUB_SERVER) {
  return () => ({ [name]: { transport: 'http', url } });
}

/** Drive one request through the real hub-bridge dispatcher and return the single response frame. */
async function sendRequest(op, args) {
  const frames = [];
  await hubBridge.handleRequest(
    { machineInstanceId: MACHINE, machineName: MACHINE_NAME, kind: 'control' },
    { type: 'hub-bridge-request', v: 1, rid: `rid-${Math.random().toString(16).slice(2)}`, callerSessionId: CALLER, op, args },
    (frame) => frames.push(frame),
  );
  assert.equal(frames.length, 1, 'exactly one response per rid');
  return frames[0];
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-mcp-'));
});

after(() => {
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(path.join(tmpRoot, access.TRUST_FILE), { force: true });
  fs.rmSync(path.join(tmpRoot, access.AUDIT_FILE), { force: true });
  access._resetForTests();
  access.configure({ dataDir: tmpRoot, now: () => Date.now() });
  hubBridgeMcp._resetForTests();
  hubBridge._resetForTests();
  hubBridge.configure({
    selfIdentity: () => ({ instanceId: 'hub-instance-mcp', displayName: 'Hub One' }),
    getMirrorSessionMachine: (id) => (id === CALLER ? { machineInstanceId: MACHINE, machineName: MACHINE_NAME } : null),
    now: () => Date.now(),
    decide: (request) => access.decide(request),
    audit: (entry) => access.audit(entry),
  });
  hubBridgeOps.registerMcpOps(hubBridge, {});
});

afterEach(async () => {
  await hubBridgeMcp.closeAll();
});

test('mcp.list lists the stub tool and mcp.call returns what it echoed', async () => {
  const stub = await startStubServer();
  hubBridgeMcp.configure({ serverConfigs: stubConfig(stub.url) });
  try {
    const tools = await hubBridgeMcp.listTools(STUB_SERVER);
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, 'browser_navigate');
    assert.equal(typeof tools[0].inputSchema, 'object');
    assert.equal(typeof tools[0].description, 'string');

    const result = await hubBridgeMcp.callTool(STUB_SERVER, 'browser_navigate', { url: 'http://localhost:3456/' });
    assert.equal(result.isError, false);
    assert.equal(result.content[0].text, 'http://localhost:3456/', 'the stub echoed the url back');
  } finally {
    await stub.close();
  }
});

test('the same round-trip works through the real hub-bridge lane (mcp.list / mcp.call)', async () => {
  const stub = await startStubServer();
  hubBridgeMcp.configure({ serverConfigs: stubConfig(stub.url) });
  try {
    // No read grant yet: the lane refuses with the tier the user must approve (listing needs `read`).
    const refused = await sendRequest('mcp.list', { server: STUB_SERVER });
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, 'hub_grant_required');
    assert.equal(refused.error.tier, 'read');
    assert.ok(refused.error.pendingId, 'the refusal names the pending row the toolbar shows');

    // A `browser` grant does NOT satisfy the separate `read` tier (IMPLIES has no edge between them).
    await access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'browser', ttlSec: 3600 });
    const stillRefused = await sendRequest('mcp.list', { server: STUB_SERVER });
    assert.equal(stillRefused.ok, false);
    assert.equal(stillRefused.error.code, 'hub_grant_required');
    assert.equal(stillRefused.error.tier, 'read');

    // The read grant authorizes discovery; the browser grant above authorizes the mcp.call below.
    await access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read', ttlSec: 3600 });
    const listed = await sendRequest('mcp.list', { server: STUB_SERVER });
    assert.equal(listed.ok, true, `mcp.list failed: ${JSON.stringify(listed)}`);
    assert.equal(listed.result.server, STUB_SERVER);
    assert.deepEqual(listed.result.tools.map((tool) => tool.name), ['browser_navigate']);

    const called = await sendRequest('mcp.call', { server: STUB_SERVER, tool: 'browser_navigate', arguments: { url: 'http://localhost:9999/' } });
    assert.equal(called.ok, true, `mcp.call failed: ${JSON.stringify(called)}`);
    assert.equal(called.result.content[0].text, 'http://localhost:9999/');
    assert.equal(called.result.isError, false);

    // `mcp.call` is audited with the sha256 args digest, never the raw args.
    // An EXECUTED `mcp.list` tool-list poll writes
    // NO row. The REFUSALS above DO write
    // a `kind:'refusal'` row, so the executed-op checks below read the rows that are not refusals.
    await access.flushAudit();
    const raw = fs.readFileSync(path.join(tmpRoot, access.AUDIT_FILE), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(raw.filter((row) => row.kind === 'refusal').length, 1, 'the ungranted mcp.list refusal is audited once');
    const executed = raw.filter((row) => row.kind !== 'refusal');
    const ops = executed.map((row) => row.op);
    assert.equal(ops.includes('mcp.list'), false, `an executed mcp.list writes no audit row: ${JSON.stringify(ops)}`);
    assert.ok(ops.includes('mcp.call'), 'mcp.call was audited');
    assert.equal(executed.some((row) => row.tier === 'browser'), true);
  } finally {
    await stub.close();
  }
});

test('an unknown server is mcp_server_not_allowed, before anything connects', async () => {
  hubBridgeMcp.configure({ serverConfigs: stubConfig('http://127.0.0.1:1/mcp') });
  await assert.rejects(
    () => hubBridgeMcp.listTools('shell'),
    (error) => error.code === 'mcp_server_not_allowed' && /shell/.test(error.message),
  );
  await assert.rejects(
    () => hubBridgeMcp.callTool('shell', 'browser_navigate', {}),
    (error) => error.code === 'mcp_server_not_allowed',
  );

  // …and the same refusal crosses the lane as its own code (once a read grant exists — listing needs `read`).
  await access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read', ttlSec: 3600 });
  const frame = await sendRequest('mcp.list', { server: 'shell' });
  assert.equal(frame.ok, false);
  assert.equal(frame.error.code, 'mcp_server_not_allowed');
});

test('a stopped server is mcp_server_unavailable (nothing is listening on the port)', async () => {
  const stub = await startStubServer();
  const url = stub.url;
  await stub.close();
  hubBridgeMcp.configure({ serverConfigs: stubConfig(url) });

  // Nothing is listening, so this is a REFUSED connection — the message must carry the underlying
  // reason, never the connect bound (a timeout here would mean the port silently swallowed the
  // request instead of refusing it). No connectTimeoutMs is injected: the shipped 15 s default
  // never has to elapse, because a refused socket fails immediately.
  await assert.rejects(
    () => hubBridgeMcp.listTools(STUB_SERVER),
    (error) => error.code === 'mcp_server_unavailable'
      && /^playwright: /.test(error.message)
      && !/timed out/.test(error.message),
  );
});

test('an unresponsive server is bounded by connectTimeoutMs, not by the box deadline', async () => {
  const blackHole = await startBlackHoleServer();
  hubBridgeMcp.configure({ serverConfigs: stubConfig(blackHole.url), connectTimeoutMs: UNRESPONSIVE_CONNECT_MS });
  try {
    // The black hole accepts the socket and never answers, so the ONLY thing that can end this call
    // is the injected connect bound — and the message names exactly that bound, which is the proof
    // the failing call was bounded by connectTimeoutMs and not by anything else.
    const bounded = new RegExp(`timed out after ${UNRESPONSIVE_CONNECT_MS} ms`);
    await assert.rejects(
      () => hubBridgeMcp.listTools(STUB_SERVER),
      (error) => error.code === 'mcp_server_unavailable' && bounded.test(error.message),
    );
  } finally {
    await blackHole.close();
  }
});

test('a server that dies after connecting is evicted, so the next call reconnects', async () => {
  const stub = await startStubServer();
  hubBridgeMcp.configure({ serverConfigs: stubConfig(stub.url) });
  assert.equal((await hubBridgeMcp.listTools(STUB_SERVER)).length, 1);
  assert.deepEqual(hubBridgeMcp._openServers(), [STUB_SERVER]);

  await stub.close();
  await assert.rejects(() => hubBridgeMcp.listTools(STUB_SERVER), (error) => error.code === 'mcp_server_unavailable');
  assert.deepEqual(hubBridgeMcp._openServers(), [], 'the dead client is dropped, not reused until the idle close');
});

test('the client is closed after idleMs (an injected timer dep), and by closeAll()', async () => {
  const stub = await startStubServer();
  const timers = fakeTimers();
  hubBridgeMcp.configure({ serverConfigs: stubConfig(stub.url), idleMs: 600000, timers });
  try {
    await hubBridgeMcp.listTools(STUB_SERVER);
    assert.deepEqual(hubBridgeMcp._openServers(), [STUB_SERVER], 'one client is open after the first use');
    assert.equal(timers.count, 1, 'exactly one idle timer is armed');

    timers.fireAll(); // the 10-minute idle window elapses in one step
    await waitFor(() => hubBridgeMcp._openServers().length === 0, { intervalMs: 10, label: 'the idle client closed' });
    assert.deepEqual(hubBridgeMcp._openServers(), [], 'the idle client is gone');
  } finally {
    await stub.close();
  }
});

test('closeAll() closes every open client and is safe to call twice', async () => {
  const stub = await startStubServer();
  hubBridgeMcp.configure({ serverConfigs: stubConfig(stub.url), idleMs: 600000 });
  try {
    await hubBridgeMcp.listTools(STUB_SERVER);
    assert.deepEqual(hubBridgeMcp._openServers(), [STUB_SERVER]);
    await hubBridgeMcp.closeAll();
    assert.deepEqual(hubBridgeMcp._openServers(), [], 'closeAll() closed the client');
    await hubBridgeMcp.closeAll(); // idempotent
  } finally {
    await stub.close();
  }
});

test('the allowlist is a frozen constant, built from MEMDA_MCP_GATEWAY_PORT (default 3458)', () => {
  const byDefault = hubBridgeMcp.serverConfigs({});
  assert.equal(byDefault.playwright.transport, 'http');
  assert.equal(byDefault.playwright.url, 'http://127.0.0.1:3458/mcp/playwright');
  assert.equal(byDefault['chrome-devtools'].transport, 'stdio');
  assert.equal(byDefault['chrome-devtools'].command, 'npx');
  assert.deepEqual([...byDefault['chrome-devtools'].args], ['-y', `chrome-devtools-mcp@${hubBridgeMcp.CHROME_DEVTOOLS_MCP_VERSION}`, '--autoConnect']);
  assert.equal(Object.isFrozen(byDefault), true);
  assert.equal(Object.isFrozen(byDefault.playwright), true);
  assert.equal('shell' in byDefault, false, 'the allowlist has exactly two servers');

  const custom = hubBridgeMcp.serverConfigs({ MEMDA_MCP_GATEWAY_PORT: '4567' });
  assert.equal(custom.playwright.url, 'http://127.0.0.1:4567/mcp/playwright');
  assert.equal(hubBridgeMcp.resolveGatewayPort({ MEMDA_MCP_GATEWAY_PORT: 'nope' }), 3458);
});
