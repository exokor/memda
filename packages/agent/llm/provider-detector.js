// Split entry loader for packages/agent/llm/provider-detector.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-agent-llm-provider-detector.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-agent-llm-provider-detector.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./provider-detector/state'), require.resolve('./provider-detector/parts/01-detect-from'), require.resolve('./provider-detector/parts/02-detect-all'), require.resolve('./provider-detector/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./provider-detector/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./provider-detector/parts/01-detect-from');
require('./provider-detector/parts/02-detect-all');
require('./provider-detector/init/01');
