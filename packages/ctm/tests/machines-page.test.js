// @test-inputs: ../public/js/app/machines-page.js ../public/js/machine-pool-shared.js ../public/js/core/session-commands.js ../public/index.html ../public/js/ws/live-dispatch.js ../public/js/prompt-diff.js ../public/m/machines.js ../public/js/app/models-tab.js ../public/css/app.css ../public/m/app.js ../public/**/*.js ../public/**/*.html ../public/**/*.css ../public/js/index/
// Split entry loader for packages/ctm/tests/machines-page.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-machines-page.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-machines-page.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./machines-page.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./machines-page.test/parts/01-models-tab');
require('./machines-page.test/init/01');
require('./machines-page.test/init/06');
require('./machines-page.test/init/02');
require('./machines-page.test/init/03');
require('./machines-page.test/init/05');
require('./machines-page.test/init/04');
