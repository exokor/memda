// @test-inputs: ../public/index.html ../public/js/app/approvals-ui.js ../public/js/core/frame-slot.js ../public/js/core/session-selectors.js ../public/js/dashboard-client-function-order.json ../public/js/net-reliability.js ../public/js/prompts.js ../public/js/terminal-bootstrap-client.js ../public/js/terminal/revived-chip.js ../public/js/terminal/runtime-12.js ../public/js/terminal/runtime-12-b.js ../public/js/terminal/runtime-13.js ../public/js/terminal/runtime-13-b.js ../public/js/terminal/runtime-16.js ../public/js/terminal/runtime-18.js ../public/js/terminal/runtime-18-b.js ../public/js/terminal/runtime-20.js ../public/js/terminal/runtime-21.js ../public/js/terminal/runtime-23.js ../public/js/index/
// Split entry loader for packages/ctm/tests/terminal-bootstrap-client-wiring.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-terminal-bootstrap-client-wiring.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-terminal-bootstrap-client-wiring.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./terminal-bootstrap-client-wiring.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./terminal-bootstrap-client-wiring.test/parts/01-create-root');
require('./terminal-bootstrap-client-wiring.test/parts/02-if-else');
require('./terminal-bootstrap-client-wiring.test/init/01');
require('./terminal-bootstrap-client-wiring.test/init/02');
require('./terminal-bootstrap-client-wiring.test/init/03');
require('./terminal-bootstrap-client-wiring.test/init/04');
require('./terminal-bootstrap-client-wiring.test/init/05');
require('./terminal-bootstrap-client-wiring.test/init/06');
