'use strict';

// The chrome-door
// EXECUTOR — lib/chrome-door/executor.js — driven over a real MCP round-trip.
//
// Integration (not unit) because it binds a real leased localhost port for the stub MCP server and
// performs a real MCP handshake (test hygiene H-8 / tools/tier-placement-lint.js). The stub stands in
// for chrome-devtools-mcp: the executor never cares WHICH url `chrome-devtools` points at, so the
// http transport of the existing hub-bridge-mcp stub pattern is reused. NEVER 3456/3457/3458, never
// the owner's Chrome, never `npx`.
//
//   A refused live tool (screencast_start) and an off-by-default one (install_extension, listed
//          by the stub) are neither listed nor callable — and neither reaches the client.
//   Click on a page whose origin is not in the grant -> chrome_origin_required with that origin.
//   A hung stub -> chrome_call_timeout on the injected deadline, the in-flight slots return to
//          zero, and two consecutive timeouts close the client.
//   A ~400 KiB image block arrives as an MCP `image` content block, not text.
//   Trust 'always' with no browser grant refuses `browser` but still allows read/exec.
//   CTM_CHROME_HOST=0 -> chrome_not_host for both list and call.
//   take_screenshot{filePath} -> chrome_arg_refused naming filePath; upload_file outside
//          <dataDir>/hub-inbox/ (including a symlink pointing out) -> chrome_arg_refused.
//   A client-generation bump voids every owned pageId -> chrome_page_not_owned.
//   list_pages comes back filtered to the pages this session owns.
//
// Also covered: an observe call's envelope names the page's real origin; a
// refusal's `origin`/`arg` survive the lane; `registerMcpOps(bridge, {})` builds the door
// executor AND installs both hooks (`onGeneration`, `keepAlive`) eagerly.

const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');

const { pickPort } = require('../tests/helpers/server-fixture');
const { waitFor } = require('../../../tools/wait-for');
const access = require('../lib/hub-bridge-access');
const hubBridge = require('../lib/hub-bridge');
const hubBridgeMcp = require('../lib/hub-bridge-mcp');
const hubBridgeOps = require('../lib/hub-bridge-ops');
const policy = require('../lib/chrome-door/policy');
const status = require('../lib/chrome-door/status');
const {
  createChromeExecutor, REMOTE_DEBUGGING_FIX,
  REMOTE_DEBUGGING_OFF_TEXT, CHROME_NOT_RUNNING_TEXT, CHROME_UNAVAILABLE_TEXT,
} = require('../lib/chrome-door/executor');

const MACHINE = 'box-instance-chrome-door';
const MACHINE_NAME = 'Chrome Host';
const CALLER = 'caller-session-chrome-door';
const SERVER = 'chrome-devtools';

// The full default-category name set of 1.13.0, plus the two names it refuses: the live
// `screencast_start` (REFUSED_LIVE) and the off-by-default `install_extension`. The executor's frozen
// table decides what it will even look at; the stub just answers whatever it is asked.
const STUB_TOOLS = [
  ...policy.TOOL_TIERS.observe,
  ...policy.TOOL_TIERS.act,
  ...policy.TOOL_TIERS.developer,
  ...policy.REFUSED_LIVE,
  'install_extension',
];

const IMAGE_BYTES = 400 * 1024;
const IMAGE_B64 = Buffer.alloc(IMAGE_BYTES, 0x41).toString('base64');

let tmpRoot = '';

// A throwaway PLATFORM profile whose `Local State` records the owner's
// remote-debugging toggle as OFF, so the PRODUCTION default status probe (no injection) has something
// deterministic to read. The probe resolves the platform profile from `$HOME` — NEVER from
// `CTM_CHROME_USER_DATA_DIR`, which is the dev/test pin and means "enabled by construction" — so
// `$HOME` is what the test moves (before/after), and this box's real Chrome profile and real
// Chrome are never read or reached.
let homeRoot = '';
let previousHome;
let previousChromeUserDataDir;

// ---------------------------------------------------------------------------------------------
// The stub MCP server: a tiny page table with the REAL list_pages/new_page text shapes.
// ---------------------------------------------------------------------------------------------

function pageRow(page) {
  const body = page.title ? `${page.title} (${page.url})` : page.url;
  return `${page.pageId}: ${body}${page.selected ? ' [selected]' : ''}`;
}

/** Escape a literal for `new RegExp` (the envelope assertions embed URLs). */
function escapeRe(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Strip the untrusted-content envelope so the test can read the page text underneath. */
function unwrap(text) {
  const match = /^<page-content[^>]*>([\s\S]*)<\/page-content>$/.exec(String(text));
  return match ? match[1] : String(text);
}

/** The (unwrapped) text of an executor outcome — what a reader/model actually parses. */
function outcomeText(outcome) {
  return unwrap((outcome.content || [])
    .filter((block) => block && block.type === 'text')
    .map((block) => block.text || '')
    .join('\n'));
}

async function startStubServer() {
  const { port, server: probe } = await pickPort();
  if (probe) await new Promise((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())));

  let pages = [{ pageId: 1, title: '', url: 'about:blank', selected: true }];
  let nextId = 2;
  const calls = new Map();
  const hang = { snapshot: false };

  const render = () => ['## Pages', ...pages.map(pageRow)].join('\n');
  const selectedPage = () => pages.find((page) => page.selected) || pages[0] || null;
  const byId = (id) => pages.find((page) => page.pageId === Number(id)) || selectedPage();

  const shape = {
    pageId: z.number().optional(),
    url: z.string().optional(),
    filePaths: z.array(z.string()).optional(),
    type: z.string().optional(),
    format: z.string().optional(),
    quality: z.number().optional(),
    initScript: z.string().optional(),
    filePath: z.string().optional(),
  };

  // A FRESH McpServer per connection: the SDK's Protocol refuses a second `connect()` ("Already
  // connected to a transport"), and the door really does drop and re-open the client.
  const servers = new Set();
  const buildServer = () => {
    const server = new McpServer({ name: 'ctm-chrome-door-stub', version: '1.0.0' });
    for (const name of STUB_TOOLS) {
      server.registerTool(name, { description: `stub ${name}`, inputSchema: shape }, async (args) => {
        calls.set(name, (calls.get(name) || 0) + 1);
        if (name === 'list_pages') return { content: [{ type: 'text', text: render() }] };
        if (name === 'new_page') {
          const page = { pageId: nextId, title: 'New', url: String(args.url || 'about:blank'), selected: true };
          nextId += 1;
          for (const other of pages) other.selected = false;
          pages.push(page);
          return { content: [{ type: 'text', text: render() }] };
        }
        if (name === 'close_page') {
          const page = byId(args.pageId);
          pages = pages.filter((entry) => entry !== page);
          if (page) page.selected = false;
          if (pages.length && !pages.some((entry) => entry.selected)) pages[0].selected = true;
          return { content: [{ type: 'text', text: render() }] };
        }
        if (hang.snapshot && (name === 'take_snapshot' || name === 'list_pages')) {
          // Accept the call and never answer — only the door's own deadline can end it. The
          // door reads the page's url with its own `list_pages` before EVERY page-scoped call, so a
          // genuinely hung CLIENT hangs that probe too, not just the tool the caller named.
          return new Promise(() => { /* never settles */ });
        }
        if (name === 'take_screenshot') {
          return {
            content: [
              { type: 'text', text: 'screenshot of the page' },
              { type: 'image', data: IMAGE_B64, mimeType: 'image/jpeg' },
            ],
          };
        }
        return { content: [{ type: 'text', text: `${name} ok` }] };
      });
    }
    servers.add(server);
    return server;
  };

  // Ends with the door CLOSING the client (two consecutive timeouts) and the next call
  // reconnecting, so this stub accepts more than one MCP session: one transport per `initialize`,
  // routed by the `mcp-session-id` header (the stateful-mode contract of the SDK transport).
  const transports = new Map();
  const httpServer = http.createServer((req, res) => {
    const sessionId = req.headers['mcp-session-id'];
    const existing = sessionId ? transports.get(sessionId) : null;
    const pump = (transport) => transport.handleRequest(req, res).catch(() => {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    });
    if (existing) {
      pump(existing);
      return;
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (id) => { transports.set(id, transport); },
    });
    transport.onclose = () => {
      if (transport.sessionId) transports.delete(transport.sessionId);
    };
    buildServer().connect(transport).then(() => pump(transport)).catch(() => {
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
    calls,
    hang,
    setPages(list) {
      pages = list.map((entry) => ({ title: '', selected: false, ...entry }));
    },
    pageUrl(id) {
      const page = byId(id);
      return page ? page.url : null;
    },
    async close() {
      for (const transport of [...transports.values()]) {
        try { await transport.close(); } catch { /* expected: the transport may already be closed */ }
      }
      transports.clear();
      for (const server of servers) {
        try { await server.close(); } catch { /* expected: the server may already be closed */ }
      }
      servers.clear();
      if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections();
      await new Promise((resolve) => httpServer.close(resolve));
    },
  };
}

/** A manual timer pair so the deadline is driven without waiting 25 s. */
function manualTimers() {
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

/** Point the module's `chrome-devtools` at the stub. */
function pointAt(url) {
  hubBridgeMcp.configure({ serverConfigs: () => ({ [SERVER]: { transport: 'http', url } }) });
}

function makeExecutor({ isHost = () => true, timers, status } = {}) {
  return createChromeExecutor({
    mcp: hubBridgeMcp,
    access,
    dataDir: tmpRoot,
    isHost,
    status,
    now: () => Date.now(),
    timers,
  });
}

/** One request through the real hub-bridge dispatcher; exactly one response frame per rid. */
async function sendRequest(op, args, callerSessionId = CALLER) {
  const frames = [];
  await hubBridge.handleRequest(
    { machineInstanceId: MACHINE, machineName: MACHINE_NAME, kind: 'control' },
    { type: 'hub-bridge-request', v: 1, rid: `rid-${Math.random().toString(16).slice(2)}`, callerSessionId, op, args },
    (frame) => frames.push(frame),
  );
  assert.equal(frames.length, 1, 'exactly one response per rid');
  return frames[0];
}

async function grantBrowser(overrides = {}) {
  return access.grantGrants({
    machineId: MACHINE,
    callerSessionId: CALLER,
    tier: 'browser',
    ttlSec: 3600,
    mode: 'act',
    origins: [],
    ...overrides,
  });
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-chrome-door-exec-'));
  fs.mkdirSync(path.join(tmpRoot, 'hub-inbox'), { recursive: true });
  // The platform profile the production probe reads, with the toggle OFF. `user-enabled: false`
  // is the owner's own record (the evidence doc's key), so this is the real off case, not a missing
  // file. (On darwin the linux-path file below is simply not the profile dir the probe reads — the
  // toggle is then absent and `readUserEnabled` answers the same "off".)
  homeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-chrome-door-home-'));
  const profileDir = path.join(homeRoot, '.config', 'google-chrome');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(
    path.join(profileDir, 'Local State'),
    JSON.stringify({ devtools: { remote_debugging: { 'user-enabled': false } } }),
  );
  previousHome = process.env.HOME;
  process.env.HOME = homeRoot;
  // The dev/test pin would make the probe answer "enabled by construction" no matter what Local State
  // says, so this file runs with it explicitly cleared and restores whatever the harness had.
  previousChromeUserDataDir = process.env.CTM_CHROME_USER_DATA_DIR;
  delete process.env.CTM_CHROME_USER_DATA_DIR;
});

after(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousChromeUserDataDir === undefined) delete process.env.CTM_CHROME_USER_DATA_DIR;
  else process.env.CTM_CHROME_USER_DATA_DIR = previousChromeUserDataDir;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  if (homeRoot) fs.rmSync(homeRoot, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(path.join(tmpRoot, access.TRUST_FILE), { force: true });
  fs.rmSync(path.join(tmpRoot, access.AUDIT_FILE), { force: true });
  access._resetForTests();
  access.configure({ dataDir: tmpRoot, now: () => Date.now() });
  hubBridgeMcp._resetForTests();
  hubBridgeOps._resetChromeExecutorForTests();
  hubBridge._resetForTests();
  hubBridge.configure({
    selfIdentity: () => ({ instanceId: 'hub-instance-chrome-door', displayName: 'Hub' }),
    getMirrorSessionMachine: (id) => (id === CALLER ? { machineInstanceId: MACHINE, machineName: MACHINE_NAME } : null),
    now: () => Date.now(),
    decide: (request) => access.decide(request),
    audit: (entry) => access.audit(entry),
  });
});

afterEach(async () => {
  await hubBridgeMcp.closeAll();
});

// ---------------------------------------------------------------------------------------------

test('screencast_start and install_extension are neither listed nor callable — and never reach the client', async () => {
  const stub = await startStubServer();
  pointAt(stub.url);
  await grantBrowser({ origins: ['http://127.0.0.1:1'] });
  const executor = makeExecutor();
  try {
    const listed = await executor.listTools({ machineId: MACHINE, callerSessionId: CALLER });
    assert.equal(listed.ok, true);
    const names = listed.tools.map((tool) => tool.name).sort();
    assert.equal(names.includes('screencast_start'), false, 'a refused live tool is not listed');
    assert.equal(names.includes('install_extension'), false, 'an off-by-default tool is not listed');
    // And nothing outside the frozen table ever leaks in.
    const allowed = new Set([...policy.TOOL_TIERS.observe, ...policy.TOOL_TIERS.act, ...policy.TOOL_TIERS.developer]);
    for (const name of names) assert.equal(allowed.has(name), true, `${name} is in the frozen table`);

    for (const tool of ['screencast_start', 'install_extension', 'evaluate_script_from_nowhere']) {
      const outcome = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool, args: {} });
      assert.equal(outcome.ok, false, `${tool} is refused`);
      assert.equal(outcome.error.code, 'chrome_tool_refused', `${tool} -> chrome_tool_refused`);
    }
    assert.equal(stub.calls.has('screencast_start'), false, 'the refused tool never reached the client');
    assert.equal(stub.calls.has('install_extension'), false, 'the refused tool never reached the client');
  } finally {
    await stub.close();
  }
});

test('click on a page whose origin is not granted -> chrome_origin_required with that origin', async () => {
  const stub = await startStubServer();
  pointAt(stub.url);
  const granted = 'http://127.0.0.1:41001';
  const other = 'http://127.0.0.1:41002';
  await grantBrowser({ origins: [granted] });
  const executor = makeExecutor();
  try {
    // Open a page on the GRANTED origin and remember it (new_page answers with the listing).
    const opened = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'new_page', args: { url: granted } });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const pageId = policy.parseNewPageId(outcomeText(opened));
    assert.equal(Number.isInteger(pageId), true, 'new_page told us which page is ours');

    const allowed = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'click', args: { pageId } });
    assert.equal(allowed.ok, true, `click on the granted origin: ${JSON.stringify(allowed)}`);

    // The page drifts cross-origin (a redirect/link) — act refuses, and it names the drifted origin.
    stub.setPages([
      { pageId: 1, url: 'about:blank' },
      { pageId, title: 'A', url: `${other}/landing`, selected: true },
    ]);
    const refused = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'click', args: { pageId } });
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, 'chrome_origin_required');
    assert.equal(refused.error.origin, other, 'the refusal carries the origin the owner must approve');
  } finally {
    await stub.close();
  }
});

test('a hung stub -> chrome_call_timeout on the injected deadline; two in a row close the client', async () => {
  const stub = await startStubServer();
  pointAt(stub.url);
  await grantBrowser({ origins: ['http://127.0.0.1:42001'] });
  const timers = manualTimers();
  const executor = makeExecutor({ timers });
  try {
    const opened = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'new_page', args: { url: 'http://127.0.0.1:42001' } });
    assert.equal(opened.ok, true);
    const pageId = policy.parseNewPageId(outcomeText(opened));
    stub.hang.snapshot = true;

    const hung = executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'take_snapshot', args: { pageId } });
    assert.equal(timers.count, 1, 'exactly one deadline is armed');
    timers.fireAll(); // the 25 s door deadline elapses in one step
    const first = await hung;
    assert.equal(first.ok, false);
    assert.equal(first.error.code, 'chrome_call_timeout');
    assert.equal(hubBridgeMcp._openServers().includes(SERVER), true, 'one timeout alone keeps the client');

    const second = executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'take_snapshot', args: { pageId } });
    timers.fireAll();
    const again = await second;
    assert.equal(again.error.code, 'chrome_call_timeout');
    assert.equal(hubBridgeMcp._openServers().includes(SERVER), false, 'two consecutive timeouts close the client');
  } finally {
    await stub.close();
  }
});

test('a timed-out call frees its hub-bridge in-flight slot (MAX_IN_FLIGHT is never wedged)', async () => {
  const stub = await startStubServer();
  pointAt(stub.url);
  await grantBrowser({ origins: ['http://127.0.0.1:43001'] });
  const timers = manualTimers();
  const executor = makeExecutor({ timers });
  hubBridgeOps.registerMcpOps(hubBridge, { chromeExecutor: executor });
  try {
    const opened = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'new_page', args: { url: 'http://127.0.0.1:43001' } });
    const pageId = policy.parseNewPageId(outcomeText(opened));
    stub.hang.snapshot = true;

    // Fill every in-flight slot with a call that will time out.
    const hung = Promise.all(Array.from({ length: hubBridge.MAX_IN_FLIGHT }, () => (
      sendRequest('mcp.call', { server: SERVER, tool: 'take_snapshot', arguments: { pageId } })
    )));
    await waitFor(() => timers.count >= hubBridge.MAX_IN_FLIGHT, { intervalMs: 5, label: 'every in-flight slot armed its deadline' });
    timers.fireAll(); // all four deadlines elapse in one step
    const frames = await hung;
    for (const frame of frames) {
      assert.equal(frame.ok, false);
      assert.equal(frame.error.code, 'chrome_call_timeout');
    }

    // The slots are back: a normal call on the same machine is not hub_busy. (The client was closed
    // by the two consecutive timeouts, so this reconnects — the point is that the SLOTS are free.)
    stub.hang.snapshot = false;
    const after = await sendRequest('mcp.call', { server: SERVER, tool: 'list_pages', arguments: {} });
    assert.equal(after.ok, true, `a slot was freed: ${JSON.stringify(after)}`);
    assert.notEqual(after.error && after.error.code, 'hub_busy');
  } finally {
    await stub.close();
  }
});

test('a ~400 KiB image arrives as an MCP image block, not text', async () => {
  const stub = await startStubServer();
  pointAt(stub.url);
  await grantBrowser({ origins: ['http://127.0.0.1:44001'] });
  const executor = makeExecutor();
  try {
    const opened = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'new_page', args: { url: 'http://127.0.0.1:44001' } });
    const pageId = policy.parseNewPageId(outcomeText(opened));

    const shot = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'take_screenshot', args: { pageId } });
    assert.equal(shot.ok, true, JSON.stringify(shot));
    const image = shot.content.find((block) => block.type === 'image');
    assert.ok(image, 'the image block survived as an image');
    assert.equal(image.mimeType, 'image/jpeg');
    assert.equal(typeof image.data, 'string');
    assert.ok(Buffer.byteLength(image.data, 'utf8') > IMAGE_BYTES, 'the pixels really crossed');
    // Page text is wrapped, images are not.
    const text = shot.content.find((block) => block.type === 'text');
    assert.match(text.text, /<page-content origin="[^"]*" page-id="\d+" trust="untrusted">/);
  } finally {
    await stub.close();
  }
});

test('trust always with no browser grant refuses browser but still allows read and exec', async () => {
  await access.writeTrust({ default: 'always', machines: {} });
  assert.equal(access.trustFor(MACHINE), 'always');
  assert.equal(access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'read' }).allow, true);
  assert.equal(access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'exec' }).allow, true);

  const browser = access.decide({ machineId: MACHINE, callerSessionId: CALLER, tier: 'browser', op: 'mcp.call', args: {} });
  assert.equal(browser.allow, false, 'always no longer implies browser');
  assert.equal(browser.code, 'hub_grant_required');
  assert.equal(browser.tier, 'browser');

  // …and through the real lane: the call never runs.
  const executor = makeExecutor();
  hubBridgeOps.registerMcpOps(hubBridge, { chromeExecutor: executor });
  const frame = await sendRequest('mcp.call', { server: SERVER, tool: 'list_pages', arguments: {} });
  assert.equal(frame.ok, false);
  assert.equal(frame.error.code, 'chrome_grant_required'); // The door, not the generic gate, answers a chrome-door call
});

test('CTM_CHROME_HOST=0 -> chrome_not_host for both list and call', async () => {
  const previous = process.env.CTM_CHROME_HOST;
  process.env.CTM_CHROME_HOST = '0';
  try {
    assert.equal(hubBridgeOps.isChromeHost(), false);
    const executor = makeExecutor({ isHost: hubBridgeOps.isChromeHost });
    const listed = await executor.listTools({ machineId: MACHINE, callerSessionId: CALLER });
    assert.equal(listed.ok, false);
    assert.equal(listed.error.code, 'chrome_not_host');
    const called = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'list_pages', args: {} });
    assert.equal(called.ok, false);
    assert.equal(called.error.code, 'chrome_not_host');
    // It never even tried to spawn a client.
    assert.deepEqual(hubBridgeMcp._openServers(), []);
  } finally {
    if (previous === undefined) delete process.env.CTM_CHROME_HOST;
    else process.env.CTM_CHROME_HOST = previous;
  }
});

test('the same refusal crosses the lane (a demand-lane mcp.call on a non-host)', async () => {
  const previous = process.env.CTM_CHROME_HOST;
  process.env.CTM_CHROME_HOST = '0';
  try {
    await grantBrowser({ origins: [] });
    const executor = makeExecutor({ isHost: hubBridgeOps.isChromeHost });
    hubBridgeOps.registerMcpOps(hubBridge, { chromeExecutor: executor });
    const frame = await sendRequest('mcp.call', { server: SERVER, tool: 'list_pages', arguments: {} });
    assert.equal(frame.ok, false);
    assert.equal(frame.error.code, 'chrome_not_host');
  } finally {
    if (previous === undefined) delete process.env.CTM_CHROME_HOST;
    else process.env.CTM_CHROME_HOST = previous;
  }
});

// The `chrome_not_host`
// refusal on a machine whose own Chrome is not usable names the REAL step. The old text named a
// fictional `chromeHost` key and a `CTM_CHROME_HOST=1` env step; the new text names the
// chrome://inspect switch (or "Chrome is not running"), and never a `chromeHost` key. Code stays
// `chrome_not_host`. `isHost` is pinned false so the host-OK path is not taken; the status probe
// supplies the reason readStatus() reports.
test('chrome_not_host names the real step (switch off / not running / unreadable), never a chromeHost key', async () => {
  const off = makeExecutor({ isHost: () => false, status: async () => ({ userEnabled: false, port: null, listening: false }) });
  const noDebug = await off.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'list_pages', args: {} });
  assert.equal(noDebug.ok, false);
  assert.equal(noDebug.error.code, 'chrome_not_host');
  assert.equal(noDebug.error.message, REMOTE_DEBUGGING_OFF_TEXT);
  assert.match(noDebug.error.message, /chrome:\/\/inspect\/#remote-debugging/);
  assert.doesNotMatch(noDebug.error.message, /chromeHost/);

  const notRunning = makeExecutor({ isHost: () => false, status: async () => ({ userEnabled: true, port: 9222, listening: false }) });
  const stopped = await notRunning.listTools({ machineId: MACHINE, callerSessionId: CALLER });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.error.code, 'chrome_not_host');
  assert.equal(stopped.error.message, CHROME_NOT_RUNNING_TEXT);

  const unreadable = makeExecutor({ isHost: () => false });
  const neutral = await unreadable.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'list_pages', args: {} });
  assert.equal(neutral.error.code, 'chrome_not_host');
  assert.equal(neutral.error.message, CHROME_UNAVAILABLE_TEXT);
  assert.doesNotMatch(neutral.error.message, /chromeHost/);

  // Nothing was ever spawned on a non-host.
  assert.deepEqual(hubBridgeMcp._openServers(), []);
});

// The self-certifying Chrome-host predicate BEHIND the door's `isHost` (lib/hub-bridge-ops.js#isChromeHost,
// the same signal injected above). Box role no longer matters — a machine whose OWN
// owner-profile Chrome has remote debugging on and listening IS the host. Each case injects a
// SYNCHRONOUS status source (`isChromeHost({ status })`), which is what the door's synchronous
// `hostOk()` gate needs; the production default is the same predicate over lib/chrome-door/status.js's
// cached verdict.
//
// Moved verbatim out of tests/hub-bridge-access.test.js to keep that file under the file-size cap
// (tools/file-size-lint.js); the assertions are unchanged.
const withEnv = (vars, fn) => {
  const saved = {};
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(vars)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
};

const STATUS_ON = () => ({ userEnabled: true, port: 9222, listening: true });

test('a box whose own Chrome has remote debugging on and listening IS the host', () => {
  withEnv({ CTM_CHROME_HOST: undefined, CTM_CHROME_USER_DATA_DIR: undefined }, () => {
    assert.equal(
      hubBridgeOps.isChromeHost({ status: STATUS_ON }),
      true,
      'box role is irrelevant: an on+listening owner Chrome certifies this machine as host',
    );
    assert.equal(hubBridgeOps.isChromeHost({ status: () => ({ userEnabled: true, port: 9222, listening: false }) }), false, 'on but not listening is not a host');
    assert.equal(hubBridgeOps.isChromeHost({ status: () => ({ userEnabled: false, port: null, listening: false }) }), false, 'switch off is not a host');
    assert.equal(hubBridgeOps.isChromeHost({ status: () => ({ userEnabled: true, port: 0, listening: true }) }), false, 'port>0 is required');
    assert.equal(hubBridgeOps.isChromeHost({ status: () => { throw new Error('lsof missing'); } }), false, 'an unreadable status is never proof this is the host');
  });
});

test('CTM_CHROME_HOST wins; a disposable profile is never the host', () => {
  withEnv({ CTM_CHROME_HOST: undefined, CTM_CHROME_USER_DATA_DIR: '/tmp/ctm-disposable-profile' }, () => {
    assert.equal(hubBridgeOps.isChromeHost({ status: STATUS_ON }), false, 'a CTM-launched disposable profile is never the owner Chrome');
  });
  withEnv({ CTM_CHROME_HOST: '1', CTM_CHROME_USER_DATA_DIR: '/tmp/ctm-disposable-profile' }, () => {
    assert.equal(hubBridgeOps.isChromeHost({ status: () => ({ userEnabled: false, port: null, listening: false }) }), true, 'CTM_CHROME_HOST=1 wins over both');
  });
  withEnv({ CTM_CHROME_HOST: '0', CTM_CHROME_USER_DATA_DIR: undefined }, () => {
    assert.equal(hubBridgeOps.isChromeHost({ status: STATUS_ON }), false, 'CTM_CHROME_HOST=0 is always false');
  });
});

test('the verdict cache is a module-level 10 s seam that a test can reset', () => {
  assert.equal(typeof hubBridgeOps._resetChromeHostVerdictForTests, 'function');
  assert.equal(hubBridgeOps.CHROME_HOST_VERDICT_TTL_MS, 10000);
  hubBridgeOps._resetChromeHostVerdictForTests(); // must not throw
});

test('take_screenshot{filePath} is refused naming filePath, and upload_file is fenced to hub-inbox/', async () => {
  const stub = await startStubServer();
  pointAt(stub.url);
  // The page must be on a GRANTED origin, so the only refusal left to observe is the argument fence.
  await grantBrowser({ origins: ['http://127.0.0.1:45001'] });
  const executor = makeExecutor();
  try {
    const opened = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'new_page', args: { url: 'http://127.0.0.1:45001' } });
    const pageId = policy.parseNewPageId(outcomeText(opened));

    const shot = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'take_screenshot', args: { pageId, filePath: '/tmp/escape.png' } });
    assert.equal(shot.ok, false);
    assert.equal(shot.error.code, 'chrome_arg_refused');
    assert.equal(shot.error.arg, 'filePath');
    assert.match(shot.error.message, /filePath/);

    // upload_file: a path outside the inbox, and a symlink that RESOLVES outside it.
    const outside = path.join(tmpRoot, 'outside.txt');
    fs.writeFileSync(outside, 'nope');
    const inside = path.join(tmpRoot, 'hub-inbox', 'inside.txt');
    fs.writeFileSync(inside, 'ok');
    const link = path.join(tmpRoot, 'hub-inbox', 'escape-link.txt');
    fs.rmSync(link, { force: true });
    fs.symlinkSync(outside, link);

    const literal = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'upload_file', args: { pageId, filePaths: [outside] } });
    assert.equal(literal.ok, false);
    assert.equal(literal.error.code, 'chrome_arg_refused');
    assert.equal(literal.error.arg, 'filePaths');

    const symlinked = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'upload_file', args: { pageId, filePaths: [link] } });
    assert.equal(symlinked.ok, false, 'a symlink that resolves out of the inbox is refused');
    assert.equal(symlinked.error.code, 'chrome_arg_refused');

    // A path that does not exist at all: the async resolve records its ENOENT and the policy answers
    // its own refusal (the same verdict the sync realpath's throw produced, off the request thread).
    const missing = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'upload_file', args: { pageId, filePaths: [path.join(tmpRoot, 'hub-inbox', 'gone.txt')] } });
    assert.equal(missing.ok, false, 'a path that does not exist is refused');
    assert.equal(missing.error.arg, 'filePaths');
    assert.match(missing.error.message, /does not exist on the Chrome host/);

    const ok = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'upload_file', args: { pageId, filePaths: [inside] } });
    assert.equal(ok.ok, true, `a path inside hub-inbox/ is allowed: ${JSON.stringify(ok)}`);
  } finally {
    await stub.close();
  }
});

test('a client-generation bump voids every owned pageId -> chrome_page_not_owned', async () => {
  const stub = await startStubServer();
  pointAt(stub.url);
  await grantBrowser({ origins: ['http://127.0.0.1:46001'] });
  const executor = makeExecutor();
  try {
    const opened = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'new_page', args: { url: 'http://127.0.0.1:46001' } });
    const pageId = policy.parseNewPageId(outcomeText(opened));
    const before = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'take_snapshot', args: { pageId } });
    assert.equal(before.ok, true, 'the page is ours before the bump');

    const generation = executor.onClientGeneration();
    assert.equal(generation, 2, 'a reset moves the ownership generation');

    const after = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'take_snapshot', args: { pageId } });
    assert.equal(after.ok, false);
    assert.equal(after.error.code, 'chrome_page_not_owned');
  } finally {
    await stub.close();
  }
});

test('list_pages is filtered to the pages this session owns', async () => {
  const stub = await startStubServer();
  pointAt(stub.url);
  await grantBrowser({ origins: ['http://127.0.0.1:47001'] });
  const executor = makeExecutor();
  try {
    const opened = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'new_page', args: { url: 'http://127.0.0.1:47001' } });
    const mine = policy.parseNewPageId(outcomeText(opened));
    // The owner's own tab (id 1) is in the same listing but belongs to nobody.
    const listed = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'list_pages', args: {} });
    assert.equal(listed.ok, true);
    const text = outcomeText(listed);
    assert.match(text, /## Pages/);
    const rows = policy.parseListPages(text);
    assert.deepEqual(rows.map((row) => row.pageId), [mine], 'only our page is listed');
    assert.equal(text.includes('about:blank'), false, "the owner's about:blank tab is not listed");
  } finally {
    await stub.close();
  }
});

test('the developer tier is listed only for an act-mode developer grant', async () => {
  const stub = await startStubServer();
  pointAt(stub.url);
  const executor = makeExecutor();
  try {
    await access.grantGrants({
      machineId: MACHINE, callerSessionId: CALLER, tier: 'browser', ttlSec: 3600,
      mode: 'observe', developer: true, origins: [],
    });
    const observeDev = (await executor.listTools({ machineId: MACHINE, callerSessionId: CALLER })).tools.map((tool) => tool.name);
    assert.equal(observeDev.includes('evaluate_script'), false, 'observe+developer must not list tools it cannot call');
    assert.equal(observeDev.includes('take_snapshot'), true);

    await access.grantGrants({
      machineId: MACHINE, callerSessionId: CALLER, tier: 'browser', ttlSec: 3600,
      mode: 'act', developer: true, origins: [],
    });
    const actDev = (await executor.listTools({ machineId: MACHINE, callerSessionId: CALLER })).tools.map((tool) => tool.name);
    assert.equal(actDev.includes('evaluate_script'), true, 'act+developer lists the developer tier');
  } finally {
    await stub.close();
  }
});

test('an owner-shared pageId is callable, pinned to the generation it was shared in', async () => {
  const stub = await startStubServer();
  pointAt(stub.url);
  const sharedOrigin = 'http://127.0.0.1:48001';
  const mineOrigin = 'http://127.0.0.1:48002';
  stub.setPages([
    { pageId: 1, title: 'Owner tab', url: sharedOrigin, selected: true },
    { pageId: 2, title: 'Other', url: mineOrigin },
  ]);
  await grantBrowser({ origins: [sharedOrigin, mineOrigin], sharedPageIds: [1], sharedGeneration: 1 });
  const executor = makeExecutor();
  try {
    const grant = access.browserGrantFor(MACHINE, CALLER);
    assert.deepEqual(grant.sharedPageIds, [1]);
    assert.equal(grant.sharedGeneration, 1, 'the grant carries the generation its pageIds were taken in');

    const snapshot = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'take_snapshot', args: { pageId: 1 } });
    assert.equal(snapshot.ok, true, `an owner-shared page is callable: ${JSON.stringify(snapshot)}`);

    const listed = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'list_pages', args: {} });
    assert.deepEqual(policy.parseListPages(outcomeText(listed)).map((row) => row.pageId), [1], 'the shared tab is listed');

    // A reconnect re-assigns pageIds, so the pinned sharedGeneration no longer matches — the
    // share must be re-confirmed rather than silently pointing at a different tab.
    executor.onClientGeneration();
    const afterReset = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'take_snapshot', args: { pageId: 1 } });
    assert.equal(afterReset.ok, false);
    assert.equal(afterReset.error.code, 'chrome_page_not_owned');

    // The owner's own tab (2) was never shared and is not ours either.
    const notShared = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'take_snapshot', args: { pageId: 2 } });
    assert.equal(notShared.ok, false);
    assert.equal(notShared.error.code, 'chrome_page_not_owned');
  } finally {
    await stub.close();
  }
});

test('a door browser grant is refused for the machine-scope sentinel, and a bad origin is grant_invalid', async () => {
  // The refusal holds for a DOOR mint (one that names origins).
  await assert.rejects(
    () => access.grantGrants({ machineId: MACHINE, callerSessionId: '*', tier: 'browser', ttlSec: 60, origins: ['https://example.com'] }),
    (error) => error.code === 'grant_invalid' && /machine-scoped/.test(error.message),
  );
  await assert.rejects(
    () => access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'browser', ttlSec: 60, origins: ['not-an-origin'] }),
    (error) => error.code === 'grant_invalid',
  );
  await assert.rejects(
    () => access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'browser', ttlSec: 60, origins: ['http://example.com/path'] }),
    (error) => error.code === 'grant_invalid' && /origin/.test(error.message),
  );
  await assert.rejects(
    () => access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'browser', ttlSec: 60, mode: 'admin' }),
    (error) => error.code === 'grant_invalid',
  );
  assert.equal(access.browserGrantFor(MACHINE, CALLER), null, 'nothing was minted');

  // A GENERIC browser grant (no door fields) never touches the door — no row, so the per-origin card still asks.
  await access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'browser', ttlSec: 60 });
  assert.equal(access.browserGrantFor(MACHINE, CALLER), null, 'a generic grant writes no door row');
  assert.equal(access.browserGrantFor(MACHINE, '*'), null, '"*" is never a browser caller');
});

test('an observe call on an owned page carries the page\'s real origin in the envelope', async () => {
  const stub = await startStubServer();
  pointAt(stub.url);
  const granted = `http://127.0.0.1:${stub.port}`;
  await grantBrowser({ origins: [granted] });
  const executor = makeExecutor();
  try {
    const opened = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'new_page', args: { url: granted } });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const pageId = policy.parseNewPageId(outcomeText(opened));

    // take_snapshot is OBSERVE-tier: decideCall never origin-checks it — but the envelope must
    // still name the page it came from. Before the fix this read `origin=""`.
    const snapshot = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'take_snapshot', args: { pageId } });
    assert.equal(snapshot.ok, true, JSON.stringify(snapshot));
    const text = (snapshot.content || []).find((block) => block.type === 'text').text;
    assert.match(text, new RegExp(`^<page-content origin="${escapeRe(granted)}" page-id="${pageId}" trust="untrusted">`));

    // The origin is provenance, never a gate for observe: a page that drifts off the granted origin
    // is still readable, and the envelope now reports the DRIFTED origin.
    const drifted = `http://127.0.0.1:${stub.port + 1}`;
    stub.setPages([{ pageId, title: 'A', url: `${drifted}/`, selected: true }]);
    const still = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'take_snapshot', args: { pageId } });
    assert.equal(still.ok, true, `observe is never origin-refused: ${JSON.stringify(still)}`);
    const stillText = (still.content || []).find((block) => block.type === 'text').text;
    assert.match(stillText, new RegExp(`^<page-content origin="${escapeRe(drifted)}" page-id="${pageId}" trust="untrusted">`));
  } finally {
    await stub.close();
  }
});

test('a chrome-door refusal carries error.origin / error.arg over the lane', async () => {
  const stub = await startStubServer();
  pointAt(stub.url);
  const granted = 'http://127.0.0.1:41001';
  const other = 'http://127.0.0.1:41002';
  await grantBrowser({ origins: [granted] });
  const executor = makeExecutor();
  hubBridgeOps.registerMcpOps(hubBridge, { chromeExecutor: executor });
  try {
    const opened = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'new_page', args: { url: granted } });
    const pageId = policy.parseNewPageId(outcomeText(opened));
    stub.setPages([
      { pageId: 1, url: 'about:blank' },
      { pageId, title: 'A', url: `${other}/landing`, selected: true },
    ]);

    // (a) an act call on a page whose origin is not granted: the origin the owner must approve rides
    // the reply frame's `error`, not just the message (lib/hub-bridge.js runLocalOp).
    const refused = await sendRequest('mcp.call', { server: SERVER, tool: 'click', arguments: { pageId } });
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.error.code, 'chrome_origin_required');
    assert.equal(refused.error.origin, other, 'the refusal names the origin over the lane');

    // (b) the same for the single argument the door refused.
    const argRefused = await sendRequest('mcp.call', { server: SERVER, tool: 'take_screenshot', arguments: { pageId, filePath: '/tmp/escape.png' } });
    assert.equal(argRefused.ok, false, JSON.stringify(argRefused));
    assert.equal(argRefused.error.code, 'chrome_arg_refused');
    assert.equal(argRefused.error.arg, 'filePath', 'the refusal names the argument over the lane');
  } finally {
    await stub.close();
  }
});

test('registerMcpOps(bridge, {}) builds the door executor and installs both hooks', async () => {
  const previousHost = process.env.CTM_CHROME_HOST;
  process.env.CTM_CHROME_HOST = '1'; // the default executor's isHost is lib/hub-bridge-ops.js isChromeHost
  const stub = await startStubServer();
  try {
    pointAt(stub.url);
    // test-timing-lint: drive the idle window through the INJECTED timers seam the
    // module already exposes (the same manualTimers pair the door deadline uses), so
    // "several idle windows elapsed" is an OBSERVED fact this test fires itself — never a sleep long
    // enough to hope a real window went by. `idleMs` still names the window being driven.
    const idle = manualTimers();
    hubBridgeMcp.configure({ idleMs: 60, timers: idle });
    const granted = 'http://127.0.0.1:42002';
    await grantBrowser({ origins: [granted] });

    // The deps server/init/13.js passes are `{}`, and the executor + both hooks must exist NOW —
    // before any client opens — not on the first chrome-devtools call. The status probe IS
    // injected because this test's subject is the EAGER BUILD and the two hooks, not this box's
    // Chrome profile: the production probe would refuse the call below on a host whose
    // remote-debugging toggle is off, which is a fact about the machine, not about this code.
    // (The production default has its own test — the status-probe case at the end of this file.)
    hubBridgeOps.registerMcpOps(hubBridge, {
      status: async () => ({ userEnabled: true, listening: true, port: 1 }),
    });
    const executor = hubBridgeOps.chromeExecutorFor({});
    assert.equal(typeof executor.call, 'function', 'the default executor was built at registration time');
    assert.equal(executor.ownership.generation, 1);
    assert.equal(hubBridgeMcp.clientGeneration(SERVER), 0, 'nothing has connected yet');

    // (a) onGeneration — a NEW client process re-assigns every pageId, so what we owned is void.
    const opened = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'new_page', args: { url: granted } });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const pageId = policy.parseNewPageId(outcomeText(opened));
    assert.equal(hubBridgeMcp.clientGeneration(SERVER), 1, 'the first call opened client process #1');
    assert.equal(executor.ownership.generation, 2, 'a connect is itself a generation bump');
    assert.equal(executor.ownership.owns(CALLER, pageId), true, 'the new page is owned');

    await hubBridgeMcp.closeServer(SERVER); // the next call opens a NEW client process
    const afterReconnect = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'list_pages', args: {} });
    assert.equal(afterReconnect.ok, true, JSON.stringify(afterReconnect));
    assert.equal(hubBridgeMcp.clientGeneration(SERVER), 2, 'a fresh client process is generation 2');
    assert.equal(executor.ownership.generation, 3, 'the onGeneration hook moved the ownership generation again');
    assert.equal(executor.ownership.owns(CALLER, pageId), false, 'the pageId from the dead process is void');

    // (b) keepAlive — the shared client is not idle-closed while a browser grant is live. Firing the
    // idle window IS what consults the veto, so three firings prove three windows elapsed with the
    // grant live and the client still open.
    await waitFor(() => hubBridgeMcp._openServers().includes(SERVER), { intervalMs: 10, label: 'the client is open' });
    for (let window = 0; window < 3; window += 1) {
      assert.equal(idle.count, 1, 'exactly one idle window is armed');
      idle.fireAll(); // this window elapses; the live grant vetoes the close and re-arms the SAME one
    }
    assert.equal(hubBridgeMcp._openServers().includes(SERVER), true, 'a live browser grant vetoes the idle close');

    // …and once the grant is gone the SAME window closes it, so the veto is read per firing.
    await access.revokeGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'browser' });
    assert.equal(access.hasLiveBrowserGrant(), false, 'the browser grant is gone');
    idle.fireAll(); // the next firing finds nothing to veto
    await waitFor(() => !hubBridgeMcp._openServers().includes(SERVER), {
      intervalMs: 25, label: 'the idle close runs once nothing vetoes it',
    });
  } finally {
    await stub.close();
    if (previousHost === undefined) delete process.env.CTM_CHROME_HOST;
    else process.env.CTM_CHROME_HOST = previousHost;
  }
});

test('the PRODUCTION default probe refuses chrome_remote_debugging_off while Local State says off', async () => {
  const previousHost = process.env.CTM_CHROME_HOST;
  process.env.CTM_CHROME_HOST = '1';
  const stub = await startStubServer();
  try {
    pointAt(stub.url);
    await grantBrowser({ origins: ['http://127.0.0.1:43002'] });
    // NO `status` in the deps: `chromeExecutorFor` therefore wires the production probe
    // (lib/chrome-door/status.js#chromeStatus) — the code path server/init/13.js gets at boot.
    status._resetChromeStatusCacheForTests();
    // …and the profile that probe reads is THIS test's throwaway one, not whatever this box has: the
    // pinned `$HOME` is the whole reason the answer below is deterministic.
    const probed = await status.chromeStatus({ cache: null });
    assert.ok(
      probed.userDataDir.startsWith(homeRoot),
      `the probe read this test's throwaway profile, never the box's own (${probed.userDataDir})`,
    );
    assert.equal(probed.userEnabled, false, 'Local State records the toggle OFF');
    hubBridgeOps.registerMcpOps(hubBridge, {});
    const executor = hubBridgeOps.chromeExecutorFor({});

    const refused = await executor.call({
      machineId: MACHINE, callerSessionId: CALLER, tool: 'new_page', args: { url: 'http://127.0.0.1:43002/' },
    });
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.error.code, 'chrome_remote_debugging_off');
    assert.equal(refused.error.fix, REMOTE_DEBUGGING_FIX, 'the refusal carries the owner-facing fix');
    assert.equal(stub.calls.get('new_page'), undefined, 'the gate answers BEFORE the MCP client is touched');

    // …and the refusal is the GATE, not a dead client: `list_pages` is the one tool the gate
    // exempts, so the same production-probed executor still reaches the stub for it.
    const listed = await executor.call({ machineId: MACHINE, callerSessionId: CALLER, tool: 'list_pages', args: {} });
    assert.equal(listed.ok, true, JSON.stringify(listed));
    assert.equal(stub.calls.get('list_pages'), 1, 'the exempt tool did reach the client');
  } finally {
    await stub.close();
    if (previousHost === undefined) delete process.env.CTM_CHROME_HOST;
    else process.env.CTM_CHROME_HOST = previousHost;
  }
});
