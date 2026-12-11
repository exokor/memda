// Split entry loader for packages/installer/lib/migrate/files.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-installer-lib-migrate-files.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-installer-lib-migrate-files.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./files/state'), require.resolve('./files/parts/01-archive-dst'), require.resolve('./files/parts/02-is-inside'), require.resolve('./files/parts/03-translate-overlay'), require.resolve('./files/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./files/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./files/parts/01-archive-dst');
require('./files/parts/02-is-inside');
require('./files/parts/03-translate-overlay');
require('./files/init/01');
// The `overlays` class translates its layer directories instead of byte-copying them
// (file-classes.json `"overlays": "translate-overlay"`). `ACTION_KINDS` is built in init/01 (which runs
// just above) and read at CALL time by every consumer (`actionKind`, planFiles, run-staging, sync), so
// the extra kind has to be added here, after init/01 -- a Set assigned earlier would be replaced.
S.ACTION_KINDS.add('translate-overlay');
// The overlay translation's own entry points, reachable like every other function this
// entry already re-exports. NOTE: these two additions and the part-03 require above touch a GENERATED
// loader whose export list lives at files/init/01.js:197 and whose regeneration ledger is
// lint/split-plans/packages-installer-lib-migrate-files.json (mirrored by
// lint/split-manifests/packages-installer-lib-migrate-files.js.json): a future `split-file.js apply`
// must be taught the new part, the new kind and the new exports there, or it would drop them.
const __overlay = require('./files/parts/03-translate-overlay');
module.exports.translateOverlayLayer = __overlay.translateOverlayLayer;
module.exports.translateOverlayJson = __overlay.translateOverlayJson;
module.exports.translateOverlayContainer = __overlay.translateOverlayContainer;
// The incremental sync path writes each translated overlay file through this same primitive.
module.exports.writeOverlayFile = __overlay.writeOverlayFile;
// The two containment helpers the sync walk needs to refuse a layer link that resolves inside the
// target root -- the same refusal `applyFiles` makes, from the same implementation.
const __inside = require('./files/parts/02-is-inside');
module.exports.isInside = __inside.isInside;
module.exports.realpathOfExisting = __inside.realpathOfExisting;
