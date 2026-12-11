'use strict';

// The OWNER-readable pool picture behind `GET /api/pool/status`.
//
// WHY A SECOND POOL READER. `GET /api/pool/roster` (lib/api/machine-pool.js) is the MACHINE-facing
// reader: it answers `403 peer_only` to every non-peer principal, deliberately, because the roster is
// what a member pushes to a member. The owner therefore had no way to see pool state at all. This
// module builds the same picture for the owner, in the documented shape, from the sources that
// already own each fact — the pool file, the registry, the trust policy, the link/mesh maps — and
// never touches the peer route.
//
// TWO RULES THIS MODULE EXISTS TO ENFORCE.
//   A registry row is NOT a pool member. `kind: 'legacy'` (a row that is not a member) is a
//        first-class answer, and `hasPool` comes from the pool file alone — never from the row count.
//   The pool SECRET is never in the payload. `poolId` is the public half of
//        `ctmpool1_<poolId>.<secret>`; the secret half is only ever read by lib/machine-pool.js.
//
// Everything is injectable (`deps`), so the contract test never touches the real data dir, the real
// trust file, the real registry or the real clock.

// Route resolution lives in its own module, so `ctm-pool route add`, the status
// build and (later) the mesh all read ONE rule. It requires nothing of this file.
const { resolveRoute } = require('./pool-routes');

function _str(value, max = 200) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/** ms epoch -> ISO string, or null when unset. Never invents a date for 0/NaN. */
function _iso(ms) {
  const value = Number(ms) || 0;
  return value > 0 ? new Date(value).toISOString() : null;
}

/**
 * The server's own db module (packages/ctm/db.js), which owns `listMachineRows` — the one
 * handle lib/machine-registry.js needs. The production boot passes no deps to this read, so this
 * resolves the same handle lib/api/reach.js `_peerDialUrls` and lib/api/phone-access.js `_resolve`
 * resolve (`require('../../db')` from lib/api/ ⇒ `require('../db')` from lib/). Lazy, like every
 * other entry here: the status read runs on a request path.
 */
function _db() {
  try {
    return require('../db');
  } catch {
    return null; // expected: a bare harness (or a pre-initDb boot) — then the registry has no rows
  }
}

/**
 * Production wiring. Every entry is a lazy, guarded require: the status read runs on a request path
 * and must never make a bare unit harness (or the unconfigured `register()` call the route-golden
 * generator makes) load the registry, the db or the reach store.
 */
function _defaults() {
  return {
    pool: () => require('./machine-pool').getMachinePool(),
    env: () => process.env,
    trust: () => require('./hub-bridge-access').readTrust(),
    trustFor: (id) => require('./hub-bridge-access').trustFor(id),
    // lib/machine-registry.js's listMachines({db}) is the ONE reader that already folds in the
    // link-only rows (lib/machine-registry-reach.js appendLinkOnlyMachines), which is why the reach
    // members need no second source here. It takes the db through deps (`_rows`), and is
    // answered `[]` without it — so the handle is resolved here, exactly as lib/api/reach.js does.
    machines: () => {
      const listed = require('./machine-registry').listMachines({ db: _db() }) || {};
      return Array.isArray(listed.machines) ? listed.machines : [];
    },
    // `kind`: 'legacy' is a REGISTRY row that is not a member, 'reach' is a link-only row — and
    // lib/machine-registry-reach.js `viewFields` marks BOTH with `transport: 'reach'` while a link is
    // live, so transport alone cannot tell them apart. The db row list can: appendLinkOnlyMachines
    // appends only ids it has no row for.
    dbMachineIds: () => {
      const db = _db();
      const rows = db && typeof db.listMachineRows === 'function' ? (db.listMachineRows() || []) : [];
      return rows.map((row) => _str(row && (row.instanceId || row.instance_id), 160)).filter(Boolean);
    },
    selfInstanceId: () => {
      try {
        const identity = require('./instance-identity-access').getInstanceIdentity({ required: false });
        return _str(identity && identity.instanceId, 160);
      } catch {
        return ''; // expected: identity is not ready yet (early boot) — self is then unnamed, never guessed
      }
    },
    selfName: () => {
      try {
        return _str(require('./machine-self').current().displayName, 200);
      } catch {
        return ''; // expected: the machine-self cache is not wired in a bare harness
      }
    },
    reachLive: (id) => {
      try {
        return require('./reach-links').getLinkStore().live(id);
      } catch {
        return null; // expected: no reach-link store in this process — then there is no reach grant
      }
    },
    linkFor: (id) => require('./remote-machine-link').linkFor(id),
    // The forward routes file (`pool-routes.json`) and the live hub CONTROL links
    // that make a `relay` route possible. Both are lazy requires for the same reason as every other
    // entry here, and both are read ONCE per status build (see buildPoolStatus) — `resolveRoute` is
    // then a pure function of the values in `ctx`.
    //
    // lib/hub-bridge-box.js requires only env-flags / data-dir / hub-bridge / ws-send-admission, none
    // of which reaches this module, lib/api/machine-pool.js or lib/hub-bridge-mesh.js — so this
    // require does NOT close the lib cycle the `openedMachineIds` note above avoids.
    routes: () => require('./pool-routes').readRoutes(),
    hubs: () => require('./hub-bridge-box').listHubs(),
    // `link.openedBy` needs the mesh's opened set (lib/hub-bridge-mesh.js `openedMachineIds()`),
    // and this module does NOT require it: lib/hub-bridge-mesh.js already requires
    // lib/api/machine-pool.js (`rosterMembers`), so a require in this direction would close
    // lib/hub-bridge-mesh.js -> lib/api/machine-pool.js -> lib/pool-status.js -> lib/hub-bridge-mesh.js
    // — a lib/** cycle, and lint/dependency-rules.json sets dependency-lint's cycle ceiling to 0.
    //
    // The API layer injects it instead (lib/api/machine-pool.js `_statusDeps`), exactly as
    // lib/api/hub-bridge.js takes the mesh's `reconcile` through its own `_deps`. `null` here means
    // "who opened it is not knowable in this process" and is reported as `openedBy: null` — never
    // guessed from the presence of a link.
    openedMachineIds: null,
    // The plugin-drift problem is read from the collector's LAST fan-out —
    // `cached()` opens no socket, so the status path never dials a box. The boot publishes the ONE
    // collector (`server/init/09.js` → lib/plugin-parity/collector.js `setSharedCollector`); a bare
    // harness without it reads null and raises no `plugin_drift`.
    collector: () => {
      try {
        return require('./plugin-parity/collector').sharedCollector();
      } catch {
        return null; // expected: no collector module in a bare harness — then no drift problem
      }
    },
  };
}

/**
 * `_envPeerToken` of lib/remote-machine-create.js, verbatim rule: CTM_SYNC_PEER_TOKEN, else THIS
 * host's own entry in CTM_SYNC_PEER_TOKENS (JSON map form, then the `id=token` list form). The map
 * is keyed by the SENDER's peer id, which is why the lookup needs `peerId` — a map that names
 * somebody else configures no credential for this machine.
 */
function _envPeerToken(env, peerId) {
  const source = env && typeof env === 'object' ? env : {};
  const direct = _str(source.CTM_SYNC_PEER_TOKEN, 1000);
  if (direct) return direct;
  const raw = _str(source.CTM_SYNC_PEER_TOKENS, 10000);
  if (!raw || !peerId) return '';
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return _str(parsed[peerId], 1000);
    } catch {
      // expected: a malformed JSON map falls through to the `id=token` list form below
    }
  }
  for (const part of raw.split(',')) {
    const [id, ...rest] = part.split('=');
    if (_str(id, 160) === peerId) return _str(rest.join('='), 1000);
  }
  return '';
}

/**
 * `credential`: which credential THIS machine would dial `instanceId` with — the same answer
 * `buildPeerControlHeaders` gives, and the same class word lib/api/machines.js shows as
 * `peerCredential` ('pool' | 'env' | 'reach' | 'none').
 *
 * MIRRORED, not imported: lib/remote-machine-create.js's precedence, read off its
 * `buildPeerControlHeaders` (lines ~355-390), is
 *   a LIVE reach link for that id       ->  `reach`   (`_liveReachLink`)
 *   pool.isMember(id)                   ->  `pool`    (per TARGET — a non-member is never
 *                                                      handed the pool secret)
 *   an env peer token for THIS host     ->  `env`     (`_envPeerToken(env, ownPeerId)`)
 *   otherwise                           ->  nothing   (that call returns null; this reader words it
 *                                                      'none')
 * That file rewrites the same branch, so this read-only surface keeps its
 * own copy of the RULE and names the other file here: if the precedence there ever changes, this is
 * the line to change too. The token VALUE is never read out, returned or logged — only the class.
 */
function credentialClass(instanceId, { pool, env, reachLive, peerId } = {}) {
  const id = _str(instanceId, 160);
  if (!id) return 'none';
  if (typeof reachLive === 'function' && reachLive(id)) return 'reach';
  if (pool && typeof pool.isMember === 'function' && pool.isMember(id)) return 'pool';
  return _envPeerToken(env, _str(peerId, 160)) ? 'env' : 'none';
}

/**
 * `link`: is there an open link to this member, and which side opened it. Two real sources:
 * lib/remote-machine-link.js `linkFor(id)` is the link record itself (a mesh link, a viewer link, a
 * dial this machine made), and the mesh's opened set — `openedMachineIds`, injected (see
 * `_defaults()` for why this module does not require lib/hub-bridge-mesh.js itself).
 *
 *   a link this machine's mesh opened  -> `openedBy: 'self'`
 *   any other live link                -> `openedBy: 'peer'` (it exists because something on the
 *                                          other side asked for it)
 *   no link, or no opened set supplied (also: a mesh read that faults) -> `openedBy: null` (unknown
 *                                          is NOT 'peer': the caller reads null as "this process
 *                                          cannot say", and the contract allows it)
 */
function linkView(instanceId, { linkFor, openedMachineIds } = {}) {
  const id = _str(instanceId, 160);
  if (!id) return { open: false, openedBy: null };
  let link = null;
  try {
    link = typeof linkFor === 'function' ? linkFor(id) : null;
  } catch {
    link = null; // expected: the link module may be unwired in a bare harness — then nothing is open
  }
  // `knows` is the mesh seam being WIRED, not the set being non-empty: a wired mesh that faults has
  // told us nothing, so the fault clears `knows` too — an empty set from a mesh that just has no
  // open links is a real answer ('peer' for the link at hand), a thrown read is not.
  let knows = typeof openedMachineIds === 'function';
  let opened = [];
  try {
    opened = knows ? (openedMachineIds() || []) : [];
  } catch {
    opened = []; // expected: a mesh read fault is an unknown set, never a thrown request
    knows = false;
  }
  if (!link && opened.indexOf(id) === -1) return { open: false, openedBy: null };
  if (!knows) return { open: true, openedBy: null };
  return { open: true, openedBy: opened.indexOf(id) === -1 ? 'peer' : 'self' };
}

/**
 * The problems table, restricted to the codes this reader can compute today. Each
 * code is a stable string the UI turns into copy; the set is ordered by the table's own order.
 */
function memberProblems({ kind, health, route, trustHere }) {
  const problems = [];
  if (kind === 'legacy' && health === 'reachable') problems.push('legacy_not_in_pool');
  if (kind === 'pool' && trustHere === 'ask') problems.push('trust_not_set');
  if (!route || route.kind === 'none') problems.push('no_route');
  if (health === 'unreachable') problems.push('unreachable');
  return problems;
}

/**
 * `kind`, in the precedence order:
 *   `pool`   — `pool.isMember(id)`, whatever the row looks like;
 *   `reach`  — a LINK-ONLY row (lib/machine-registry-reach.js appendLinkOnlyMachines): the link is
 *              the only evidence this machine exists;
 *   `legacy` — every other registry row, i.e. a row this hub dials but the pool does not contain.
 *
 * `dbIds` is the db's own row list, or null when the caller supplied rows without it. A live reach
 * link overlays `transport: 'reach'` onto a REAL registry row too (reach.viewFields), so transport
 * alone would call a pooled box's own row 'reach'; the db id set is what separates the two.
 *
 * `health` is passed through in the registry's OWN vocabulary (HEALTH_STATES is a superset of
 * the four documented words — it also has 'unhealthy'), never re-worded into a private enum.
 */
function _kindOf(row, { isMember, dbIds }) {
  if (isMember) return 'pool';
  const reachRow = _str(row && row.transport, 40) === 'reach';
  if (!reachRow) return 'legacy';
  if (!dbIds) return 'reach';
  return dbIds.has(_str(row && row.instanceId, 160)) ? 'legacy' : 'reach';
}

function _member(row, deps) {
  const instanceId = _str(row && row.instanceId, 160);
  const isMember = !!(deps.pool && typeof deps.pool.isMember === 'function' && deps.pool.isMember(instanceId));
  const kind = _kindOf(row, { isMember, dbIds: deps.dbIds });
  const health = _str(row && row.health, 40) || 'unknown';
  // The ONE route resolver — direct / forward / relay / none. Its `verified` field
  // is deliberately NOT part of the `route` shape ({kind, url, via}), and the enforced status
  // contract (tests/pool-status-contract.test.js) asserts that shape field by field, so the payload
  // carries the three documented keys and nothing else. `resolveRoute` still answers `verified` for its own
  // callers.
  const resolved = resolveRoute(instanceId, { rows: [row], routes: deps.routes, hubs: deps.hubs });
  const route = { kind: resolved.kind, url: resolved.url, via: resolved.via };
  // The EFFECTIVE value — `trustFor` resolves a stored 'pool' per membership, so a
  // member whose policy is 'pool' reads 'always' here (and therefore raises no `trust_not_set`).
  const trustHere = _str(deps.trustFor ? deps.trustFor(instanceId) : 'ask', 20) || 'ask';
  return {
    instanceId,
    name: _str((row && (row.displayName || row.hostname)) || instanceId, 200),
    kind,
    credential: credentialClass(instanceId, deps),
    health,
    lastSeenAt: _iso(row && row.lastSeenAt),
    route,
    link: linkView(instanceId, deps),
    trustHere,
    rosterRevisionSeen: null, // (the convergence window) fills this
    problems: memberProblems({ kind, health, route, trustHere }),
  };
}

function _roster(pool) {
  const version = typeof pool.rosterVersion === 'function' ? (pool.rosterVersion() || {}) : {};
  return {
    revision: Number(version.revision) || 0,
    updatedAt: Number(version.updatedAt) || 0,
    by: _str(version.by, 160),
  };
}

/**
 * The status payload. Fields owned by later work are present with a placeholder, so a
 * consumer can rely on the shape from day one:
 *   secret.previousValidUntil  null until a rotation is in flight (generation/converged… filled then)
 *   member.route               direct|forward|relay|none (lib/pool-routes.js `resolveRoute`)
 *   member.rosterRevisionSeen  null
 *   pending                    []  (adopt / rotation)
 */
/**
 * The rotation block. It reads lib/machine-pool.js's OWN rotationState() rather than
 * re-deriving anything from the member list — the pool module is the only writer of the rotation, so a
 * later change cannot make the two disagree. `waiting` names the members present at the last rotation that
 * have not yet proved they hold the current secret (a machine paired after it is not one of them);
 * `previousValidUntil` is the deadline at which the wait is abandoned. The token never appears here.
 */
function _secretBlock(pool) {
  const state = typeof pool.rotationState === 'function' ? pool.rotationState() : null;
  const fallbackUntil = typeof pool.previousValidUntil === 'function' ? pool.previousValidUntil() : 0;
  return {
    generation: Number((state && state.generation) || 0) || 0,
    previousValidUntil: _iso(state ? state.previousValidUntil : fallbackUntil),
    converged: Number((state && state.converged) || 0) || 0,
    of: Number((state && state.of) || 0) || 0,
    waiting: Array.isArray(state && state.waiting) ? state.waiting.map((id) => _str(id, 160)).filter(Boolean) : [],
  };
}

/**
 * The two pool-level rotation codes.
 *   rotation_waiting        a rotation is in flight and members have not caught up yet — normal, and
 *                           the case rotation handling exists for (a sleeping laptop is waited for, not locked
 *                           out). It resolves itself on the next sweep that reaches them.
 *   rotation_window_expired the wait ran out (lib/machine-pool.js ROTATION_MAX_WINDOW_MS): the members
 *                           named in `secret.waiting` still hold the PREVIOUS secret, which this
 *                           machine no longer accepts. They must be re-paired (`ctm-pool invite` on
 *                           this machine, `ctm-pool join` there) — this is the one case rotation cannot
 *                           fix on its own, and the reason it is reported at all.
 */
function _poolProblems(pool, hasPool, collector) {
  const problems = [];
  // `plugin_drift` appears exactly when the collector's LAST fan-out shows a
  // box that has drifted or has not reported plugins at all. READ ONLY `cached()` — the status path
  // must never fan out (`collector.collect()` is the report route's job). An unwired collector, or one
  // with no cached fan-out yet, contributes nothing.
  if (collector && typeof collector.cached === 'function') {
    let drift = null;
    try {
      drift = collector.cached();
    } catch {
      drift = null; // expected: a collector whose cache read throws is "no drift known", never a thrown status
    }
    const boxes = drift && Array.isArray(drift.boxes) ? drift.boxes : [];
    if (boxes.some((box) => box && (box.status === 'drift' || box.status === 'unreported'))) problems.push('plugin_drift');
  }
  if (!hasPool || !pool || typeof pool.rotationState !== 'function') return problems;
  const state = pool.rotationState();
  if (!state || !Array.isArray(state.waiting) || !state.waiting.length) return problems;
  problems.push(state.expired ? 'rotation_window_expired' : 'rotation_waiting');
  return problems;
}

function buildPoolStatus(deps = {}) {
  const d = { ..._defaults(), ...deps };
  const pool = typeof d.pool === 'function' ? d.pool() : d.pool;
  const env = (typeof d.env === 'function' ? d.env() : d.env) || {};
  const trust = (typeof d.trust === 'function' ? d.trust() : d.trust) || { default: 'ask', machines: {} };
  const selfId = _str(typeof d.selfInstanceId === 'function' ? d.selfInstanceId() : d.selfInstanceId, 160);
  const hasPool = !!(pool && typeof pool.hasPool === 'function' && pool.hasPool());
  const rows = (typeof d.machines === 'function' ? d.machines() : d.machines) || [];
  const dbRows = typeof d.dbMachineIds === 'function' ? d.dbMachineIds() : d.dbMachineIds;
  const dbIds = Array.isArray(dbRows) ? new Set(dbRows.map((id) => _str(id, 160)).filter(Boolean)) : null;
  // The forward routes and the live hub links are process-wide facts, not per-member ones, so
  // they are read ONCE here (one file read, one in-memory map) and handed to `resolveRoute` as plain
  // values — a fault in either read degrades to "no forward route" / "no hub link", never a throw.
  let routes = {};
  try {
    routes = typeof d.routes === 'function' ? (d.routes() || {}) : (d.routes || {});
  } catch {
    routes = {}; // expected: no readable routes file — then nothing this machine installed is recorded
  }
  let hubs = [];
  try {
    hubs = typeof d.hubs === 'function' ? (d.hubs() || []) : (d.hubs || []);
  } catch {
    hubs = []; // expected: no bridge in this process — then no relay route can be named
  }
  // The collector is read once here (lazy in `_defaults()`), and only its CACHE is consulted
  // below — the status path never fans out to a box.
  let collector = null;
  try {
    collector = typeof d.collector === 'function' ? d.collector() : d.collector;
  } catch {
    collector = null; // expected: an unwired collector reads as "no drift known", never a thrown status
  }
  const ctx = {
    pool,
    env,
    reachLive: d.reachLive,
    linkFor: d.linkFor,
    openedMachineIds: d.openedMachineIds,
    trustFor: d.trustFor,
    dbIds,
    routes,
    hubs,
    // The env-map form keys on the SENDER's own id (see credentialClass) — resolved once.
    peerId: selfId,
  };
  const members = (Array.isArray(rows) ? rows : [])
    .filter((row) => row && _str(row.instanceId, 160))
    // Self is not one of "N other machines": it renders as its own card on both pages. A registry
    // row for self (a peer's roster push can leave one) is not a member of this machine's own view.
    .filter((row) => _str(row.instanceId, 160) !== selfId)
    .map((row) => _member(row, ctx));
  return {
    ok: true,
    self: { instanceId: selfId, name: _str(typeof d.selfName === 'function' ? d.selfName() : d.selfName, 200) },
    hasPool,
    // The PUBLIC half only. The secret half lives in lib/machine-pool.js and is never read here.
    poolId: hasPool ? _str(pool.poolId(), 64) : null,
    roster: hasPool ? _roster(pool) : null,
    // The secret block: what rotation this pool is on, and — while one is in
    // flight — how many of the members present at it have proved they hold the new secret.
    secret: hasPool ? _secretBlock(pool) : null,
    // The STORED policy, verbatim — a `default: 'pool'` shows as 'pool' here while each
    // member's own `trustHere` carries what it resolves to on this machine.
    trust: {
      default: _str(trust.default, 20) || 'ask',
      perMachine: { ...(trust.machines || {}) },
    },
    members,
    pending: [],
    // The pool-level rotation codes and `plugin_drift` — a
    // rotation with no waiter left is not a problem, it is a rotation that finished.
    problems: _poolProblems(pool, hasPool, collector),
  };
}

module.exports = {
  buildPoolStatus,
  credentialClass,
  linkView,
  memberProblems,
  _poolProblems,
};
