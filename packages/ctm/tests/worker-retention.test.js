// @test-inputs: ../server.js ../lib/session-create/delegate-worker.js ../lib/session-create/worker-notices.js ../lib/session-create/delegate-worker/
// Split entry loader for packages/ctm/tests/worker-retention.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-worker-retention.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-worker-retention.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./worker-retention.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./worker-retention.test/parts/01-bind-cold');
require('./worker-retention.test/init/01');
require('./worker-retention.test/init/02');
require('./worker-retention.test/init/03');
require('./worker-retention.test/init/04');
require('./worker-retention.test/init/05');
