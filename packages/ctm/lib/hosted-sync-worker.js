// Split entry loader for packages/ctm/lib/hosted-sync-worker.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-lib-hosted-sync-worker.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-lib-hosted-sync-worker.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./hosted-sync-worker/state'), require.resolve('./hosted-sync-worker/parts/01-subscribe-resume'), require.resolve('./hosted-sync-worker/parts/02-resolve-population'), require.resolve('./hosted-sync-worker/parts/03-make-catalog'), require.resolve('./hosted-sync-worker/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./hosted-sync-worker/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./hosted-sync-worker/parts/01-subscribe-resume');
require('./hosted-sync-worker/parts/02-resolve-population');
require('./hosted-sync-worker/parts/03-make-catalog');
require('./hosted-sync-worker/init/01');
