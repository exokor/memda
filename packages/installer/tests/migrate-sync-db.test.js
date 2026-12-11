// Split entry loader for packages/installer/tests/migrate-sync-db.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-installer-tests-migrate-sync-db.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-installer-tests-migrate-sync-db.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./migrate-sync-db.test/state'), require.resolve('./migrate-sync-db.test/parts/01-table-state'), require.resolve('./migrate-sync-db.test/init/01'), require.resolve('./migrate-sync-db.test/init/02')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const S = require('./migrate-sync-db.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./migrate-sync-db.test/parts/01-table-state');
require('./migrate-sync-db.test/init/01');
require('./migrate-sync-db.test/init/02');
