// @test-inputs: ../lib/api/remote-sessions.js ../server.js ../lib/api/remote-sessions/
// Split entry loader for packages/ctm/tests/remote-relay-store.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-remote-relay-store.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-remote-relay-store.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./remote-relay-store.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./remote-relay-store.test/parts/01-root-delivery');
require('./remote-relay-store.test/init/01');
require('./remote-relay-store.test/init/02');
require('./remote-relay-store.test/init/03');
require('./remote-relay-store.test/init/04');
require('./remote-relay-store.test/init/05');
require('./remote-relay-store.test/init/06');
