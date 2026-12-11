// Split entry loader for packages/agent/tests-integration/model-registry-write-invariant.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-agent-tests-integration-model-registry-write-invariant.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-agent-tests-integration-model-registry-write-invariant.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./model-registry-write-invariant.test/state'), require.resolve('./model-registry-write-invariant.test/parts/01-seed-live'), require.resolve('./model-registry-write-invariant.test/init/01'), require.resolve('./model-registry-write-invariant.test/init/02'), require.resolve('./model-registry-write-invariant.test/init/03')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./model-registry-write-invariant.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./model-registry-write-invariant.test/parts/01-seed-live');
require('./model-registry-write-invariant.test/init/01');
require('./model-registry-write-invariant.test/init/02');
require('./model-registry-write-invariant.test/init/03');
