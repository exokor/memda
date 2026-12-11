// Split entry loader for packages/agent/llm/provider-error.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-agent-llm-provider-error.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-agent-llm-provider-error.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./provider-error/state'), require.resolve('./provider-error/parts/01-compute-retryable'), require.resolve('./provider-error/parts/02-extract-retry'), require.resolve('./provider-error/parts/03-record-provider'), require.resolve('./provider-error/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./provider-error/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./provider-error/parts/01-compute-retryable');
require('./provider-error/parts/02-extract-retry');
require('./provider-error/parts/03-record-provider');
require('./provider-error/init/01');
