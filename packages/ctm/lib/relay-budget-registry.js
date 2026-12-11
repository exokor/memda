'use strict';

// The FEATURE registry — the frozen table that answers
// "which feature owns this dial purpose / this ingress route, and may it cross the relay?". PURE DATA
// plus two lookups: no I/O, no requires, no state, no clock. It is the ONE source both the sender
// guard (lib/peer-transport/parts/01-note-socket.js through lib/peer-relay-count.js) and the receiver
// guard (lib/plugin-ingress.js) read, so a purpose and a route can never disagree about a feature.
//
// A row is `{ feature, class, relay, dailyBytes?, reason }`:
//   class      bulk | background | interactive | control — what kind of traffic the feature is
//   relay      never | budget | allow — may it cross the relay at all, up to a daily cap, or freely
//   dailyBytes the per-UTC-day cap for `budget` rows (required, > 0)
//   reason     why the row reads what it reads (REQUIRED for every bulk row — see the load assert)
//
// The load-time assert below refuses a bad row rather than shipping a policy hole: a `bulk` row must
// be `never` or `budget` WITH a reason (a bulk feature that may relay freely is exactly the silent
// 56-GiB-a-day producer the budget exists to stop), and a `budget` row must carry a positive
// `dailyBytes`. Throwing here fails the process loudly at boot, never on a request path.

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

/** @typedef {{ feature:string, class:'bulk'|'background'|'interactive'|'control',
 *   relay:'never'|'budget'|'allow', dailyBytes?:number, reason:string }} RelayFeature */

// The FEATURE NAME is the purpose PREFIX the row matches (longest prefix wins); the
// generic `hub-bridge` / `session-forward` rows absorb every op-bearing purpose below them.
const FEATURES = Object.freeze([
  Object.freeze({ feature: 'box-replica', class: 'bulk', relay: 'never', reason: 'whole-DB replica pages are local-first (box-replica-transport.js)' }),
  Object.freeze({ feature: 'conversation-replica', class: 'bulk', relay: 'never', reason: 'whole-DB conversation pages are local-first (lib/conversation-sync.js)' }),
  Object.freeze({ feature: 'memory-join', class: 'bulk', relay: 'never', reason: '4 MiB snapshot chunks are local-first (lib/memory-join.js)' }),
  Object.freeze({ feature: 'memory-sync', class: 'background', relay: 'budget', dailyBytes: 512 * MiB, reason: 'incremental 500-row pages; capped, never forbidden (lib/memory-sync.js)' }),
  Object.freeze({ feature: 'population-data', class: 'bulk', relay: 'never', reason: 'population data sync is local-first (bearerDialCandidates is relay-free)' }),
  Object.freeze({ feature: 'population-history', class: 'bulk', relay: 'never', reason: 'population history sync is local-first (bearerDialCandidates is relay-free)' }),
  Object.freeze({ feature: 'pool-config', class: 'control', relay: 'never', reason: 'pool config is relay-free by construction' }),
  Object.freeze({ feature: 'pool-credentials', class: 'control', relay: 'never', reason: 'pool credentials are relay-free by construction' }),
  Object.freeze({ feature: 'hub-bridge:landing.forward', class: 'bulk', relay: 'budget', dailyBytes: 2 * GiB, reason: 'off-LAN landing must still complete (ruling v3)' }),
  Object.freeze({ feature: 'hub-bridge:fs.put', class: 'bulk', relay: 'budget', dailyBytes: 1 * GiB, reason: 'off-LAN file put, 64 MiB max per op (hub-bridge-put-op.js)' }),
  Object.freeze({ feature: 'hub-bridge', class: 'interactive', relay: 'allow', reason: 'interactive fleet/phone/exec ops (hub-bridge-peer.js)' }),
  Object.freeze({ feature: 'session-forward', class: 'interactive', relay: 'allow', reason: 'interactive session forwarding (peer-stream-forward.js)' }),
  Object.freeze({ feature: 'probe-', class: 'control', relay: 'budget', dailyBytes: 128 * MiB, reason: 'link-quality probes; small but rate-limited' }),
  Object.freeze({ feature: 'peer-path:', class: 'control', relay: 'budget', dailyBytes: 128 * MiB, reason: 'peer path discovery; small but rate-limited' }),
  Object.freeze({ feature: 'sync-manifest', class: 'control', relay: 'budget', dailyBytes: 128 * MiB, reason: 'manifest sync; small but rate-limited' }),
  Object.freeze({ feature: 'unspecified', class: 'background', relay: 'budget', dailyBytes: 256 * MiB, reason: 'safety net for an undeclared sender (the replica today)' }),
  // Ingress-only rows: the ingress catch-all and the WebSocket upgrade have no dial purpose of their own.
  Object.freeze({ feature: 'viewer-ws', class: 'interactive', relay: 'allow', reason: 'interactive viewer WebSocket' }),
  Object.freeze({ feature: 'ingress-other', class: 'interactive', relay: 'allow', reason: 'unnamed ingress route' }),
]);

// The memory-sync family, the four routes lib/api/memory-sync-routes.js registers (its ROUTES
// table). A route registered under one of these paths is memory-sync/background/budget.
const MEMORY_SYNC_PATHS = Object.freeze([
  '/api/sync/brain/v2/vector',
  '/api/sync/brain/v2/changes',
  '/api/sync/brain/v2/apply',
  '/api/sync/brain/v2/digest',
]);

// The memory-join family — the routes lib/memory-join.js dials (its SNAPSHOT_PATH and PATHS).
const MEMORY_JOIN_PATHS = Object.freeze([
  '/api/memda/sync/v2/join/snapshot',
  '/api/sync/brain/v2/join/chunk',
  '/api/sync/brain/v2/join/transfer',
  '/api/sync/brain/v2/join/import',
  '/api/sync/brain/v2/join/status',
]);

const POOL_REPLICA_PREFIX = '/api/pool/replica/';
// "population routes": the conversation v2 data family lib/api/conversation-sync-routes.js
// registers and the population client dials (lib/population-data-native.js routesFor('conversation')).
// The brain v2 family is claimed by memory-sync above, so it is NOT repeated here.
const POPULATION_PREFIX = '/api/sync/conversation/v2/';
const HUB_BRIDGE_PREFIX = '/api/hub-bridge/';

const CLASSES = new Set(['bulk', 'background', 'interactive', 'control']);
const RELAYS = new Set(['never', 'budget', 'allow']);

/**
 * Validate one table of rows, throwing on the first malformed row. Exported so a test can prove the
 * rule fires without a second copy of the table; the module-load call below is the real gate, so a bad
 * row can never reach a request path.
 *
 * @param {RelayFeature[]} rows
 * @returns {RelayFeature[]} the same rows, for chaining
 */
function validateFeatures(rows) {
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.feature !== 'string' || !row.feature) {
      throw new Error('relay-budget-registry: a row must name a feature');
    }
    if (!CLASSES.has(row.class)) throw new Error(`relay-budget-registry: ${row.feature} has class ${String(row.class)}`);
    if (!RELAYS.has(row.relay)) throw new Error(`relay-budget-registry: ${row.feature} has relay ${String(row.relay)}`);
    if (row.relay === 'budget' && !(Number(row.dailyBytes) > 0)) {
      throw new Error(`relay-budget-registry: budget feature ${row.feature} needs a positive dailyBytes`);
    }
    if (row.class === 'bulk' && row.relay !== 'never' && row.relay !== 'budget') {
      throw new Error(`relay-budget-registry: bulk feature ${row.feature} must be relay never or budget, not ${row.relay}`);
    }
    if (row.class === 'bulk' && !row.reason) {
      throw new Error(`relay-budget-registry: bulk feature ${row.feature} must carry a reason`);
    }
  }
  return rows;
}

// Load-time assert: refuse a malformed row rather than ship a policy hole. See the header.
validateFeatures(FEATURES);

const _byName = new Map(FEATURES.map((row) => [row.feature, row]));

/**
 * The fold a dial purpose has ALREADY been through by the time the sender guard sees it: the transport
 * normalises `init.purpose` (`lib/peer-transport/parts/01-note-socket.js` `_purposeOf`) to lowercase,
 * turns every run of characters outside `[a-z0-9:-]` into `-`, and keeps 40 characters. So the op
 * `landing.forward` reaches the guard as `hub-bridge:landing-forward`.
 *
 * The row names keep the logical spelling (`hub-bridge:landing.forward`), and the lookup
 * folds BOTH sides with the transport's own rule — otherwise the two budget rows for the hub-bridge ops
 * would be unreachable on the sender and the 2 GiB/1 GiB caps would never apply.
 */
function _foldPurpose(value) {
  return String(value === undefined || value === null ? '' : value)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9:-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// Longest prefix first, so `hub-bridge:landing.forward` wins over `hub-bridge`. Both sides folded, so a
// row name and the folded wire spelling compare equal.
const _prefixes = FEATURES
  .map((row) => ({ feature: row.feature, folded: _foldPurpose(row.feature) }))
  .sort((a, b) => b.folded.length - a.folded.length);

/**
 * The feature a dial PURPOSE belongs to — the longest registered prefix the (folded) purpose
 * starts with (an exact match is the same test). An empty/undefined purpose, or one no row names, reads
 * `unspecified` (the safety net). Never throws.
 *
 * @param {string} [purpose]
 * @returns {RelayFeature}
 */
function featureForPurpose(purpose) {
  const value = _foldPurpose(purpose);
  if (!value) return _byName.get('unspecified');
  for (const prefix of _prefixes) {
    if (value === prefix.folded || value.startsWith(prefix.folded)) return _byName.get(prefix.feature);
  }
  return _byName.get('unspecified');
}

/** The registered row for a feature NAME (used when the feature is already resolved), else undefined. */
function featureByName(feature) {
  return _byName.get(String(feature === undefined || feature === null ? '' : feature));
}

/** Normalise a request pathname: the string before any query/fragment, or ''. */
function _pathnameOf(pathname) {
  const raw = typeof pathname === 'string' ? pathname : '';
  if (!raw) return '';
  const cut = raw.search(/[?#]/);
  return cut === -1 ? raw : raw.slice(0, cut);
}

/**
 * The feature ONE ingress request belongs to. `isUpgrade` marks a WebSocket upgrade, which the
 * table answers `viewer-ws` (the `ingress:ws` semantic, renamed). Always returns a row — an unknown
 * method/path reads `ingress-other`. Never throws.
 *
 * The hub-bridge op (`landing.forward` / `fs.put`) lives in the request BODY, which the receiver must
 * never read to label a route, so `POST /api/hub-bridge/` reads the generic interactive/allow
 * `hub-bridge` feature here; the op's own budget is enforced on the SENDER (its purpose carries the op).
 *
 * @param {string} [method] the request method (unused today; kept for a future method column)
 * @param {string} [pathname] the request path (query string ignored)
 * @param {boolean} [isUpgrade] true for a WebSocket upgrade on the socket
 * @returns {{feature: string, class: string, relay: string}}
 */
function featureForIngressRoute(method, pathname, isUpgrade = false) {
  if (isUpgrade === true) return _view('viewer-ws');
  // `method` is accepted for a future method column; every row today matches on the path alone.
  void method;
  const pathnameOnly = _pathnameOf(pathname);
  if (pathnameOnly.startsWith(POOL_REPLICA_PREFIX)) return _view('box-replica');
  if (MEMORY_JOIN_PATHS.includes(pathnameOnly)) return _view('memory-join');
  if (MEMORY_SYNC_PATHS.includes(pathnameOnly)) return _view('memory-sync');
  if (pathnameOnly.startsWith(POPULATION_PREFIX)) return _view('population-data');
  if (pathnameOnly.startsWith(HUB_BRIDGE_PREFIX)) return _view('hub-bridge');
  return _view('ingress-other');
}

/** The `{feature, class, relay}` projection `featureForIngressRoute` hands back (a frozen shape). */
function _view(feature) {
  const row = _byName.get(feature);
  return { feature: row.feature, class: row.class, relay: row.relay };
}

module.exports = {
  FEATURES,
  featureForPurpose,
  featureForIngressRoute,
  featureByName,
  validateFeatures,
};
