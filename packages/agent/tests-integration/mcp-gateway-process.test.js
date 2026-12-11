'use strict';
// Gateway skeleton
// + supervision only — no MCP protocol yet. Every test binds
// port 0 (OS-assigned ephemeral) and reads the actual port back off the
// 'ready' IPC message; nothing here ever touches 3456/3457/3458.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { fork } = require('node:child_process');
const { waitFor } = require('../../../tools/wait-for');

const WORKER_PATH = path.join(__dirname, '..', 'workers', 'mcp-gateway-process.js');

function writeConfig(dir, config) {
  const configPath = path.join(dir, 'mcp-gateway.json');
  fs.writeFileSync(configPath, JSON.stringify(config));
  return configPath;
}

function spawnGateway(configPath, extraEnv = {}) {
  const child = fork(WORKER_PATH, [configPath], {
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    serialization: 'json',
  });
  return child;
}

// Ready is a terminal IPC event: the child either sends `ready`, sends
// something else, or exits. The wait below is guarded instead — waitFor's own hang
// guard (tools/wait-for.js) bounds a child that does none of the three, so no
// literal deadline is needed here.
async function waitForReady(child) {
  let outcome = null;
  child.once('message', (message) => {
    if (outcome) return;
    outcome = message?.type === 'ready'
      ? { ready: message }
      : { error: new Error(`unexpected first message: ${JSON.stringify(message)}`) };
  });
  child.once('exit', (code, signal) => {
    if (outcome) return;
    outcome = { error: new Error(`child exited before ready (${code ?? signal})`) };
  });
  const settled = await waitFor(() => outcome, { label: 'gateway ready IPC message' });
  if (settled.error) throw settled.error;
  return settled.ready;
}

function httpGet(port, requestPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: requestPath, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({
          status: res.statusCode,
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      },
    );
    req.on('error', reject);
  });
}

// Raw JSON-RPC POST against /mcp/<serverName> on the real forked
// worker — used to prove the actual production router wiring (Origin/bearer
// checks -> hub.handleRequest) works end to end, not just the in-process hub
// (see mcp-gateway-hub.test.js for the SDK-Client-driven protocol coverage).
function httpPostJson(port, requestPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: requestPath,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'content-length': Buffer.byteLength(payload),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      },
    );
    req.on('error', reject);
    req.end(payload);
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

// SHARE_FIXTURE_PER_FILE: these four tests all boot the SAME bare
// `{port:0}` config and only ever READ from it (no shutdown, no auth/backend
// config differences) — safe to share one forked worker across all four
// instead of forking one per test. The other tests below (bearer token,
// shutdown, second-instance-same-port, backendModule x2) each exercise a
// DIFFERENT boot config or destroy the worker, so they keep their own boot.
describe('bare {port:0} worker (shared boot)', () => {
  let shared;
  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-'));
    const configPath = writeConfig(dir, { port: 0 });
    const child = spawnGateway(configPath);
    const { port } = await waitForReady(child);
    shared = { dir, child, port };
  });
  after(async () => {
    await stopChild(shared.child);
    fs.rmSync(shared.dir, { recursive: true, force: true });
  });

test('ready IPC message carries the actual bound port (port 0 requested)', async () => {
  assert.equal(typeof shared.port, 'number');
  assert.ok(shared.port > 0, 'bound port must be a real assigned port, not 0');
});

test('/_healthz returns 200 "ok"', async () => {
  const res = await httpGet(shared.port, '/_healthz');
  assert.equal(res.status, 200);
  assert.equal(res.body, 'ok');
});

test('/_status returns the documented shape', async () => {
  const res = await httpGet(shared.port, '/_status');
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(typeof body.pid, 'number');
  assert.equal(typeof body.uptimeMs, 'number');
  assert.equal(body.port, shared.port);
  assert.deepEqual(body.servers, {});
});

test('unknown routes 404 with JSON', async () => {
  const res = await httpGet(shared.port, '/not-a-real-route');
  assert.equal(res.status, 404);
  assert.deepEqual(JSON.parse(res.body), { error: 'Not found' });
});

test('Origin validation: evil origin 403s, absent/localhost origins are served', async () => {
  const { port } = shared;
  const evil = await httpGet(port, '/_healthz', { Origin: 'https://evil.example.com' });
  assert.equal(evil.status, 403);

  const absent = await httpGet(port, '/_healthz');
  assert.equal(absent.status, 200);

  const localhost = await httpGet(port, '/_healthz', { Origin: `http://localhost:${port}` });
  assert.equal(localhost.status, 200);

  const loopback = await httpGet(port, '/_healthz', { Origin: 'http://127.0.0.1:9999' });
  assert.equal(loopback.status, 200);
});
}); // end describe('bare {port:0} worker (shared boot)')

test('GUARD: origin check removed would let the evil-origin test fail', () => {
  // Demonstrates the guard is load-bearing without patching the running
  // worker: `isAllowedOrigin` is the sole gate. If it always returned true
  // (i.e. no origin check at all), the middleware's 403 branch is
  // unreachable — this asserts the CURRENT implementation is what makes
  // that branch reachable/correct, not just present.
  const { isAllowedOrigin } = require('../workers/mcp-gateway-process');
  assert.equal(isAllowedOrigin('https://evil.example.com'), false);
  assert.equal(isAllowedOrigin(undefined), true);
  assert.equal(isAllowedOrigin('http://localhost:3458'), true);
  assert.equal(isAllowedOrigin('http://127.0.0.1:1'), true);
  // The failing-without-fix demonstration: a naive "always allow" stub
  // (what you'd get if the check were deleted) would pass none of the
  // negative assertions above except by accident.
  const alwaysAllow = () => true;
  assert.notEqual(alwaysAllow('https://evil.example.com'), isAllowedOrigin('https://evil.example.com'));
});

test('bearer token: 401 without/wrong token, 200 with correct token; /_healthz stays public', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-'));
  const configPath = writeConfig(dir, { port: 0 });
  const child = spawnGateway(configPath, { MEMDA_MCP_GATEWAY_TOKEN: 'sekret' });
  t.after(async () => { await stopChild(child); fs.rmSync(dir, { recursive: true, force: true }); });
  const { port } = await waitForReady(child);

  const noAuth = await httpGet(port, '/_status');
  assert.equal(noAuth.status, 401);

  const wrongAuth = await httpGet(port, '/_status', { Authorization: 'Bearer nope' });
  assert.equal(wrongAuth.status, 401);

  const rightAuth = await httpGet(port, '/_status', { Authorization: 'Bearer sekret' });
  assert.equal(rightAuth.status, 200);

  // /_healthz is exempt from bearer auth (used for cheap liveness
  // probes that shouldn't need the token).
  const healthzNoAuth = await httpGet(port, '/_healthz');
  assert.equal(healthzNoAuth.status, 200);
});

test('shutdown IPC message closes the server and exits cleanly', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-'));
  const configPath = writeConfig(dir, { port: 0 });
  const child = spawnGateway(configPath);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await waitForReady(child);

  const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  child.send({ type: 'shutdown' });
  const { code } = await exitPromise;
  assert.equal(code, 0);
});

test('a second instance bound to the SAME port exits non-zero with a loud message (no port hopping)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-'));
  const firstConfig = writeConfig(dir, { port: 0 });
  const first = spawnGateway(firstConfig);
  t.after(async () => { await stopChild(first); fs.rmSync(dir, { recursive: true, force: true }); });
  const { port } = await waitForReady(first);

  const secondConfig = writeConfig(dir, { port });
  const second = spawnGateway(secondConfig);
  let stderr = '';
  second.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

  let secondExitCode = null;
  second.once('exit', (code) => { secondExitCode = code; });
  await waitFor(() => secondExitCode !== null, { intervalMs: 25, label: 'second instance exit' });
  const exitCode = secondExitCode;
  assert.notEqual(exitCode, 0);
  assert.match(stderr, /MEMDA_MCP_GATEWAY_PORT/);
});

// The real forked worker, wired to a fixture backend via the
// `backendModule` config field (loadBackend()). Protocol-level coverage
// (sessions, adoption, list_changed, concurrency) lives in
// mcp-gateway-hub.test.js against the in-process hub; these two prove the
// actual production process — Origin/bearer gate -> router -> hub — carries
// a real request through end to end, using raw JSON-RPC POSTs (no SDK
// client needed for a single round trip).
test('the real forked worker serves /mcp/<serverName> via a configured backendModule', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-'));
  const backendModulePath = path.join(__dirname, '..', 'tests', 'fixtures', 'mcp-gateway-stub-backend.js');
  const configPath = writeConfig(dir, { port: 0, backendModule: backendModulePath });
  const child = spawnGateway(configPath);
  t.after(async () => { await stopChild(child); fs.rmSync(dir, { recursive: true, force: true }); });
  const { port } = await waitForReady(child);

  const initResponse = await httpPostJson(port, '/mcp/context7', {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'process-test', version: '1.0.0' } },
  });
  assert.equal(initResponse.status, 200);
  const sessionId = initResponse.headers['mcp-session-id'];
  assert.ok(sessionId, 'the worker must mint and return a session id');

  const callResponse = await httpPostJson(port, '/mcp/context7', {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { value: 'through-the-real-worker' } },
  }, { 'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-11-25' });
  assert.equal(callResponse.status, 200);
  assert.match(callResponse.body, /through-the-real-worker/);
  assert.match(callResponse.body, new RegExp(sessionId));

  const status = await httpGet(port, '/_status');
  const statusBody = JSON.parse(status.body);
  assert.equal(statusBody.servers.context7.sessions, 1);
  assert.equal(statusBody.servers.context7.toolCalls, 1);
});

test('the real forked worker without a configured backend still boots and reports zero tools (no crash)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-'));
  const configPath = writeConfig(dir, { port: 0 });
  const child = spawnGateway(configPath);
  t.after(async () => { await stopChild(child); fs.rmSync(dir, { recursive: true, force: true }); });
  const { port } = await waitForReady(child);

  const initResponse = await httpPostJson(port, '/mcp/codebase-memory-mcp', {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'process-test', version: '1.0.0' } },
  });
  assert.equal(initResponse.status, 200);
  const sessionId = initResponse.headers['mcp-session-id'];

  const listResponse = await httpPostJson(port, '/mcp/codebase-memory-mcp', {
    jsonrpc: '2.0', id: 2, method: 'tools/list',
  }, { 'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-11-25' });
  assert.equal(listResponse.status, 200);
  assert.match(listResponse.body, /"tools":\[\]/);
});
