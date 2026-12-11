// Split entry loader for tools/privacy/scan/parts/02-run-gitleaks.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/tools-privacy-scan-parts-02-run-gitleaks.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/tools-privacy-scan-parts-02-run-gitleaks.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./02-run-gitleaks/state'), require.resolve('./02-run-gitleaks/parts/01-run-gitleaks'), require.resolve('./02-run-gitleaks/parts/02-staged-public'), require.resolve('./02-run-gitleaks/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./02-run-gitleaks/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./02-run-gitleaks/parts/01-run-gitleaks');
require('./02-run-gitleaks/parts/02-staged-public');
require('./02-run-gitleaks/init/01');
