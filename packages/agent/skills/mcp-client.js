'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const {
  McpPhase,
  defaultMcpLifecycleRegistry,
} = require('../coding/mcp-lifecycle');
const {
  createExternalNetworkPolicy,
  evaluateHostForPolicy,
} = require('@memda/shared/network/external-network-guard');
const { strFlag } = require('../lib/env-flags');
// The option-aware `{ config, cacheKey }` connection layer lives here, so this file
// stays at its ratchet baseline; see skills/mcp-scoped-connection.js for the rationale.
const {
  getScopedConnection,
  callScopedMcpTool,
  disconnectScopedConnection,
} = require('./mcp-scoped-connection');
const { startLoopbackCallback } = require('../lib/loopback-callback');
const { writeTokenFile0600, readTokenFile } = require('../lib/oauth-token-file');
const { homeDir } = require('@memda/shared/platform/fs-path.js');
const CLAUDE_DIR = path.join(homeDir(), '.claude');
const DEFAULT_MCP_REQUEST_TIMEOUT_MS = 30_000;

// This module reads the REAL ~/.claude.json and performs
// remote fetches (discovery, MCP JSON-RPC calls, and a full OAuth dance with
// redirects) outside local-only mode — on primary that is "audit" mode,
// where the module runs unobserved at the application layer because the
// guard's own fetch patch logs under one process-wide `ctx`, not a
// per-call-site tag. This is observability ONLY: never throws, never
// refuses/alters a fetch based on the result.
function netGuardLog(line) {
  // Routed through lib/env-flags per project lint rules; preserves the
  // shared guard's exact-literal-'0' semantics (only '0' silences, unlike
  // boolFlag's wider falsy-token set) rather than duplicating a second,
  // slightly-different truthiness parser.
  if (strFlag('CTM_NETWORK_GUARD_LOG', '') === '0') return;
  console.log(line);
}

function auditHostCheck(url, via) {
  try {
    const host = new URL(url).hostname;
    const policy = createExternalNetworkPolicy(process.env);
    const result = evaluateHostForPolicy(host, policy);
    netGuardLog(
      `[net-guard] host-check ctx=mcp-client via=${via} host=${result.host} mode=${result.mode} allowed=${result.allowed}`
    );
    return host;
  } catch {
    /* expected: audit logging must never break a real fetch — degrade to no log */
    return null;
  }
}

function registrableDomain(hostname) {
  const parts = String(hostname || '').split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  return parts.slice(-2).join('.');
}

// Redirect-chain audit. Every one of this module's 6 fetch
// sites keeps the default `redirect: 'follow'` behavior — UNCHANGED — so by
// the time this runs, fetch has already resolved any redirect chain itself.
// This only compares the *requested* host against the settled
// `response.url` host and warns when the registrable domain differs; it
// can't see intermediate hops (fetch resolved those internally), so the
// reported chain is the single observed hop (requested -> final).
//
// A manual `redirect: 'manual'` bounded-loop re-implementation was
// considered and rejected for ALL 6 sites, not just the POST ones: two
// sites carry Authorization headers and two are POST-with-body OAuth calls
// where a hand-rolled loop risks silently diverging from the redirect spec
// fetch already implements correctly (cross-origin header stripping,
// 303-forces-GET, etc). Auditing every site the same way keeps this
// module's behavior provably byte-identical to what it was, rather than
// identical-for-4-sites and reimplemented-for-2.
function auditRedirectChain(requestedHost, res, via) {
  try {
    if (!requestedHost || !res || !res.url) return;
    const finalHost = new URL(res.url).hostname;
    if (!finalHost || finalHost === requestedHost) return;
    if (registrableDomain(finalHost) === registrableDomain(requestedHost)) return;
    netGuardLog(
      `[net-guard] observed-redirect ctx=mcp-client from=${requestedHost} to=${finalHost} chain=1 via=${via}`
    );
  } catch {
    /* expected: audit-only path, never let a redirect-audit failure surface */
  }
}

function getMcpRequestTimeoutMs() {
  const parsed = Number.parseInt(String(process.env.MEMDA_MCP_REQUEST_TIMEOUT_MS || ''), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MCP_REQUEST_TIMEOUT_MS;
  return Math.min(5 * 60_000, Math.max(1_000, parsed));
}

// Cache of active MCP connections
const connections = new Map();

/**
 * Read all MCP server configs from Claude Code.
 */
function loadMcpConfigs() {
  // Dev hermeticity. Under CTM_NETWORK_MODE=local-only (dev.sh's
  // default), an mcp-scan fanning out to the REAL ~/.claude.json/
  // settings.json/mcp.json/.credentials.json would connect to production
  // corporate MCP endpoints from inside a throwaway dev process. Return
  // empty before touching any config file rather than filtering configs
  // after the fact — the point is to never read the real files at all.
  try {
    if (createExternalNetworkPolicy(process.env).mode === 'local-only') {
      console.log('[mcp-client] local-only: skipping MCP config discovery (would read real ~/.claude config)');
      return {};
    }
  } catch { /* expected: policy construction is best-effort — a broken/absent guard module must degrade to today's unrestricted discovery, not break MCP */ }

  const configs = {};

  // From settings.json (HTTP servers)
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(CLAUDE_DIR, 'settings.json'), 'utf8'));
    for (const [name, cfg] of Object.entries(settings.mcpServers || {})) {
      configs[name] = { ...cfg, name };
    }
  } catch { /* expected: readFileSync/JSON.parse of ~/.claude/settings.json — ENOENT when Claude Code has no settings file, or a malformed user edit; the other three config sources still populate configs */ }

  // From .claude.json (global MCP servers — search, observability, etc.)
  try {
    const claudeJson = JSON.parse(fs.readFileSync(path.join(homeDir(), '.claude.json'), 'utf8'));
    for (const [name, cfg] of Object.entries(claudeJson.mcpServers || {})) {
      if (!configs[name]) configs[name] = { ...cfg, name };
    }
  } catch { /* expected: readFileSync/JSON.parse of ~/.claude.json — ENOENT on a host without Claude Code's global config, or a malformed edit; servers from settings.json/mcp.json/.credentials.json still populate configs */ }

  // From mcp.json (stdio servers)
  try {
    const mcp = JSON.parse(fs.readFileSync(path.join(CLAUDE_DIR, 'mcp.json'), 'utf8'));
    for (const [name, cfg] of Object.entries(mcp.mcpServers || mcp)) {
      if (name === 'mcpServers') continue;
      configs[name] = { ...cfg, name };
    }
  } catch { /* expected: readFileSync/JSON.parse of ~/.claude/mcp.json — ENOENT when no stdio servers are configured, or a malformed edit; HTTP servers from the other sources still populate configs */ }

  // From .credentials.json — OAuth-authenticated MCP servers (search, Slack, observability, etc.)
  // Re-read every time since Claude Code may refresh tokens
  try {
    const creds = JSON.parse(fs.readFileSync(path.join(CLAUDE_DIR, '.credentials.json'), 'utf8'));
    const mcpOAuth = creds.mcpOAuth || {};
    for (const [key, entry] of Object.entries(mcpOAuth)) {
      const serverName = entry.serverName || key.split('|')[0];
      // Skip if already configured from settings.json (but allow credential override)
      if (configs[serverName] && !configs[serverName]._fromCredentials) {
        // Update token on existing config if we have a fresher one
        if (entry.accessToken && entry.serverUrl) {
          configs[serverName].oauth = {
            accessToken: entry.accessToken,
            refreshToken: entry.refreshToken,
            expiresAt: entry.expiresAt,
          };
        }
        continue;
      }
      // Only add servers that have a URL and a valid (non-expired) access token
      const isExpired = entry.expiresAt && entry.expiresAt < Date.now();
      if (entry.serverUrl && entry.accessToken && !isExpired) {
        configs[serverName] = {
          name: serverName,
          type: 'http',
          url: entry.serverUrl,
          oauth: {
            accessToken: entry.accessToken,
            refreshToken: entry.refreshToken,
            expiresAt: entry.expiresAt,
          },
          _fromCredentials: true,
        };
      }
    }
  } catch { /* expected: readFileSync/JSON.parse of ~/.claude/.credentials.json — ENOENT until Claude Code completes an OAuth login, or a malformed file; token-less configs are kept and their 401 drives the OAuth discovery path */ }

  for (const [name, config] of Object.entries(configs)) {
    try { defaultMcpLifecycleRegistry.registerConfig(name, config); } catch (err) { console.warn('[mcp-client] lifecycle registerConfig failed for ' + name + ': ' + (err?.message || err)); }
  }
  return configs;
}

/**
 * MCP stdio transport — spawns a process and communicates via JSON-RPC over stdin/stdout
 */
class StdioTransport extends EventEmitter {
  constructor(config) {
    super();
    this.config = config;
    this.process = null;
    this.buffer = '';
    this.nextId = 1;
    this.pending = new Map();
    this.initialized = false;
  }

  async connect() {
    const env = { ...process.env, ...(this.config.env || {}), MEMDA_BRAIN_OPEN: 'readonly' }; // An MCP child never migrates the live brain
    this.process = spawn(this.config.command, this.config.args || [], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: homeDir(),
    });

    this.process.stdout.on('data', (data) => {
      this.buffer += data.toString();
      this._processBuffer();
    });

    this.process.stderr.on('data', (data) => {
      // MCP servers may log to stderr — ignore
    });

    this.process.on('error', (err) => {
      console.error(`[mcp-client] Process error for ${this.config.name}:`, err.message);
    });

    this.process.on('exit', (code) => {
      this.initialized = false;
      this.process = null;
      // Reject all pending requests
      for (const [id, { reject }] of this.pending) {
        reject(new Error(`MCP server ${this.config.name} exited with code ${code}`));
      }
      this.pending.clear();
    });

    // Initialize
    await this._send('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'memda', version: '0.1.0' },
    });

    // Send initialized notification (no id, no response expected)
    this._write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    this.initialized = true;
  }

  async _send(method, params) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timeoutMs = getMcpRequestTimeoutMs();
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (result) => { clearTimeout(timeout); resolve(result); },
        reject: (err) => { clearTimeout(timeout); reject(err); },
      });

      this._write({ jsonrpc: '2.0', id, method, params });
    });
  }

  _write(msg) {
    if (!this.process || !this.process.stdin.writable) {
      throw new Error(`MCP server ${this.config.name} not connected`);
    }
    this.process.stdin.write(JSON.stringify(msg) + '\n');
  }

  _processBuffer() {
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) {
            reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          } else {
            resolve(msg.result);
          }
        }
      } catch { /* expected: JSON.parse of one stdout line from the stdio MCP server — servers that print banners or log text to stdout emit non-JSON lines; the line is dropped and the matching request still resolves from its own JSON-RPC reply or the _send timeout */ }
    }
  }

  async listTools() {
    const result = await this._send('tools/list', {});
    return result.tools || [];
  }

  async callTool(name, args) {
    const result = await this._send('tools/call', { name, arguments: args });
    return result;
  }

  disconnect() {
    const err = new Error(`MCP server ${this.config.name} disconnected`);
    for (const [, { reject }] of this.pending) {
      try { reject(err); } catch { /* expected: reject() of a pending request's promise callback — a Promise executor callback does not throw, so this guard only keeps one malformed pending entry from stopping the loop that fails the remaining requests; pending.clear() below drops them all */ }
    }
    this.pending.clear();
    if (this.process) {
      this.process.kill();
      this.process = null;
    }
    this.initialized = false;
  }
}

/**
 * MCP HTTP transport — sends JSON-RPC over HTTP POST
 */
class HttpTransport {
  constructor(config) {
    this.config = config;
    this.url = config.url;
    this.nextId = 1;
    this.initialized = false;
    this.sessionUrl = null;
    // Start with static headers from config (e.g. a remote log or incident-service bearer token)
    this.authHeaders = config.headers ? { ...config.headers } : {};
  }

  async connect() {
    // Try to load OAuth token if configured
    if (this.config.oauth) {
      this._loadOAuthToken();
    }
    // Also try loading a previously saved token from our own storage
    if (!this.authHeaders['Authorization']) {
      this._loadSavedToken();
    }

    try {
      // Initialize
      const result = await this._send('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'memda', version: '0.1.0' },
      });

      // Send initialized notification
      await this._sendNotification('notifications/initialized');
      this.initialized = true;
      return result;
    } catch (err) {
      // If 401, try to discover OAuth and re-throw with auth info
      if (err.message && err.message.includes('401')) {
        const oauthMeta = await this._discoverOAuth();
        if (oauthMeta) {
          err.oauthDiscovered = true;
          err.oauthMeta = oauthMeta;
        }
      }
      throw err;
    }
  }

  _loadSavedToken() {
    try {
      // Check slack-mcp.js token for Slack servers (setup page uses this path)
      if (this.config.url && this.config.url.includes('mcp.slack.com')) {
        const slackTokenPath = path.join(CLAUDE_DIR, 'memda-slack-token.json');
        if (fs.existsSync(slackTokenPath)) {
          const data = readTokenFile(slackTokenPath);
          if (data.access_token) {
            this.authHeaders['Authorization'] = 'Bearer ' + data.access_token;
            return;
          }
        }
      }
      const tokenPath = path.join(CLAUDE_DIR, 'memda-mcp-tokens', this.config.name + '.json');
      if (fs.existsSync(tokenPath)) {
        const data = readTokenFile(tokenPath);
        if (data.access_token && (!data.expires_at || data.expires_at > Date.now())) {
          this.authHeaders['Authorization'] = 'Bearer ' + data.access_token;
        }
      }
    } catch { /* expected: readFileSync/JSON.parse of ~/.claude/.credentials.json or memda-mcp-tokens/<server>.json — ENOENT when no token has been saved yet, or a malformed file; authHeaders stays empty and the server's 401 drives the OAuth discovery path */ }
  }

  async _discoverOAuth() {
    try {
      // Standard MCP OAuth discovery: /.well-known/oauth-authorization-server at the server's origin
      const urlObj = new URL(this.url);
      const discoveryUrl = urlObj.origin + '/.well-known/oauth-authorization-server';
      const requestedHost = auditHostCheck(discoveryUrl, 'discover');
      const res = await fetch(discoveryUrl, { signal: AbortSignal.timeout(5000) });
      auditRedirectChain(requestedHost, res, 'discover');
      if (res.ok) {
        const meta = await res.json();
        return {
          authorization_endpoint: meta.authorization_endpoint,
          token_endpoint: meta.token_endpoint,
          registration_endpoint: meta.registration_endpoint,
          scopes_supported: meta.scopes_supported,
          issuer: meta.issuer,
        };
      }
    } catch { /* expected: fetch of /.well-known/oauth-authorization-server — servers without OAuth return 404/ECONNREFUSED or exceed the 5s timeout; returning null tells the 401 handler no discovery metadata exists and the original auth error is thrown */ }
    return null;
  }

  _loadOAuthToken() {
    // First check if the config already has an OAuth token (from .credentials.json)
    if (this.config.oauth && this.config.oauth.accessToken) {
      this.authHeaders['Authorization'] = `Bearer ${this.config.oauth.accessToken}`;
      return;
    }
    // Fallback: try file-based token storage
    const tokenPaths = [
      path.join(CLAUDE_DIR, '.mcp-auth', this.config.name, 'tokens.json'),
      path.join(CLAUDE_DIR, 'mcp-tokens', this.config.name + '.json'),
    ];
    for (const p of tokenPaths) {
      try {
        if (fs.existsSync(p)) {
          const tokens = JSON.parse(fs.readFileSync(p, 'utf8'));
          if (tokens.access_token) {
            this.authHeaders['Authorization'] = `Bearer ${tokens.access_token}`;
            return;
          }
        }
      } catch { /* expected: readFileSync/JSON.parse of one file-based token path (.mcp-auth/<server>/tokens.json, mcp-tokens/<server>.json) — ENOENT when that store was never used, or a malformed file; the next path is tried and the 401 handler covers the rest */ }
    }
  }

  async _send(method, params) {
    const id = this.nextId++;
    const body = { jsonrpc: '2.0', id, method };
    if (params) body.params = params;

    const callUrl = this.sessionUrl || this.url;
    const requestedHost = auditHostCheck(callUrl, 'call');
    const res = await fetch(callUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        ...this.authHeaders,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(getMcpRequestTimeoutMs()),
    });
    auditRedirectChain(requestedHost, res, 'call');

    // Check for session URL in Mcp-Session header
    const sessionHeader = res.headers.get('mcp-session');
    if (sessionHeader) this.sessionUrl = this.url;

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`MCP HTTP error ${res.status}: ${text.slice(0, 200)}`);
    }

    const contentType = res.headers.get('content-type') || '';

    // Handle SSE responses
    if (contentType.includes('text/event-stream')) {
      const text = await res.text();
      // Parse SSE for the result
      for (const line of text.split('\n')) {
        if (line.startsWith('data: ')) {
          try {
            const data = JSON.parse(line.slice(6));
            if (data.id === id) {
              if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
              return data.result;
            }
          } catch (e) {
            if (e.message.includes('MCP')) throw e;
          }
        }
      }
      return null;
    }

    // Handle JSON response
    const data = await res.json();
    if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
    return data.result;
  }

  async _sendNotification(method) {
    try {
      const notifyUrl = this.sessionUrl || this.url;
      const requestedHost = auditHostCheck(notifyUrl, 'call');
      const res = await fetch(notifyUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.authHeaders },
        body: JSON.stringify({ jsonrpc: '2.0', method }),
        signal: AbortSignal.timeout(5000),
      });
      auditRedirectChain(requestedHost, res, 'call');
    } catch { /* expected: POST of a JSON-RPC notification (no reply expected) — the server may have closed the session or the 5s timeout fires; a dead session shows up as the HTTP status of the next request */ }
  }

  async listTools() {
    const result = await this._send('tools/list', {});
    return result?.tools || [];
  }

  async callTool(name, args) {
    return this._send('tools/call', { name, arguments: args });
  }

  disconnect() {
    this.initialized = false;
    this.sessionUrl = null;
  }
}

// A test process (node:test sets NODE_TEST_CONTEXT; the hermetic runner sets CTM_TEST_HERMETIC=1) must never
// spawn the memda MCP stdio proxy named by the user's MCP config: it is the live install's never-exiting
// proxy and the test hangs forever (a box held 2 slots for 23 h). Refused before any spawn; no opt-out.
function liveSpawnRefusal(serverName, config, env = process.env) {
  if (!env.NODE_TEST_CONTEXT && String(env.CTM_TEST_HERMETIC || '') !== '1') return null;
  const entries = config && config.command ? [config.command, ...(Array.isArray(config.args) ? config.args : [])] : [];
  if (!entries.some((entry) => typeof entry === 'string' && path.basename(entry) === 'memda-mcp-stdio.js')) return null;
  const err = new Error(`MCP server "${serverName}" (memda-mcp-stdio.js): a test process may not spawn the live memda MCP `
    + 'stdio proxy. Pass enableMcpTools: false or an explicit mcpClient to runAgentLoop under test.');
  err.code = 'MCP_TEST_LIVE_SPAWN_REFUSED';
  return err;
}

// The primitives skills/mcp-scoped-connection.js composes. `lifecycleFor` keeps the
// existing `defaultMcpLifecycleRegistry.get(name[, config])` call shape.
const scopedHost = {
  connections,
  loadMcpConfigs,
  liveSpawnRefusal,
  HttpTransport,
  StdioTransport,
  lifecycleFor: (name, config) => defaultMcpLifecycleRegistry.get(name, config),
};

/**
 * Get or create a connection to an MCP server.
 */
async function getConnection(serverName, options) {
  return getScopedConnection(scopedHost, serverName, options);
}

/**
 * List all available MCP tools across all configured servers.
 */
async function listAllTools() {
  const configs = loadMcpConfigs();
  const allTools = [];

  for (const [name, config] of Object.entries(configs)) {
    const lifecycle = defaultMcpLifecycleRegistry.get(name, config);
    try {
      const conn = await getConnection(name);
      lifecycle.enter(McpPhase.TOOL_DISCOVERY);
      const tools = await conn.listTools();
      lifecycle.setTools(tools);
      lifecycle.ready({ toolCount: tools.length });
      for (const tool of tools) {
        allTools.push({ ...tool, server: name });
      }
    } catch (err) {
      lifecycle.fail(McpPhase.TOOL_DISCOVERY, err);
      console.error(`[mcp-client] Failed to list tools from ${name}:`, err.message);
    }
  }

  return allTools;
}

/**
 * Call an MCP tool on a specific server.
 */
async function callMcpTool(serverName, toolName, args, options) {
  return callScopedMcpTool(scopedHost, serverName, toolName, args, options);
}

/**
 * Disconnect all MCP servers.
 */
function disconnectAll() {
  for (const [name, conn] of connections) {
    const lifecycle = defaultMcpLifecycleRegistry.get(name);
    try {
      lifecycle.enter(McpPhase.SHUTDOWN);
      conn.disconnect();
      lifecycle.enter(McpPhase.CLEANUP);
    } catch (err) {
      lifecycle.fail(McpPhase.CLEANUP, err);
    }
  }
  connections.clear();
}

/**
 * Disconnect ONE cached connection; see skills/mcp-scoped-connection.js.
 */
function disconnect(cacheKey, serverName) {
  return disconnectScopedConnection(scopedHost, cacheKey, serverName);
}

function getActiveConnections() {
  return connections;
}

function getMcpLifecycleReport() {
  return defaultMcpLifecycleRegistry.report();
}

// Token file 0600 on every write (lib/oauth-token-file.js); dir/name injectable for tests.
function writeMcpToken(dir, serverName, data) {
  return writeTokenFile0600(path.join(dir, serverName + '.json'), data);
}

/**
 * Run OAuth flow for an MCP server: discover metadata, register client,
 * open browser for auth, handle callback, save token.
 * Loopback-only listeners via lib/loopback-callback.js. opts (tests only):
 * { port, openBrowser(url), fetchImpl, clock, tokenDir }.
 */
async function authenticateMcpServer(serverName, opts = {}) {
  const configs = loadMcpConfigs();
  const config = configs[serverName];
  if (!config) throw new Error('MCP server "' + serverName + '" not found');

  // Slack uses its own OAuth flow — delegate to slack-mcp.js
  if (config.url && config.url.includes('mcp.slack.com')) {
    const slackMcp = require('../tools/slack-mcp');
    return slackMcp.authenticate(opts);
  }

  const fetchImpl = opts.fetchImpl || fetch;

  // Discover OAuth metadata
  const urlObj = new URL(config.url);
  const discoveryUrl = urlObj.origin + '/.well-known/oauth-authorization-server';
  const discoveryHost = auditHostCheck(discoveryUrl, 'discover');
  const discRes = await fetchImpl(discoveryUrl, { signal: AbortSignal.timeout(5000) });
  auditRedirectChain(discoveryHost, discRes, 'discover');
  if (!discRes.ok) throw new Error('No OAuth discovery at ' + discoveryUrl);
  const meta = await discRes.json();

  if (!meta.authorization_endpoint || !meta.token_endpoint) {
    throw new Error('OAuth metadata missing endpoints');
  }

  const CALLBACK_PORT = opts.port || 3119;
  const CALLBACK_PATH = '/callback';
  const callbackUrl = 'http://localhost:' + CALLBACK_PORT + CALLBACK_PATH;

  // Dynamic client registration (if supported)
  let clientId, clientSecret;
  if (meta.registration_endpoint) {
    const registrationHost = auditHostCheck(meta.registration_endpoint, 'oauth');
    const regRes = await fetchImpl(meta.registration_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Memda AI Agent',
        redirect_uris: [callbackUrl],
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
      signal: AbortSignal.timeout(10000),
    });
    auditRedirectChain(registrationHost, regRes, 'oauth');
    if (regRes.ok) {
      const reg = await regRes.json();
      clientId = reg.client_id;
      clientSecret = reg.client_secret;
    }
  }
  // Fallback: use configured clientId if dynamic registration fails
  if (!clientId && config.oauth?.clientId) {
    clientId = config.oauth.clientId;
  }
  if (!clientId) throw new Error('No client_id available (dynamic registration failed and none configured)');

  // PKCE challenge
  const crypto = require('crypto');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const state = crypto.randomBytes(16).toString('hex');

  // Determine scopes
  const scopes = (meta.scopes_supported || []).filter(function(s) {
    return ['mcp', 'openid', 'search', 'people', 'chat', 'offline_access'].includes(s);
  }).join(' ') || 'mcp';

  const authUrl = meta.authorization_endpoint
    + '?response_type=code'
    + '&client_id=' + encodeURIComponent(clientId)
    + '&redirect_uri=' + encodeURIComponent(callbackUrl)
    + '&scope=' + encodeURIComponent(scopes)
    + '&state=' + state
    + '&code_challenge=' + codeChallenge
    + '&code_challenge_method=S256';

  const openInBrowser = opts.openBrowser || ((url) => require('child_process').execFile('open', [url], (err) => { if (err) console.error('[mcp-client] Failed to open browser:', err.message); }));

  const tokenDir = opts.tokenDir || path.join(CLAUDE_DIR, 'memda-mcp-tokens');

  return startLoopbackCallback({
    port: CALLBACK_PORT,
    path: CALLBACK_PATH,
    expectedState: state,
    timeoutMessage: 'OAuth timeout (2 minutes)',
    logPrefix: '[mcp-client]',
    setTimeout: opts.clock && opts.clock.setTimeout,
    clearTimeout: opts.clock && opts.clock.clearTimeout,
    openBrowser: function() {
      console.log('[mcp-client] Opening browser for ' + serverName + ' OAuth...');
      openInBrowser(authUrl);
    },
    respond: {
      success: () => '<html><body style="font-family:system-ui;text-align:center;padding:40px"><h2>Memda connected to ' + serverName + '!</h2><p>You can close this tab.</p></body></html>',
      error: function(err) {
        if (err && err.code === 'OAUTH_CANCELLED') {
          return {
            status: 200,
            html: 'OAuth authorization for ' + serverName + ' was not granted (' + err.oauthError + ').',
          };
        }
        // Historical status for a failed exchange: 500 (unchanged).
        return { status: 500, html: 'Token exchange failed: ' + (err && err.message) };
      },
    },
    onComplete: async function(token) {
      // Exchange code for token
      const tokenBody = new URLSearchParams({
        grant_type: 'authorization_code',
        code: token.code,
        redirect_uri: callbackUrl,
        client_id: clientId,
        code_verifier: codeVerifier,
      });
      if (clientSecret) tokenBody.set('client_secret', clientSecret);

      const tokenHost = auditHostCheck(meta.token_endpoint, 'oauth');
      const tokenRes = await fetchImpl(meta.token_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: tokenBody.toString(),
      });
      auditRedirectChain(tokenHost, tokenRes, 'oauth');

      if (!tokenRes.ok) {
        const errText = await tokenRes.text();
        throw new Error('Token exchange failed: ' + errText.slice(0, 200));
      }

      const tokenData = await tokenRes.json();

      writeMcpToken(tokenDir, serverName, {
        access_token: tokenData.access_token,
        refresh_token: tokenData.refresh_token,
        expires_at: tokenData.expires_in ? Date.now() + tokenData.expires_in * 1000 : null,
        obtained_at: new Date().toISOString(),
        server: serverName,
      });

      return tokenData.access_token;
    },
  });
}

module.exports = {
  loadMcpConfigs,
  getConnection,
  getActiveConnections,
  getMcpLifecycleReport,
  listAllTools,
  callMcpTool,
  authenticateMcpServer,
  writeMcpToken,
  disconnectAll,
  disconnect,
  StdioTransport,
  HttpTransport,
  // Exported for direct unit testing of the observability
  // helpers without a live network round trip.
  auditHostCheck,
  auditRedirectChain,
  registrableDomain,
};
