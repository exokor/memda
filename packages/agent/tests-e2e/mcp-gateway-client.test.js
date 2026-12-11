'use strict';
// Supervision
// lifecycle for the MCP gateway sidecar. Follows telemetry-process-client's
// existing test idioms (tmpdir fixture worker scripts, startupTimeoutMs
// override) but exercises the two things that differ from that client:
// auto-restart-with-backoff on unexpected exit, and the MEMDA_MCP_GATEWAY=0
// no-op gate. No process.env mutation at module scope — every test builds
// its own `env` object and passes it to the constructor.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { McpGatewayClient, isGatewayDisabled } = require('../lib/mcp-gateway-client');
const { waitFor } = require('../../../tools/wait-for');

// A fixture worker script that mimics mcp-gateway-process.js's IPC contract
// just enough for lifecycle testing (ready/shutdown), without a real HTTP
// listener — lifecycle tests don't need one.
const FAKE_WORKER_READY = `
process.send({ type: 'ready', port: 0 });
process.on('message', (m) => { if (m && m.type === 'shutdown') process.exit(0); });
setInterval(() => {}, 1000);
`;

const FAKE_WORKER_NEVER_READY = `
setInterval(() => {}, 1000);
`;

// Dies before ever sending 'ready', printing a deps-incomplete
// signature to stderr first — mirrors what a broken `node_modules` install
// looks like when agent.js's require wall fails before boot-preflight's
// clean exit(76) path even gets a chance to run.
const FAKE_WORKER_MISSING_MODULE = `
console.error("Error: Cannot find module 'left-pad'");
console.error("Require stack:");
console.error("- /fake/memda/agent.js");
process.exit(1);
`;

// Becomes ready, then exits on its own shortly after — simulates a crash so
// the client's auto-restart path fires.
const FAKE_WORKER_CRASHES_AFTER_READY = `
process.send({ type: 'ready', port: 0 });
setTimeout(() => process.exit(1), 50);
`;

function writeWorker(dir, name, code) {
  const workerPath = path.join(dir, name);
  fs.writeFileSync(workerPath, code);
  return workerPath;
}

// These pre-existing lifecycle tests use plain `env: {}` and
// don't exercise probe-and-adopt at all — MEMDA_MCP_GATEWAY_SURVIVE: '0'
// keeps them from making a real network probe against the default port
// 3458 before forking (hermetic-on-port-0 requirement; that coverage
// lives in mcp-gateway-survival-soak.test.js and mcp-gateway-orphan-admin.test.js).
test('start() forks the worker and resolves once ready', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-client-'));
  const workerPath = writeWorker(dir, 'worker.js', FAKE_WORKER_READY);
  const client = new McpGatewayClient({ workerPath, env: { MEMDA_MCP_GATEWAY_SURVIVE: '0' } });
  t.after(async () => { await client.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

  await client.start();
  const status = client.status();
  assert.equal(status.running, true);
  assert.ok(status.pid > 0);
});

test('startup timeout: never-ready worker rejects and is killed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-client-'));
  const workerPath = writeWorker(dir, 'worker.js', FAKE_WORKER_NEVER_READY);
  // The startup timeout IS the subject here, and its competitor is one-sided:
  // FAKE_WORKER_NEVER_READY never sends 'ready' and never exits, so only the
  // client's own startup timer can settle start().
  /* timing-keep: one-sided — the fixture worker never sends ready, so no real event can win the race */
  const client = new McpGatewayClient({ workerPath, env: { MEMDA_MCP_GATEWAY_SURVIVE: '0' }, startupTimeoutMs: 100 });
  t.after(async () => { await client.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

  await assert.rejects(client.start(), /did not become ready/);
  assert.equal(client.status().running, false);
});

test('unexpected exit triggers auto-restart with a growing restarts counter', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-client-'));
  const workerPath = writeWorker(dir, 'worker.js', FAKE_WORKER_CRASHES_AFTER_READY);
  const client = new McpGatewayClient({
    workerPath, env: { MEMDA_MCP_GATEWAY_SURVIVE: '0' }, backoffBaseMs: 10, backoffMaxMs: 50,
  });
  t.after(async () => { await client.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

  await client.start();
  // Wait on the asserted state itself (the restarts counter), never on a
  // fixed sleep: the wait is bounded only by the file's hang guard.
  await waitFor(() => client.status().restarts >= 2, { label: 'two auto-restarts recorded' });
  assert.ok(client.status().restarts >= 2, `expected restarts >= 2, got ${client.status().restarts}`);
  assert.ok(client.status().lastError, 'lastError must be recorded');
});

test('stop() prevents further restarts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-client-'));
  const workerPath = writeWorker(dir, 'worker.js', FAKE_WORKER_CRASHES_AFTER_READY);
  const client = new McpGatewayClient({
    workerPath, env: { MEMDA_MCP_GATEWAY_SURVIVE: '0' }, backoffBaseMs: 10, backoffMaxMs: 50,
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  await client.start();
  // Wait for the first restart itself rather than sleeping: the scenario needs
  // at least one crash-and-restart to have happened, and that counter going up
  // is the event (no clock read, no short deadline).
  await waitFor(() => client.status().restarts >= 1, { label: 'first auto-restart after the crash' });
  await client.stop();
  const restartsAtStop = client.status().restarts;
  assert.equal(client.status().running, false);

  // No wait needed here (the real-timers absence rule): proven
  // by mechanism, not by clock — stop() (lib/mcp-gateway-client.js) sets
  // `this.stopped` and only resolves after awaiting the current child's
  // 'exit' event; the client's own exit handler (registered before stop()'s
  // listener, so it runs first on the same event) checks `this.stopped` and
  // returns before ever calling `_scheduleRestart()`. By the time `await
  // client.stop()` above returns, it is therefore already impossible for a
  // new restart to have been scheduled — checking immediately is conclusive.
  assert.equal(client.status().restarts, restartsAtStop, 'stop() must halt the restart loop');
});

test('MEMDA_MCP_GATEWAY=0 makes start() a no-op', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-client-'));
  const workerPath = writeWorker(dir, 'worker.js', FAKE_WORKER_READY);
  const client = new McpGatewayClient({ workerPath, env: { MEMDA_MCP_GATEWAY: '0' } });
  t.after(async () => { await client.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

  await client.start();
  assert.equal(client.status().running, false);
  assert.equal(client.status().pid, null);
});

test('a child that dies before ready with "Cannot find module" on stderr surfaces the module name in the rejection', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-client-'));
  const workerPath = writeWorker(dir, 'worker.js', FAKE_WORKER_MISSING_MODULE);
  const client = new McpGatewayClient({ workerPath, env: { MEMDA_MCP_GATEWAY_SURVIVE: '0' } });
  t.after(async () => { await client.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

  await assert.rejects(client.start(), /exited before ready/);
  const status = client.status();
  assert.ok(status.lastError, 'lastError must be recorded');
  assert.match(status.lastError, /left-pad/, `expected lastError to carry the module name, got: ${status.lastError}`);
});

test('isGatewayDisabled() reads the env knob directly', () => {
  assert.equal(isGatewayDisabled({ MEMDA_MCP_GATEWAY: '0' }), true);
  assert.equal(isGatewayDisabled({ MEMDA_MCP_GATEWAY: '1' }), false);
  assert.equal(isGatewayDisabled({}), false); // default ON
});

test('fetchStatus() returns null when nothing is listening (no throw)', async (t) => {
  const client = new McpGatewayClient({ env: { MEMDA_MCP_GATEWAY_PORT: '1' } });
  const result = await client.fetchStatus();
  assert.equal(result, null);
});

test('fetchStatus() returns the parsed JSON body when the gateway answers', async (t) => {
  const http = require('node:http');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ pid: 123, uptimeMs: 1, port: 0, servers: {} }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const client = new McpGatewayClient({ env: { MEMDA_MCP_GATEWAY_PORT: String(port) } });
  const result = await client.fetchStatus();
  assert.deepEqual(result, { pid: 123, uptimeMs: 1, port: 0, servers: {} });
});
