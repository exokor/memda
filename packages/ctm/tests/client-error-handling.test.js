// @test-inputs: ../public/m/app.js ../public/js/stream-view.js ../public/js/setup.js ../public/js/memda.js ../public/js/memda-session.js ../public/m/more.js
// Split entry loader for packages/ctm/tests/client-error-handling.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-client-error-handling.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-client-error-handling.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./client-error-handling.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./client-error-handling.test/parts/01-create-queue');
require('./client-error-handling.test/init/01');
require('./client-error-handling.test/init/02');
require('./client-error-handling.test/init/03');
