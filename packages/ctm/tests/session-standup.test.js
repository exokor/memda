// @test-inputs: ../server.js ../lib/idle-notify.js ../lib/session-standup.js ../public/js/app/approvals-ui.js ../public/js/session-phase.js ../public/m/app.js
// Split entry loader for packages/ctm/tests/session-standup.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-session-standup.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-session-standup.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./session-standup.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./session-standup.test/parts/01-authority-for');
require('./session-standup.test/init/01');
require('./session-standup.test/init/02');
require('./session-standup.test/init/03');
require('./session-standup.test/init/04');
