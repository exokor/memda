'use strict';
const S = require('../state');
const lastGood = require('./02-last-good');



/** Test/host seam: override any production dependency (db, registry, link, clock, log). */
function configure(deps) {
  S._injected = deps && typeof deps === 'object' ? deps : null;
  // Each cache below holds a SNAPSHOT of ONE read. A caller supplying its own registry/db (the host
  // seam, every unit test) must not be served a snapshot that a DIFFERENT caller's read cached —
  // `machineRows` deliberately ignores its `deps` argument once a snapshot is warm, because in
  // production every caller reads the same process-global registry through the same deps.
  S._registryCache.machines = [];
  S._registryCache.at = 0;
  S._registryCache.revision = null;
  S._syncMirrorCache.byId = new Map();
  S._syncMirrorCache.at = 0;
  // The health-transition subscription is per WIRED registry, so a caller installing its own
  // (the host seam, every unit test) drops the previous one and re-subscribes on the next call.
  lastGood._dropHealthSubscription();
}

/**
 * Production wiring (server.js, once at boot): `{ link, create, proxy, originFacts, db }`, each a
 * function returning the module, so the requires happen in the composition root and stay lazy.
 *
 * The optional `onFirstList(machineInstanceId, rowCount, trigger)` is called at most
 * ONCE per machine per process, from the first NON-provisional ok list it delivers. It exists for the
 * boot timeline's `catalog:<id>` milestone (server/init/03.js), so the first box list of a boot is
 * observable without adding a second read path. Absent ⇒ nothing is reported.
 */
function configureProduction(peers) {
  S._wired = peers && typeof peers === 'object' ? peers : null;
}
exports.configure = configure;
exports.configureProduction = configureProduction;
