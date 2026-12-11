'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const WebSocket = require('ws');
const { WebSocketServer } = WebSocket;

const { createCodexUnixApprovalProxy } = require('../lib/codex-app-server-proxy');

function listen(server, socketPath) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

function openUnixWebSocket(socketPath) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws+unix://${socketPath}:/`);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function nextJson(ws) {
  return new Promise((resolve, reject) => {
    ws.once('message', data => {
      try { resolve(JSON.parse(String(data))); } catch (error) { reject(error); }
    });
    ws.once('error', reject);
  });
}

// Proves byte-identical forwarding — no JSON.parse/stringify round trip that
// could silently reorder keys or normalize whitespace.
function nextRaw(ws) {
  return new Promise((resolve, reject) => {
    ws.once('message', data => resolve(String(data)));
    ws.once('error', reject);
  });
}

async function upstreamServer(socketPath) {
  const server = http.createServer((_, res) => { res.writeHead(426); res.end(); });
  const wss = new WebSocketServer({ server, maxPayload: 1024 * 1024 });
  const connection = new Promise(resolve => wss.once('connection', resolve));
  await listen(server, socketPath);
  return {
    server,
    wss,
    connection,
    async close() {
      for (const ws of wss.clients) ws.close();
      await new Promise(resolve => wss.close(() => server.close(resolve)));
    },
  };
}

test('Unix proxy transparently forwards ordinary JSON-RPC in both directions', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-proxy-'));
  const upstreamPath = path.join(dir, 'upstream.sock');
  const proxyPath = path.join(dir, 'proxy.sock');
  const upstream = await upstreamServer(upstreamPath);
  const proxy = createCodexUnixApprovalProxy({
    socketPath: proxyPath, upstreamSocketPath: upstreamPath, allowedRoot: dir, mode: 'shadow',
  });
  await proxy.start();
  const client = await openUnixWebSocket(proxyPath);
  const serverPeer = await upstream.connection;
  try {
    const upstreamMessage = nextJson(serverPeer);
    client.send(JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'test' } } }));
    assert.deepEqual(await upstreamMessage, { id: 1, method: 'initialize', params: { clientInfo: { name: 'test' } } });

    const clientMessage = nextJson(client);
    serverPeer.send(JSON.stringify({ id: 1, result: { ready: true } }));
    assert.deepEqual(await clientMessage, { id: 1, result: { ready: true } });
    assert.equal(fs.statSync(proxyPath).mode & 0o777, 0o600);
  } finally {
    client.close();
    await proxy.close();
    await upstream.close();
  }
});

test('canary intercepts supported allow, while ask and unknown requests stay native', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-canary-'));
  const upstreamPath = path.join(dir, 'upstream.sock');
  const proxyPath = path.join(dir, 'proxy.sock');
  const upstream = await upstreamServer(upstreamPath);
  const decisions = [];
  const rpcIds = [];
  const proxy = createCodexUnixApprovalProxy({
    socketPath: proxyPath,
    upstreamSocketPath: upstreamPath,
    allowedRoot: dir,
    mode: 'canary',
    decide: async request => {
      rpcIds.push(request.request.rpcId);
      decisions.push(request.request.command);
      return request.request.command === 'npm test' ? 'allow' : 'ask';
    },
  });
  await proxy.start();
  const client = await openUnixWebSocket(proxyPath);
  const serverPeer = await upstream.connection;
  try {
    const autoResponse = nextJson(serverPeer);
    serverPeer.send(JSON.stringify({
      id: 10, method: 'item/commandExecution/requestApproval',
      params: { itemId: 'i10', threadId: 't', turnId: 'u', command: 'npm test' },
    }));
    assert.deepEqual(await autoResponse, { id: 10, result: { decision: 'accept' } });

    const nativeAsk = nextJson(client);
    serverPeer.send(JSON.stringify({
      id: 11, method: 'item/commandExecution/requestApproval',
      params: { itemId: 'i11', threadId: 't', turnId: 'u', command: 'deploy production' },
    }));
    assert.equal((await nativeAsk).id, 11);

    const unknown = nextJson(client);
    serverPeer.send(JSON.stringify({ id: 12, method: 'future/request', params: { v: 1 } }));
    assert.deepEqual(await unknown, { id: 12, method: 'future/request', params: { v: 1 } });
    assert.deepEqual(decisions, ['npm test', 'deploy production']);
    assert.deepEqual(rpcIds, ['10', '11']);
  } finally {
    client.close();
    await proxy.close();
    await upstream.close();
  }
});

// A permissions
// request has no typed {permissions, scope} builder yet — the bridge classifies it
// 'interaction' so this proxy's `kind !== 'interaction'` gate must never let `decide()`
// answer it, even in canary mode. It must be forwarded byte-identical to the ORIGINAL
// frame, never re-serialized and never answered with `{}`.
test('canary never intercepts a permissions request; forwards it byte-identical', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-permissions-'));
  const upstreamPath = path.join(dir, 'upstream.sock');
  const proxyPath = path.join(dir, 'proxy.sock');
  const upstream = await upstreamServer(upstreamPath);
  const decideCalls = [];
  const proxy = createCodexUnixApprovalProxy({
    socketPath: proxyPath,
    upstreamSocketPath: upstreamPath,
    allowedRoot: dir,
    mode: 'canary',
    decide: async request => { decideCalls.push(request); return 'allow'; },
  });
  await proxy.start();
  const client = await openUnixWebSocket(proxyPath);
  const serverPeer = await upstream.connection;
  try {
    const originalFrame = JSON.stringify({
      id: 30, method: 'item/permissions/requestApproval',
      params: { itemId: 'perm-1', threadId: 't', turnId: 'u', reason: 'escape sandbox', requestedPermissions: [{ permission: 'network' }] },
    });
    const forwarded = nextRaw(client);
    serverPeer.send(originalFrame);
    assert.equal(await forwarded, originalFrame);
    assert.deepEqual(decideCalls, []);
  } finally {
    client.close();
    await proxy.close();
    await upstream.close();
  }
});

test('decision failures preserve the native prompt instead of disconnecting the TUI', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-fallback-'));
  const upstreamPath = path.join(dir, 'upstream.sock');
  const proxyPath = path.join(dir, 'proxy.sock');
  const upstream = await upstreamServer(upstreamPath);
  const events = [];
  const proxy = createCodexUnixApprovalProxy({
    socketPath: proxyPath,
    upstreamSocketPath: upstreamPath,
    allowedRoot: dir,
    mode: 'canary',
    decide: async () => { throw Object.assign(new Error('review unavailable'), { code: 'REVIEW_DOWN' }); },
    onEvent: event => events.push(event),
  });
  await proxy.start();
  const client = await openUnixWebSocket(proxyPath);
  const serverPeer = await upstream.connection;
  try {
    const nativePrompt = nextJson(client);
    serverPeer.send(JSON.stringify({
      id: 21, method: 'item/commandExecution/requestApproval',
      params: { itemId: 'i21', threadId: 't', turnId: 'u', command: 'npm test' },
    }));
    assert.equal((await nativePrompt).id, 21);
    assert.ok(events.some(event => event.event === 'approval_decision_unavailable'));

    const stillConnected = nextJson(client);
    serverPeer.send(JSON.stringify({ method: 'item/started', params: { item: { id: 'i22' } } }));
    assert.equal((await stillConnected).method, 'item/started');
  } finally {
    client.close();
    await proxy.close();
    await upstream.close();
  }
});

test('proxy refuses non-absolute, out-of-root, and same-socket configurations', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-invalid-'));
  for (const input of [
    { socketPath: 'relative.sock', upstreamSocketPath: path.join(dir, 'up.sock') },
    { socketPath: path.join(os.tmpdir(), 'outside.sock'), upstreamSocketPath: path.join(dir, 'up.sock') },
    { socketPath: path.join(dir, 'same.sock'), upstreamSocketPath: path.join(dir, 'same.sock') },
  ]) {
    assert.throws(() => createCodexUnixApprovalProxy({ ...input, allowedRoot: dir }), {
      code: 'CTM_CODEX_PROXY_PATH_INVALID',
    });
  }
});

test('proxy rejects a socket parent that escapes allowedRoot through a symlink', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-symlink-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-outside-'));
  const link = path.join(dir, 'link');
  fs.symlinkSync(outside, link, 'dir');
  const upstreamPath = path.join(dir, 'upstream.sock');
  const upstream = await upstreamServer(upstreamPath);
  const proxy = createCodexUnixApprovalProxy({
    socketPath: path.join(link, 'proxy.sock'),
    upstreamSocketPath: upstreamPath,
    allowedRoot: dir,
  });
  try {
    await assert.rejects(proxy.start(), {
      code: 'CTM_CODEX_PROXY_PATH_INVALID',
    });
  } finally {
    await proxy.close();
    await upstream.close();
  }
});
