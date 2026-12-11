// @test-inputs: ../lib/lane-trial/checkpoint.js ../lib/lane-trial/checkpoint-brief.js ../lib/lane-trial/store.js ../lib/lane-trial/guardrail.js ../lib/lane-trial/enroll.js ../lib/lane-trial/report.js ../lib/storage/lane-trial-store.js ../lib/migrations/v85-lane-trials.js ../lib/api/programs/ ../lib/program/lane-create.js ../lib/program/board.js ../lib/program/watchdog.js ../bin/lane-trial-report.js ../../../tools/checkpoint-receipt-check.js ../../agent/lib/program-tools.js ../../agent/memory/ctm-context-client/parts/02-program-lane.js
// Split entry loader for packages/ctm/tests/lane-trial-checkpoint.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-lane-trial-checkpoint.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-lane-trial-checkpoint.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./lane-trial-checkpoint.test/state'), require.resolve('./lane-trial-checkpoint.test/parts/01-memory-db'), require.resolve('./lane-trial-checkpoint.test/init/01'), require.resolve('./lane-trial-checkpoint.test/init/02')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./lane-trial-checkpoint.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./lane-trial-checkpoint.test/parts/01-memory-db');
require('./lane-trial-checkpoint.test/init/01');
require('./lane-trial-checkpoint.test/init/02');
