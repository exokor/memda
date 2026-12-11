// @test-inputs: ../public/js/setup.js
// Split entry loader for packages/ctm/tests/gws-account-health-ui.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-gws-account-health-ui.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-gws-account-health-ui.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./gws-account-health-ui.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./gws-account-health-ui.test/parts/01-function-source');
require('./gws-account-health-ui.test/init/01');
require('./gws-account-health-ui.test/init/02');
require('./gws-account-health-ui.test/init/03');
