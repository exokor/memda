// @test-inputs: ../public/css/app.css
// Split entry loader for packages/ctm/tests/stream-view-prime.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-stream-view-prime.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-stream-view-prime.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./stream-view-prime.test/state'), require.resolve('./stream-view-prime.test/parts/01-make-element'), require.resolve('./stream-view-prime.test/init/01'), require.resolve('./stream-view-prime.test/init/02'), require.resolve('./stream-view-prime.test/init/03'), require.resolve('./stream-view-prime.test/init/04'), require.resolve('./stream-view-prime.test/init/05'), require.resolve('./stream-view-prime.test/init/06'), require.resolve('./stream-view-prime.test/init/07')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./stream-view-prime.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./stream-view-prime.test/parts/01-make-element');
require('./stream-view-prime.test/init/01');
require('./stream-view-prime.test/init/02');
require('./stream-view-prime.test/init/03');
require('./stream-view-prime.test/init/04');
require('./stream-view-prime.test/init/05');
require('./stream-view-prime.test/init/06');
require('./stream-view-prime.test/init/07');
