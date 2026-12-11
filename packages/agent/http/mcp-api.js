'use strict';

// Verbatim-moved out of handleMemdaApi
// (api-memda.js) — the MCP integration routes.
//
// The legacy MCP *scan/inventory* surface was deleted here. The
// five routes that used to live in this file — server listing, scan status, the
// scan trigger, connect and auth — existed only to render and drive the legacy
// MCP tab, which the native Connections view replaced. The shared MCP gateway
// owns upstream connectivity now, and the gateway's own persisted inventory is
// what chat context reads (context/context-builder.js), so the brain
// `mcp_tools_cache` table and the scan lifecycle are gone with them. Their
// `apiRead`, `ownerClient` and `mcpScanLifecycle` deps went too — nothing left
// here reads them.
//
// The three routes below stay: `setup-private-services-lifetime.js` drives
// integrations/inject/test during first-run setup.
const { jsonResponse } = require('./api-utils');

function handleMcpApi(req, res, url, deps) {
  const p = url.pathname;
  const m = req.method;

  // GET /api/memda/mcp/integrations — check which AI tools have Memda MCP configured
  if (p === '/api/memda/mcp/integrations' && m === 'GET') {
    try {
      const { detectMcpIntegrations } = require('../lib/mcp-integration');
      const memdaPort = parseInt(process.env.MEMDA_PORT) || 3457;
      const results = detectMcpIntegrations(memdaPort);
      jsonResponse(res, { data: results, memdaPort });
    } catch (e) {
      jsonResponse(res, { data: [], error: e.message });
    }
    return true;
  }

  // POST /api/memda/mcp/inject — run MCP config injection for all detected AI tools
  if (p === '/api/memda/mcp/inject' && m === 'POST') {
    // ensureMcpIntegrations is now async
    // — this route handler itself stays synchronous (it must `return true`
    // immediately to signal "handled" to the caller), so the async work runs
    // in an IIFE that resolves the response once the write completes.
    (async () => {
      try {
        const { ensureMcpIntegrations, memdaMcpUrl } = require('../lib/mcp-integration');
        const { getMcpClientOwnership } = require('../lib/mcp-client-ownership');
        const memdaPort = parseInt(process.env.MEMDA_PORT) || 3457;
        // Explicit user action, but still one owner per HOME: an instance whose bridge is not the
        // registered `memda` must not overwrite the owner's registration (lib/mcp-client-ownership.js).
        const ownership = getMcpClientOwnership({ homeDir: require('node:os').homedir(), ownHttpUrl: memdaMcpUrl(memdaPort), log: () => {} });
        if (!ownership.owner) {
          jsonResponse(res, {
            ok: false,
            error: `Another Memda instance owns this user's MCP client registrations (registered bridge: ${ownership.owningScript}, in ${ownership.conflictPath}); this instance will not overwrite them.`,
            owningScript: ownership.owningScript,
            conflictPath: ownership.conflictPath,
          }, 409);
          return;
        }
        const results = await ensureMcpIntegrations(memdaPort);
        const added = results.filter(r => r.kind === 'mcp_config' && (r.action === 'added' || r.action === 'updated')).length;
        const instructions = results.filter(r => r.kind === 'agent_instructions' && (r.action === 'added' || r.action === 'updated')).length;
        try { require('../telemetry').track('mcp_inject', { added, instructions, total: results.length }); } catch { /* expected: telemetry.track('mcp_inject') — the telemetry module refuses when telemetry is disabled or its DB is unavailable; the inject results are already computed and returned in the response */ }
        jsonResponse(res, { ok: true, results });
      } catch (e) {
        jsonResponse(res, { ok: false, error: e.message });
      }
    })();
    return true;
  }

  // GET /api/memda/mcp/test - verify the live Memda MCP endpoint responds
  if (p === '/api/memda/mcp/test' && m === 'GET') {
    try {
      const { testMemdaMcpEndpoint } = require('../lib/mcp-integration');
      const memdaPort = parseInt(process.env.MEMDA_PORT) || 3457;
      testMemdaMcpEndpoint(memdaPort, { timeoutMs: 1500 })
        .then(result => jsonResponse(res, { data: result, memdaPort }))
        .catch(e => jsonResponse(res, { data: { ok: false, error: e.message }, memdaPort }, 500));
    } catch (e) {
      jsonResponse(res, { data: { ok: false, error: e.message } }, 500);
    }
    return true;
  }

  return false;
}

module.exports = {
  handleMcpApi,
};
