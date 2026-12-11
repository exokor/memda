// @test-inputs: ../public/index.html ../public/js/app/worktrees-panel.js ../public/js/app/worktree-delete.js ../public/js/core/01-util.js ../public/js/core/machine-owner-label.js ../public/js/core/session-commands.js ../public/js/core/session-selectors.js ../public/js/machine-pool-hub-bridge.js ../public/js/machine-pool-shared.js ../public/js/new-session-machine-section.js ../public/js/new-session-worktree-gate.js ../public/js/terminal/runtime-20.js ../public/m/app.js ../public/js/index/
// Split entry loader for packages/ctm/tests/worktree-ui.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-worktree-ui.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-worktree-ui.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./worktree-ui.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./worktree-ui.test/parts/01-load-phone');
require('./worktree-ui.test/init/01');
require('./worktree-ui.test/init/02');
