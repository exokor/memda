'use strict';

// The per-run scoped MCP servers
// (the chrome door). Composes the base coding MCP client with `extraServers`, each connected with
// its own `{ config, cacheKey }` so one run's shim never aliases another's. Relocated out of
// coding/capability-broker.js so that file stays at its ratchet baseline.

const isTestLiveSpawnRefusal = (err) => err?.code === 'MCP_TEST_LIVE_SPAWN_REFUSED';

const cacheKeyFor = (name, scope) => `${name}#${scope}`;

function scopedOptionsFor(extras, scope, name) {
  return extras[name] ? { config: extras[name], cacheKey: cacheKeyFor(name, scope) } : {};
}

/**
 * List tools from `namedServers`, using a per-run `{ config, cacheKey }` for any name present in
 * `extraServers`. Relocated from capability-broker.js; the `extraServers`/`connectionScope`
 * defaults preserve the plain single-argument `getConnection(server)` call exactly.
 */
async function listNamedServerTools(moduleRef, namedServers = [], extraServers = {}, connectionScope = '') {
  const out = [];
  for (const server of namedServers || []) {
    try {
      const conn = await moduleRef.getConnection(server, scopedOptionsFor(extraServers, connectionScope, server));
      const tools = await conn.listTools();
      for (const tool of tools || []) out.push({ ...tool, server });
    } catch (err) {
      if (isTestLiveSpawnRefusal(err)) throw err;
      /* expected: getConnection()/listTools() throw for an optional MCP server that is
         missing or unauthenticated; that server simply contributes no tools and the caller
         still gets the other servers' tools plus the generic mcp_call bridge. */
    }
  }
  return out;
}

/**
 * Compose a base coding MCP client (`{ listTools, callTool }`) with the run's extra scoped servers.
 * With no extras the base client is returned untouched (same functions). The result also carries
 * `close()`, which the run boundary calls to disconnect the scoped connections (errors REPORTED,
 * never fatal).
 */
function withScopedServers(base, { mcpModule = null, extraServers = {}, connectionScope = '', logger = console } = {}) {
  const extras = extraServers && typeof extraServers === 'object' ? extraServers : {};
  const names = Object.keys(extras);
  if (!names.length) return base;
  const scope = String(connectionScope || '');
  const moduleRef = mcpModule || require('../skills/mcp-client');
  return {
    async listTools() {
      const [baseTools, scoped] = await Promise.all([
        base.listTools(),
        listNamedServerTools(moduleRef, names, extras, scope),
      ]);
      return [...baseTools, ...scoped];
    },
    callTool(serverName, toolName, toolArgs) {
      if (!extras[serverName]) return base.callTool(serverName, toolName, toolArgs);
      return moduleRef.callMcpTool(serverName, toolName, toolArgs || {}, scopedOptionsFor(extras, scope, serverName));
    },
    async close() {
      for (const name of names) {
        try {
          if (typeof moduleRef.disconnect === 'function') moduleRef.disconnect(cacheKeyFor(name, scope), name);
        } catch (err) {
          /* REPORT: a door connection that will not die must not break run teardown. */
          if (logger?.warn) logger.warn(`[coding-capabilities] MCP disconnect failed for ${name}: ${err.message}`);
        }
      }
    },
  };
}

module.exports = { listNamedServerTools, withScopedServers };
