#!/usr/bin/env node
// Split entry loader for tools/dangling-global-lint.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/tools-dangling-global-lint.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/tools-dangling-global-lint.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./dangling-global-lint/state'), require.resolve('./dangling-global-lint/parts/01-read-json'), require.resolve('./dangling-global-lint/parts/02-hoist-var'), require.resolve('./dangling-global-lint/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./dangling-global-lint/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./dangling-global-lint/parts/01-read-json');
require('./dangling-global-lint/parts/02-hoist-var');
require('./dangling-global-lint/init/01');
