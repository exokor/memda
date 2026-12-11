// Split entry loader for tests-integration/test-impact-graph.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/tests-integration-test-impact-graph.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/tests-integration-test-impact-graph.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./test-impact-graph.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./test-impact-graph.test/parts/01-mk-fixture');
require('./test-impact-graph.test/init/01');
require('./test-impact-graph.test/init/02');
require('./test-impact-graph.test/init/03');
require('./test-impact-graph.test/init/04');
