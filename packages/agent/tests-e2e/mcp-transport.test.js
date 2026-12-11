'use strict';

delete process.env.CTM_PROCESS_ROLE;

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const { waitFor } = require('../../../tools/wait-for');
const { pickPortNumber } = require('../tests/helpers/reserved-ports');

// This PARENT process is a core-transport fixture too, not only the children below: `mcp-server.js`
// enumerates its MCP tool contract at import, so requiring it while a configured voice plugin is
// discoverable would leave the parent's MCP_TOOLS disagreeing with the core contract this file pins
// (and with the MEMDA_NO_PLUGINS=1 children it compares against). The two contract imports are
// therefore deferred into a `before` hook that applies the pin FIRST -- MEMDA_NO_PLUGINS is the
// plugin host's own kill switch (packages/shared/plugin-host/index.js), the same core-surface posture
// tools/capability-census.js uses to read the core MCP_TOOLS -- and the previous value is restored in
// `after`, so this file's posture never leaks into a sibling file sharing the process. Nothing is
// suppressed and no host file changes.
let handleMcpMessage;
let MCP_TOOLS;
let testMemdaMcpStdio;
let originalNoPlugins;

before(() => {
  originalNoPlugins = process.env.MEMDA_NO_PLUGINS;
  process.env.MEMDA_NO_PLUGINS = '1';
  ({ handleMcpMessage, MCP_TOOLS } = require('../mcp-server'));
  ({ testMemdaMcpStdio } = require('../lib/mcp-integration'));
});

after(() => {
  if (originalNoPlugins === undefined) delete process.env.MEMDA_NO_PLUGINS;
  else process.env.MEMDA_NO_PLUGINS = originalNoPlugins;
});

const tmpDirs = [];

// The embedded readonly fallback opens `<MEMDA_DATA_DIR>/memda-brain.db` with
// fileMustExist (brain.initReadonlyDb) -- an empty tmp data dir therefore fails with
// "unable to open database file" before any recycle/hand-off logic runs. Seed a real
// served brain there (template clone, one schema build per process) and release the
// in-process handle so the child owns the file.
function mkServedDataDir(prefix) {
  const dir = mkTmp(prefix);
  const brain = require('../brain');
  const { cloneDb } = require('../tests/helpers/temp-brain-db');
  cloneDb(dir, { name: 'memda-brain.db', brainModule: brain });
  brain.closeDb(true);
  return dir;
}

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

// The response line is the condition and the child's own exit is the terminal
// event, so this wait carries no deadline of its own: the
// hang guard in tools/wait-for.js bounds a child that stays silent.
function readStdioResponse(child, id) {
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (data) => { stderr += data; });
  child.stdout.on('data', (data) => { stdout += data; });
  const deadline = new AbortController();
  child.once('exit', (code, signal) => {
    deadline.abort(new Error(`stdio child exited (${signal ? `signal ${signal}` : `code ${code}`}) before response ${id}`));
  });
  child.once('error', (error) => deadline.abort(error));
  return waitFor(() => {
    for (const line of stdout.split('\n')) {
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id === id) return msg;
    }
    return null;
  }, { label: `stdio response ${id}`, signal: deadline.signal })
    .then((msg) => ({ msg, stderr }), (error) => {
      throw new Error(`No stdio response ${id}; stdout=${stdout}; stderr=${stderr}`, { cause: error });
    });
}

// Every stdio child in this file is a CORE-transport child, so it runs in the core-surface posture
// tools/capability-census.js uses to read the core MCP_TOOLS: MEMDA_NO_PLUGINS=1 is the plugin host's
// own kill switch (packages/shared/plugin-host/index.js). Without it an inherited local plugin is still
// discovered during initialize/tools-list and legitimately warns on stderr when a Memda host
// feature it requires is absent -- warning noise that says nothing about the transport under test,
// and that this file's strict `stderr === ''` assertion would read as a failure. Pinning the
// posture here (never suppressing the warning, never changing the host) keeps this fixture
// measuring the core surface and nothing machine-dependent.
function stdioChildEnv(extra = {}) {
  return { ...process.env, MEMDA_NO_PLUGINS: '1', ...extra };
}

describe('MCP transport-neutral core', () => {
  it('dispatches initialize and tools/list without HTTP objects', async () => {
    const init = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      },
    }, { transport: 'test' });

    assert.equal(init.response.id, 1);
    assert.equal(init.response.result.serverInfo.name, 'memda');
    assert.equal(typeof init.sessionId, 'string');
    assert.ok(init.sessionId.length > 10);

    const list = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    }, { transport: 'test' });

    assert.equal(list.response.id, 2);
    assert.equal(list.response.result.tools.length, MCP_TOOLS.length);
    assert.ok(list.response.result.tools.some(tool => tool.name === 'memda_lookup_context'));
  });

  it('treats notifications as accepted with no JSON-RPC response', async () => {
    const result = await handleMcpMessage({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    }, { transport: 'test' });

    assert.equal(result.status, 202);
    assert.equal(result.notification, true);
    assert.equal(result.response, null);
  });
});

describe('Memda stdio MCP server', () => {
  it('performs initialize and tools/list locally over newline-delimited stdio', async () => {
    const script = path.resolve(__dirname, '..', 'bin', 'memda-mcp-stdio.js');
    const child = spawn(process.execPath, [script], {
      cwd: path.resolve(__dirname, '..'),
      env: stdioChildEnv({
        MEMDA_CTM_API: '0', // hermetic: initialize/tools-list probe CTM's hub-bridge status; never the real CTM
        HOME: mkTmp('memda-mcp-home-'),
        MEMDA_DATA_DIR: mkTmp('memda-mcp-data-'),
        CTM_PROCESS_ROLE: 'ctm-server',
        MEMDA_PORT: '1',
        MEMDA_MCP_EMBEDDED_DB: '1',
        MEMDA_NOTIFICATIONS: '0',
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    const pending = new Map();
    child.stdout.on('data', (data) => {
      stdout += data.toString('utf8');
      const lines = stdout.split('\n');
      stdout = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        const waiter = pending.get(msg.id);
        if (waiter) {
          pending.delete(msg.id);
          waiter.resolve(msg);
        }
      }
    });
    child.stderr.on('data', (data) => { stderr += data.toString('utf8'); });

    async function request(message) {
      const id = message.id;
      let resolvedMsg;
      let settled = false;
      pending.set(id, {
        resolve: (msg) => { resolvedMsg = msg; settled = true; },
      });
      child.stdin.write(`${JSON.stringify(message)}\n`);
      try {
        await waitFor(() => settled, { intervalMs: 25, label: `response ${id}` });
      } catch {
        pending.delete(id);
        throw new Error(`Timed out waiting for response ${id}; stderr=${stderr}`);
      }
      return resolvedMsg;
    }

    const init = await request({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'stdio-test', version: '1.0.0' },
      },
    });
    assert.equal(init.result.serverInfo.name, 'memda');

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);

    const tools = await request({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    });
    assert.ok(tools.result.tools.some(tool => tool.name === 'memda_lookup_context'));

    child.stdin.end();
    const [code] = await once(child, 'exit');
    assert.equal(code, 0, stderr);
    assert.doesNotMatch(stderr, /embedded DB fallback/);
  });

  it('exposes a reusable stdio self-test for provider diagnostics', async () => {
    const result = await testMemdaMcpStdio({
      // Open: production has no "0 = no deadline" for testMemdaMcpStdio (mcp-integration.js opts.timeoutMs || 3000); see the clock-free follow-up
      timeoutMs: 5000,
      env: {
        MEMDA_NO_PLUGINS: '1', // same core-surface posture as every stdio child in this file
        HOME: mkTmp('memda-mcp-selftest-home-'),
        MEMDA_DATA_DIR: mkTmp('memda-mcp-selftest-data-'),
        MEMDA_MCP_EMBEDDED_DB: '1',
        MEMDA_NOTIFICATIONS: '0',
      },
    });

    assert.equal(result.ok, true, result.error || result.stderr);
    assert.equal(result.transport, 'stdio');
    assert.equal(result.server.name, 'memda');
    assert.ok(result.toolCount > 0);
  });

  it('serves normal startup metadata without opening the brain DB when the daemon is unavailable', async () => {
    const script = path.resolve(__dirname, '..', 'bin', 'memda-mcp-stdio.js');
    const dataDir = mkTmp('memda-mcp-proxy-only-data-');
    const child = spawn(process.execPath, [script], {
      cwd: path.resolve(__dirname, '..'),
      env: stdioChildEnv({
        MEMDA_CTM_API: '0', // hermetic: initialize/tools-list probe CTM's hub-bridge status; never the real CTM
        HOME: mkTmp('memda-mcp-proxy-only-home-'),
        MEMDA_DATA_DIR: dataDir,
        MEMDA_PORT: '9',
        MEMDA_MCP_PROXY_TIMEOUT_MS: '250',
        MEMDA_NOTIFICATIONS: '0',
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (data) => { stdout += data; });

    const responsePromise = waitFor(() => stdout.includes('\n'), {
      intervalMs: 25,
      label: 'proxy-only MCP response',
    }).catch(() => {
      throw new Error(`Timed out waiting for proxy-only MCP response; stdout=${stdout}`);
    });

    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 9,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'degraded-startup-test', version: '1.0.0' },
      },
    })}\n`);

    await responsePromise;
    child.stdin.end();
    await once(child, 'exit');

    const line = stdout.trim().split('\n').filter(Boolean)[0];
    const msg = JSON.parse(line);
    assert.equal(msg.id, 9);
    assert.equal(msg.error, undefined);
    assert.equal(msg.result.serverInfo.name, 'memda');
    assert.equal(msg.result.serverInfo.degraded, undefined);
    assert.equal(msg.result.protocolVersion, '2025-06-18');
    // The stdio proxy advertises tools.listChanged; it emits list_changed on hidden -> visible.
    assert.deepEqual(msg.result.capabilities.tools, { listChanged: true });
    assert.deepEqual(msg.result.capabilities.resources, {});
    assert.deepEqual(msg.result.capabilities.prompts, {});
    assert.equal(fs.existsSync(path.join(dataDir, 'memda-brain.db')), false);
  });

  it('exposes the complete immutable tool contract while the daemon is unavailable', async () => {
    const script = path.resolve(__dirname, '..', 'bin', 'memda-mcp-stdio.js');
    const dataDir = mkTmp('memda-mcp-degraded-tools-data-');
    const child = spawn(process.execPath, [script], {
      cwd: path.resolve(__dirname, '..'),
      env: stdioChildEnv({
        MEMDA_CTM_API: '0', // hermetic: initialize/tools-list probe CTM's hub-bridge status; never the real CTM
        HOME: mkTmp('memda-mcp-degraded-tools-home-'),
        MEMDA_DATA_DIR: dataDir,
        MEMDA_PORT: '9',
        MEMDA_MCP_PROXY_TIMEOUT_MS: '250',
        MEMDA_NOTIFICATIONS: '0',
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const pending = readStdioResponse(child, 10);
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/list',
      params: {},
    })}\n`);

    const { msg } = await pending;
    child.stdin.end();
    await once(child, 'exit');

    assert.equal(msg.id, 10);
    assert.equal(msg.error, undefined);
    assert.deepEqual(msg.result.tools, MCP_TOOLS);
    assert.equal(fs.existsSync(path.join(dataDir, 'memda-brain.db')), false);
  });

  it('returns structured Memda daemon health from degraded memory status', async () => {
    const script = path.resolve(__dirname, '..', 'bin', 'memda-mcp-stdio.js');
    const child = spawn(process.execPath, [script], {
      cwd: path.resolve(__dirname, '..'),
      env: stdioChildEnv({
        MEMDA_CTM_API: '0', // hermetic: initialize/tools-list probe CTM's hub-bridge status; never the real CTM
        HOME: mkTmp('memda-mcp-degraded-status-home-'),
        MEMDA_DATA_DIR: mkTmp('memda-mcp-degraded-status-data-'),
        MEMDA_PORT: '9',
        MEMDA_MCP_PROXY_TIMEOUT_MS: '250',
        MEMDA_NOTIFICATIONS: '0',
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const initialized = readStdioResponse(child, 10);
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 10,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'diagnostics-test', version: '1' } },
    })}\n`);
    await initialized;

    const pending = readStdioResponse(child, 11);
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'memda_memory_status', arguments: {} },
    })}\n`);

    const { msg } = await pending;
    child.stdin.end();
    await once(child, 'exit');

    assert.equal(msg.id, 11);
    assert.equal(msg.error, undefined);
    assert.equal(msg.result.structuredContent.ok, false);
    assert.equal(msg.result.structuredContent.mode, 'stdio-degraded');
    assert.equal(msg.result.structuredContent.daemon_ready, false);
    assert.equal(msg.result.structuredContent.code, 'memda_daemon_unavailable');
    assert.ok(msg.result.structuredContent.transport.diagnostics.phases.local_response_built.count >= 1);
    assert.ok(msg.result.structuredContent.transport.diagnostics.phases.completion.count >= 2);
  });

  it('uses per-tool proxy budgets for slow Memda profile calls', async () => {
    const script = path.resolve(__dirname, '..', 'bin', 'memda-mcp-stdio.js');
    const mcpServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const payload = JSON.parse(body || '{}');
        const response = {
          jsonrpc: '2.0',
          id: payload.id,
          result: {
            content: [{ type: 'text', text: '{"ok":true}' }],
            structuredContent: { ok: true, source: 'fake-profile' },
          },
        };
        // Narrowed from 2800ms (the real-timers rule): this
        // only needs to be slow relative to a normal call, comfortably
        // inside memda_user_profile's 30000ms per-tool budget — 220ms proves
        // the same thing (the per-tool budget, not DEFAULT_PROXY_TIMEOUT_MS,
        // governs) without a literal delay > 250ms.
        setTimeout(() => {
          const raw = JSON.stringify(response);
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) });
          res.end(raw);
        }, 220);
      });
    });
    await new Promise((resolve) => mcpServer.listen(0, '127.0.0.1', resolve));
    const memdaPort = mcpServer.address().port;

    const child = spawn(process.execPath, [script], {
      cwd: path.resolve(__dirname, '..'),
      env: stdioChildEnv({
        HOME: mkTmp('memda-mcp-slow-profile-home-'),
        MEMDA_DATA_DIR: mkTmp('memda-mcp-slow-profile-data-'),
        MEMDA_PORT: String(memdaPort),
        MEMDA_NOTIFICATIONS: '0',
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const pending = readStdioResponse(child, 61);
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 61,
      method: 'tools/call',
      params: { name: 'memda_user_profile', arguments: { aspects: ['communication_style'] } },
    })}\n`);

    const { msg } = await pending;
    child.stdin.end();
    await once(child, 'exit');
    await new Promise((resolve) => mcpServer.close(resolve));

    assert.equal(msg.id, 61);
    assert.equal(msg.error, undefined);
    assert.equal(msg.result.structuredContent.ok, true);
    assert.equal(msg.result.structuredContent.source, 'fake-profile');
  });

  it('does not self-start Memda for a timed-out daemon tool call', async () => {
    const script = path.resolve(__dirname, '..', 'bin', 'memda-mcp-stdio.js');
    const mcpServer = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        // Narrowed from 1400ms (the real-timers rule): the
        // test sets MEMDA_MCP_PROXY_TIMEOUT_MS=100 below, so any delay that
        // clears 100ms by a comfortable margin still triggers the timeout
        // path being tested; 220ms does that without a literal > 250ms.
        setTimeout(() => {
          const raw = JSON.stringify({ jsonrpc: '2.0', id: 62, result: { content: [], structuredContent: { ok: true } } });
          if (!res.destroyed) {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) });
            res.end(raw);
          }
        }, 220);
      });
    });
    await new Promise((resolve) => mcpServer.listen(0, '127.0.0.1', resolve));
    const memdaPort = mcpServer.address().port;

    let startCalls = 0;
    const ctmServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/start/memda') startCalls += 1;
      res.writeHead(500);
      res.end();
    });
    await new Promise((resolve) => ctmServer.listen(0, '127.0.0.1', resolve));
    const ctmPort = ctmServer.address().port;

    const child = spawn(process.execPath, [script], {
      cwd: path.resolve(__dirname, '..'),
      env: stdioChildEnv({
        HOME: mkTmp('memda-mcp-tool-timeout-home-'),
        MEMDA_DATA_DIR: mkTmp('memda-mcp-tool-timeout-data-'),
        MEMDA_PORT: String(memdaPort),
        CTM_PORT: String(ctmPort),
        MEMDA_MCP_PROXY_TIMEOUT_MS: '100',
        MEMDA_NOTIFICATIONS: '0',
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const pending = readStdioResponse(child, 62);
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 62,
      method: 'tools/call',
      params: { name: 'search_memories', arguments: { query: 'slow memory' } },
    })}\n`);

    const { msg } = await pending;
    child.stdin.end();
    await once(child, 'exit');
    await new Promise((resolve) => mcpServer.close(resolve));
    await new Promise((resolve) => ctmServer.close(resolve));

    assert.equal(startCalls, 0);
    assert.equal(msg.id, 62);
    assert.equal(msg.error, undefined);
    assert.equal(msg.result.isError, true);
    assert.equal(msg.result.structuredContent.code, 'memda_mcp_tool_timeout');
    assert.equal(msg.result.structuredContent.tool, 'search_memories');
  });

  it('does not ask CTM to start Memda during protocol negotiation', async () => {
    const script = path.resolve(__dirname, '..', 'bin', 'memda-mcp-stdio.js');
    // MEMDA_PORT must be a number nothing is listening on (the test asserts
    // the daemon is never woken), and the child needs that number on its
    // command line/env before it spawns -- so lease it via pickPortNumber()
    // instead of bind-then-close-then-hope-nobody-else-grabs-it.
    const memdaPort = await pickPortNumber();
    let startCalls = 0;

    const ctmServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/start/memda') {
        startCalls += 1;
        res.writeHead(500);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => ctmServer.listen(0, '127.0.0.1', resolve));
    const ctmPort = ctmServer.address().port;

    const child = spawn(process.execPath, [script], {
      cwd: path.resolve(__dirname, '..'),
      env: stdioChildEnv({
        HOME: mkTmp('memda-mcp-self-heal-home-'),
        MEMDA_DATA_DIR: mkTmp('memda-mcp-self-heal-data-'),
        MEMDA_PORT: String(memdaPort),
        CTM_PORT: String(ctmPort),
        MEMDA_MCP_PROXY_TIMEOUT_MS: '150',
        MEMDA_NOTIFICATIONS: '0',
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const pending = readStdioResponse(child, 23);
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/list',
      params: {},
    })}\n`);

    const { msg, stderr } = await pending;
    child.stdin.end();
    await once(child, 'exit');
    await new Promise((resolve) => ctmServer.close(resolve));

    assert.equal(startCalls, 0, `msg=${JSON.stringify(msg)} stderr=${stderr}`);
    assert.equal(msg.id, 23);
    assert.equal(msg.error, undefined);
    assert.deepEqual(msg.result.tools, MCP_TOOLS);
    assert.equal(stderr, '');
  });

  it('does not self-start Memda when the supervisor is explicitly disabled', async () => {
    const script = path.resolve(__dirname, '..', 'bin', 'memda-mcp-stdio.js');
    // Same port-leasing fix as the sibling "protocol negotiation" test above: lease
    // an idle port number rather than bind-then-close.
    const memdaPort = await pickPortNumber();
    let startCalls = 0;

    const ctmServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/start/memda') startCalls += 1;
      res.writeHead(500);
      res.end();
    });
    await new Promise((resolve) => ctmServer.listen(0, '127.0.0.1', resolve));
    const ctmPort = ctmServer.address().port;

    const child = spawn(process.execPath, [script], {
      cwd: path.resolve(__dirname, '..'),
      env: stdioChildEnv({
        HOME: mkTmp('memda-mcp-disabled-home-'),
        MEMDA_DATA_DIR: mkTmp('memda-mcp-disabled-data-'),
        MEMDA_PORT: String(memdaPort),
        CTM_PORT: String(ctmPort),
        MEMDA_DISABLED: '1',
        MEMDA_MCP_PROXY_TIMEOUT_MS: '150',
        MEMDA_NOTIFICATIONS: '0',
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const pending = readStdioResponse(child, 24);
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 24,
      method: 'tools/list',
      params: {},
    })}\n`);

    const { msg } = await pending;
    child.stdin.end();
    await once(child, 'exit');
    await new Promise((resolve) => ctmServer.close(resolve));

    assert.equal(startCalls, 0);
    assert.equal(msg.id, 24);
    assert.equal(msg.error, undefined);
    assert.deepEqual(msg.result.tools, MCP_TOOLS);
  });

  it('recycles the embedded readonly brain between requests after its request budget', async () => {
    const script = path.resolve(__dirname, '..', 'bin', 'memda-mcp-stdio.js');
    const child = spawn(process.execPath, [script], {
      cwd: path.resolve(__dirname, '..'),
      env: stdioChildEnv({
        MEMDA_CTM_API: '0', // hermetic: initialize/tools-list probe CTM's hub-bridge status; never the real CTM
        HOME: mkTmp('memda-mcp-recycle-home-'),
        MEMDA_DATA_DIR: mkServedDataDir('memda-mcp-recycle-data-'),
        MEMDA_PORT: '9',
        MEMDA_MCP_EMBEDDED_DB: '1',
        MEMDA_MCP_EMBEDDED_DB_MAX_OPS: '1',
        MEMDA_NOTIFICATIONS: '0',
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const first = readStdioResponse(child, 71);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 71, method: 'tools/call', params: { name: 'memda_memory_status', arguments: {} } })}\n`);
    const firstResult = await first;
    assert.equal(firstResult.msg.result.isError, undefined);
    assert.match(firstResult.stderr, /recycled embedded readonly brain after 1 request/);

    const second = readStdioResponse(child, 72);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 72, method: 'tools/call', params: { name: 'memda_memory_status', arguments: {} } })}\n`);
    const secondResult = await second;
    child.stdin.end();
    await once(child, 'exit');

    assert.equal(secondResult.msg.result.isError, undefined);
  });

  it('recycles an idle embedded readonly brain after its maximum age', async () => {
    const script = path.resolve(__dirname, '..', 'bin', 'memda-mcp-stdio.js');
    const child = spawn(process.execPath, [script], {
      cwd: path.resolve(__dirname, '..'),
      env: stdioChildEnv({
        MEMDA_CTM_API: '0', // hermetic: initialize/tools-list probe CTM's hub-bridge status; never the real CTM
        HOME: mkTmp('memda-mcp-idle-recycle-home-'),
        MEMDA_DATA_DIR: mkServedDataDir('memda-mcp-idle-recycle-data-'),
        MEMDA_PORT: '9',
        MEMDA_MCP_EMBEDDED_DB: '1',
        MEMDA_MCP_EMBEDDED_DB_MAX_AGE_MS: '25',
        MEMDA_MCP_EMBEDDED_DAEMON_PROBE_INTERVAL_MS: '25',
        MEMDA_NOTIFICATIONS: '0',
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (data) => { stderr += data; });
    const initial = readStdioResponse(child, 76);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 76, method: 'tools/call', params: { name: 'memda_memory_status', arguments: {} } })}\n`);
    const initialResult = await initial;
    assert.equal(initialResult.msg.result.isError, undefined);

    // Wait on the recycle the assertion reads, not a fixed 100ms window: the
    // child's own max-age timer is real but the wall-clock gap before this
    // process observes the line is scheduler-load dependent.
    await waitFor(() => /recycled embedded readonly brain after 1 request \(max age;/.test(stderr), {
      label: 'idle embedded brain recycle',
    });
    child.stdin.end();
    await once(child, 'exit');

    assert.match(stderr, /recycled embedded readonly brain after 1 request \(max age;/);
  });

  it('re-probes an embedded session and hands future requests back to the daemon', async () => {
    const script = path.resolve(__dirname, '..', 'bin', 'memda-mcp-stdio.js');
    // The child starts against an idle port, then a real `daemon` server
    // binds this SAME port number later in the test to exercise re-probe
    // hand-off -- the number must exist before the child spawns, so lease it
    // instead of bind-then-close.
    const memdaPort = await pickPortNumber();

    const child = spawn(process.execPath, [script], {
      cwd: path.resolve(__dirname, '..'),
      env: stdioChildEnv({
        HOME: mkTmp('memda-mcp-handoff-home-'),
        MEMDA_DATA_DIR: mkServedDataDir('memda-mcp-handoff-data-'),
        MEMDA_PORT: String(memdaPort),
        MEMDA_MCP_EMBEDDED_DB: '1',
        MEMDA_MCP_EMBEDDED_DAEMON_PROBE_INTERVAL_MS: '25',
        MEMDA_MCP_BREAKER_COOLDOWN_MS: '25',
        MEMDA_NOTIFICATIONS: '0',
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const initial = readStdioResponse(child, 81);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 81, method: 'tools/call', params: { name: 'memda_memory_status', arguments: {} } })}\n`);
    const initialResult = await initial;
    assert.equal(initialResult.msg.result.isError, undefined);

    let daemonRequests = 0;
    const daemon = http.createServer((req, res) => {
      daemonRequests += 1;
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const message = JSON.parse(body || '{}');
        const result = message.method === 'tools/list'
          ? { tools: [{ name: 'daemon-tool', inputSchema: { type: 'object', properties: {} } }] }
          : { content: [{ type: 'text', text: '{"source":"daemon"}' }], structuredContent: { source: 'daemon' } };
        const raw = JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result,
        });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) });
        res.end(raw);
      });
    });
    await new Promise((resolve) => daemon.listen(memdaPort, '127.0.0.1', resolve));
    // Wait on the actual re-probe event (a request landing at the daemon), not a
    // fixed two-interval sleep — the 25ms probe interval is real but the wall-clock
    // gap between "poll fires" and "daemonRequests observed here" is scheduler-load
    // dependent, not the property under test.
    await waitFor(() => daemonRequests >= 1, {
      intervalMs: 25,
      label: 'idle embedded daemon re-probe',
    });

    const handoff = readStdioResponse(child, 82);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 82, method: 'tools/call', params: { name: 'memda_memory_status', arguments: {} } })}\n`);
    const handoffResult = await handoff;
    child.stdin.end();
    await once(child, 'exit');
    await new Promise((resolve) => daemon.close(resolve));

    assert.equal(handoffResult.msg.result.structuredContent.source, 'daemon');
  });
});
