// Split entry loader for packages/agent/coding/goal/goal-controller.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-agent-coding-goal-goal-controller.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-agent-coding-goal-goal-controller.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./goal-controller/state'), require.resolve('./goal-controller/parts/01-revision-identity'), require.resolve('./goal-controller/init/01'), require.resolve('./goal-controller/init/02'), require.resolve('./goal-controller/init/03')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./goal-controller/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./goal-controller/parts/01-revision-identity');
require('./goal-controller/init/01');
require('./goal-controller/init/02');
require('./goal-controller/init/03');
