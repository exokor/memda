// Split entry loader for tools/logical-source.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/tools-logical-source.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/tools-logical-source.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./logical-source/state'), require.resolve('./logical-source/parts/01-collect-header'), require.resolve('./logical-source/parts/02-read-logical'), require.resolve('./logical-source/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./logical-source/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./logical-source/parts/01-collect-header');
require('./logical-source/parts/02-read-logical');
require('./logical-source/init/01');
