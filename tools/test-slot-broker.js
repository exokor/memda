// Split entry loader for tools/test-slot-broker.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/tools-test-slot-broker.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/tools-test-slot-broker.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./test-slot-broker/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./test-slot-broker/parts/01-project-observed');
require('./test-slot-broker/init/01');
require('./test-slot-broker/init/02');
require('./test-slot-broker/init/03');
