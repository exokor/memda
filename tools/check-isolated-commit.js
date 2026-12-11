#!/usr/bin/env node
// Split entry loader for tools/check-isolated-commit.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/tools-check-isolated-commit.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/tools-check-isolated-commit.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./check-isolated-commit/state'), require.resolve('./check-isolated-commit/parts/01-is-freeze'), require.resolve('./check-isolated-commit/parts/02-merge-commit'), require.resolve('./check-isolated-commit/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./check-isolated-commit/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./check-isolated-commit/parts/01-is-freeze');
require('./check-isolated-commit/parts/02-merge-commit');
require('./check-isolated-commit/init/01');
