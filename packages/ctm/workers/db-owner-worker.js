// Split entry loader for packages/ctm/workers/db-owner-worker.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-workers-db-owner-worker.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-workers-db-owner-worker.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./db-owner-worker/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./db-owner-worker/parts/01-sample-ingest');
require('./db-owner-worker/parts/02-run-op');
require('./db-owner-worker/parts/03-row-cursor');
require('./db-owner-worker/init/01');
