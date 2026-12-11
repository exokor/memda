// @test-inputs: ../tools/ ../tools/lib/lint-mask.js ../tests/test-contracts.json
// @test-inputs: ../packages/ctm/package.json ../packages/ctm/tests/rendering/playwright.config.js
// Split entry loader for tests-integration/test-gate-classes.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/tests-integration-test-gate-classes.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/tests-integration-test-gate-classes.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./test-gate-classes.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./test-gate-classes.test/parts/01-write-fixture');
require('./test-gate-classes.test/init/01');
require('./test-gate-classes.test/init/02');
