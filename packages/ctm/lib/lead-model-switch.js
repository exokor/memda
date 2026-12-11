// Split entry loader for packages/ctm/lib/lead-model-switch.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-lib-lead-model-switch.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-lib-lead-model-switch.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./lead-model-switch/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./lead-model-switch/parts/01-strip-brackets');
require('./lead-model-switch/parts/02-create-lead');
require('./lead-model-switch/init/01');
