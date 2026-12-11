'use strict';

// The ONE resolver for the MCP gateway's on-disk locations. Every consumer (gateway migrate, the
// ownership-snapshot writer/reader in mcp-integration, session plugin routing, the gateway's
// inventory cache) resolves through here so an instance that pins its own gateway config
// (MEMDA_MCP_GATEWAY_CONFIG, which the installer sets to <data>/mcp-gateway.json) never reads or
// writes the user's real ~/.memda.
//
//   config file   : MEMDA_MCP_GATEWAY_CONFIG when set, else <home>/.memda/mcp-gateway.json
//   live-data root: dirname(config)/live-data when the env is set, else <home>/.memda/live-data
//   owned boundary: dirname(config) when the env is set, else <home> (the directory chain the
//                   snapshot writer holds to its private-directory law)
// With the env unset every path is byte-identical to the historical hardcoded ~/.memda layout.

const os = require('node:os');
const path = require('node:path');

function resolveGatewayPaths({ homeDir, env = process.env } = {}) {
  const home = homeDir || os.homedir();
  const override = env && env.MEMDA_MCP_GATEWAY_CONFIG;
  const configPath = override ? path.resolve(override) : path.join(home, '.memda', 'mcp-gateway.json');
  const liveDataRoot = override
    ? path.join(path.dirname(configPath), 'live-data')
    : path.join(home, '.memda', 'live-data');
  return {
    configPath,
    liveDataRoot,
    snapshotRoot: path.join(liveDataRoot, 'mcp-gateway-snapshots'),
    inventoryCachePath: path.join(liveDataRoot, 'mcp-gateway-inventory.json'),
    ownedBoundary: override ? path.dirname(configPath) : home,
  };
}

module.exports = { resolveGatewayPaths };
