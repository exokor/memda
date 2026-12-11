// Split entry loader for packages/agent/lib/resource-governor.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-agent-lib-resource-governor.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-agent-lib-resource-governor.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./resource-governor/state'), require.resolve('./resource-governor/parts/01-resolve-foreground'), require.resolve('./resource-governor/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./resource-governor/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./resource-governor/parts/01-resolve-foreground');
require('./resource-governor/init/01');
