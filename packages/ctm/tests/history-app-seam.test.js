// @test-inputs: ../public/**/*.js ../public/**/*.html ../public/**/*.css ../bin/*.js
// Split entry loader for packages/ctm/tests/history-app-seam.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-history-app-seam.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-history-app-seam.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./history-app-seam.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./history-app-seam.test/parts/01-with-fetch');
require('./history-app-seam.test/init/01');
require('./history-app-seam.test/init/02');
require('./history-app-seam.test/init/03');
require('./history-app-seam.test/init/04');
