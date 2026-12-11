'use strict';

// The two session-list route SPECS, and their registration into the
// FLEET_LIST_ROUTES map.
//
// The specs are deliberately plain data. lib/fleet-session-lists.js `fleetRouted()` owns every
// rule that is hard to get right (fan-out, dedup, envelope, stale-if-error,
// provenance) — this module only says, per route:
//   - which key of the local body holds the row array (`rowsKey`);
//   - how a row is keyed for dedup (`rowId`);
//   - how the caller's `limit` is read and clamped (`limitOf`);
//   - which ORDER the merged rows keep — the route's own existing order, re-applied over the
//     union of every machine's rows (one comparator, never a cross-machine RRF);
//   - whether stale-if-error applies (`lastGood`), and what "unfiltered" means (`unfiltered`);
//   - `select` = the local route's own selection rule, run over the deduped union.
//
// Registering is a module-load side effect (`registerFleetListRoutes()` at the bottom) so
// lib/api/sessions.js only has to `require()` this file before it reads the map.

const { FLEET_LIST_ROUTES, FLEET_LIST_OP, forwardSearchFor, captureLocal } = require('./fleet-session-lists');
const {
  normalizeRecentCatalogShape,
  selectRecentCatalogRows,
} = require('./recent-session-catalog-response');
// The ONE search-hit comparator, required exactly the way the server requires it
// (server.js:2179) so a merged fleet order equals single-DB order by construction.
const SessionSearchUtils = require('../public/js/session-search-utils.js');
// A refused fleet caller is
// named by its LABEL in the relayed message — never `machine ${instanceId}`.
const { machineOwnerName } = require('./machine-owner-label');

const RECENT_SESSIONS_ROUTE = 'GET /api/recent-sessions';
const SESSION_SEARCH_ROUTE = 'GET /api/sessions/search';

/** The same clamp `buildSessionSearchResponse` applies (lib/api/session-messages.js:1013). */
const MAX_SESSION_SEARCH_LIMIT = 100;
const DEFAULT_SESSION_SEARCH_LIMIT = 50;

/**
 * (`sessionId || id`): both list shapes carry a session id under one of these two names, and
 * a row with neither is left unkeyed (kept, never merged) — same rule as
 * lib/fleet-session-lists.js `defaultRowId`, narrowed to the two keys these routes actually emit.
 */
function listRowId(row) {
  return String((row && (row.sessionId || row.id)) || '');
}

/**
 * GET /api/recent-sessions.
 *
 * `limitOf` is the route's own limit rule — `normalizeRecentCatalogShape` (1..500, default 50) —
 * so the merged list is sliced exactly where the single-machine list is.
 *
 * `select` is `selectRecentCatalogRows` (extracted from `buildRecentSessionCatalogResponse`):
 * activityMs desc, then starred/pinned rows kept past the limit. The owner filter is NOT
 * re-applied here — the hub's own leg already ran with no `owner`, and already dropped the
 * copies of our sessions at the box boundary.
 *
 * `lastGood: true` + `unfiltered` (no `q`) = cache eligibility: an unfiltered Recent list is
 * the same query for every caller, so a down box's last good rows may be re-served as `stale`.
 */
const recentSessionsSpec = {
  rowsKey: 'sessions',
  rowId: listRowId,
  limitOf: (url) => normalizeRecentCatalogShape({ limit: url.searchParams.get('limit') || 50 }).limit,
  select: (rows, { limit }) => selectRecentCatalogRows(rows, { limit }),
  lastGood: true,
  unfiltered: (url) => !url.searchParams.get('q'),
};

/**
 * GET /api/sessions/search.
 *
 * `limitOf` is the same 1..100 clamp `buildSessionSearchResponse` uses, so a forwarded leg and the
 * local leg slice identically.
 *
 * `select` is `SessionSearchUtils.compareSearchHits` over the deduped union, then the limit.
 * `lastGood: false`: search hits are query-keyed with a low hit rate, so they are never cached.
 */
const sessionSearchSpec = {
  rowsKey: 'results',
  rowId: listRowId,
  limitOf: (url) => {
    const requested = parseInt(url.searchParams.get('limit') || String(DEFAULT_SESSION_SEARCH_LIMIT), 10);
    return Math.min(Math.max(requested || DEFAULT_SESSION_SEARCH_LIMIT, 1), MAX_SESSION_SEARCH_LIMIT);
  },
  select: (rows, { limit }) => rows.slice().sort(SessionSearchUtils.compareSearchHits).slice(0, limit),
  lastGood: false,
};

/**
 * Fill FLEET_LIST_ROUTES. Idempotent — assigning the same two spec objects again is a
 * no-op — and called once at module load, so a plain `require()` of this file is enough for the
 * router wiring and for the census gate (tests-integration/fleet-session-lists-census.test.js).
 */
function registerFleetListRoutes() {
  FLEET_LIST_ROUTES[RECENT_SESSIONS_ROUTE] = recentSessionsSpec;
  FLEET_LIST_ROUTES[SESSION_SEARCH_ROUTE] = sessionSearchSpec;
  return FLEET_LIST_ROUTES;
}

registerFleetListRoutes();

// ---------------------------------------------------------------------------------------------
// The RECEIVING
// side of a fleet leg that arrived over the SIGNED peer lane
// ---------------------------------------------------------------------------------------------
//
// WHY IT LIVES HERE. The op answers for exactly the routes whose specs this file registers, so the
// READ-ONLY allowlist and the routes it may answer for are ONE list (`FLEET_LIST_ROUTES`), and a
// route added here is answerable over the peer lane in the same commit. The route wiring itself
// (lib/api/sessions/parts/02-functions.js) is not this module's: the op reaches the SAME handler
// through the router's public seam (`lib/api-router.js dispatchApi`), never a copy of it.

// How long the receiving side may spend on its own local handler before it refuses. The sender's
// member deadline is ~2 s, so this is deliberately longer: the sender has already given up,
// and the point is only to release the lane's in-flight slot rather than pin it on a hung reader.
const FLEET_LOCAL_READ_BUDGET_MS = 5_000;

/** The protocol-shaped refusal (`runLocalOp` turns a throw with a `code` into that named code). */
function fleetRefusal(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * The route key -> its pathname, refusing anything that is not a registered fleet route. This is the
 * READ-ONLY allowlist: a caller can name a fleet list route and nothing else, so the op can never be
 * widened into an arbitrary local read.
 */
function fleetRoutePathOf(route) {
  const key = String(route == null ? '' : route);
  if (!Object.prototype.hasOwnProperty.call(FLEET_LIST_ROUTES, key)) return '';
  const at = key.indexOf(' ');
  const pathname = at < 0 ? '' : key.slice(at + 1);
  return pathname.startsWith('/api/') ? pathname : '';
}

/**
 * The caller authorization the fleet HTTP route applies, restated for the op lane: the route is a
 * `peerControl` read (`lib/auth-rules/init/02.js` — GET /api/recent-sessions), i.e. it may only be
 * served to a CURRENT POOL MEMBER presenting the pool bearer. The signed peer route
 * (lib/api/hub-bridge-peer.js) proves the caller's signature and its row before dispatching here;
 * this is the same authority re-checked at the op, so a lane that ever dispatched without that proof
 * still cannot read a member's rows. A caller the pool store does not name is refused `fleet_caller_refused`.
 *
 * @returns {null|{code:string, message:string}}
 */
function fleetCallerRefusal(callCtx = {}) {
  const instanceId = String((callCtx && callCtx.machineInstanceId) || '').trim();
  if (!instanceId) return { code: 'fleet_caller_refused', message: 'no caller machine on this request' };
  let pool = null;
  try {
    pool = require('./machine-pool').getMachinePool();
  } catch {
    pool = null; // expected: no pool store in this process ⇒ no member can be proved
  }
  if (!pool || typeof pool.isMember !== 'function') {
    return { code: 'fleet_caller_refused', message: 'this machine keeps no pool membership to check' };
  }
  let member = false;
  try {
    member = pool.isMember(instanceId) === true;
  } catch {
    member = false; // REPORT via the refusal: a store that cannot answer proves nothing
  }
  if (!member) return { code: 'fleet_caller_refused', message: `machine ${machineOwnerName(instanceId)} is not a pool member here` };
  return null;
}

/**
 * Read ONE fleet route locally, through the route's OWN registered handler: `dispatchApi` is the
 * same dispatch an HTTP request takes, so `machineRouted`/`fleetRouted`/the route's perf wrap all run
 * exactly as they do for a local browser request — no second copy of the list can drift. The leg's
 * URL is `forwardSearchFor`-derived, i.e. the SAME query filtering a forwarded HTTP leg gets: no
 * `scope`, no `machine`, no `token`, and `owner=self` forced, so a caller can only ever be answered
 * with THIS machine's own sessions.
 *
 * @returns {Promise<{route:string, status:number, text:string}>}
 */
async function readFleetRoute(route, query, deps = {}) {
  const pathname = fleetRoutePathOf(route);
  if (!pathname) throw fleetRefusal('fleet_route_unknown', `not a fleet list route: ${String(route)}`);
  let legUrl = null;
  try {
    legUrl = new URL(`${pathname}${String(query == null ? '' : query)}`, 'http://peer.invalid');
  } catch {
    // REPORT via the refusal: an unparsable query string is a named bad request, never a local read.
    throw fleetRefusal('fleet_query_invalid', 'the forwarded query string is not parsable');
  }
  const search = forwardSearchFor(legUrl);
  const dispatch = typeof deps.dispatch === 'function'
    ? deps.dispatch
    : (req, res, url) => require('./api-router').dispatchApi(req, res, url);
  const localReq = { method: 'GET', url: `${pathname}${search}`, headers: {} };
  const localUrl = new URL(`${pathname}${search}`, 'http://peer.invalid');
  // A local handler that never answers must not pin the lane's in-flight slot forever: the guard is
  // an `AbortSignal.timeout` (unref'd, and not a raw timer — the same idiom lib/hub-bridge-peer.js
  // uses), so nothing here keeps the process awake.
  const expired = Symbol('fleet_local_timeout');
  const guard = new Promise((resolve) => {
    AbortSignal.timeout(FLEET_LOCAL_READ_BUDGET_MS).addEventListener('abort', () => resolve(expired), { once: true });
  });
  let captured = null;
  try {
    captured = await Promise.race([captureLocal(dispatch, localReq, localUrl), guard]);
  } catch (error) {
    // REPORT via the refusal: a local handler that threw before answering is a named failure, never a
    // silent empty list.
    throw fleetRefusal('fleet_local_failed', `the local list handler failed: ${(error && error.message) || error}`);
  }
  if (captured === expired) throw fleetRefusal('fleet_local_timeout', 'the local list handler did not answer in time');
  return { route, status: Number(captured.status) || 0, text: captured.raw.toString('utf8') };
}

/**
 * The op factory the signed peer lane runs for one fleet leg. `deps` is injectable so
 * a unit test drives the whole authorization + query-filtering path with no server and no pool.
 *
 * @param {{dispatch?:Function, callerRefusal?:Function}} [deps]
 * @returns {{tier:string, machineScoped:boolean, run:Function}}
 */
function createFleetListOp(deps = {}) {
  const callerRefusal = typeof deps.callerRefusal === 'function' ? deps.callerRefusal : fleetCallerRefusal;
  return {
    // READ-ONLY. `tier:'none'` is this family's read tier (lib/hub-bridge.js `ping`, lib/hub-bridge-ops.js
    // `session.search`): the op never forwards, never writes, and reaches one list route and nothing else.
    // `machineScoped:true`: the caller is a MACHINE asking for its own sessions' rows — it has no caller
    // session to prove, and `runLocalOp`/`handleRequest` skip only that session-ownership check for it.
    tier: 'none',
    machineScoped: true,
    run: async (rawArgs, callCtx = {}) => {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      const refusal = callerRefusal(callCtx);
      if (refusal) throw fleetRefusal(refusal.code, refusal.message);
      return readFleetRoute(args.route, args.query, deps);
    },
  };
}

/**
 * Register the fleet peer ops (idempotent: `registerOp` overwrites the same name with an equal def).
 * Called at module load so a `require()` of this file is enough for a box to answer the lane — the
 * same load that fills FLEET_LIST_ROUTES.
 */
function registerFleetPeerOps(hubBridge = null) {
  const bridge = hubBridge || require('./hub-bridge');
  bridge.registerOp(FLEET_LIST_OP, createFleetListOp());
  return [FLEET_LIST_OP];
}

registerFleetPeerOps();

module.exports = {
  RECENT_SESSIONS_ROUTE,
  SESSION_SEARCH_ROUTE,
  FLEET_LIST_OP,
  FLEET_LOCAL_READ_BUDGET_MS,
  fleetRoutePathOf,
  fleetCallerRefusal,
  readFleetRoute,
  createFleetListOp,
  registerFleetPeerOps,
  // The same object lib/fleet-session-lists.js exports (identity matters: the router and the
  // census read THIS map), re-exported so a caller needs one require to wire the routes.
  FLEET_LIST_ROUTES,
  // Re-exported so lib/api/sessions.js wires both rows with one require (its file-size ceiling).
  fleetRouted: require('./fleet-session-lists').fleetRouted,
  listRowId,
  recentSessionsSpec,
  sessionSearchSpec,
  registerFleetListRoutes,
};
