// Split entry loader for packages/ctm/workers/read-pool-worker.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-workers-read-pool-worker.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-workers-read-pool-worker.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./read-pool-worker/state'), require.resolve('./read-pool-worker/parts/01-parser'), require.resolve('./read-pool-worker/parts/02-parse-json'), require.resolve('./read-pool-worker/parts/03-scoped-row'), require.resolve('./read-pool-worker/parts/04-run-op'), require.resolve('./read-pool-worker/parts/05-pump'), require.resolve('./read-pool-worker/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./read-pool-worker/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./read-pool-worker/parts/01-parser');
require('./read-pool-worker/parts/02-parse-json');
require('./read-pool-worker/parts/03-scoped-row');
require('./read-pool-worker/parts/04-run-op');
require('./read-pool-worker/parts/05-pump');
require('./read-pool-worker/init/01');
