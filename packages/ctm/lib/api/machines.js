// Split entry loader for packages/ctm/lib/api/machines.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-lib-api-machines.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-lib-api-machines.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./machines/state'), require.resolve('./machines/parts/01-self-hub'), require.resolve('./machines/parts/02-handle-machine'), require.resolve('./machines/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./machines/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./machines/parts/01-self-hub');
require('./machines/parts/02-handle-machine');
require('./machines/init/01');
