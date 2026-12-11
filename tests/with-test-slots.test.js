// Split entry loader for tests/with-test-slots.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/tests-with-test-slots.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/tests-with-test-slots.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./with-test-slots.test/state'), require.resolve('./with-test-slots.test/parts/01-assert-logical'), require.resolve('./with-test-slots.test/parts/02-owner-read'), require.resolve('./with-test-slots.test/init/01'), require.resolve('./with-test-slots.test/init/02'), require.resolve('./with-test-slots.test/init/03'), require.resolve('./with-test-slots.test/init/04'), require.resolve('./with-test-slots.test/init/05'), require.resolve('./with-test-slots.test/init/06'), require.resolve('./with-test-slots.test/init/07')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./with-test-slots.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./with-test-slots.test/parts/01-assert-logical');
require('./with-test-slots.test/parts/02-owner-read');
require('./with-test-slots.test/init/01');
require('./with-test-slots.test/init/02');
require('./with-test-slots.test/init/03');
require('./with-test-slots.test/init/04');
require('./with-test-slots.test/init/05');
require('./with-test-slots.test/init/06');
require('./with-test-slots.test/init/07');
