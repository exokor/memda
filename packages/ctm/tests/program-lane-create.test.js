// @test-inputs: ../lib/program/lane-create.js ../lib/program/lane-marker.js ../lib/program/placement.js ../lib/program/harness-pick.js ../lib/program/lane-model.js ../lib/program/lane-launch.js ../lib/program/staffing.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/api/programs.js ../lib/auth-rules.js ../lib/api/programs/ ../lib/auth-rules/ ../lib/program/economy-wiring.js ../lib/storage/delegate-pref-mirror-store.js ../lib/migrations/v48-delegate-pref-mirror.js
// Split entry loader for packages/ctm/tests/program-lane-create.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-program-lane-create.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-program-lane-create.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./program-lane-create.test/state'), require.resolve('./program-lane-create.test/parts/01-machine'), require.resolve('./program-lane-create.test/init/01'), require.resolve('./program-lane-create.test/init/02')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./program-lane-create.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./program-lane-create.test/parts/01-machine');
require('./program-lane-create.test/init/01');
require('./program-lane-create.test/init/02');
