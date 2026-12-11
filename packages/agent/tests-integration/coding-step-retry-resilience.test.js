// Split entry loader for packages/agent/tests-integration/coding-step-retry-resilience.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-agent-tests-integration-coding-step-retry-resilience.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-agent-tests-integration-coding-step-retry-resilience.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./coding-step-retry-resilience.test/state'), require.resolve('./coding-step-retry-resilience.test/parts/01-temp-cwd'), require.resolve('./coding-step-retry-resilience.test/init/01'), require.resolve('./coding-step-retry-resilience.test/init/02'), require.resolve('./coding-step-retry-resilience.test/init/03')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./coding-step-retry-resilience.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./coding-step-retry-resilience.test/parts/01-temp-cwd');
require('./coding-step-retry-resilience.test/init/01');
require('./coding-step-retry-resilience.test/init/02');
require('./coding-step-retry-resilience.test/init/03');
