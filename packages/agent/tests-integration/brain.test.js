// Split entry loader for packages/agent/tests-integration/brain.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-agent-tests-integration-brain.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-agent-tests-integration-brain.test.json
// Do not edit by hand; edit the part or init file the code moved to.
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./brain.test/state'), require.resolve('./brain.test/parts/01-setup-test'), require.resolve('./brain.test/init/01'), require.resolve('./brain.test/init/02')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./brain.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./brain.test/parts/01-setup-test');
require('./brain.test/init/01');
require('./brain.test/init/02');
