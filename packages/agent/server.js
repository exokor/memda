// Split entry loader for packages/agent/server.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-agent-server.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-agent-server.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./server/state'), require.resolve('./server/parts/01-github-boot'), require.resolve('./server/parts/02-auto-configure'), require.resolve('./server/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
// Owner-only storage, as the first statement after the split-owner prelude above and
// before any store or state module loads. Synchronous by design (the store chain is synchronous);
// win32 creates and verifies the `.memda` data root and the profile root, every other platform runs
// nothing. See packages/shared/platform/secure-fs.js.
require('@memda/shared/platform/secure-fs').verifyBootRoots({
  dataRoot: require('node:path').dirname(require('./lib/ctm-data-dir.js').getDataDir()),
  home: require('@memda/shared/platform/fs-path').homeDir(),
});
const S = require('./server/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./server/parts/01-github-boot');
require('./server/parts/02-auto-configure');
require('./server/init/01');
