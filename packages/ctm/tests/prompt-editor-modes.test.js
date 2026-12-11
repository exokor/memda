// @test-inputs: ../public/js/prompts.js ../public/js/net-reliability.js
// Split entry loader for packages/ctm/tests/prompt-editor-modes.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-prompt-editor-modes.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-prompt-editor-modes.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./prompt-editor-modes.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./prompt-editor-modes.test/parts/01-create-prompt');
require('./prompt-editor-modes.test/init/01');
require('./prompt-editor-modes.test/init/02');
require('./prompt-editor-modes.test/init/03');
require('./prompt-editor-modes.test/init/04');
