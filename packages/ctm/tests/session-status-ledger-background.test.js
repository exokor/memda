// @test-inputs: ../lint/file-size-baseline.json ../public/js/background-work.js ../public/js/stream-view.js ../public/m/app.js
// Split entry loader for packages/ctm/tests/session-status-ledger-background.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-session-status-ledger-background.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-session-status-ledger-background.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./session-status-ledger-background.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./session-status-ledger-background.test/parts/01-turn-then');
require('./session-status-ledger-background.test/init/01');
require('./session-status-ledger-background.test/init/02');
require('./session-status-ledger-background.test/init/03');
