// Split entry loader for tools/test-slot-delegation.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/tools-test-slot-delegation.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/tools-test-slot-delegation.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./test-slot-delegation/state'), require.resolve('./test-slot-delegation/parts/01-validate-descriptor'), require.resolve('./test-slot-delegation/parts/02-release-loan'), require.resolve('./test-slot-delegation/parts/03-acquire-exact'), require.resolve('./test-slot-delegation/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./test-slot-delegation/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./test-slot-delegation/parts/01-validate-descriptor');
require('./test-slot-delegation/parts/02-release-loan');
require('./test-slot-delegation/parts/03-acquire-exact');
require('./test-slot-delegation/init/01');
