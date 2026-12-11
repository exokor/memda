'use strict';

// Read-only
// access to the shared MCP gateway's persisted tool inventory, for consumers
// that are NOT the gateway process. Today that is context/context-builder.js,
// which lists MCP tool names in chat context.
//
// WHY A SIBLING MODULE, not a function inside lib/mcp-gateway-downstream.js:
// that file sits exactly at its lib/file-size-lint.js ratchet ceiling (745
// lines), so it may not grow by a single line. This module owns the path
// resolution and reuses that file's `loadInventoryCache` (exported for exactly
// this purpose) so there is still ONE cache reader in the tree, not two.
//
// The downstream require is LAZY on purpose: lib/mcp-gateway-downstream.js
// loads @modelcontextprotocol/sdk/client/* at its top, and this module is
// reached from context-builder, which every process that renders chat context
// loads — including read-only workers that must not gain an SDK dependency
// just to list tool names.
//
// PATH RESOLUTION uses lib/mcp-gateway-generation.js's resolveConfigPathFor():
//   MEMDA_MCP_GATEWAY_CONFIG -> ~/.memda/mcp-gateway.json
// and then the config's own `inventoryCachePath` -> DEFAULT_INVENTORY_PATH —
// the same fallback DownstreamManager applies (mcp-gateway-process.js's
// loadBackend() passes `inventoryCachePath: config.inventoryCachePath`).
//
// Never throws: a missing/unreadable/malformed config or cache reads as {}.
// The caller lists its configured servers and shows no tool names for them,
// which is what the caller did before the gateway had ever run.

const fs = require('node:fs');
const { resolveConfigPathFor } = require('./mcp-gateway-generation');

// An explicit path wins, then the shared env/default resolution. No argv[2]:
// this module runs in chat/agent processes, whose argv is not a gateway config.
// lib/mcp-gateway-client.js passes the gateway a config argv only when one came
// from options or MEMDA_MCP_GATEWAY_CONFIG, which resolveConfigPathFor reads too.
function resolveConfigPath(explicitConfigPath, env = process.env) {
  if (explicitConfigPath) return explicitConfigPath;
  return resolveConfigPathFor(null, env);
}

function readInventorySnapshot(options = {}) {
  const { loadInventoryCache, DEFAULT_INVENTORY_PATH } = require('./mcp-gateway-downstream');
  if (options.path) return loadInventoryCache(options.path);
  let cachePath = DEFAULT_INVENTORY_PATH;
  try {
    const parsed = JSON.parse(fs.readFileSync(resolveConfigPath(options.configPath, options.env), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && typeof parsed.inventoryCachePath === 'string' && parsed.inventoryCachePath) {
      cachePath = parsed.inventoryCachePath;
    }
  } catch { /* expected: the gateway config is absent/unreadable/malformed (a host that never ran the gateway, or a half-written atomic replace) — then the gateway's own DEFAULT_INVENTORY_PATH is what the gateway itself would use */ }
  return loadInventoryCache(cachePath);
}

// The persisted shape is { [serverName]: { serverName, tools: [{ name }], cachedAt } }
// (DownstreamManager's saveInventoryCache). Returns null — not [] — when the
// server has no entry or no tools, so the caller keeps its "omit the tool list
// entirely" rendering instead of printing a bare em dash.
function inventoryToolNames(inventory, serverName) {
  const entry = inventory && typeof inventory === 'object' ? inventory[serverName] : null;
  const tools = entry && Array.isArray(entry.tools) ? entry.tools : null;
  if (!tools || tools.length === 0) return null;
  const names = tools.map((tool) => String((tool && tool.name) || '')).filter(Boolean);
  return names.length > 0 ? names : null;
}

module.exports = { readInventorySnapshot, inventoryToolNames, resolveConfigPath };
