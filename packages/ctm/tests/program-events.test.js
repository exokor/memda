// @test-inputs: ../lib/program/events.js ../lib/program/rulings.js ../lib/program/report.js ../lib/program/store-read.js ../lib/program/stage.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/program/events/
// Split entry loader for packages/ctm/tests/program-events.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-program-events.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-program-events.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./program-events.test/state'), require.resolve('./program-events.test/parts/01-world'), require.resolve('./program-events.test/init/01'), require.resolve('./program-events.test/init/02')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./program-events.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./program-events.test/parts/01-world');
require('./program-events.test/init/01');
require('./program-events.test/init/02');
