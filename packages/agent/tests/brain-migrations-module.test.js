// Split entry loader for packages/agent/tests/brain-migrations-module.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-agent-tests-brain-migrations-module.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-agent-tests-brain-migrations-module.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./brain-migrations-module.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./brain-migrations-module.test/parts/01-noop');
require('./brain-migrations-module.test/init/01');
require('./brain-migrations-module.test/init/02');
