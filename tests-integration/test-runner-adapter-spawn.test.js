// Split entry loader for tests-integration/test-runner-adapter-spawn.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/tests-integration-test-runner-adapter-spawn.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/tests-integration-test-runner-adapter-spawn.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./test-runner-adapter-spawn.test/state'), require.resolve('./test-runner-adapter-spawn.test/parts/01-killed-bundle'), require.resolve('./test-runner-adapter-spawn.test/parts/02-with-private'), require.resolve('./test-runner-adapter-spawn.test/parts/03-wait-for'), require.resolve('./test-runner-adapter-spawn.test/parts/04-gate-producer'), require.resolve('./test-runner-adapter-spawn.test/init/01'), require.resolve('./test-runner-adapter-spawn.test/init/02'), require.resolve('./test-runner-adapter-spawn.test/init/03'), require.resolve('./test-runner-adapter-spawn.test/init/04'), require.resolve('./test-runner-adapter-spawn.test/init/05'), require.resolve('./test-runner-adapter-spawn.test/init/06'), require.resolve('./test-runner-adapter-spawn.test/init/07'), require.resolve('./test-runner-adapter-spawn.test/init/08')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./test-runner-adapter-spawn.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./test-runner-adapter-spawn.test/parts/01-killed-bundle');
require('./test-runner-adapter-spawn.test/parts/02-with-private');
require('./test-runner-adapter-spawn.test/parts/03-wait-for');
require('./test-runner-adapter-spawn.test/parts/04-gate-producer');
require('./test-runner-adapter-spawn.test/init/01');
require('./test-runner-adapter-spawn.test/init/02');
require('./test-runner-adapter-spawn.test/init/03');
require('./test-runner-adapter-spawn.test/init/04');
require('./test-runner-adapter-spawn.test/init/05');
require('./test-runner-adapter-spawn.test/init/06');
require('./test-runner-adapter-spawn.test/init/07');
require('./test-runner-adapter-spawn.test/init/08');
