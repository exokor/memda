// Split entry loader for tests/split-file-ledgers.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/tests-split-file-ledgers.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/tests-split-file-ledgers.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./split-file-ledgers.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./split-file-ledgers.test/parts/01-write-tree');
require('./split-file-ledgers.test/init/01');
require('./split-file-ledgers.test/init/02');
