// Split entry loader for packages/ctm/lib/feedback-store.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-lib-feedback-store.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-lib-feedback-store.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./feedback-store/state'), require.resolve('./feedback-store/parts/01-functions'), require.resolve('./feedback-store/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./feedback-store/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./feedback-store/parts/01-functions');
require('./feedback-store/init/01');
