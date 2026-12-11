// Split entry loader for tests/test-process-launcher.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/tests-test-process-launcher.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/tests-test-process-launcher.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./test-process-launcher.test/state'), require.resolve('./test-process-launcher.test/parts/01-fake-timers'), require.resolve('./test-process-launcher.test/parts/02-l2-suite'), require.resolve('./test-process-launcher.test/parts/03-r1-modules'), require.resolve('./test-process-launcher.test/parts/04-nested-skip'), require.resolve('./test-process-launcher.test/init/01'), require.resolve('./test-process-launcher.test/init/02'), require.resolve('./test-process-launcher.test/init/03'), require.resolve('./test-process-launcher.test/init/04'), require.resolve('./test-process-launcher.test/init/05'), require.resolve('./test-process-launcher.test/init/06'), require.resolve('./test-process-launcher.test/init/07'), require.resolve('./test-process-launcher.test/init/08'), require.resolve('./test-process-launcher.test/init/09'), require.resolve('./test-process-launcher.test/init/10')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./test-process-launcher.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./test-process-launcher.test/parts/01-fake-timers');
require('./test-process-launcher.test/parts/02-l2-suite');
require('./test-process-launcher.test/parts/03-r1-modules');
require('./test-process-launcher.test/parts/04-nested-skip');
require('./test-process-launcher.test/init/01');
require('./test-process-launcher.test/init/02');
require('./test-process-launcher.test/init/03');
require('./test-process-launcher.test/init/04');
require('./test-process-launcher.test/init/05');
require('./test-process-launcher.test/init/06');
require('./test-process-launcher.test/init/07');
require('./test-process-launcher.test/init/08');
require('./test-process-launcher.test/init/09');
require('./test-process-launcher.test/init/10');
