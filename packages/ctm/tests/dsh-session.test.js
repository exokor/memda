// @test-inputs: ./fixtures/acp/dsh-0.2.1-rc.2-turn.jsonl
// Split entry loader for packages/ctm/tests/dsh-session.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-dsh-session.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-dsh-session.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./dsh-session.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./dsh-session.test/parts/01-route-row');
require('./dsh-session.test/init/01');
require('./dsh-session.test/init/02');
