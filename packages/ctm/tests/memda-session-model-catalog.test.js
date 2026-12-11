// @test-inputs: ../public/js/model-search.js ../public/js/model-picker.js ../public/js/memda-session.js ../public/js/session-model-picker-delegate-rows.js ../public/js/session-model-picker.js ../public/js/private-model-lifetime.js ../public/js/private-state-scope.js ../public/js/root-private-state-runtime.js ../public/js/core/session-commands.js ../public/js/core/session-selectors.js ../public/js/core/01-util.js ../public/js/app/models-tab.js ../public/index.html ../public/js/terminal/runtime-03.js ../public/m/model-sheet.js ../public/m/app.js ../public/m/index.html ../public/js/index/
// @test-inputs: ../public/css/memda-session.css ../public/m/app.css ../public/js/coding-session-model-presentation.js ../public/m/private-api.js ../server.js
// Split entry loader for packages/ctm/tests/memda-session-model-catalog.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-memda-session-model-catalog.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-memda-session-model-catalog.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./memda-session-model-catalog.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./memda-session-model-catalog.test/parts/01-make-opencode');
require('./memda-session-model-catalog.test/init/01');
require('./memda-session-model-catalog.test/init/02');
require('./memda-session-model-catalog.test/init/03');
require('./memda-session-model-catalog.test/init/04');
require('./memda-session-model-catalog.test/init/05');
require('./memda-session-model-catalog.test/init/06');
require('./memda-session-model-catalog.test/init/07');
require('./memda-session-model-catalog.test/init/08');
require('./memda-session-model-catalog.test/init/09');
