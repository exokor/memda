#!/usr/bin/env node
// Split entry loader for tools/test-runner-adapter.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/tools-test-runner-adapter.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/tools-test-runner-adapter.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./test-runner-adapter/state'), require.resolve('./test-runner-adapter/parts/01-load-cache'), require.resolve('./test-runner-adapter/parts/02-read-delegated'), require.resolve('./test-runner-adapter/parts/03-parse-config'), require.resolve('./test-runner-adapter/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./test-runner-adapter/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./test-runner-adapter/parts/01-load-cache');
require('./test-runner-adapter/parts/02-read-delegated');
require('./test-runner-adapter/parts/03-parse-config');
require('./test-runner-adapter/init/01');
