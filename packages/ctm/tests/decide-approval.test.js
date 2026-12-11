// @test-inputs: fixtures/approval-scope-replay.json
// Split entry loader for packages/ctm/tests/decide-approval.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-decide-approval.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-decide-approval.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./decide-approval.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./decide-approval.test/parts/01-load-test');
require('./decide-approval.test/init/01');
require('./decide-approval.test/init/02');
require('./decide-approval.test/init/03');
