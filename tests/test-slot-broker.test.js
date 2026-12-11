// Split entry loader for tests/test-slot-broker.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/tests-test-slot-broker.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/tests-test-slot-broker.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./test-slot-broker.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./test-slot-broker.test/parts/01-make-tmp');
require('./test-slot-broker.test/init/01');
require('./test-slot-broker.test/init/02');
require('./test-slot-broker.test/init/03');
require('./test-slot-broker.test/init/04');
require('./test-slot-broker.test/init/05');
