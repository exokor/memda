// Split entry loader for tests-integration/test-gate-summary.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/tests-integration-test-gate-summary.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/tests-integration-test-gate-summary.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./test-gate-summary.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./test-gate-summary.test/parts/01-run-summary');
require('./test-gate-summary.test/init/01');
require('./test-gate-summary.test/init/02');
