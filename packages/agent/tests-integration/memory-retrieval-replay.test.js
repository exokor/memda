// Split entry loader for packages/agent/tests-integration/memory-retrieval-replay.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-agent-tests-integration-memory-retrieval-replay.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-agent-tests-integration-memory-retrieval-replay.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./memory-retrieval-replay.test/state'), require.resolve('./memory-retrieval-replay.test/parts/01-search-stub'), require.resolve('./memory-retrieval-replay.test/init/01'), require.resolve('./memory-retrieval-replay.test/init/02'), require.resolve('./memory-retrieval-replay.test/init/03')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./memory-retrieval-replay.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./memory-retrieval-replay.test/parts/01-search-stub');
require('./memory-retrieval-replay.test/init/01');
require('./memory-retrieval-replay.test/init/02');
require('./memory-retrieval-replay.test/init/03');
