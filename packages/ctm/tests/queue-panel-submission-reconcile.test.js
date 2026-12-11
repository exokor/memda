// @test-inputs: ../public/index.html ../public/js/terminal/runtime-21.js ../server.js ../lib/api/session-runtime-diagnostics.js ../public/js/index/
// Split entry loader for packages/ctm/tests/queue-panel-submission-reconcile.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-queue-panel-submission-reconcile.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-queue-panel-submission-reconcile.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./queue-panel-submission-reconcile.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./queue-panel-submission-reconcile.test/parts/01-install-queue');
require('./queue-panel-submission-reconcile.test/init/01');
require('./queue-panel-submission-reconcile.test/init/02');
require('./queue-panel-submission-reconcile.test/init/03');
