// Split entry loader for packages/agent/tests-integration/coding-stream-processor.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-agent-tests-integration-coding-stream-processor.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-agent-tests-integration-coding-stream-processor.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./coding-stream-processor.test/state'), require.resolve('./coding-stream-processor.test/parts/01-reply-to'), require.resolve('./coding-stream-processor.test/init/01'), require.resolve('./coding-stream-processor.test/init/02'), require.resolve('./coding-stream-processor.test/init/03'), require.resolve('./coding-stream-processor.test/init/04')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./coding-stream-processor.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./coding-stream-processor.test/parts/01-reply-to');
require('./coding-stream-processor.test/init/01');
require('./coding-stream-processor.test/init/02');
require('./coding-stream-processor.test/init/03');
require('./coding-stream-processor.test/init/04');
