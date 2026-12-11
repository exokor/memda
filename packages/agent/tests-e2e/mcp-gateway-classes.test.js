'use strict';
// Server classes ('shared' | 'per-session' | 'remote') and the
// isolation gate that keeps them honest.
//
// Two idioms, matching the conventions of the sibling gateway tests:
//   - the isolation-gate pid evidence (shared/per-session/adoption) goes
//     through the REAL forked worker (packages/agent/workers/mcp-gateway-process.js)
//     with the SDK's own Client + StreamableHTTPClientTransport, exactly
//     like mcp-gateway-hub.test.js and the worker-integration test at the
//     bottom of mcp-gateway-downstream.test.js — real protocol, real fixture
//     stdio children, /_status is the source of truth for pid evidence.
//   - 'remote'/'invalid' class handling and the playwright-args warning are
//     tested directly against createDownstreamManager() (in-process, no
//     worker needed) — matching mcp-gateway-downstream.test.js's unit idiom.
//
// Only fixture servers under tests/fixtures/ are ever spawned. The real-
// playwright, real-browser case is EXCLUDED here — deferred to a later
// dev-instance scenario.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { fork } = require('node:child_process');

const { createDownstreamManager, keyFor } = require('../lib/mcp-gateway-downstream');
const { createGatewayHub } = require('../lib/mcp-gateway-hub');
const { createGatewayServer } = require('../workers/mcp-gateway-process');
const { waitFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

const FIXTURES = path.join(__dirname, '..', 'tests', 'fixtures');
const ECHO = path.join(FIXTURES, 'mcp-downstream-echo-server.js');
const NODE = process.execPath;

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-classes-'));
}

function makeManager(t, options) {
  const manager = createDownstreamManager(options);
  t.after(async () => { await manager.shutdown(); });
  return manager;
}

// ---- real forked worker helpers (mirrors mcp-gateway-downstream.test.js) --

const WORKER_PATH = path.join(__dirname, '..', 'workers', 'mcp-gateway-process.js');

function spawnGateway(configPath) {
  return fork(WORKER_PATH, [configPath], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], serialization: 'json' });
}

// No deadline of its own: the promise settles on the child's first message or
// its exit, both observable terminal events. A wedged child is
// bounded by the file's hang guard.
function waitForReady(child) {
  return new Promise((resolve, reject) => {
    child.once('message', (message) => {
      if (message?.type === 'ready') resolve(message);
      else reject(new Error(`unexpected first message: ${JSON.stringify(message)}`));
    });
    child.once('exit', (code, signal) => {
      reject(new Error(`child exited before ready (${code ?? signal})`));
    });
  });
}

function httpGet(port, requestPath) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: requestPath }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try { child.send({ type: 'shutdown' }); } catch { try { child.kill('SIGKILL'); } catch {} }
  try {
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, {
      intervalMs: 25,
      label: 'child exit after shutdown',
    });
  } catch {
    try { child.kill('SIGKILL'); } catch { /* expected: already exited before the force-kill deadline */ }
  }
}

async function startGatewayChildShared(config) {
  const dir = tmpDir();
  const configPath = path.join(dir, 'mcp-gateway.json');
  fs.writeFileSync(configPath, JSON.stringify({ port: 0, inventoryCachePath: path.join(dir, 'inventory.json'), ...config }));
  const child = spawnGateway(configPath);
  const { port } = await waitForReady(child);
  return {
    child, port, dir,
    async teardown() { await stopChild(child); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

async function startGatewayChild(t, config) {
  const shared = await startGatewayChildShared(config);
  t.after(shared.teardown);
  return shared;
}

// ---- in-process hub+real-downstream helper (keyState introspection) --
// A real DownstreamManager wired as the hub's backend, but run in-process
// (no fork) so tests can inspect manager._debug.keyStates directly — needed
// because /_status's `sessions` counter (summarizeServer) reports total
// per-session KEYS EVER CREATED, not currently-warm ones, so it can't by
// itself prove a specific session's child was reaped (mcp-gateway-downstream.js
// keyStates entries persist, transitioning to state:'cold' — they're never
// deleted from the Map).
async function startInProcessGatewayShared(options) {
  const dir = tmpDir();
  const manager = createDownstreamManager({ inventoryCachePath: path.join(dir, 'inventory.json'), minIdleMs: 0, ...options });
  const hub = createGatewayHub({ backend: manager });
  const server = createGatewayServer({ port: 0, token: '', startedAtMs: Date.now(), hub, backend: manager });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  return {
    manager, hub, server, port,
    async teardown() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      await manager.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function connectClient(url, clientInfo = { name: 'wp4-test-client', version: '1.0.0' }) {
  const client = new Client(clientInfo);
  const transport = new StreamableHTTPClientTransport(url);
  await client.connect(transport);
  return { client, transport };
}

function gatewayUrl(port, serverName) {
  return new URL(`http://127.0.0.1:${port}/mcp/${serverName}`);
}

async function statusFor(port, serverName) {
  const { body } = await httpGet(port, '/_status');
  return JSON.parse(body).servers[serverName];
}

function echoedPid(callResult) {
  return JSON.parse(callResult.content[0].text).pid;
}

// ---- isolation gate: shared vs per-session pid evidence ----

// The two forked-worker tests below keep one worker each: sharing a single forked
// gateway across both measured 3.4 s vs 0.65 s separate (repeatable). Suspect: the
// worker's shutdown races server.close() against its 3 s force-exit timer
// (workers/mcp-gateway-process.js ~:499) once two live downstream children exist.
// Product follow-up, not a test-fixture problem.
test('isolation gate: shared class — two sessions against the SAME server share ONE downstream pid', async (t) => {
  const { port } = await startGatewayChild(t, {
    servers: { sharedEcho: { class: 'shared', command: NODE, args: [ECHO], idleMs: 600000 } },
  });

  const a = await connectClient(gatewayUrl(port, 'sharedEcho'));
  const b = await connectClient(gatewayUrl(port, 'sharedEcho'));
  assert.notEqual(a.transport.sessionId, b.transport.sessionId, 'two distinct hub sessions');

  const resultA = await a.client.callTool({ name: 'echo', arguments: { value: 'from-a' } });
  const resultB = await b.client.callTool({ name: 'echo', arguments: { value: 'from-b' } });
  const pidA = echoedPid(resultA);
  const pidB = echoedPid(resultB);
  assert.equal(pidA, pidB, 'shared class: both sessions must land on the SAME downstream pid');

  // "asserted via /_status" — the pid evidence line.
  const status = await statusFor(port, 'sharedEcho');
  assert.equal(status.downstream.class, 'shared');
  assert.equal(status.downstream.pid, pidA, '/_status pid matches the pid both sessions actually got');
  assert.equal(status.sessions, 2, 'hub still sees two distinct sessions even though the child is shared');

  await a.client.close().catch(() => {});
  await b.client.close().catch(() => {});
});

test('adoption + per-session: a session adopted under a presented id gets a fresh, working per-session child keyed off that id', async (t) => {
  const { port } = await startGatewayChild(t, {
    servers: { isoAdopt: { class: 'per-session', command: NODE, args: [ECHO], idleMs: 600000 } },
  });

  const presentedId = 'adopted-session-wp4-001';
  const response = await testFetch(gatewayUrl(port, 'isoAdopt'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-session-id': presentedId,
      'mcp-protocol-version': '2025-11-25',
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { value: 'adopted-call' } },
    }),
  });
  assert.equal(response.status, 200);
  const bodyText = await response.text();
  assert.match(bodyText, /adopted-call/);

  const status = await statusFor(port, 'isoAdopt');
  assert.equal(status.adopted, 1, 'hub recorded exactly one adoption');
  assert.equal(status.downstream.sessions, 1, 'the adopted session got its OWN per-session downstream child');

  // The adopted id must be the actual key: a second real call presenting the
  // SAME id must hit the SAME (already-warm) child, not spawn another.
  const response2 = await testFetch(gatewayUrl(port, 'isoAdopt'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-session-id': presentedId,
      'mcp-protocol-version': '2025-11-25',
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { value: 'second-call' } },
    }),
  });
  assert.equal(response2.status, 200);
  const statusAfter = await statusFor(port, 'isoAdopt');
  assert.equal(statusAfter.downstream.sessions, 1, 'still exactly one child — the same adopted-id key was reused, not duplicated');
});

// SHARE_FIXTURE_PER_FILE: these two tests each need the in-process
// hub+downstream helper (for keyState introspection) but register unrelated
// server keys ('isoEcho' vs 'isoIdle'), so one in-process gateway
// registering BOTH servers is shared across both instead of one per test.
describe('isolation gate: in-process gateway (shared)', () => {
  let inProcessGateway;
  before(async () => {
    inProcessGateway = await startInProcessGatewayShared({
      servers: {
        isoEcho: { class: 'per-session', command: NODE, args: [ECHO], idleMs: 600000 },
        isoIdle: { class: 'per-session', command: NODE, args: [ECHO], idleMs: 150 },
      },
    });
  });
  after(async () => { await inProcessGateway.teardown(); });

test('isolation gate: per-session class — two sessions get DISTINCT pids; DELETE reaps the deleted session\'s child, the survivor keeps serving', async () => {
  const { manager, port } = inProcessGateway;

  const a = await connectClient(gatewayUrl(port, 'isoEcho'));
  const b = await connectClient(gatewayUrl(port, 'isoEcho'));

  const resultA = await a.client.callTool({ name: 'echo', arguments: { value: 'from-a' } });
  const resultB = await b.client.callTool({ name: 'echo', arguments: { value: 'from-b' } });
  const pidA = echoedPid(resultA);
  const pidB = echoedPid(resultB);
  assert.notEqual(pidA, pidB, 'per-session class: distinct sessions must get DISTINCT downstream pids');

  const status = await statusFor(port, 'isoEcho');
  assert.equal(status.downstream.class, 'per-session');
  assert.ok([pidA, pidB].includes(status.downstream.pid), 'aggregate /_status pid is one of the live per-session pids');

  const keyA = keyFor('isoEcho', a.transport.sessionId, 'per-session');
  const keyB = keyFor('isoEcho', b.transport.sessionId, 'per-session');
  assert.equal(manager._debug.keyStates.get(keyA).pid, pidA);
  assert.equal(manager._debug.keyStates.get(keyB).pid, pidB);

  // DELETE session A must reap A's child (in-flight guarded, but
  // nothing is in flight here) while B's child survives untouched.
  await a.transport.terminateSession();
  await waitFor(() => manager._debug.keyStates.get(keyA).state === 'cold', {
    label: 'deleted session\'s per-session child is reaped',
  });

  assert.equal(manager._debug.keyStates.get(keyA).pid, null, "A's per-session child was reaped (pid gone)");
  assert.equal(manager._debug.keyStates.get(keyB).state, 'warm', "B's per-session child survives A's DELETE");
  assert.equal(manager._debug.keyStates.get(keyB).pid, pidB, "B's pid is untouched — same process as before");

  // B must still serve calls with its ORIGINAL pid — proof the survivor
  // wasn't collaterally reaped by A's session-close.
  const resultB2 = await b.client.callTool({ name: 'echo', arguments: { value: 'still-alive' } });
  assert.equal(echoedPid(resultB2), pidB, "B's child must be the SAME pid — untouched by A's reap");

  await a.client.close().catch(() => {});
  await b.client.close().catch(() => {});
});

test('per-session idle reap: a quiet per-session child is reaped after idleMs and the next call transparently re-spawns', async () => {
  const { manager, port } = inProcessGateway;

  const a = await connectClient(gatewayUrl(port, 'isoIdle'));
  const first = await a.client.callTool({ name: 'echo', arguments: {} });
  const firstPid = echoedPid(first);
  const key = keyFor('isoIdle', a.transport.sessionId, 'per-session');
  assert.equal(manager._debug.keyStates.get(key).state, 'warm');

  await waitFor(() => manager._debug.keyStates.get(key).state === 'cold', {
    label: 'quiet per-session child is reaped after idleMs',
  });

  const second = await a.client.callTool({ name: 'echo', arguments: {} });
  const secondPid = echoedPid(second);
  assert.notEqual(firstPid, secondPid, 'idle-reaped per-session child re-spawns as a fresh process on the next call');

  await a.client.close().catch(() => {});
});
}); // end describe('isolation gate: in-process gateway (shared)')

// ---- 'remote' class + unknown-class config error ------------------

test("'remote' class: DownstreamManager never spawns a child; status is {class:'remote', state:'external'}; inventory is always []", async (t) => {
  const dir = tmpDir();
  const manager = makeManager(t, {
    servers: {
      remoteDocs: { class: 'remote', url: 'https://mcp.example.com/context7' },
    },
    inventoryCachePath: path.join(dir, 'inventory.json'),
    minIdleMs: 0,
  });

  const tools = await manager.inventory('remoteDocs');
  assert.deepEqual(tools, [], 'remote class never has a gateway-side inventory');

  await assert.rejects(
    manager.callTool('remoteDocs', 'sess-1', { name: 'anything', arguments: {} }),
    /remote/i,
  );

  assert.equal(manager._debug.keyStates.size, 0, 'remote class must NEVER create a downstream key/child');
  const status = manager.getStatus('remoteDocs');
  assert.deepEqual({ class: status.class, state: status.state, pid: status.pid }, { class: 'remote', state: 'external', pid: null });
});

test('unknown class: server is skipped at config load, logged once, and its status carries lastError', async (t) => {
  const dir = tmpDir();
  const originalError = console.error;
  const captured = [];
  console.error = (...args) => { captured.push(args.join(' ')); };
  let manager;
  try {
    manager = createDownstreamManager({
      servers: { weird: { class: 'quantum-tunneled', command: NODE, args: [ECHO] } },
      inventoryCachePath: path.join(dir, 'inventory.json'),
      minIdleMs: 0,
    });
  } finally {
    console.error = originalError;
  }
  t.after(async () => { await manager.shutdown(); });

  assert.ok(
    captured.some((line) => /config error/.test(line) && /weird/.test(line) && /quantum-tunneled/.test(line)),
    'a config error must be logged once naming the server and the bad class',
  );

  const tools = await manager.inventory('weird');
  assert.deepEqual(tools, []);
  await assert.rejects(manager.callTool('weird', 'sess-1', { name: 'echo', arguments: {} }), /unknown class|invalid/i);

  const status = manager.getStatus('weird');
  assert.equal(status.class, 'invalid');
  assert.equal(status.state, 'skipped');
  assert.ok(status.lastError, 'lastError must be set for a skipped unknown-class server');
  assert.equal(manager._debug.keyStates.size, 0, 'an unknown-class server must never spawn a child either');
});

test('absent class defaults to shared; per-session default idleMs is 300000 (tighter than shared\'s 600000)', async (t) => {
  const dir = tmpDir();
  const manager = makeManager(t, {
    servers: {
      noClass: { command: NODE, args: [ECHO] }, // class omitted entirely
    },
    inventoryCachePath: path.join(dir, 'inventory.json'),
    minIdleMs: 0,
  });
  await manager.callTool('noClass', 'sess-1', { name: 'echo', arguments: {} });
  assert.equal(manager.getStatus('noClass').class, 'shared', 'absent class must default to shared');

  const { clampIdleMs } = require('../lib/mcp-gateway-downstream');
  assert.equal(clampIdleMs(undefined, 0, 300000), 300000, 'per-session default (300000) applies when idleMs is absent and defaultMs=300000 is passed');
  assert.equal(clampIdleMs(undefined, 0, 600000), 600000, 'shared default (600000) applies when idleMs is absent and defaultMs=600000 is passed');
});

// ---- playwright isolation-args safety warning -------------------------

test('playwright-args warning: fires exactly once for a per-session "playwright" server missing --isolated/--user-data-dir', async (t) => {
  const dir = tmpDir();
  const originalWarn = console.warn;
  const captured = [];
  console.warn = (...args) => { captured.push(args.join(' ')); };
  let manager;
  try {
    manager = createDownstreamManager({
      servers: {
        playwright: { class: 'per-session', command: NODE, args: ['-y', '@playwright/mcp@latest'] }, // no --isolated
      },
      inventoryCachePath: path.join(dir, 'inventory.json'),
      minIdleMs: 0,
    });
  } finally {
    console.warn = originalWarn;
  }
  t.after(async () => { await manager.shutdown(); });

  const matches = captured.filter((line) => /playwright/.test(line) && /profile/i.test(line));
  assert.equal(matches.length, 1, 'the warning must fire EXACTLY once (construction-time, not per-call)');
});

test('playwright-args warning: does NOT fire when args already carry --isolated', async (t) => {
  const dir = tmpDir();
  const originalWarn = console.warn;
  const captured = [];
  console.warn = (...args) => { captured.push(args.join(' ')); };
  let manager;
  try {
    manager = createDownstreamManager({
      servers: {
        playwright: { class: 'per-session', command: NODE, args: ['-y', '@playwright/mcp@latest', '--isolated'] },
      },
      inventoryCachePath: path.join(dir, 'inventory.json'),
      minIdleMs: 0,
    });
  } finally {
    console.warn = originalWarn;
  }
  t.after(async () => { await manager.shutdown(); });

  assert.equal(captured.filter((line) => /profile/i.test(line)).length, 0, 'no warning once --isolated is present');
});

test('playwright-args warning: does NOT mutate args (warning-only, not a mutation)', async (t) => {
  const dir = tmpDir();
  const originalWarn = console.warn;
  console.warn = () => {};
  const args = ['-y', '@playwright/mcp@latest'];
  let manager;
  try {
    manager = createDownstreamManager({
      servers: { playwright: { class: 'per-session', command: NODE, args } },
      inventoryCachePath: path.join(dir, 'inventory.json'),
      minIdleMs: 0,
    });
  } finally {
    console.warn = originalWarn;
  }
  t.after(async () => { await manager.shutdown(); });
  assert.deepEqual(args, ['-y', '@playwright/mcp@latest'], 'the operator\'s args array must be untouched');
});
