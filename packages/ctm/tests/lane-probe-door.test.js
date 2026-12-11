// @test-inputs: ../lib/api/lane-probe.js ../lib/lane-probe/door.js ../lib/storage/probe-receipt-store.js ../lib/lane-probe/sandbox.js ../lib/lane-probe/tokens.js ../lib/lane-probe/flags.js ../lib/migrations/v91-probe-receipts.js ../../shared/sqlite-write-lock.js ../../../tools/fast-precommit.js ../../../tools/lib-test-env.js ../bin/ctm-probe-mcp.js ./helpers/source-slice.js
// Split entry loader for packages/ctm/tests/lane-probe-door.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-lane-probe-door.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-lane-probe-door.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./lane-probe-door.test/state'), require.resolve('./lane-probe-door.test/parts/01-drive-shim'), require.resolve('./lane-probe-door.test/init/01'), require.resolve('./lane-probe-door.test/init/02')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./lane-probe-door.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./lane-probe-door.test/parts/01-drive-shim');
require('./lane-probe-door.test/init/01');
require('./lane-probe-door.test/init/02');
