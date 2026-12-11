'use strict';

// The LEAF that holds the configured usage-limit service — a module with NO
// requires of its own, so a caller that only wants "the service this box is running" does not drag the
// route module's closure (lib/api-router.js + lib/remote-machine-proxy.js) into its own blast radius.
//
// WHY IT EXISTS: `lib/program/lane-create.js` asks whether THIS box already sits on the lane's provider
// limit, which needs the boot-configured service (server/init/03.js hands it over). Reaching that
// service through `lib/api/usage-limit.js` — the HTTP surface — put the route module's whole closure
// (api-router, the remote-machine proxy and everything they pull) behind every test that reaches
// lane-create, which is what pushed tools/test-reach-lint.js's `hubFilesOver25Pct` over its ceiling. This
// module is the read/write seam on its own, so the edge costs one leaf node and nothing else.
//
// The api module still OWNS the configuration: its `configure()` writes here (so `register()`-only
// callers, e.g. tools/generate-route-golden.js, and the boot wiring both land in one place), and its own
// handlers read the same value back. One holder, one answer: an unconfigured module answers null, and a
// caller that reads null excludes nothing rather than guessing.

let _service = null;

/**
 * Install the box's usage-limit service. Called by lib/api/usage-limit.js#configure with the boot
 * service (server/init/03.js); a null/undefined argument clears it.
 * @param {object|null|undefined} service
 */
function setCurrentUsageLimitService(service) {
  _service = service || null;
}

/**
 * The configured usage-limit service, or null before anything configured it. Resolved PER CALL, never
 * cached, so a late (or replaced) configuration is observed truthfully.
 * @returns {object|null}
 */
function currentUsageLimitService() {
  return _service;
}

module.exports = { setCurrentUsageLimitService, currentUsageLimitService };
