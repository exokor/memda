// Split entry loader for app/entry.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/app-entry.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/app-entry.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./entry/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./entry/parts/01-moved-fn');
require('./entry/init/01');
