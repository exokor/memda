// Split entry loader for packages/agent/tests/worker-delegate-args.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-agent-tests-worker-delegate-args.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-agent-tests-worker-delegate-args.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./worker-delegate-args.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./worker-delegate-args.test/parts/01-identity-row');
require('./worker-delegate-args.test/init/01');
require('./worker-delegate-args.test/init/02');
require('./worker-delegate-args.test/init/03');
