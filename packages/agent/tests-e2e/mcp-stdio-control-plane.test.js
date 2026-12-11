'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const { MCP_TOOLS } = require('../mcp-contract');
// The ONE shared protocol leaf owns the initialize
// guidance. This file asserts the ACTUAL stdio proxy process serves that exact
// constant, not just the daemon/control-message path.
const { SERVER_INSTRUCTIONS, buildServerInstructions } = require('../mcp-protocol-contract');
const { pickPortNumber } = require('../tests/helpers/reserved-ports');
const script = path.resolve(__dirname, '..', 'bin', 'memda-mcp-stdio.js');
const temporaryDirectories = [];

function temporaryDirectory(prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function startStdio(port, extraEnv = {}) {
  return spawn(process.execPath, [script], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      HOME: temporaryDirectory('memda-control-home-'),
      MEMDA_DATA_DIR: temporaryDirectory('memda-control-data-'),
      MEMDA_PORT: String(port),
      MEMDA_MCP_PROXY_TIMEOUT_MS: '1000',
      MEMDA_MCP_SELF_HEAL: '0',
      MEMDA_NOTIFICATIONS: '0',
      // Initialize now probes CTM's hub-bridge status for this session. Point the
      // proxy at no CTM at all, so the file never touches a developer's real CTM on 3456 and every
      // session here takes the "unreachable CTM lists the tools" path, deterministically.
      MEMDA_CTM_API: '0',
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function collectResponses(child) {
  let stdout = '';
  let stderr = '';
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    const lines = stdout.split('\n');
    stdout = lines.pop() || '';
    for (const line of lines) {
      const message = JSON.parse(line);
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      waiter.resolve(message);
    }
  });
  return {
    // A per-request ceiling exists only to name a hung child; the file-level
    // timeout is the real budget, so this sits far above any host-load scenario.
    request(message, timeoutMs = 60_000) {
      const startedAt = performance.now();
      const response = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(message.id);
          reject(new Error(`stdio control request ${message.method} timed out; stderr=${stderr}`));
        }, timeoutMs);
        pending.set(message.id, {
          resolve(value) { clearTimeout(timer); resolve({ value, elapsedMs: performance.now() - startedAt }); },
        });
      });
      child.stdin.write(`${JSON.stringify(message)}\n`);
      return response;
    },
    stderr() { return stderr; },
  };
}

async function closeChild(child) {
  child.stdin.end();
  await once(child, 'exit');
}

test.after(() => {
  while (temporaryDirectories.length) {
    fs.rmSync(temporaryDirectories.pop(), { recursive: true, force: true });
  }
});

test('serves the complete control plane locally while the daemon accepts TCP but never responds', async () => {
  let connections = 0;
  const sockets = new Set();
  const blackhole = net.createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  });
  await new Promise((resolve, reject) => {
    blackhole.once('error', reject);
    blackhole.listen(0, '127.0.0.1', resolve);
  });
  const child = startStdio(blackhole.address().port);
  const transport = collectResponses(child);
  try {
    const initialize = await transport.request({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'blackhole-test', version: '1' } },
    });
    assert.equal(initialize.value.result.protocolVersion, '2025-06-18');
    // The stdio proxy is the ONE transport that advertises tools.listChanged --
    // it is the one that can push notifications/tools/list_changed on stdout. The daemon does not
    // (HTTP /mcp has no stream); that half is asserted in tests/hub-bridge-tool.test.js.
    assert.equal(initialize.value.result.capabilities.tools.listChanged, true,
      'the real stdio proxy advertises list_changed');
    // A black-holed daemon never answers the bounded guidance read, so
    // the proxy fails open to 'on' and serves the shared leaf plus the exploration hand-off block.
    assert.equal(initialize.value.result.instructions, buildServerInstructions({ explore: 'on' }),
      'the real stdio initialize must carry the shared protocol-leaf instructions verbatim (fail-open explore guidance)');
    assert.ok(typeof SERVER_INSTRUCTIONS === 'string' && SERVER_INSTRUCTIONS.length > 200,
      'the shared leaf carries substantive guidance, not a stub');
    // Structural proof (not a wall-clock budget): `connections` is the daemon's own accept
    // counter. `initialize` performs exactly ONE bounded (1500 ms, fail-open) read of
    // the explore cell; every later control-plane request must leave the counter where it is,
    // so none of them waited on the daemon -- the same property a "took Nms" budget was trying
    // to approximate, but load-independent.
    assert.equal(connections, 1, 'initialize performs exactly one bounded guidance read');

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    const methods = [
      ['ping', null],
      ['tools/list', 'tools'],
      ['resources/list', 'resources'],
      ['resources/templates/list', 'resourceTemplates'],
      ['prompts/list', 'prompts'],
    ];
    for (let index = 0; index < methods.length; index += 1) {
      const [method, key] = methods[index];
      const response = await transport.request({ jsonrpc: '2.0', id: index + 2, method, params: {} });
      assert.equal(connections, 1, `${method} must not contact the daemon`);
      if (key) assert.ok(Array.isArray(response.value.result[key]));
    }

    const listed = await transport.request({ jsonrpc: '2.0', id: 20, method: 'tools/list', params: {} });
    assert.deepEqual(listed.value.result.tools, MCP_TOOLS);
    assert.equal(connections, 1, 'control-plane requests must not contact the daemon');
  } finally {
    await closeChild(child);
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => blackhole.close(resolve));
  }
});

test('finishes the final request before exiting when stdin ends without a newline', async () => {
  const child = startStdio(1);
  const request = {
    jsonrpc: '2.0', id: 91, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'eof-test', version: '1' } },
  };
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });

  child.stdin.end(JSON.stringify(request));
  const [code] = await once(child, 'exit');

  assert.equal(code, 0);
  const response = JSON.parse(stdout.trim());
  assert.equal(response.id, request.id);
  assert.equal(response.result.serverInfo.name, 'memda');
});

test('twenty simultaneous stdio clients all initialize from the local control plane', async () => {
  // Nothing ever listens on `port` -- it just needs to be a number the 20
  // children can be pointed at before they spawn. Lease it instead of
  // bind-then-close.
  //
  // This used to compare the 20 children's max initialize wall time against a
  // bare-Node baseline (250 ms absolute, or baseline + 100 ms). Both bounds are
  // host-load dependent by construction (20 concurrent Node boots on a busy
  // 16-core host took 286-310 ms with nothing wrong). The property that
  // matters is structural: with no daemon to reach, every one of the 20
  // concurrent clients is still answered by the local control plane, none is
  // starved by its siblings, and none is routed anywhere else.
  const port = await pickPortNumber();

  const clients = Array.from({ length: 20 }, () => {
    const child = startStdio(port);
    return { child, transport: collectResponses(child) };
  });
  try {
    const results = await Promise.all(clients.map(({ transport }, index) => transport.request({
      jsonrpc: '2.0', id: index + 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'concurrent-test', version: '1' } },
    })));
    assert.equal(results.length, 20);
    results.forEach((result, index) => {
      assert.equal(result.value.id, index + 1, 'each client gets its own response');
      assert.equal(result.value.result.serverInfo.name, 'memda');
      assert.equal(result.value.result.protocolVersion, '2025-06-18');
    });
  } finally {
    await Promise.all(clients.map(({ child }) => closeChild(child)));
  }
});

test('local control-plane kill switch restores full daemon proxy behavior', async () => {
  let requests = 0;
  const daemon = http.createServer((req, res) => {
    requests += 1;
    req.resume();
    req.once('end', () => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 44, result: { proxied: true } });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    });
  });
  await new Promise((resolve, reject) => {
    daemon.once('error', reject);
    daemon.listen(0, '127.0.0.1', resolve);
  });
  const child = startStdio(daemon.address().port, { MEMDA_MCP_LOCAL_CONTROL_PLANE: '0' });
  const transport = collectResponses(child);
  try {
    const response = await transport.request({
      jsonrpc: '2.0', id: 44, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'kill-switch-test', version: '1' } },
    });
    assert.deepEqual(response.value.result, { proxied: true });
    assert.equal(requests, 1);
  } finally {
    await closeChild(child);
    await new Promise((resolve) => daemon.close(resolve));
  }
});

test('unknown future notifications are proxied to the daemon without stdout', async () => {
  let receivedMessage = null;
  let markReceived;
  const received = new Promise((resolve) => { markReceived = resolve; });
  const daemon = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.once('end', () => {
      receivedMessage = JSON.parse(body);
      res.writeHead(202);
      res.end();
      markReceived();
    });
  });
  await new Promise((resolve, reject) => {
    daemon.once('error', reject);
    daemon.listen(0, '127.0.0.1', resolve);
  });
  const child = startStdio(daemon.address().port);
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  try {
    const notification = {
      jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 42 },
    };
    child.stdin.write(`${JSON.stringify(notification)}\n`);
    await received;
    // barrier: the notification has reached the daemon, and the proxy is then
    // reaped, so `stdout` is complete rather than merely "not written yet" — an
    // absence assertion on a finished stream, never on a real delay.
    child.stdin.end();
    await once(child, 'exit');
    assert.deepEqual(receivedMessage, notification);
    assert.equal(stdout, '');
  } finally {
    if (child.exitCode === null && child.signalCode === null) await closeChild(child);
    await new Promise((resolve) => daemon.close(resolve));
  }
});
