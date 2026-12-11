// @test-inputs: ../lib/ws/lifecycle.js ../lib/ws/input.js ../lib/ws/terminal-attach.js ../lib/ws/memda-control.js ../lib/root-prompt-flow.js ../lib/submission-ack.js ../server.js ../lib/ws/misc.js
// Split entry loader for packages/ctm/tests/remote-machine-link.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-remote-machine-link.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-remote-machine-link.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./remote-machine-link.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./remote-machine-link.test/parts/01-valid-v2');
require('./remote-machine-link.test/init/01');
require('./remote-machine-link.test/init/02');
require('./remote-machine-link.test/init/03');
