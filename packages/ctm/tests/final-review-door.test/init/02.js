// @test-inputs: ../../../lib/lane-review/final-review.js ../../../lib/lane-review/reviewer-pick.js ../../../lib/lane-review/constants.js ../../../lib/lane-review/finding-evidence.js ../../../lib/lane-review/store.js ../../../lib/lane-review/doubt-ledger.js ../../../lib/lane-review/final-review-flag.js ../../../lib/storage/lane-review-store.js ../../../lib/migrations/v86-lane-final-reviews.js ../../../lib/migrations/v90-lane-review-ledger.js ../../../lib/landing/final-review-gate.js ../../../lib/landing/git.js ../../../lib/lane-trial/checkpoint.js ../../../lib/lane-trial/checkpoint-brief.js ../../../lib/program/lane-marker.js ../../../lib/program/report.js ../../../lib/program/staffing.js ../../../lib/program/program-spend.js ../../../lib/storage/program-store.js ../../../lib/api/programs.js ../../../lib/api/programs/ ../../../lib/session-create/delegate-worker/parts/02-retire-worker.js ../../../../shared/work-ledger.js
// Split entry loader for packages/ctm/tests/final-review-door.test/init/02.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-final-review-door.test-init-02.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-final-review-door.test-init-02.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./02/state'), require.resolve('./02/parts/01-request-and'), require.resolve('./02/init/01'), require.resolve('./02/init/02')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./02/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./02/parts/01-request-and');
require('./02/init/01');
require('./02/init/02');
