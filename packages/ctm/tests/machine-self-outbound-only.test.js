// @test-inputs: ../lib/migrations/v63-machine-self-outbound-only.js ../lib/machine-self.js ../lib/api/machine-pool.js ../lib/instance-manifest.js ../db.js ../public/js/app/machines-page.js ../public/js/app/machines-reach.js ../lib/population-contract.js ../lib/population-configuration.js ../lib/storage/hub-role-store.js ../lib/migrations/hub-role.js ../db/ ../lib/storage/coordinator-switch-store.js ../lib/api/machine-pool/
// Split entry loader for packages/ctm/tests/machine-self-outbound-only.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-machine-self-outbound-only.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-machine-self-outbound-only.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./machine-self-outbound-only.test/state'), require.resolve('./machine-self-outbound-only.test/parts/01-hub-role'), require.resolve('./machine-self-outbound-only.test/init/01'), require.resolve('./machine-self-outbound-only.test/init/02')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./machine-self-outbound-only.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./machine-self-outbound-only.test/parts/01-hub-role');
require('./machine-self-outbound-only.test/init/01');
require('./machine-self-outbound-only.test/init/02');
