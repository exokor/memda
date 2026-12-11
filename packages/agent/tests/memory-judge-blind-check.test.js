// Split entry loader for packages/agent/tests/memory-judge-blind-check.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-agent-tests-memory-judge-blind-check.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-agent-tests-memory-judge-blind-check.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./memory-judge-blind-check.test/state'), require.resolve('./memory-judge-blind-check.test/parts/01-stub-complete'), require.resolve('./memory-judge-blind-check.test/init/01'), require.resolve('./memory-judge-blind-check.test/init/02')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./memory-judge-blind-check.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./memory-judge-blind-check.test/parts/01-stub-complete');
require('./memory-judge-blind-check.test/init/01');
require('./memory-judge-blind-check.test/init/02');
