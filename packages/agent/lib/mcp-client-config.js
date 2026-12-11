// Split entry loader for packages/agent/lib/mcp-client-config.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-agent-lib-mcp-client-config.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-agent-lib-mcp-client-config.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./mcp-client-config/state'), require.resolve('./mcp-client-config/parts/01-freeze-secondary'), require.resolve('./mcp-client-config/parts/02-is-supported'), require.resolve('./mcp-client-config/parts/03-plan-entry'), require.resolve('./mcp-client-config/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./mcp-client-config/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./mcp-client-config/parts/01-freeze-secondary');
require('./mcp-client-config/parts/02-is-supported');
require('./mcp-client-config/parts/03-plan-entry');
require('./mcp-client-config/init/01');
