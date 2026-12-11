// @test-inputs: ../lib/program/grants.js ../lib/program/events.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/api/programs.js ../lib/auth-rules.js ../lib/db-domain-tables.js ../lib/conversation-store-v2.js ../lib/program/transcript-recent.js ../lib/remote-relay-store.js ../../shared/conversation-provenance.js ../lib/api/programs/ ../lib/auth-rules/ ../lib/program/events/
// Split entry loader for packages/ctm/tests/program-grants.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-program-grants.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-program-grants.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./program-grants.test/state'), require.resolve('./program-grants.test/parts/01-world'), require.resolve('./program-grants.test/init/01'), require.resolve('./program-grants.test/init/02')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./program-grants.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./program-grants.test/parts/01-world');
require('./program-grants.test/init/01');
require('./program-grants.test/init/02');
