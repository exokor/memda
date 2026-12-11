// Split entry loader for packages/ctm/public/js/state-sync-client.js (dual mode: browser classic scripts + Node require).
// In the browser this file is not loaded: index.html loads core.js and every part/init file instead.
// Here it binds the CommonJS seam on the core object's state object and loads every emitted file in
// plan order, so moved code's `require('./x')` resolves from this file's directory, unchanged.
// Plan: lint/split-plans/packages-ctm-public-js-state-sync-client.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-public-js-state-sync-client.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const C = require('./state-sync-client/core');
const S = C.S;
S.__module = module; S.__require = require;
require('./state-sync-client/parts/01-verify-frame');
require('./state-sync-client/parts/02-note-episode');
require('./state-sync-client/parts/03-alt-screen');
require('./state-sync-client/init/01');
