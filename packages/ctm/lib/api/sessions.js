// Split entry loader for packages/ctm/lib/api/sessions.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-lib-api-sessions.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-lib-api-sessions.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./sessions/state'), require.resolve('./sessions/parts/01-functions'), require.resolve('./sessions/parts/02-functions'), require.resolve('./sessions/parts/03-functions'), require.resolve('./sessions/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./sessions/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./sessions/parts/01-functions');
require('./sessions/parts/02-functions');
require('./sessions/parts/03-functions');
require('./sessions/init/01');
