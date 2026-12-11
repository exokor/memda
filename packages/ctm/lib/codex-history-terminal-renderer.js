// Split entry loader for packages/ctm/lib/codex-history-terminal-renderer.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-lib-codex-history-terminal-renderer.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-lib-codex-history-terminal-renderer.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./codex-history-terminal-renderer/state'), require.resolve('./codex-history-terminal-renderer/parts/01-functions'), require.resolve('./codex-history-terminal-renderer/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./codex-history-terminal-renderer/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./codex-history-terminal-renderer/parts/01-functions');
require('./codex-history-terminal-renderer/init/01');
