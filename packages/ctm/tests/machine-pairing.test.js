// @test-inputs: ../lib/machine-pairing.js ../lib/machine-pair-attempts.js ../lib/pool-discovery.js ../lib/api/machines.js ../lib/api/machine-pool.js ../lib/api/machine-pairing.js ../lib/api/machines/ ../lib/machine-pin-upgrade.js ../lib/peer-transport.js ../lib/lan-listener.js ../lib/api/machine-pool/ ../lib/peer-transport/
// Split entry loader for packages/ctm/tests/machine-pairing.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-machine-pairing.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-machine-pairing.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./machine-pairing.test/state'), require.resolve('./machine-pairing.test/parts/01-create-fake'), require.resolve('./machine-pairing.test/init/01'), require.resolve('./machine-pairing.test/init/02')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./machine-pairing.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./machine-pairing.test/parts/01-create-fake');
require('./machine-pairing.test/init/01');
require('./machine-pairing.test/init/02');
