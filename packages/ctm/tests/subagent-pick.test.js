// @test-inputs: ./fixtures/codex-builtin-roles/role-descriptions-322bbf4d848.json ../lib/**/*.js ../lib/opencode-v1-plugin/model-carrier.mjs
// Split entry loader for packages/ctm/tests/subagent-pick.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-subagent-pick.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-subagent-pick.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./subagent-pick.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./subagent-pick.test/parts/01-client-returning');
require('./subagent-pick.test/init/01');
require('./subagent-pick.test/init/02');
