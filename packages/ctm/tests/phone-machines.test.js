// @test-inputs: ../public/js/app/machines-page.js ../public/js/machine-pool-hub-bridge.js ../public/js/machine-pool-shared.js ../public/js/machine-access-shared.js ../public/js/machine-join-pool.js ../public/js/machines-view-model.js ../public/js/machines-switch-view.js ../public/js/machines-card-html.js ../public/js/machine-hub-presenter.js ../public/js/machine-hub-switch-words.js ../public/js/fleet-settings-view.js ../public/m/machine-surface-lifecycle.js ../public/js/prompt-diff.js ../public/m/app.js ../public/m/index.html ../public/m/machines.js ../public/m/pool-failover.js ../public/m/sw.js
// Split entry loader for packages/ctm/tests/phone-machines.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-phone-machines.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-phone-machines.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./phone-machines.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./phone-machines.test/parts/01-load-phone');
require('./phone-machines.test/init/01');
require('./phone-machines.test/init/02');
