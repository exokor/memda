'use strict';

// The MCP protocol frontend. Owns POST/GET/DELETE /mcp/<serverName> sessions on top
// of the SDK's StreamableHTTPServerTransport (@modelcontextprotocol/sdk@1.30.0).
// Downstream servers (the actual codebase-memory/context7/playwright
// children) come later — here the "backend" is an injectable interface:
//   backend.inventory(serverName) -> Promise<[{name, description, inputSchema}]>
//   backend.callTool(serverName, sessionId, {name, arguments}) -> Promise<CallToolResult>
//   backend.onToolListChanged(cb)  // cb(serverName) fired when inventory changes
//
// SESSION ADOPTION (the load-bearing behavior): a POST/GET carrying an
// Mcp-Session-Id the hub does not recognize is never 404'd. It is ADOPTED — a
// fresh session is created bound to that exact id and served as if it had
// just been initialized. Rationale on record:
// neither claude-code (anthropics/claude-code#60949) nor codex
// (openai/codex#22571) recovers from a 404'd session id, so a spec-pure
// gateway turns its own restart into a silent tool outage for every live
// agent. This is a deliberate, documented localhost-single-user spec deviation.
//
// THE ADOPTION SEAM (read before touching this file): the SDK's
// StreamableHTTPServerTransport only consults `sessionIdGenerator` once, from
// inside `handlePostRequest`'s `isInitializationRequest` branch
// (dist/cjs/server/webStandardStreamableHttp.js:533 in @modelcontextprotocol/
// sdk@1.30.0: `this.sessionId = this.sessionIdGenerator?.()`). There is no
// public constructor option or method to bind a transport to a caller-chosen
// session id after the fact. So adoption works by:
//   1. Constructing a transport with `sessionIdGenerator: () => presentedId`
//      (a generator that always returns the id the client presented).
//   2. Replaying ONE synthetic `initialize` JSON-RPC request through the
//      transport's underlying `_webStandardTransport.handleRequest(webRequest,
//      { parsedBody })` — a private field, but the one the public Node-http
//      `StreamableHTTPServerTransport.handleRequest` itself forwards to
//      (streamableHttp.js:60-67), and the only seam that lets us supply a
//      pre-built JSON-RPC message without needing a real Node request stream.
//      This call is awaited to completion: `handlePostRequest` awaits
//      `onsessioninitialized` (registering the session into this hub's map)
//      SYNCHRONOUSLY before it ever dispatches the message or returns a
//      Response (webStandardStreamableHttp.js:525-539), so by the time our
//      await resolves, the session is guaranteed present in `state.sessions`.
//   3. The caller's ACTUAL request (the one that revealed the unknown session
//      id) is then served normally through the public `transport.handleRequest`
//      on the freshly adopted transport.
// This was verified empirically against the installed 1.30.0 SDK (see the PR/
// report) before being written into tests.

const crypto = require('node:crypto');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  LATEST_PROTOCOL_VERSION,
} = require('@modelcontextprotocol/sdk/types.js');

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function toolInputSchema(tool) {
  return tool && tool.inputSchema ? tool.inputSchema : { type: 'object', properties: {} };
}

// A stub backend used only when the gateway process has no real backend wired
// in yet. Never crashes the gateway; every server just reports zero
// tools until a real backend is injected via config/tests.
function createNoopBackend() {
  return {
    async inventory() { return []; },
    async callTool(serverName, sessionId, { name }) {
      throw new Error(`No downstream backend configured for '${serverName}' (tool '${name}') — not wired in`);
    },
    onToolListChanged() { /* no-op: nothing ever changes */ },
  };
}

// GatewaySessionHub. One hub instance owns every
// server-route's session map for the lifetime of the gateway process — a
// gateway restart is exactly "construct a fresh hub", which is what the
// restart-survival test simulates.
function createGatewayHub(options = {}) {
  const backend = options.backend || createNoopBackend();
  // Default ON — see the restart-survival gate and the
  // "every new flag defaults ON in source" rule. Tests toggle this off ONLY
  // to demonstrate the guard fails without the adoption branch.
  const adoptUnknownSessions = options.adoptUnknownSessions !== false;

  // serverName -> { sessions: Map<sessionId, {server, transport}>, adoptedCount, toolCalls }
  const serverStates = new Map();

  function getState(serverName) {
    let state = serverStates.get(serverName);
    if (!state) {
      state = { sessions: new Map(), adoptedCount: 0, toolCalls: 0 };
      serverStates.set(serverName, state);
    }
    return state;
  }

  function buildServer(serverName, state) {
    const server = new Server(
      { name: `mcp-gateway:${serverName}`, version: '1.0.0' },
      { capabilities: { tools: { listChanged: true } } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const tools = await backend.inventory(serverName);
      return { tools: (tools || []).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: toolInputSchema(tool),
      })) };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      state.toolCalls += 1;
      return backend.callTool(serverName, extra.sessionId, {
        name: request.params.name,
        arguments: request.params.arguments || {},
      });
    });
    return server;
  }

  // Creates a fresh McpServer+transport pair. `presetSessionId`, when given,
  // pins the transport's minted session id to that exact value (the adoption
  // seam described above); omit it for the normal spec-path initialize flow,
  // where the SDK mints a fresh crypto-random id itself.
  async function createSession(serverName, state, presetSessionId) {
    const server = buildServer(serverName, state);
    let registeredId = null;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: presetSessionId ? () => presetSessionId : () => crypto.randomUUID(),
      onsessioninitialized: (sessionId) => {
        registeredId = sessionId;
        state.sessions.set(sessionId, { server, transport });
      },
    });
    transport.onclose = () => {
      const sessionId = registeredId || transport.sessionId;
      if (sessionId) {
        state.sessions.delete(sessionId);
        // This fires for BOTH a DELETE
        // (handleDelete drives the transport's own close) and any other
        // transport close (idle SSE drop, socket reset) — the single place
        // a session leaves this hub's map, so it's the single place the
        // downstream backend needs to hear about it to reap per-session
        // children. Best-effort: never let a backend error break session
        // teardown.
        if (typeof backend.onSessionClosed === 'function') {
          try { backend.onSessionClosed(sessionId); } catch (error) {
            console.error(`[mcp-gateway] backend.onSessionClosed('${sessionId}') failed: ${error && error.message}`);
          }
        }
      }
    };
    await server.connect(transport);
    return transport;
  }

  // The adoption path: mint a session bound to `presentedSessionId` by
  // replaying a synthetic initialize through the transport's internal
  // Web-standard handler (see file header for why this seam and not another).
  async function adoptSession(serverName, state, presentedSessionId) {
    const transport = await createSession(serverName, state, presentedSessionId);
    const initMessage = {
      jsonrpc: '2.0',
      id: `mcp-gateway-adopt-${crypto.randomUUID()}`,
      method: 'initialize',
      params: {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'mcp-gateway-session-adoption', version: '1.0.0' },
      },
    };
    const syntheticRequest = new Request(`http://127.0.0.1/mcp/${encodeURIComponent(serverName)}`, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
    });
    // Private-field seam, deliberately used — see file header. `parsedBody`
    // means the SDK never tries to read a body off our synthetic Request.
    await transport._webStandardTransport.handleRequest(syntheticRequest, { parsedBody: initMessage });
    state.adoptedCount += 1;
    return transport;
  }

  async function handlePost(serverName, state, sessionId, req, res) {
    if (sessionId) {
      const existing = state.sessions.get(sessionId);
      if (existing) {
        await existing.transport.handleRequest(req, res);
        return;
      }
      if (!adoptUnknownSessions) {
        sendJson(res, 404, { error: 'Session not found' });
        return;
      }
      const transport = await adoptSession(serverName, state, sessionId);
      await transport.handleRequest(req, res);
      return;
    }
    // No session id: either a genuine initialize request (the SDK will mint a
    // fresh id and register it via onsessioninitialized) or an invalid
    // non-initialize request (the SDK 400s it itself, and this transport is
    // simply discarded, unregistered).
    const transport = await createSession(serverName, state, null);
    await transport.handleRequest(req, res);
  }

  async function handleGet(serverName, state, sessionId, req, res) {
    if (!sessionId) {
      sendJson(res, 400, { error: 'Mcp-Session-Id header is required' });
      return;
    }
    const existing = state.sessions.get(sessionId);
    if (existing) {
      await existing.transport.handleRequest(req, res);
      return;
    }
    if (!adoptUnknownSessions) {
      sendJson(res, 404, { error: 'Session not found' });
      return;
    }
    // Applies to GET too: a client reconnecting its standalone SSE
    // stream after a gateway restart must not be 404'd either.
    const transport = await adoptSession(serverName, state, sessionId);
    await transport.handleRequest(req, res);
  }

  async function handleDelete(serverName, state, sessionId, req, res) {
    if (!sessionId) {
      sendJson(res, 400, { error: 'Mcp-Session-Id header is required' });
      return;
    }
    const existing = state.sessions.get(sessionId);
    if (!existing) {
      // Deleting a session that doesn't exist (already gone, or never
      // adopted) is not itself a case the adoption path needs to paper over — nothing is
      // lost by reporting 404 here, since a DELETE carries no tool call the
      // client is waiting on.
      sendJson(res, 404, { error: 'Session not found' });
      return;
    }
    await existing.transport.handleRequest(req, res);
  }

  // Routes POST/GET/DELETE /mcp/<serverName>. Callers (the gateway worker's
  // router) are responsible for Origin/bearer checks and path parsing —
  // `serverName` here is already the decoded route segment.
  async function handleRequest(serverName, req, res) {
    const state = getState(serverName);
    const sessionId = req.headers['mcp-session-id'];
    switch (req.method) {
      case 'POST':
        await handlePost(serverName, state, sessionId, req, res);
        return;
      case 'GET':
        await handleGet(serverName, state, sessionId, req, res);
        return;
      case 'DELETE':
        await handleDelete(serverName, state, sessionId, req, res);
        return;
      default:
        sendJson(res, 405, { error: 'Method not allowed' });
    }
  }

  // Re-emit list_changed once per connected session on that session's
  // own stream — never a cross-session broadcast (the spec is silent there;
  // fanout is gateway logic, done here one call per live session).
  function fireToolListChanged(serverName) {
    const state = serverStates.get(serverName);
    if (!state) return;
    for (const { server } of state.sessions.values()) {
      server.sendToolListChanged();
    }
  }

  if (typeof backend.onToolListChanged === 'function') {
    backend.onToolListChanged((serverName) => fireToolListChanged(serverName));
  }

  // /_status per-server block: {class, plus the fields below}.
  function getStatus() {
    const out = {};
    for (const [serverName, state] of serverStates) {
      out[serverName] = {
        sessions: state.sessions.size,
        adopted: state.adoptedCount,
        toolCalls: state.toolCalls,
      };
    }
    return out;
  }

  return { handleRequest, getStatus, adoptUnknownSessions };
}

module.exports = { createGatewayHub, createNoopBackend };
