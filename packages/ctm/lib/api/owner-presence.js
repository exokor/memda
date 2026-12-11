'use strict';

// The owner-presence READ surface — one route, one body, shared with the relayable op `presence.read`.
//
//   GET /api/owner-presence
//     -> 200 { ok: true, at, self, active, surfaces, machines, coverage, summary, observedBy }
//
// ADVISORY: this is a READ. Nothing on this surface blocks, refuses or reorders a delivery, an
// approval or a question; presence may only ever reorder, and a stale origin is labelled and kept.
// The body carries surface IDS, KINDS and AGES — never prompt text, a session title, a URL or
// an IP. `observedBy` is this machine's own `{instanceId, displayName}`, i.e. whose view the
// answer is: the local view here, a member's own view when the relay form answered.
//
// The body is built ONCE, in `buildBody()` below, and used by BOTH `GET /api/owner-presence` and the
// relayable op `presence.read` (registered in lib/hub-bridge-ops.js), so the route and the op can
// never drift apart.
//
// AUTH IS NOT EVALUATED HERE. lib/auth-rules/init/02.js carries the row (scope `read`, `peerControl`
// — the owner door OR a machine principal, the same class as the pool/hub-bridge host reads) and a
// route with no rule is 403 `auth_rule_missing` by design, so the rule row and this registration must
// land together.
//
// `register()` is safe UNCONFIGURED: tools/generate-route-golden.js requires every lib/api/*.js module
// and calls `register()` in turn, so nothing impure may run at registration time. The runtime
// singleton, the pure model and the machine-registry reader are all resolved LAZILY on the read.

const { registerApiRoutes } = require('../api-router');

// verbatim: the flag-off body (`CTM_OWNER_PRESENCE=0`). Deliberately the WHOLE answer — no
// coverage and no observedBy, because there is no view to describe and nothing was heard.
const DISABLED_SUMMARY = 'Owner presence is off on this machine.';

let configured = null;

function defaults() {
  return {
    // process singleton. Required lazily: this module is loaded by the route-golden scanner
    // and by unit tests long before boot has configured identity.
    enabled: () => require('../owner-presence-runtime').enabled(),
    view: (opts) => require('../owner-presence-runtime').view(opts),
    // The TTL the model itself uses (3 x its 30 s keepalive), read from the model so the
    // coverage split can never disagree with the `confidence` the rows carry.
    staleMs: () => require('../owner-presence').STALE_MS,
    // The machines registry rows — the same reader the Machines page and `hub_list` use
    // (lib/machine-registry.js#listMachines, over the owner-proxied db handle). Lazy, and a fault
    // answers an empty list rather than failing the read.
    registryRows: () => {
      try {
        const listed = require('../machine-registry').listMachines({ db: require('../../db-owner-client') }) || {};
        return Array.isArray(listed.machines) ? listed.machines : [];
      } catch {
        // REPORT via the empty list: an unreadable registry reports no coverage, never a failed read.
        return [];
      }
    },
    // The three ADVISORY counter sources behind `stats`. Counters
    // only — no prompt text, no session titles, no URLs and no IPs — and each is resolved
    // LAZILY, so the route-golden scanner and a unit test that injects its own deps never load the
    // presence link, the mobile dispatcher or the db graph. A faulting source degrades to null in
    // `statsOf`, it never turns the read into an error.
    statsModel: () => require('../owner-presence-runtime').getOwnerPresence().stats(),
    statsLink: () => require('../owner-presence-link').stats(),
    statsDeferredPushes: () => require('../mobile-notification-dispatcher').deferredPushStats(),
    // The PURE routing helpers, called (never re-implemented)
    // so this read reports exactly what a delivery site would decide right now. Injected for the same
    // laziness reason, and so a test can drive a literal view.
    ownerRouteTargets: (input) => require('../owner-route').ownerRouteTargets(input),
    pushDecision: (input) => require('../owner-route').pushDecision(input),
    // A deployment may narrow the surface (e.g. an owner-door predicate); null = whatever the API
    // auth gate already applied for this phase.
    authorize: null,
  };
}

/** Configure the module once (or override single deps in a test). */
function configure(overrides = {}) {
  configured = { ...defaults(), ...overrides };
}

function dependencies() {
  return configured || (configured = defaults());
}

/** Test seam: drop the configured bag so the next read re-derives the lazy defaults. */
function _resetForTest() {
  configured = null;
}

function send(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

/**
 * `viewMachine` is a machine INSTANCE ID on a surface row; the wire shape is the ref object
 * `{instanceId, displayName}` (or null). The display name comes from the view's OWN `machines[]`
 * rows, which already carry one per instance — so no second registry read is needed, and a machine
 * the view has never heard of is `{instanceId, displayName: null}` rather than being dropped.
 */
function machineRef(instanceId, machines) {
  if (instanceId == null || instanceId === '') return null;
  const row = (machines || []).find((m) => m && m.instanceId === instanceId);
  return { instanceId, displayName: row ? (row.displayName == null ? null : row.displayName) : null };
}

/** One surface row, projected to the pinned wire shape. `null` in, `null` out (no surface). */
function projectSurface(row, machines) {
  if (!row) return null;
  return {
    machine: { instanceId: row.machine.instanceId, displayName: row.machine.displayName == null ? null : row.machine.displayName },
    surface: {
      surfaceId: row.surface.surfaceId,
      kind: row.surface.kind,
      door: row.surface.door,
      viewMachine: machineRef(row.surface.viewMachine, machines),
    },
    state: row.state,
    inputAgeMs: row.inputAgeMs == null ? null : row.inputAgeMs,
    confidence: row.confidence,
    heardAgeMs: row.heardAgeMs,
  };
}

/**
 * + `coverage` is a UNION over registry ids and heard ids — every
 * member this machine's registry knows AND every id the view has actually heard from, partitioned by
 * what was heard
 *
 *   - a registry row whose `healthDetail === 'identity_changed'` is `replaced` (the box rotated its id;
 *     its old row is not "never heard", it is superseded) — never `neverHeard`;
 *   - a registry member with NO row in `view.machines` is `neverHeard`;
 *   - a HEARD id with no registry row is in `heard` (and named in `unregistered`) — a live link reached
 * a member no row names, so it must not vanish from the coverage
 *   - one whose frame is older than STALE_MS is `stale`; every other known member (the machine itself
 *     included, `heardAgeMs: 0`) is `heard`.
 *
 * `replacedDetail` names, per replaced id, the observed new id when the row recorded one
 * (`peer.observedInstanceId`), so a consumer can point at the replacement. Registry order is kept,
 * then unregistered ids in view order, so the answer is deterministic.
 */
function coverageFor(machines, registryRows, staleMs) {
  const byId = new Map();
  for (const m of machines || []) if (m && m.instanceId) byId.set(String(m.instanceId), m);
  const heard = [];
  const stale = [];
  const neverHeard = [];
  const replaced = [];
  const replacedDetail = [];
  const unregistered = [];
  const registryIds = new Set();
  for (const row of registryRows || []) {
    const id = row && row.instanceId ? String(row.instanceId) : '';
    if (!id) continue;
    registryIds.add(id);
    if (String((row && row.healthDetail) || '') === 'identity_changed') {
      replaced.push(id);
      replacedDetail.push({
        instanceId: id,
        observedInstanceId: row && row.peer ? String(row.peer.observedInstanceId || '') : '',
      });
      continue;
    }
    const known = byId.get(id);
    if (!known) { neverHeard.push(id); continue; }
    const age = typeof known.heardAgeMs === 'number' ? known.heardAgeMs : 0;
    (age > staleMs ? stale : heard).push(id);
  }
  // Heard ids the registry does not name still count as heard (and are flagged `unregistered`).
  for (const m of machines || []) {
    if (!m || !m.instanceId) continue;
    const id = String(m.instanceId);
    if (registryIds.has(id)) continue;
    const age = typeof m.heardAgeMs === 'number' ? m.heardAgeMs : 0;
    (age > staleMs ? stale : heard).push(id);
    unregistered.push(id);
  }
  return { heard, stale, neverHeard, replaced, replacedDetail, unregistered };
}

/**
 * Run one ADVISORY source. A throwing source yields `null` for that key (never a 500), and an
 * `undefined` return is normalized to `null` so the wire shape is stable. The catch is a REPORT: the
 * caller keeps the rest of the body.
 */
function safeSource(fn) {
  try {
    const value = fn();
    return value === undefined ? null : value;
  } catch {
    // REPORT via null: an advisory source fault degrades one key, never the read.
    return null;
  }
}

/**
 * The counters block — the presence MODEL's counters, the presence LINK edge's
 * counters and the mobile dispatcher's deferred-push counters. Counters only: no prompt text
 * URLs, titles or IPs. Each key is independent, so one broken source leaves the other two intact.
 */
function statsOf(deps) {
  return {
    model: safeSource(() => deps.statsModel()),
    link: safeSource(() => deps.statsLink()),
    deferredPushes: safeSource(() => deps.statsDeferredPushes()),
  };
}

/**
 * Where THIS machine would route an owner item right now, over the view it just
 * built. `first` is the machine id of the target the pure helper marks `first:true` (null when
 * presence reorders nothing — a stale/absent/disabled view, or a surface kind this routing does not
 * carry), and `push` is the push decision. ADVISORY: a faulting helper yields null.
 */
function routingOf(deps, view) {
  const first = safeSource(() => {
    const targets = deps.ownerRouteTargets({ kind: 'waiting', severity: 'normal', presenceView: view, currentTargets: [] });
    const winner = (Array.isArray(targets) ? targets : []).find((t) => t && t.first === true) || null;
    return winner ? winner.machine : null;
  });
  const push = safeSource(() => deps.pushDecision({ kind: 'waiting', severity: 'normal', presenceView: view }));
  return { first: first == null ? null : first, push };
}

/**
 * The ONE body builder. `deps` defaults to this module's bag; `nowMs` (optional) is the read's
 * clock, so a test can drive a fake one. Flag off answers the disabled body verbatim.
 */
function buildBody(deps = dependencies(), { nowMs } = {}) {
  if (typeof deps.enabled !== 'function' || !deps.enabled()) {
    return {
      ok: true,
      disabled: true,
      active: null,
      surfaces: [],
      machines: [],
      summary: DISABLED_SUMMARY,
    };
  }
  const view = nowMs === undefined ? deps.view() : deps.view({ nowMs });
  const machines = Array.isArray(view.machines) ? view.machines : [];
  return {
    ok: true,
    at: view.at,
    self: { instanceId: view.self.instanceId, displayName: view.self.displayName == null ? null : view.self.displayName },
    active: projectSurface(view.active, machines),
    surfaces: (Array.isArray(view.surfaces) ? view.surfaces : []).map((row) => projectSurface(row, machines)),
    machines,
    coverage: coverageFor(machines, deps.registryRows(), deps.staleMs()),
    // Both are ADDITIVE and advisory — the counters block and this
    // machine's own routing answer. They are absent from the flag-off body by construction (the
    // early return above), so the disabled shape is untouched.
    stats: statsOf(deps),
    routing: routingOf(deps, view),
    summary: view.summary,
    observedBy: { instanceId: view.self.instanceId, displayName: view.self.displayName == null ? null : view.self.displayName },
  };
}

async function handler(req, res) {
  const d = dependencies();
  if (typeof d.authorize === 'function') {
    let allowed = false;
    try { allowed = d.authorize(req) === true; }
    catch { allowed = false; /* REPORT: a throwing predicate denies, never admits */ }
    if (!allowed) return send(res, 403, { ok: false, error: 'forbidden' });
  }
  let body;
  try {
    body = buildBody(d, {});
  } catch {
    // REPORT via the named code: a presence fault never blinds the read — the caller gets one code.
    return send(res, 500, { ok: false, error: 'presence_read_failed' });
  }
  return send(res, 200, body);
}

function register() {
  registerApiRoutes('owner-presence', [
    { phase: 'api', method: 'GET', path: '/api/owner-presence', handler },
  ]);
}

module.exports = {
  configure,
  dependencies,
  buildBody,
  coverageFor,
  projectSurface,
  machineRef,
  handler,
  register,
  DISABLED_SUMMARY,
  _resetForTest,
};
