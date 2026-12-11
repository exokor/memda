// Split entry loader for packages/ctm/lib/transcript-store.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-lib-transcript-store.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-lib-transcript-store.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./transcript-store/state'), require.resolve('./transcript-store/parts/01-ensure-transcript'), require.resolve('./transcript-store/parts/02-apply-codex'), require.resolve('./transcript-store/parts/03-source-row'), require.resolve('./transcript-store/parts/04-ingest-jsonl'), require.resolve('./transcript-store/parts/05-get-session'), require.resolve('./transcript-store/parts/06-mark-transcript'), require.resolve('./transcript-store/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./transcript-store/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./transcript-store/parts/01-ensure-transcript');
require('./transcript-store/parts/02-apply-codex');
require('./transcript-store/parts/03-source-row');
require('./transcript-store/parts/04-ingest-jsonl');
require('./transcript-store/parts/05-get-session');
require('./transcript-store/parts/06-mark-transcript');
require('./transcript-store/init/01');
