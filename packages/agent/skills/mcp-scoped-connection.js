'use strict';

// The option-aware MCP connection
// layer, relocated out of skills/mcp-client.js so that file stays at its ratchet baseline.
//
// mcp-client.js owns the module-scoped connection cache and the transport/lifecycle primitives; it
// hands them in as `host`. This module owns the per-call `{ config, cacheKey }` handling: a
// caller-supplied `config` (the chrome door's per-run shim) is used verbatim instead of
// `loadMcpConfigs()[name]`, and the transport is cached under `cacheKey` so one session's shim never
// aliases another's. Called with no options it reproduces the earlier single-argument path exactly.

const { McpPhase } = require('../coding/mcp-lifecycle');

async function getScopedConnection(host, serverName, { config = null, cacheKey = serverName } = {}) {
  const { connections } = host;
  if (connections.has(cacheKey)) {
    const conn = connections.get(cacheKey);
    if (conn.initialized) return conn;
    // Reconnect if disconnected
    connections.delete(cacheKey);
  }

  const resolved = config ? { name: serverName, ...config } : host.loadMcpConfigs()[serverName];
  if (!resolved) throw new Error(`MCP server "${serverName}" not found in config`);
  const lifecycle = host.lifecycleFor(serverName, resolved);

  const refusal = host.liveSpawnRefusal(serverName, resolved);
  if (refusal) { lifecycle.fail(McpPhase.SERVER_REGISTRATION, refusal, { recoverable: false }); throw refusal; }

  let transport;
  if ((resolved.type === 'http' || resolved.type === 'sse') && resolved.url) {
    transport = new host.HttpTransport(resolved);
  } else if (resolved.command) {
    transport = new host.StdioTransport(resolved);
  } else {
    const err = new Error(`Unsupported MCP server config for "${serverName}"`);
    lifecycle.fail(McpPhase.SERVER_REGISTRATION, err, { recoverable: false });
    throw err;
  }

  lifecycle.enter(McpPhase.SPAWN_CONNECT, { type: resolved.type || (resolved.command ? 'stdio' : 'http') });
  try {
    lifecycle.enter(McpPhase.INITIALIZE_HANDSHAKE);
    await transport.connect();
    lifecycle.ready();
  } catch (err) {
    lifecycle.fail(McpPhase.INITIALIZE_HANDSHAKE, err);
    try { transport.disconnect(); } catch { /* expected: transport.disconnect during handshake-failure cleanup — the child or stream may already be closed (EPIPE/ERR_STREAM_DESTROYED); the handshake error is rethrown on the next line and lifecycle.fail already recorded it */ }
    throw err;
  }
  connections.set(cacheKey, transport);
  return transport;
}

async function callScopedMcpTool(host, serverName, toolName, args, { config = null, cacheKey = serverName } = {}) {
  const conn = await getScopedConnection(host, serverName, { config, cacheKey });
  const lifecycle = host.lifecycleFor(serverName);
  lifecycle.enter(McpPhase.INVOCATION, { toolName });
  try {
    return await conn.callTool(toolName, args);
  } catch (err) {
    lifecycle.fail(McpPhase.INVOCATION, err, { toolName });
    throw err;
  }
}

/**
 * Disconnect ONE cached connection. `cacheKey` is what the connection was cached under —
 * `serverName`, or `<serverName>#<scope>` for a per-run connection — and `serverName` names its
 * lifecycle tracker. Returns false when nothing is cached under `cacheKey`.
 */
function disconnectScopedConnection(host, cacheKey, serverName = cacheKey) {
  const conn = host.connections.get(cacheKey);
  if (!conn) return false;
  const lifecycle = host.lifecycleFor(serverName);
  try {
    lifecycle.enter(McpPhase.SHUTDOWN);
    conn.disconnect();
    lifecycle.enter(McpPhase.CLEANUP);
  } catch (err) {
    lifecycle.fail(McpPhase.CLEANUP, err);
  }
  host.connections.delete(cacheKey);
  return true;
}

module.exports = { getScopedConnection, callScopedMcpTool, disconnectScopedConnection };
