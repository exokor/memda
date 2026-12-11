// @test-inputs: ../lib/program/lane-outcome.js ../lib/migrations/v78-program-lane-outcomes.js ../lib/program/program-ops.js ../lib/program/lane-close.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/storage/program-criteria-store.js ../lib/landing/queue.js ../lib/landing/git.js ../lib/transcript-source.js ../bin/lane-outcomes-backfill.js ../bin/lead-scorecard.js ../lib/program/report.js ../lib/program/program-close.js ../lib/program/watchdog.js ../lib/program/watchdog-lane-steps.js ../lib/program/lane-create.js ../lib/migrations/v89-lane-outcome-policy-columns.js ../lib/migrations/v86-lane-final-reviews.js ../lib/storage/lane-review-store.js ../lib/program/lane-marker.js ../lib/lane-review/constants.js
// Split entry loader for packages/ctm/tests/program-lane-outcome.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-program-lane-outcome.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-program-lane-outcome.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./program-lane-outcome.test/state'), require.resolve('./program-lane-outcome.test/parts/01-open-store'), require.resolve('./program-lane-outcome.test/init/01'), require.resolve('./program-lane-outcome.test/init/02')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./program-lane-outcome.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./program-lane-outcome.test/parts/01-open-store');
require('./program-lane-outcome.test/init/01');
require('./program-lane-outcome.test/init/02');
