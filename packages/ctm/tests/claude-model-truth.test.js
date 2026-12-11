// @test-inputs: ../lib/lead-model-switch.js ../lib/lead-model-request.js ../lib/lead-model-switch-runtime.js ../lib/lead-model-observer.js ../lib/launch-model-override.js ../lib/codex-default-model.js ../lib/native-lead-settings.js ../lib/native-lead-settings-argv.js ../lib/coding-session-model-scan.js ../lib/coding-catalog-route.js ../public/js/session-model-picker.js ../public/js/coding-session-model-presentation.js ../lib/lead-model-switch/ ../server.js ../../shared/test-fixtures/coding-catalog-routed-item.json
// @test-inputs: ../public/index.html ../lib/claude-model-truth.js ../public/js/index/
// Split entry loader for packages/ctm/tests/claude-model-truth.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-claude-model-truth.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-claude-model-truth.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./claude-model-truth.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./claude-model-truth.test/init/01');
require('./claude-model-truth.test/init/02');
require('./claude-model-truth.test/init/03');
require('./claude-model-truth.test/init/04');
require('./claude-model-truth.test/init/05');
require('./claude-model-truth.test/init/06');
require('./claude-model-truth.test/init/07');
require('./claude-model-truth.test/init/08');
