// Split entry loader for packages/agent/llm/default-fallback.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-agent-llm-default-fallback.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-agent-llm-default-fallback.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./default-fallback/state'), require.resolve('./default-fallback/parts/01-classify'), require.resolve('./default-fallback/parts/02-config-from'), require.resolve('./default-fallback/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./default-fallback/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./default-fallback/parts/01-classify');
require('./default-fallback/parts/02-config-from');
require('./default-fallback/init/01');
