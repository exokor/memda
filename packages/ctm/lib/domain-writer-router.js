'use strict';

/*
 * Capacity-isolated write domains for the CTM main-loop / DB-lock consolidation —
 * THREE owner-worker THREADS, one
 * per domain.
 *
 * This is the "small domain-aware layer": given a
 * domain, return the owner-worker CLIENT that should serve it. It does NOT
 * reimplement worker lifecycle or add a new scheduler (non-goal:
 * "no manager of managers") — it reuses the EXISTING dbPath-keyed
 * activeClientsByDbPath registry in lib/db-owner-worker-client.js, the same
 * registry requestOnActiveDbOwner() already reads and every
 * CtmDbOwnerWorkerClient already registers itself into on start(). Three
 * distinct dbPaths therefore naturally produce three distinct registry
 * entries — i.e. three workers — with zero change to the registry or the
 * lock (packages/shared/sqlite-write-lock.js keys purely on lock PATH; see
 * lib/domain-db-paths.js's module doc and tests/db-domain-split.test.js for
 * the independence proof).
 *
 * INERT BY DEFAULT: CTM_DB_DOMAIN_SPLIT unset/off => getDomainWriterClient()
 * for EVERY domain resolves `baseDbPath` unchanged (lib/domain-db-paths.js)
 * and only LOOKS UP whatever client is already active for it — it never
 * constructs a worker when the flag is off. That stays exactly what it is
 * today: server.js's single `_ctmDbWorker`, lazily created by server.js
 * itself, reached the same way dal.js's write() already reaches it
 * (requestOnActiveDbOwner). This module adds nothing to that path.
 *
 * ON => each domain's dbPath is resolved via lib/domain-db-paths.js; if no
 * client is active yet for that path, one is lazily created + started here
 * (the same createDbOwnerWorkerClient() constructor server.js's own
 * `_getCtmDbWorkerClient()` uses, with `initDb` deliberately left false —
 * see lib/domain-split-boot.js's doc comment for why: a domain worker only
 * ever CONNECTS to its file, it never runs db.js's real full-schema
 * createTables() against a sibling file) and registered into the SAME
 * activeClientsByDbPath registry, so requestOnActiveDbOwner(domainDbPath, …)
 * also transparently reaches it from anywhere else in the process.
 *
 * Addendum
 * — FLIP-AWARENESS: getDomainWriterClient() now
 * accepts an optional `options.flipped`, forwarded verbatim to
 * resolveDomainDbPath()'s own `flipped` option (lib/domain-db-paths.js — same
 * flag db.js's getDomainDb() already uses). The DEFAULT stays exactly what it
 * was before this addendum: `options.flipped` omitted (`undefined`) means
 * "don't ask", which resolveDomainDbPath treats as "route to the sibling file
 * unconditionally once splitEnabled" — the original behavior every
 * existing caller (lib/domain-split-boot.js's pre-warm/copy-phase calls,
 * which must reach the sibling file even before that domain is verified or
 * flipped) still relies on, unchanged. Only a caller that explicitly knows
 * about flip state (lib/dal.js's write(), via its own domain-tagged writes)
 * passes a real `flipped` boolean, so a NOT-yet-flipped domain's writes keep
 * landing on the base file — where the real data still lives — instead of an
 * empty/stale sibling.
 */

const {
  createDbOwnerWorkerClient,
  getActiveClientForDbPath,
} = require('./db-owner-worker-client');
const { resolveDomainDbPath, isDomainSplitEnabled } = require('./domain-db-paths');

// Dedupe concurrent get-or-create calls for the same physical dbPath so two
// simultaneous domain-routed writes never race to construct two workers for
// one file. Keyed by resolved dbPath (not domain) since that IS the registry
// key downstream.
const _pendingStarts = new Map(); // dbPath -> Promise<client>

async function _getOrStartClient(dbPath, options) {
  const existing = getActiveClientForDbPath(dbPath);
  if (existing) return existing;
  const pending = _pendingStarts.get(dbPath);
  if (pending) return pending;
  const client = createDbOwnerWorkerClient({ dbPath, ...options });
  const startPromise = client.start()
    .then(() => client)
    .finally(() => { _pendingStarts.delete(dbPath); });
  _pendingStarts.set(dbPath, startPromise);
  return startPromise;
}

// Returns the owner-worker CLIENT that should serve writes for `domain`.
//   - flag OFF: the already-active client for `baseDbPath` (or null if none
//     is active) — this module never creates one when off; that stays
//     server.js's job, unchanged.
//   - flag ON: the per-domain file's active client, lazily created+started
//     if none exists yet. `options.flipped` (optional) is consumed here for
//     path resolution only — it is NOT forwarded to createDbOwnerWorkerClient
//     (see the module doc above).
async function getDomainWriterClient(domain, baseDbPath, options = {}) {
  const { flipped, ...clientOptions } = options;
  const splitEnabled = isDomainSplitEnabled();
  const dbPath = resolveDomainDbPath(domain, baseDbPath, { splitEnabled, flipped });
  if (!splitEnabled) return getActiveClientForDbPath(dbPath);
  // Carry the TRUE base path into the worker so its db.js can read base-resident tables
  // (`settings`, for flip detection) and resolve cross-domain sibling handles correctly — a
  // domain worker's own getDb() is a sibling file with no settings table. See db.js setBaseDbPath().
  return _getOrStartClient(dbPath, { ...clientOptions, baseDbPath });
}

// Synchronous lookup-only variant (no lazy start) — for callers that want to
// know "is a domain writer already up" without triggering a worker spawn.
function peekDomainWriterClient(domain, baseDbPath) {
  const splitEnabled = isDomainSplitEnabled();
  const dbPath = resolveDomainDbPath(domain, baseDbPath, { splitEnabled });
  return getActiveClientForDbPath(dbPath);
}

module.exports = {
  getDomainWriterClient,
  peekDomainWriterClient,
};
