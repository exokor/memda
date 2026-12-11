'use strict';

// The door MCP shim: `bin/ctm-chrome-mcp.js` — the stdio MCP server,
// driven through the real MCP SDK over a real child process.
// Integration (not unit) because it spawns the shim as a child process and binds a real leased
// loopback port for the stub door (test hygiene H-8 / tools/tier-placement-lint.js). The stub is a
// plain node:http server standing in for CTM's `/api/chrome-door/*` routes; the shim is
// spawned with the pinned node (this test process' own execPath, which the runner resolves through
// tools/node-bin.sh). NEVER ports 3456/3457/3458, never a real CTM, never the owner's Chrome.
//
//   tools/list equals the stub's list; tools/call round-trips a text block AND an image
//          block unchanged; the stub saw X-CTM-Chrome-Token = the token file's content, and no
//          token ever appears on the shim's argv.
//   A door refusal { ok:false, error:{ code, message, origin, fix } } surfaces as a tool
//          error whose text carries the code, the origin and the fix.
//   A token file deleted mid-run -> chrome_token_invalid on the next call; a door that is
//          not there -> chrome_host_unreachable; a changed grant -> notifications/tools/list_changed.
//   --ctm-url outside loopback http exits 2.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { ToolListChangedNotificationSchema } = require('@modelcontextprotocol/sdk/types.js');

const { waitFor } = require('../../../tools/wait-for');
const { pickPort } = require('../tests/helpers/server-fixture');

// The shim is spawned by PATH, never by requiring it (its `main()` guard means a require would not
// start it) — `require.resolve` names the file without spelling the layout (tools/layout-literal-lint.js).
const SHIM = require.resolve('../bin/ctm-chrome-mcp.js');

// The token the stub door should see: the shim's only identity, read from a file.
const TOKEN = 'shim-token-8f1c2b3d';
// A ~40 KiB image, base64 — the shape kept as `{ type:'image', data, mimeType }`.
const IMAGE_B64 = Buffer.alloc(40 * 1024, 0x42).toString('base64');
const IMAGE_BLOCK = { type: 'image', data: IMAGE_B64, mimeType: 'image/png' };
const TEXT_BLOCK = { type: 'text', text: 'the door said hello' };

// The two tool descriptors the stub serves verbatim (name/description/inputSchema/annotations).
const STUB_TOOLS = [
  {
    name: 'take_snapshot',
    description: 'Snapshot the current page',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'navigate_page',
    description: 'Navigate the selected page',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
  },
];

/** A leased loopback port with NOTHING bound to it (pickPort() itself may be listening). */
async function leaseClosedPort() {
  const { port, server } = await pickPort();
  if (server) await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return port;
}

function writeTokenFile(dir, token = TOKEN) {
  const tokenFile = path.join(dir, 'token');
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  return tokenFile;
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

/**
 * The stub door. `state.tools` and `state.call` are mutable so a test can change the
 * grant's list (list_changed) or stage a refusal; `state.requests` records every request so the
 * token header can be asserted.
 */
async function startDoor() {
  const port = await leaseClosedPort();
  const state = {
    tools: STUB_TOOLS.map((tool) => ({ ...tool })),
    requests: [],
    calls: [],
    call: () => ({ ok: true, content: [TEXT_BLOCK, IMAGE_BLOCK] }),
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      state.requests.push({
        method: req.method,
        url: req.url,
        token: req.headers['x-ctm-chrome-token'] === undefined ? null : req.headers['x-ctm-chrome-token'],
      });
      if (req.method === 'GET' && req.url === '/api/chrome-door/tools') {
        sendJson(res, 200, { ok: true, tools: state.tools });
        return;
      }
      if (req.method === 'POST' && req.url === '/api/chrome-door/call') {
        let body = {};
        try {
          body = JSON.parse(raw || '{}');
        } catch {
          sendJson(res, 400, { ok: false, error: { code: 'chrome_arg_refused', message: 'body was not JSON' } });
          return;
        }
        state.calls.push(body);
        sendJson(res, 200, state.call(body));
        return;
      }
      sendJson(res, 404, { ok: false, error: { code: 'chrome_tool_refused', message: 'no such door route' } });
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    state,
    async close() {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Spawn the shim with the pinned node and complete an MCP handshake with it. */
async function connectShim({ ctmUrl, tokenFile, env = {} }) {
  const args = [SHIM, '--token-file', tokenFile, '--ctm-url', ctmUrl];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    env: { ...env },
    stderr: 'pipe',
  });
  const stderr = [];
  if (transport.stderr) transport.stderr.on('data', (chunk) => stderr.push(String(chunk)));
  const client = new Client({ name: 'ctm-chrome-shim-test', version: '1.0.0' });
  await client.connect(transport);
  return {
    client,
    args,
    stderr,
    async close() {
      try {
        await client.close();
      } catch {
        /* expected: the shim may already have exited with its stdin */
      }
    },
  };
}

function toolNames(tools) {
  return tools.map((tool) => tool.name).sort();
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-chrome-shim-'));
}

test('tools/list equals the door list and tools/call round-trips text and image unchanged', async () => {
  const dir = tmpDir();
  const tokenFile = writeTokenFile(dir);
  const door = await startDoor();
  const shim = await connectShim({ ctmUrl: door.url, tokenFile });
  try {
    const listed = await shim.client.listTools();
    assert.deepEqual(listed.tools, door.state.tools, 'the door list is served verbatim');

    const call = await shim.client.callTool({ name: 'take_snapshot', arguments: {} });
    assert.notEqual(call.isError, true, `the call succeeded (${JSON.stringify(call.content)})`);
    assert.deepEqual(call.content, [TEXT_BLOCK, IMAGE_BLOCK], 'text and image blocks arrive unchanged');
    assert.deepEqual(door.state.calls, [{ tool: 'take_snapshot', arguments: {} }], 'the door saw the tool and its arguments');

    assert.ok(
      door.state.requests.length > 0 && door.state.requests.every((request) => request.token === TOKEN),
      `every door request carried X-CTM-Chrome-Token = the token file content (saw ${JSON.stringify(door.state.requests.map((r) => r.token))})`,
    );

    // The secret is never on argv — only the path is.
    const argv = shim.args.join(' ');
    assert.ok(!argv.includes(TOKEN), `the token never appears on the shim argv: ${argv}`);
    assert.ok(argv.includes(tokenFile), 'the shim argv carries the token FILE path');
  } finally {
    await shim.close();
    await door.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a door refusal becomes an MCP tool error carrying code, origin and fix', async () => {
  const dir = tmpDir();
  const tokenFile = writeTokenFile(dir);
  const door = await startDoor();
  door.state.call = () => ({
    ok: false,
    error: { code: 'chrome_origin_required', message: 'page origin is not in the grant', origin: 'https://a.example', fix: 'ask the owner to grant https://a.example' },
  });
  const shim = await connectShim({ ctmUrl: door.url, tokenFile });
  try {
    const call = await shim.client.callTool({ name: 'click', arguments: { pageId: 1 } });
    assert.equal(call.isError, true, 'a door refusal is a tool error, not a protocol error');
    const text = call.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
    assert.match(text, /^chrome_origin_required: /);
    assert.ok(text.includes('page origin is not in the grant'), `message survived: ${text}`);
    assert.ok(text.includes('Origin: https://a.example'), `origin survived: ${text}`);
    assert.ok(text.includes('Fix: ask the owner to grant https://a.example'), `fix survived: ${text}`);
  } finally {
    await shim.close();
    await door.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a token file deleted mid-run answers chrome_token_invalid on the next call', async () => {
  const dir = tmpDir();
  const tokenFile = writeTokenFile(dir);
  const door = await startDoor();
  const shim = await connectShim({ ctmUrl: door.url, tokenFile });
  try {
    const first = await shim.client.callTool({ name: 'take_snapshot', arguments: {} });
    assert.notEqual(first.isError, true, 'the first call succeeds while the token file is there');

    fs.rmSync(tokenFile);
    const second = await shim.client.callTool({ name: 'take_snapshot', arguments: {} });
    assert.equal(second.isError, true, 'the missing token file is a tool error');
    const text = second.content.map((block) => block.text || '').join('\n');
    assert.match(text, /^chrome_token_invalid: /, `the refusal names the code: ${text}`);
  } finally {
    await shim.close();
    await door.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a door that is not listening answers chrome_host_unreachable', async () => {
  const dir = tmpDir();
  const tokenFile = writeTokenFile(dir);
  const deadPort = await leaseClosedPort();
  const shim = await connectShim({ ctmUrl: `http://127.0.0.1:${deadPort}`, tokenFile });
  try {
    const call = await shim.client.callTool({ name: 'take_snapshot', arguments: {} });
    assert.equal(call.isError, true, 'an unreachable host is a tool error');
    const text = call.content.map((block) => block.text || '').join('\n');
    assert.match(text, /^chrome_host_unreachable: /, `the refusal names the code: ${text}`);

    // tools/list never throws either: an unreachable door lists nothing.
    const listed = await shim.client.listTools();
    assert.deepEqual(listed.tools, []);
  } finally {
    await shim.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a changed grant reaches the client as notifications/tools/list_changed', async () => {
  const dir = tmpDir();
  const tokenFile = writeTokenFile(dir);
  const door = await startDoor();
  const shim = await connectShim({
    ctmUrl: door.url,
    tokenFile,
    env: { CTM_CHROME_SHIM_POLL_MS: '60' },
  });
  try {
    let notifications = 0;
    shim.client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      notifications += 1;
    });

    const before = await shim.client.listTools();
    assert.deepEqual(toolNames(before.tools), ['navigate_page', 'take_snapshot']);
    // One poll interval of quiet: the unchanged list must not produce a notification.
    await waitFor(() => door.state.requests.filter((request) => request.method === 'GET').length >= 3, {
      intervalMs: 10,
      label: 'the shim polled the door at least three times',
    });
    assert.equal(notifications, 0, 'an unchanged list produces no notification');

    door.state.tools = [...door.state.tools, {
      name: 'list_console_messages',
      description: 'List console messages',
      inputSchema: { type: 'object', properties: {} },
    }];

    await waitFor(() => notifications >= 1, { intervalMs: 25, label: 'the shim announced the grant change' });
    const after = await shim.client.listTools();
    assert.deepEqual(toolNames(after.tools), ['list_console_messages', 'navigate_page', 'take_snapshot']);
  } finally {
    await shim.close();
    await door.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// The real door behind the shim: a box-lane refusal must not hide the local tools

/**
 * The ORIGINAL bug: the door's box lane refusing `hub_ambiguous` must not hide the local
 * tools. The test mounts the REAL door (lib/api/chrome-door.js) behind a stub http server with its box
 * lane stubbed to that exact refusal and spawns the REAL shim against it — so pre-fix (door returns
 * `{ok:false, error:{code:'chrome_host_unreachable'}}`, shim returns []) `tools/list` is EMPTY and this
 * test fails; post-fix the door composes `{ok:true, tools:[capture_page, browser_status], ownerLane:{…}}`
 * and both tools appear.
 */
test('a box lane refusing hub_ambiguous still serves capture_page + browser_status', async () => {
  const dir = tmpDir();
  const tokenFile = writeTokenFile(dir);
  const chromeDoorApi = require('../lib/api/chrome-door');
  chromeDoorApi._resetForTests();
  chromeDoorApi._resetRegistrationForTests();
  chromeDoorApi.configure({
    tokenStore: { resolve: async (token) => (token === TOKEN ? 'stub-door-session' : null) },
    isHost: () => false,
    resolveHub: async () => ({ ok: true, machine: null }),
    callBridge: async () => ({
      ok: false,
      error: { code: 'hub_ambiguous', message: '2 hubs are connected: A, B — pass machine (an instance id or name) to choose one' },
    }),
  });
  const port = await leaseClosedPort();
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/chrome-door/tools') {
      chromeDoorApi.handleTools(req, res);
      return;
    }
    if (req.method === 'POST' && req.url === '/api/chrome-door/call') {
      chromeDoorApi.handleCall(req, res);
      return;
    }
    sendJson(res, 404, { ok: false, error: { code: 'chrome_tool_refused', message: 'no such door route' } });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const shim = await connectShim({ ctmUrl: `http://127.0.0.1:${port}`, tokenFile });
  try {
    const names = toolNames((await shim.client.listTools()).tools);
    assert.ok(names.includes('capture_page'), `capture_page is listed (saw ${JSON.stringify(names)})`);
    assert.ok(names.includes('browser_status'), `browser_status is listed (saw ${JSON.stringify(names)})`);
    // The owner lane's own refusal reached stderr (one line per distinct code).
    await waitFor(() => shim.stderr.join('').includes('chrome_host_unreachable'), {
      intervalMs: 25,
      label: 'the shim logged the owner lane refusal on stderr',
    });
  } finally {
    await shim.close();
    await new Promise((resolve) => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(resolve);
    });
    chromeDoorApi._resetForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--ctm-url outside loopback http exits 2', () => {
  const dir = tmpDir();
  const tokenFile = writeTokenFile(dir);
  try {
    const result = spawnSync(process.execPath, [SHIM, '--token-file', tokenFile, '--ctm-url', 'http://example.com'], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 2, `exit 2 for a non-loopback url (stderr: ${result.stderr})`);
    assert.match(result.stderr, /loopback/, 'the refusal says why on stderr');
    assert.equal(result.stdout, '', 'nothing but MCP frames on stdout');

    const missing = spawnSync(process.execPath, [SHIM, '--ctm-url', 'http://127.0.0.1:9'], { encoding: 'utf8' });
    assert.equal(missing.status, 2, '--token-file is required');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
