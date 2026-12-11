// Split entry loader for packages/ctm/tests-integration/landing-sync.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-integration-landing-sync.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-integration-landing-sync.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./landing-sync.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./landing-sync.test/parts/01-mk-tmp');
require('./landing-sync.test/init/00-setup');
require('./landing-sync.test/init/01');
require('./landing-sync.test/init/02');
