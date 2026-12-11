// @test-inputs: fixtures/worker-request-budgets/c0de0000.1.jsonl
// Split entry loader for packages/ctm/tests/delegate-worker-status-truth.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-delegate-worker-status-truth.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-delegate-worker-status-truth.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./delegate-worker-status-truth.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./delegate-worker-status-truth.test/parts/01-continuation-fixture');
require('./delegate-worker-status-truth.test/init/01');
require('./delegate-worker-status-truth.test/init/02');
require('./delegate-worker-status-truth.test/init/03');
require('./delegate-worker-status-truth.test/init/04');
