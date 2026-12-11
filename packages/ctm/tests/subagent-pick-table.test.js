// @test-inputs: ../lib/native-lead-settings-argv.js
// Split entry loader for packages/ctm/tests/subagent-pick-table.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-subagent-pick-table.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-subagent-pick-table.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./subagent-pick-table.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./subagent-pick-table.test/parts/01-fake-supervisor');
require('./subagent-pick-table.test/init/01');
require('./subagent-pick-table.test/init/02');
require('./subagent-pick-table.test/init/03');
require('./subagent-pick-table.test/init/04');
