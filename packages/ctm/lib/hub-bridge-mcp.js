'use strict';

// The HUB-side MCP passthrough — the hub's OWN MCP servers, reached by a box session over the
// lane (lib/hub-bridge.js `handleRequest` -> lib/hub-bridge-ops.js `mcp.list` / `mcp.call`).
//
// Two servers are reachable, and only two:
//
//   playwright       the Memda MCP gateway's Playwright server, over Streamable HTTP at
//                    http://127.0.0.1:<MEMDA_MCP_GATEWAY_PORT|3458>/mcp/playwright. A SEPARATE
//                    automation browser — good for localhost pages, never the user's own Chrome.
//   chrome-devtools  chrome-devtools-mcp --autoConnect, spawned with `npx`, attached to the USER'S
//                    real Chrome (Chrome asks the user to allow the attach the first time).
//
// Everything else is `mcp_server_not_allowed`: the allowlist is a frozen constant
// (`serverConfigs(env)`), NOT a caller-supplied command line, so a box can never talk this process
// into spawning an arbitrary server (that is `exec`'s job, behind its own, separate grant).
//
// ONE connected MCP `Client` per server name, created LAZILY on first use and closed
// after `idleMs` (default 10 min) of inactivity or by `closeAll()` (server.js shutdown). The idle
// timer is unref'd so it never keeps the process alive. The connect is bounded by `connectTimeoutMs`
// (default 15 s): a dead gateway answers `mcp_server_unavailable` quickly instead of hanging the
// box's tool call until its own deadline.
//
// The SDK is required LAZILY (see `_sdk`) so a node_modules hiccup cannot break CTM boot, and every
// seam is injectable (`configure`) — the integration test drives a stub Streamable-HTTP server on a
// leased port and NEVER touches the real 3458 gateway or a real Chrome.

const DEFAULT_GATEWAY_PORT = 3458;
const DEFAULT_CONNECT_TIMEOUT_MS = 15000;
const DEFAULT_IDLE_MS = 10 * 60 * 1000;
// The lane caps a result at 1 MiB. The bridge enforces the same ceiling a second time
// (lib/hub-bridge.js `_capResult`), but truncating HERE is what keeps an oversized image payload
// from ever being serialised into a frame — the module says `truncated: true` when it does.
const RESULT_MAX_BYTES = 1024 * 1024;

// Anti-goal: "chrome-devtools-mcp version drift. Pin the version, and update it deliberately."
// There is exactly ONE version
// constant in lib/ — lib/chrome-door/policy.js's, next to the frozen tool table that pin describes.
// (Vendoring the package and dropping `npx` is explicitly out of scope for this work
// package: the package.json pin lands with that change, so `npx -y` stays for now.)
const { CHROME_DEVTOOLS_MCP_VERSION } = require('./chrome-door/policy');
// The one canonical flag reader (tools/flag-lint.js keeps raw `process.env.CTM_*` to
// lib/env-flags.js) — the dev/test profile pin below reads `CTM_CHROME_USER_DATA_DIR` through it.
const { strFlag } = require('./env-flags');

const GLOBAL_TIMERS = Object.freeze({
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (timer) => clearTimeout(timer),
});

/** The gateway port: `MEMDA_MCP_GATEWAY_PORT` when it parses to a positive number, else 3458. */
function resolveGatewayPort(env = process.env) {
  const port = Number(env && env.MEMDA_MCP_GATEWAY_PORT);
  return Number.isFinite(port) && port > 0 ? port : DEFAULT_GATEWAY_PORT;
}

/**
 * The
 * dev/test profile pin. `CTM_CHROME_USER_DATA_DIR` (read through lib/env-flags.js `strFlag`, never raw
 * `process.env` — tools/flag-lint.js) names a DISPOSABLE profile CTM launched itself with
 * `--remote-debugging-port`, so the client must be pointed at it explicitly: `--userDataDir <dir>`
 * goes AFTER `--autoConnect`, exactly where the launcher put it. Unset — the owner's own Chrome — the argv
 * is byte-for-byte what it always was.
 *
 * This is what lets a `/ctm-dev` instance drive a throwaway Chrome without ever touching the owner's
 * profile; it changes no allowlist and no version pin (keeps the one spawn site and the one
 * version constant).
 */
function chromeDevtoolsArgs(env = process.env) {
  const args = ['-y', `chrome-devtools-mcp@${CHROME_DEVTOOLS_MCP_VERSION}`, '--autoConnect'];
  const userDataDir = String(strFlag('CTM_CHROME_USER_DATA_DIR', '') || '').trim();
  if (userDataDir) args.push('--userDataDir', userDataDir);
  return args;
}

/**
 * The frozen allowlist. Built from `env` so the gateway port is never hard-coded at the call
 * site; tests inject their own `serverConfigs` instead of overriding this one.
 */
function serverConfigs(env = process.env) {
  const port = resolveGatewayPort(env);
  return Object.freeze({
    playwright: Object.freeze({
      transport: 'http',
      url: `http://127.0.0.1:${port}/mcp/playwright`,
    }),
    'chrome-devtools': Object.freeze({
      transport: 'stdio',
      command: 'npx',
      args: Object.freeze(chromeDevtoolsArgs(env)),
    }),
  });
}

const DEFAULT_DEPS = {
  env: process.env,
  // (env) => frozen allowlist. Tests replace this to point at a stub server.
  serverConfigs: null,
  connectTimeoutMs: DEFAULT_CONNECT_TIMEOUT_MS,
  idleMs: DEFAULT_IDLE_MS,
  timers: GLOBAL_TIMERS,
  // { Client, StreamableHTTPClientTransport, StdioClientTransport } — injected by tests, else lazily
  // required from @modelcontextprotocol/sdk (see `_sdk`).
  sdk: null,
  // `onGeneration(server, generation)` fires AFTER a fresh client connects. The chrome-door
  // executor uses it to void every pageId it ever handed out (pageIds are per server process).
  // Never allowed to break a connect: a throw here is REPORTED and swallowed.
  onGeneration: null,
  // `keepAlive(server) -> boolean`, consulted when the idle timer fires. `true` re-arms
  // the window instead of closing — the shared chrome-devtools client must not be idle-closed while a
  // browser grant is live (a reconnect would re-prompt the owner and void every owned pageId).
  keepAlive: null,
};

let _deps = null;
// name -> { client, transport, timer, connecting }. One connected client per server name.
const _entries = new Map();
// name -> how many client processes have been created for it in this process.
const _generations = new Map();
let _sdkCache = null;

/**
 * Configure the module: this MERGES over the deps already in force, so a second, partial
 * `configure` never erases a seam another caller installed — `lib/hub-bridge-ops.js`'s
 * `chromeExecutorFor` installs the `onGeneration`/`keepAlive` hooks through this same call, and a
 * test (or a later change) that configures `serverConfigs`/`idleMs`/`sdk` afterwards must keep
 * them. An `undefined` value is skipped (never a way to clear a seam — pass `null` for that), and
 * `_resetForTests()` is the way to start clean.
 */
function configure(deps = {}) {
  const previous = _deps || {};
  const next = { ...DEFAULT_DEPS, ...previous };
  for (const [key, value] of Object.entries(deps || {})) {
    if (value !== undefined) next[key] = value;
  }
  _deps = next;
  return _deps;
}

function _d() {
  return _deps || DEFAULT_DEPS;
}

function _timers() {
  const timers = _d().timers;
  return timers && typeof timers.setTimeout === 'function' ? timers : GLOBAL_TIMERS;
}

/** The allowlist in force: the injected builder when present, else `serverConfigs(env)`. */
function _configs() {
  const d = _d();
  const build = typeof d.serverConfigs === 'function' ? d.serverConfigs : serverConfigs;
  const configs = build(d.env);
  return configs && typeof configs === 'object' ? configs : {};
}

/** The SDK, required lazily and memoized; tests inject `deps.sdk` instead. */
function _sdk() {
  const injected = _d().sdk;
  if (injected && typeof injected === 'object') return injected;
  if (!_sdkCache) {
    _sdkCache = {
      Client: require('@modelcontextprotocol/sdk/client/index.js').Client,
      StreamableHTTPClientTransport: require('@modelcontextprotocol/sdk/client/streamableHttp.js').StreamableHTTPClientTransport,
      StdioClientTransport: require('@modelcontextprotocol/sdk/client/stdio.js').StdioClientTransport,
    };
  }
  return _sdkCache;
}

/** A refusal as this module speaks it: the code rides the error, never the message. */
function _namedError(code, message) {
  return Object.assign(new Error(message), { code });
}

/** `mcp_server_unavailable` carrying the FIRST LINE of the underlying error. */
function _unavailable(name, error) {
  const raw = String((error && error.message) || error || 'unknown error');
  const firstLine = raw.split('\n')[0].trim().slice(0, 300);
  return _namedError('mcp_server_unavailable', `${name}: ${firstLine || 'connection failed'}`);
}

function _createTransport(config, sdk) {
  const kind = String((config && config.transport) || '');
  if (kind === 'http') {
    return new sdk.StreamableHTTPClientTransport(new URL(String(config.url)));
  }
  if (kind === 'stdio') {
    const args = Array.isArray(config.args) ? [...config.args] : [];
    return new sdk.StdioClientTransport({ command: String(config.command), args });
  }
  throw _namedError('mcp_server_unavailable', `unsupported transport: ${kind || '(none)'}`);
}

/** Unref a timer when the runtime gave us a real one (a fake timer in a test simply has no unref). */
function _unref(timer) {
  if (timer && typeof timer.unref === 'function') {
    try { timer.unref(); } catch { /* expected: a fake timer has no unref */ }
  }
  return timer;
}

/** (Re)arm the idle close for `name`. Every successful use pushes the close out by `idleMs`. */
function _armIdle(name, entry) {
  const { setTimeout: setT, clearTimeout: clrT } = _timers();
  if (entry.timer) {
    try { clrT(entry.timer); } catch { /* expected: the timer already fired */ }
  }
  const idleMs = Math.max(1, Number(_d().idleMs) || DEFAULT_IDLE_MS);
  entry.timer = _unref(setT(() => {
    // A hook may veto the close — re-arm the SAME window instead of tearing the client
    // down. Consulted per firing, so a grant that lapses simply stops vetoing.
    let keep = false;
    try {
      const hook = _d().keepAlive;
      keep = typeof hook === 'function' && hook(name) === true;
    } catch {
      keep = false; // REPORT via the close: a throwing hook is not a reason to hold the client open
    }
    if (keep) {
      _armIdle(name, entry);
      return;
    }
    // Idle close is fire-and-forget: a failure here must never surface as an unhandled rejection.
    closeServer(name).catch(() => { /* expected: a client that already died has nothing to close */ });
  }, idleMs));
  return entry.timer;
}

/**
 * Connect one MCP client for `name`. The connect is raced against `connectTimeoutMs` so a dead or
 * unresponsive server answers `mcp_server_unavailable` at the deadline rather than hanging.
 */
async function _connect(name, config, entry) {
  const sdk = _sdk();
  const { setTimeout: setT, clearTimeout: clrT } = _timers();
  let transport;
  try {
    transport = _createTransport(config, sdk);
  } catch (error) {
    throw _unavailable(name, error);
  }
  const client = new sdk.Client({ name: 'ctm-hub-bridge', version: '1.0.0' }, { capabilities: {} });
  const timeoutMs = Math.max(1, Number(_d().connectTimeoutMs) || DEFAULT_CONNECT_TIMEOUT_MS);
  let timer = null;
  const timeout = new Promise((_resolve, reject) => {
    timer = _unref(setT(() => reject(_namedError('mcp_server_unavailable', `${name}: connect timed out after ${timeoutMs} ms`)), timeoutMs));
  });
  try {
    await Promise.race([client.connect(transport), timeout]);
  } catch (error) {
    try { clrT(timer); } catch { /* expected: the timeout already fired */ }
    try { await client.close(); } catch { /* expected: a failed connect may leave nothing to close */ }
    try { await transport.close(); } catch { /* expected: the transport may already be closed */ }
    throw error && error.code === 'mcp_server_unavailable' ? error : _unavailable(name, error);
  }
  try { clrT(timer); } catch { /* expected: the timeout already cleared itself */ }
  entry.client = client;
  entry.transport = transport;
  _armIdle(name, entry);
  // This is a NEW client process, so every pageId handed out by the previous one is
  // void. Bump the per-server generation and tell the hook — a throw is REPORTED, never fatal.
  const generation = (Number(_generations.get(name)) || 0) + 1;
  _generations.set(name, generation);
  try {
    const hook = _d().onGeneration;
    if (typeof hook === 'function') hook(name, generation);
  } catch (error) {
    console.warn(`[hub-bridge-mcp] onGeneration('${name}') failed: ${(error && error.message) || error}`);
  }
  return client;
}

/**
 * The connected client for `server`, connecting lazily on first use. Unknown server ->
 * `mcp_server_not_allowed`; a connect/spawn failure -> `mcp_server_unavailable`.
 */
async function _clientFor(server) {
  const name = String(server || '');
  const config = _configs()[name];
  if (!config) {
    throw _namedError('mcp_server_not_allowed', `MCP server '${name || '(none)'}' is not in the hub allowlist`);
  }
  const existing = _entries.get(name);
  if (existing) {
    if (existing.client) {
      _armIdle(name, existing);
      return existing.client;
    }
    if (existing.connecting) return existing.connecting;
  }
  const fresh = existing || { client: null, transport: null, timer: null, connecting: null };
  _entries.set(name, fresh);
  fresh.connecting = _connect(name, config, fresh);
  try {
    const client = await fresh.connecting;
    fresh.connecting = null;
    return client;
  } catch (error) {
    fresh.connecting = null;
    // A failed connect must not leave a half-open entry behind: the next call retries from scratch.
    if (_entries.get(name) === fresh) _entries.delete(name);
    throw error;
  }
}

/**
 * A THROWN list/call error is a protocol or transport failure (a tool's own failure comes back as
 * `isError` in the result), so the cached client is dead: drop it, so the next call reconnects
 * instead of reusing it until the idle close (which every retry would keep pushing out).
 */
async function _evict(name, client) {
  const entry = _entries.get(name);
  if (entry && entry.client === client) await closeServer(name);
}

/** The tool list of one allowlisted server, projected to `{name, description, inputSchema}`. */
async function listTools(server) {
  const client = await _clientFor(server);
  let result;
  try {
    result = await client.listTools();
  } catch (error) {
    await _evict(String(server || ''), client);
    throw _unavailable(String(server || ''), error);
  }
  const tools = result && Array.isArray(result.tools) ? result.tools : [];
  return tools.map((tool) => ({
    name: String((tool && tool.name) || ''),
    description: tool && tool.description !== undefined ? String(tool.description) : undefined,
    inputSchema: (tool && tool.inputSchema) || { type: 'object' },
  }));
}

/**
 * Call one tool on one allowlisted server, returning the MCP result `{content, isError}` with
 * `truncated: true` when the 1 MiB ceiling forced a payload to be trimmed or dropped.
 */
async function callTool(server, tool, args) {
  const name = String(server || '');
  const client = await _clientFor(name);
  const toolName = String(tool || '');
  if (!toolName) throw _namedError('mcp_tool_required', 'tool is required');
  let result;
  try {
    result = await client.callTool({
      name: toolName,
      arguments: args && typeof args === 'object' ? args : {},
    });
  } catch (error) {
    await _evict(name, client);
    throw _unavailable(name, error);
  }
  return _capResult(result);
}

/**
 * The 1 MiB ceiling. Under the cap the result is returned as-is; over it,
 * TEXT goes first and an image is only dropped once no text block is left — a screenshot is the
 * expensive thing to re-take, and the old "keep while they fit, drop the image whole" order turned a
 * 400 KiB image into a text-only result. `truncated: true` says the payload was trimmed.
 */
function _capResult(result) {
  const value = result && typeof result === 'object' ? result : {};
  const isError = value.isError === true;
  const content = Array.isArray(value.content) ? value.content : [];
  let serialised;
  try {
    serialised = JSON.stringify({ ...value, content });
  } catch {
    // REPORT via truncated: a non-serialisable result can never cross the lane — say so rather than throw.
    return { content: [{ type: 'text', text: '[hub MCP result was not serialisable]' }], isError, truncated: true };
  }
  if (Buffer.byteLength(serialised, 'utf8') <= RESULT_MAX_BYTES) return { content, isError };

  const out = content.slice();
  const used = () => Buffer.byteLength(JSON.stringify({ isError, content: out, truncated: true }), 'utf8');
  const dropLast = (type) => {
    for (let i = out.length - 1; i >= 0; i -= 1) {
      if (out[i] && out[i].type === type) {
        out.splice(i, 1);
        return true;
      }
    }
    return false;
  };
  // Text blocks first (from the end), then image blocks, then anything else droppable.
  while (used() > RESULT_MAX_BYTES) {
    if (dropLast('text')) continue;
    if (dropLast('image')) continue;
    break; // only unknown block shapes left: nothing else is droppable
  }
  return { content: out, isError, truncated: true };
}

/**
 * Call one tool and return the RAW MCP result `{content, isError}` with NO
 * cap and NO truncation. The chrome-door executor shapes its own results (policy.shapeResult wraps
 * text in the untrusted-content envelope and holds the 1 MiB lane cap keeping images), so capping
 * here as well would drop the image the policy just worked to keep. Only the door calls this.
 */
async function callToolRaw(server, tool, args) {
  const name = String(server || '');
  const client = await _clientFor(name);
  const toolName = String(tool || '');
  if (!toolName) throw _namedError('mcp_tool_required', 'tool is required');
  try {
    return await client.callTool({
      name: toolName,
      arguments: args && typeof args === 'object' ? args : {},
    });
  } catch (error) {
    await _evict(name, client);
    throw _unavailable(name, error);
  }
}

/** How many client processes this process has opened for `server` (0 = never). */
function clientGeneration(server) {
  return Number(_generations.get(String(server || ''))) || 0;
}

/** Close the client for `name`, clearing its idle timer. Safe to call when nothing is open. */
async function closeServer(server) {
  const name = String(server || '');
  const entry = _entries.get(name);
  if (!entry) return false;
  _entries.delete(name);
  if (entry.timer) {
    try { _timers().clearTimeout(entry.timer); } catch { /* expected: the timer already fired */ }
  }
  try { if (entry.client) await entry.client.close(); } catch { /* expected: a dead client has nothing to close */ }
  try { if (entry.transport && typeof entry.transport.close === 'function') await entry.transport.close(); } catch { /* expected: the transport may already be closed */ }
  return true;
}

/** Close every connected client (server.js shutdown). Never throws. */
async function closeAll() {
  const names = [..._entries.keys()];
  // closeServer() already swallows everything it can; the extra guard is only so one dead client
  // can never stop the others from closing.
  await Promise.all(names.map((name) => closeServer(name).catch(() => { /* expected: one dead client must not block the rest */ })));
  _entries.clear();
}

/** Open server names — the test seam for "the client really closed after idle". */
function _openServers() {
  return [..._entries.keys()].sort();
}

function _resetForTests() {
  _deps = null;
  _entries.clear();
  _generations.clear();
  _sdkCache = null;
}

module.exports = {
  CHROME_DEVTOOLS_MCP_VERSION,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_GATEWAY_PORT,
  DEFAULT_IDLE_MS,
  RESULT_MAX_BYTES,
  resolveGatewayPort,
  serverConfigs,
  chromeDevtoolsArgs,
  configure,
  listTools,
  callTool,
  callToolRaw,
  clientGeneration,
  closeServer,
  closeAll,
  _openServers,
  _resetForTests,
};
