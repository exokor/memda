// Split entry loader for packages/ctm/lib/landing/queue-holds.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-lib-landing-queue-holds.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-lib-landing-queue-holds.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./queue-holds/state'), require.resolve('./queue-holds/parts/01-queue-owned'), require.resolve('./queue-holds/parts/02-queue-owned-2'), require.resolve('./queue-holds/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./queue-holds/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./queue-holds/parts/01-queue-owned');
require('./queue-holds/parts/02-queue-owned-2');
require('./queue-holds/init/01');
