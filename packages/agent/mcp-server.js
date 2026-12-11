// Split entry loader for packages/agent/mcp-server.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-agent-mcp-server.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-agent-mcp-server.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./mcp-server/state'), require.resolve('./mcp-server/parts/01-env-flag'), require.resolve('./mcp-server/parts/02-build-degraded'), require.resolve('./mcp-server/parts/03-route-wall'), require.resolve('./mcp-server/parts/04-evidence-from'), require.resolve('./mcp-server/parts/05-format-source'), require.resolve('./mcp-server/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./mcp-server/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./mcp-server/parts/01-env-flag');
require('./mcp-server/parts/02-build-degraded');
require('./mcp-server/parts/03-route-wall');
require('./mcp-server/parts/04-evidence-from');
require('./mcp-server/parts/05-format-source');
require('./mcp-server/init/01');
