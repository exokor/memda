'use strict';
// The coordinator-switch RECONCILER, end to end.
//
// WHAT THIS FILE IS. An IN-MEMORY FAKE FLEET plus an IN-MEMORY FAKE STORE, driving the real
// reconciler and the real pure planner (lib/coordinator-switch.js). Nothing here boots a server, opens
// a database, touches the network or reads the environment: `forward` is the fake fleet's route
// surface (which mutates each member exactly the way the participant routes do) and `store` is a
// faithful stand-in for lib/storage/coordinator-switch-store.js (same idempotency keys, same CAS on
// `fromPhase`, same legality table, same same-phase details merge, same newest-first read order).
//
// TIME IS FAKE. Every tick advances the injected clock by one hosted-sync interval (15 s), so the
// derivation-cache wait (65 s) is exercised without a real sleep.
//
// THE INVARIANT UNDER TEST. The reconciler remembers NOTHING between ticks: every step is re-derived
// from the durable row plus freshly gathered facts, and every write is idempotent (the crash-safety test recreates
// the reconciler before every single tick to prove exactly that).

const test = require('node:test');
const assert = require('node:assert/strict');
const planner = require('../lib/coordinator-switch');
const { createReconciler, DERIVATION_CACHE_WAIT_MS, localOwnerRoute } = require('../lib/coordinator-switch-reconciler');
const SWITCH_ID = 'sw-2026-11-12';
const SELF = 'O';
 // the orchestrator IS a pool member (the old primary drives its own switch)
const OLD = 'O';
const TARGET = 'T';
const BOX = 'B';
const R = 3;
 // baseRevision: the pool is at R when the switch starts
const COPY = R + 1;
const FINAL = R + 2;
const POOL = 'pool-1';
const TICK_MS = 15000;
// The CTM instance ids above are NOT the Memda brain instance ids — the mixup this guards against.
// Every member's facts publish its own brain id (`nativeIds.brain`) and a home marker read back from
// Memda carries a brain id, so the reconciler must translate in both directions.
const BRAIN = Object.freeze({ [OLD]: 'memda-o', [TARGET]: 'memda-t', [BOX]: 'memda-b' });
// The fake copy moves this much per tick in each domain: 400 + 300 + 200 = a FIXED 900 per tick.
const COPY_STEP = Object.freeze({ brain: 400, conversation: 300, history: 200 });
const COPY_SOURCE = Object.freeze({ brain: { [OLD]: 1200 }, conversation: { [OLD]: 900 }, history: { [OLD]: 600 } });
// --- small helpers ------------------------------------------------------------------------------

function storeError(code, message, status, extra) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  if (extra) Object.assign(error, extra);
  return error;
}
function clone(value) {
  return JSON.parse(JSON.stringify(value));
}
function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
function digestOf(route, instanceId, body) {
  const b = body || {};
  switch (route) {
    case 'switchClaim': return `claim:${b.switchId}`;
    case 'switchFence': return `fence:${b.switchId}:${b.finalRevision}`;
    case 'populationSet': return `set:${instanceId}:${JSON.stringify(b.assignment)}`;
    case 'roleCommit': return `hub:${b.requestId}`;
    case 'switchRehome': return `rehome:${instanceId}:${b.role}:${b.homeInstanceId}:${b.revision}`;
    default: return `${route}:${JSON.stringify(b)}`;
  }
}
// --- the fake durable store (lib/storage/coordinator-switch-store.js semantics) ------------------

function createFakeStore() {
  const byKey = new Map();
  const calls = [];
  const faults = { advance: 0 };
  let seq = 0;
  const keyOf = (switchId, role) => `${switchId}\u0000${role}`;

  function toView(row) {
    if (!row) return null;
    return {
      switchId: row.switchId, role: row.role, kind: row.kind, poolId: row.poolId,
      orchestratorId: row.orchestratorId, oldPrimaryId: row.oldPrimaryId, targetId: row.targetId,
      priorIds: row.priorIds.slice(), baseRevision: row.baseRevision, finalRevision: row.finalRevision,
      phase: row.phase, reason: row.reason, details: clone(row.details),
      createdAt: row.createdAt, updatedAt: row.updatedAt,
    };
  }

  function start(args) {
    const prior = Array.isArray(args.priorIds) ? args.priorIds.slice(0, 2) : [];
    const existing = byKey.get(keyOf(args.switchId, args.role));
    if (existing) {
      const identical = existing.kind === args.kind
        && existing.poolId === args.poolId
        && existing.oldPrimaryId === (args.oldPrimaryId === undefined ? null : args.oldPrimaryId)
        && existing.targetId === args.targetId
        && sameJson(existing.priorIds, prior)
        && existing.baseRevision === args.baseRevision
        && existing.finalRevision === (args.finalRevision === undefined ? null : args.finalRevision);
      if (identical) return { row: toView(existing), replayed: true };
      throw storeError('switch_identity_conflict', 'a different identity was already started', 409, {});
    }
    if (args.role !== 'source') {
      const active = [...byKey.values()]
        .filter((row) => row.role === args.role && row.phase !== 'done' && row.phase !== 'cancelled')
        .sort((a, b) => (b.createdAt - a.createdAt) || (b.seq - a.seq))[0];
      if (active && active.switchId !== args.switchId) {
        throw storeError('switch_in_progress', `switch ${active.switchId} is already active`, 409, {});
      }
    }
    const phase = args.phase === undefined || args.phase === null
      ? (args.role === 'orchestrator' && args.kind === 'backup' ? 'copying' : (args.role === 'orchestrator' ? 'preparing' : (args.role === 'target' ? 'preparing' : 'fenced')))
      : args.phase;
    const row = {
      switchId: args.switchId, role: args.role, kind: args.kind, poolId: args.poolId,
      orchestratorId: args.orchestratorId,
      oldPrimaryId: args.oldPrimaryId === undefined ? null : args.oldPrimaryId,
      targetId: args.targetId, priorIds: prior, baseRevision: args.baseRevision,
      finalRevision: args.finalRevision === undefined ? null : args.finalRevision,
      phase, reason: String(args.reason || ''), details: clone(args.details || {}),
      createdAt: args.at, updatedAt: args.at, seq: seq++,
    };
    byKey.set(keyOf(row.switchId, row.role), row);
    return { row: toView(row), replayed: false };
  }

  function advance(args) {
    if (faults.advance > 0) {
      faults.advance -= 1;
      throw storeError('switch_store_busy', 'simulated crash before the row write', 503, {});
    }
    const existing = byKey.get(keyOf(args.switchId, args.role));
    if (!existing) throw storeError('switch_not_found', `no ${args.role} row`, 404, {});
    if (existing.phase !== args.fromPhase) {
      throw storeError('switch_phase_conflict', `stored phase is ${existing.phase}`, 409, { phase: existing.phase });
    }
    if (args.fromPhase !== args.toPhase) {
      const legal = args.role === 'orchestrator'
        ? planner.canAdvance({ kind: existing.kind, phase: args.fromPhase }, args.toPhase)
        : (args.toPhase === 'done' || args.toPhase === 'cancelled');
      if (!legal) throw storeError('switch_transition_invalid', `${args.fromPhase} -> ${args.toPhase}`, 409, {});
    }
    existing.phase = args.toPhase;
    existing.details = { ...existing.details, ...(args.details || {}) };
    existing.updatedAt = args.at;
    return { row: toView(existing) };
  }

  function read(args = {}) {
    let rows = [...byKey.values()];
    if (args.role) rows = rows.filter((row) => row.role === args.role);
    if (args.switchId) rows = rows.filter((row) => row.switchId === args.switchId);
    if (args.active === true) rows = rows.filter((row) => row.phase !== 'done' && row.phase !== 'cancelled');
    rows.sort((a, b) => (b.createdAt - a.createdAt) || (b.seq - a.seq));
    return { rows: rows.map(toView) };
  }

  return {
    faults,
    calls,
    call(op, args) {
      calls.push({ op, args });
      if (op === 'switchStart') return start(args || {});
      if (op === 'switchAdvance') return advance(args || {});
      if (op === 'switchRead') return read(args || {});
      throw storeError('switch_store_op_unknown', `unknown store op ${op}`, 500, {});
    },
    count: (op) => calls.filter((call) => call.op === op).length,
    advances: () => calls.filter((call) => call.op === 'switchAdvance'),
    /** White-box: seed an extra row to reach the (normally unreachable) two-active-rows state. */
    seed(row) {
      byKey.set(keyOf(row.switchId, row.role), { ...row, seq: seq++ });
      return byKey.get(keyOf(row.switchId, row.role));
    },
    row(switchId, role) {
      return toView(byKey.get(keyOf(switchId, role)));
    },
  };
}
// --- the fake fleet (each member mutates exactly like the participant routes) --------------------

function createFleet(clock) {
  const members = new Map();
  const calls = [];
  const events = { rehomes: [] };
  let fault = null;
  let copy = null;

  /**
   * The facts route's `role` block: `{enabled, state, revision}`. `factsRoleOmitsRevision`
   * models the older box the orchestrator's manifest fallback exists for — its facts published no
   * revision at all, while its manifest still carries the bounded `hub.revision`.
   */
  function roleFactsOf(member) {
    const role = member.role || {};
    const out = { enabled: role.enabled === true, state: String(role.state || 'unconfigured') };
    if (member.factsRoleOmitsRevision !== true) {
      out.revision = Number.isSafeInteger(role.revision) && role.revision >= 0 ? role.revision : 0;
    }
    return out;
  }

  function add(instanceId, over = {}) {
    const member = {
      instanceId,
      reachable: true,
      heldRevision: 0,
      appliedPrimary: null,
      appliedCoordinatorIds: [],
      assignment: null,
      assignmentDigest: null,
      populationRevision: 0,
      responsibilities: { 'memory-home': null, 'fleet-updates': null },
      role: { enabled: false, state: 'unconfigured', revision: 0 },
      // The fallback case — a box whose facts published no `role.revision` at all.
      factsRoleOmitsRevision: false,
      rehome: null,
      // The Memda identity this machine publishes in its facts (`nativeIds.brain`).
      nativeIds: { brain: null, conversation: null },
      targetClaim: null,
      sourceFence: null,
      vectors: { brain: {}, conversation: {}, history: {} },
      unavailable: [],
      lag: { switchClaim: 0, switchFence: 0, populationSet: 0 },
      pending: {},
      commits: {},
      ...over,
    };
    members.set(instanceId, member);
    return member;
  }

  const get = (instanceId) => members.get(instanceId) || null;

  function record(instanceId, route, body, extra = {}) {
    calls.push({ instanceId, route, body, digest: digestOf(route, instanceId, body), ...extra });
  }

  /** A member's admitted peers: every machine whose assignment names it a coordinator (plus itself). */
  function admittedOn(instanceId) {
    const out = new Set([instanceId]);
    for (const other of members.values()) {
      if (other.appliedCoordinatorIds.includes(instanceId)) out.add(other.instanceId);
    }
    return [...out].sort();
  }

  function applyAssignment(member, assignment) {
    member.assignment = clone(assignment);
    member.assignmentDigest = digestOf('populationSet', member.instanceId, { assignment });
    member.heldRevision = assignment.revision;
    member.appliedPrimary = assignment.coordinatorIds[0] || null;
    member.appliedCoordinatorIds = assignment.coordinatorIds.slice();
    member.populationRevision += 1;
  }

  /**
   * The async-apply model: a member may DEFER a route's first effect by one gather, so the orchestrator
   * re-issues the identical step — which must land as a REPLAY.
   */
  function accept(member, route, digest, apply) {
    if (member.pending[route] === digest) {
      delete member.pending[route];
      apply();
      return { replayed: true };
    }
    if ((member.lag[route] || 0) > 0) {
      member.lag[route] -= 1;
      member.pending[route] = digest;
      return { deferred: true };
    }
    apply();
    return {};
  }

  function factsOf(member) {
    return {
      ok: true,
      instanceId: member.instanceId,
      heldRevision: member.heldRevision,
      appliedPrimary: member.appliedPrimary,
      assignmentDigest: member.assignmentDigest,
      responsibilities: { ...member.responsibilities },
      role: roleFactsOf(member),
      rehome: member.rehome ? { ...member.rehome } : null,
      targetClaim: member.targetClaim ? { ...member.targetClaim } : null,
      sourceFence: member.sourceFence ? { ...member.sourceFence } : null,
      admittedPeerIds: admittedOn(member.instanceId),
      nativeIds: { ...member.nativeIds },
      vectors: clone(member.vectors),
      embeddingModel: null,
      power: null,
      at: clock.now(),
      unavailable: [...member.unavailable],
    };
  }

  /** One tick of copy progress, moved by the TARGET's facts read (exactly once per tick). */
  function maybeAdvanceCopy(instanceId) {
    if (!copy || instanceId !== copy.into) return;
    const member = get(instanceId);
    if (!member || member.heldRevision < copy.fromRevision) return;
    // (lib/population-data-policy.js:250-255,457-460): the receiver serves a row only while
    // ITS OWN `memory-home` names the primary pushing it (`memory_home_required` otherwise), so the
    // whole feed stalls until the switch has made that row name the old primary.
    if (copy.primaryId && member.responsibilities['memory-home'] !== copy.primaryId) return;
    for (const domain of Object.keys(copy.source)) {
      for (const [origin, seq] of Object.entries(copy.source[domain])) {
        member.vectors[domain][origin] = Math.min(seq, (member.vectors[domain][origin] || 0) + copy.step[domain]);
      }
    }
  }

  async function forward(instanceId, route, body) {
    const member = get(instanceId);
    if (!member || member.reachable !== true) {
      record(instanceId, route, body, { unreachable: true });
      return { ok: false, status: 503, payload: { ok: false, code: 'machine_unreachable' } };
    }
    if (fault && fault.instanceId === instanceId && fault.route === route && fault.times > 0) {
      fault.times -= 1;
      record(instanceId, route, body, { faulted: true });
      return { ok: false, status: fault.status, payload: fault.payload || { ok: false, code: fault.code } };
    }
    const b = body || {};
    const digest = digestOf(route, instanceId, b);
    switch (route) {
      case 'switchFacts': {
        maybeAdvanceCopy(instanceId);
        record(instanceId, route, b);
        return { ok: true, status: 200, payload: factsOf(member) };
      }
      case 'manifest':
        record(instanceId, route, b);
        return { ok: true, status: 200, payload: { instanceId, hub: { ...member.role }, at: clock.now() } };
      case 'switchClaim': {
        const outcome = accept(member, route, digest, () => { member.targetClaim = { switchId: String(b.switchId) }; });
        record(instanceId, route, b, outcome);
        return { ok: true, status: 200, payload: { ok: true, ...outcome } };
      }
      case 'switchClaimRelease': {
        member.targetClaim = null;
        record(instanceId, route, b);
        return { ok: true, status: 200, payload: { ok: true, released: true } };
      }
      case 'switchFence': {
        const outcome = accept(member, route, digest, () => {
          member.sourceFence = {
            switchId: String(b.switchId), targetId: String(b.targetId),
            finalRevision: b.finalRevision, reason: 'switch',
          };
        });
        record(instanceId, route, b, outcome);
        return { ok: true, status: 200, payload: { ok: true, ...outcome } };
      }
      case 'populationRead':
        record(instanceId, route, b);
        return { ok: true, status: 200, payload: { ok: true, revision: member.populationRevision, assignment: member.assignment ? clone(member.assignment) : null } };
      case 'populationSet': {
        if (member.assignmentDigest === digest) {
          record(instanceId, route, b, { replayed: true });
          return { ok: true, status: 200, payload: { ok: true, replayed: true } };
        }
        if (b.expectedRevision !== member.populationRevision) {
          record(instanceId, route, b, { conflict: true });
          return {
            ok: false, status: 409,
            payload: { ok: false, code: 'population_revision_conflict', expectedRevision: b.expectedRevision, currentRevision: member.populationRevision },
          };
        }
        const outcome = accept(member, route, digest, () => applyAssignment(member, b.assignment));
        record(instanceId, route, b, outcome);
        return { ok: true, status: 200, payload: { ok: true, ...outcome } };
      }
      case 'rolePreflight': {
        record(instanceId, route, b);
        if (b.expectedRevision !== member.role.revision) {
          return {
            ok: false, status: 409,
            payload: { ok: false, code: 'role_revision_conflict', expectedRevision: b.expectedRevision, currentRevision: member.role.revision },
          };
        }
        return { ok: true, status: 200, payload: { ok: true, preflightId: `pf-${instanceId}-${member.role.revision}`, enabled: true, historyMode: 'existing', expectedRevision: b.expectedRevision, currentRevision: member.role.revision, expiresAt: clock.now() + 600000 } };
      }
      case 'roleCommit': {
        record(instanceId, route, b);
        if (member.commits[b.requestId]) return { ok: true, status: 202, payload: { ok: true, role: { ...member.role }, replayed: true } };
        if (b.expectedRevision !== member.role.revision) {
          return {
            ok: false, status: 409,
            payload: { ok: false, code: 'role_revision_conflict', expectedRevision: b.expectedRevision, currentRevision: member.role.revision },
          };
        }
        member.role = { ...member.role, enabled: true, state: 'enabled', revision: member.role.revision + 1 };
        member.commits[b.requestId] = true;
        return { ok: true, status: 202, payload: { ok: true, role: { ...member.role } } };
      }
      case 'switchRehome': {
        // Memda's own rule (packages/agent/brain/brain-sync-v2.js#resolveRehomeRole): being a node's own home
        // is a FACT, so `role:'home'` naming any OTHER id is a coded 400 — the wall this guards against when
        // a CTM id was sent where a brain id belongs.
        if (String(b.role) === 'home' && String(b.homeInstanceId) !== member.nativeIds.brain) {
          record(instanceId, route, b, { refused: true });
          return { ok: false, status: 400, payload: { ok: false, error: 'BRAIN_REHOME_INVALID' } };
        }
        const next = { role: String(b.role), homeInstanceId: String(b.homeInstanceId), homeRevision: b.revision };
        const replayed = Boolean(member.rehome) && sameJson(member.rehome, next);
        member.rehome = next;
        events.rehomes.push({ instanceId, ...next, at: clock.now() });
        record(instanceId, route, b, { replayed });
        return { ok: true, status: 200, payload: { ok: true, replayed } };
      }
      case 'responsibilityMoveHome':
      case 'responsibilityMoveUpdates': {
        const name = route === 'responsibilityMoveHome' ? 'memory-home' : 'fleet-updates';
        // lib/storage/hub-role-store.js#responsibilityMove: a move is authorised against the assignment
        // THIS machine actually holds — the assignee must be the primary it has applied, at a revision
        // it already reached — and refused with a coded 409 otherwise. The copy-phase move leans on exactly this:
        // the planner's copy-phase move is only legal once the target holds the copy revision.
        if (member.appliedPrimary !== b.assigneeInstanceId || !(member.heldRevision >= b.assignmentRevision)) {
          record(instanceId, route, b, { refused: true });
          return {
            ok: false, status: 409,
            payload: {
              ok: false, code: 'responsibility_move_refused',
              appliedPrimary: member.appliedPrimary, heldRevision: member.heldRevision,
            },
          };
        }
        const replayed = member.responsibilities[name] === b.assigneeInstanceId;
        member.responsibilities[name] = b.assigneeInstanceId;
        record(instanceId, route, b, { replayed });
        return { ok: true, status: 200, payload: { ok: true, replayed } };
      }
      case 'switchCapacity':
        record(instanceId, route, b);
        return { ok: true, status: 200, payload: { ok: true, admitted: admittedOn(instanceId).length } };
      default:
        record(instanceId, route, b);
        return { ok: false, status: 400, payload: { ok: false, code: 'owner_channel_route_invalid' } };
    }
  }

  return {
    add, get, forward, calls, events,
    setCopy(plan) { copy = plan; },
    /** `payload` overrides the whole refusal body — how a Memda answer (`{ok:false,error:…}`) is faked. */
    failNext({ instanceId, route, code = 'population_revision_conflict', status = 409, times = 1, payload = null }) {
      fault = { instanceId, route, code, status, times, payload };
    },
    callsFor: (route) => calls.filter((call) => call.route === route),
    /** Every (member, route, digest) that was called more than once — the idempotency probe. */
    duplicates() {
      const groups = new Map();
      for (const call of calls) {
        const key = `${call.instanceId}\u0000${call.route}\u0000${call.digest}`;
        groups.set(key, [...(groups.get(key) || []), call]);
      }
      return [...groups.entries()]
        .filter(([, list]) => list.length > 1)
        .map(([key, list]) => ({ key, route: list[0].route, list }));
    },
  };
}
// --- the scenario -------------------------------------------------------------------------------

function createClock(start = Date.parse('2026-11-12T00:00:00.000Z')) {
  let now = start;
  return { now: () => now, advance: (ms) => { now += ms; } };
}
function createScenario({ oldReachable = true } = {}) {
  const clock = createClock();
  const store = createFakeStore();
  const fleet = createFleet(clock);
  const base = {
    heldRevision: R,
    appliedPrimary: OLD,
    appliedCoordinatorIds: [OLD],
    responsibilities: { 'memory-home': OLD, 'fleet-updates': OLD },
  };
  fleet.add(OLD, {
    ...base,
    reachable: oldReachable,
    // The marker is stored the way Memda stores it: in BRAIN ids.
    rehome: { role: 'home', homeInstanceId: BRAIN[OLD], homeRevision: R },
    role: { enabled: true, state: 'enabled', revision: 7 },
    vectors: clone(COPY_SOURCE),
  });
  fleet.add(TARGET, { ...base });
  fleet.add(BOX, { ...base, rehome: { role: 'member', homeInstanceId: BRAIN[OLD], homeRevision: R } });
  for (const [instanceId, brain] of Object.entries(BRAIN)) {
    fleet.get(instanceId).nativeIds = { brain, conversation: `${brain}-conv` };
  }
  fleet.setCopy({ into: TARGET, fromRevision: COPY, source: clone(COPY_SOURCE), step: COPY_STEP, primaryId: OLD });
  return { clock, store, fleet };
}
function depsFor({ store, fleet, clock, self = SELF, members = [OLD, TARGET, BOX], forward, enabled = () => true, log = () => {} }) {
  return {
    store: (op, args) => store.call(op, args),
    forward: forward || ((instanceId, routeName, body) => fleet.forward(instanceId, routeName, body)),
    selfInstanceId: () => self,
    members: () => members,
    now: () => clock.now(),
    enabled,
    log,
  };
}
function startOrchestratorRow(store, { kind = 'switch', phase, at = 0, oldPrimaryId = OLD, targetId = TARGET, priorIds = [OLD], baseRevision = R } = {}) {
  return store.call('switchStart', {
    switchId: SWITCH_ID, role: 'orchestrator', kind, poolId: POOL, orchestratorId: SELF,
    oldPrimaryId, targetId, priorIds, baseRevision, at,
    ...(phase ? { phase } : {}),
  });
}
function opRow(store) {
  return store.call('switchRead', { switchId: SWITCH_ID, role: 'orchestrator' }).rows[0] || null;
}
/**
 * Run up to `ticks` ticks, each with its OWN reconciler unless `keepInstance`. `seen` collects, per
 * tick that actually ran, the reconciler's own snapshot — the API-facing view.
 */
async function runTicks({ store, fleet, clock, ticks, recreate = false, keepInstance = true, onTick, log, self, forward }) {
  const actions = [];
  const snapshots = [];
  const extra = { ...(log ? { log } : {}), ...(self ? { self } : {}), ...(forward ? { forward } : {}) };
  let reconciler = createReconciler(depsFor({ store, fleet, clock, ...extra }));
  for (let i = 0; i < ticks; i += 1) {
    clock.advance(TICK_MS);
    if (recreate) reconciler = createReconciler(depsFor({ store, fleet, clock, ...extra }));
    // eslint-disable-next-line no-await-in-loop
    const result = await reconciler.tickOnce();
    actions.push(result);
    if (result.ran === true) snapshots.push(reconciler.snapshot());
    if (onTick) onTick(i, result, reconciler);
    if (result.ran === false && result.reason === 'no_active_switch') break;
  }
  const last = snapshots.length ? snapshots[snapshots.length - 1] : null;
  return { actions, snapshots, snapshot: last, reconciler: keepInstance ? reconciler : null };
}
// =================================================================================================
// The role revision the target's hub enable needs (the defect: every planned switch
// stalled in `preparing` with `role_revision_unknown`)
//
// The facts route publishes `role: {enabled, state, revision}`. A box that publishes no
// revision at all — the case the `manifest` route is in the closed vocabulary for — is read
// through its manifest (`hub.revision`), the SAME bounded role view lib/api/hub-role.js serves.
// =================================================================================================

/** Run ticks until the reconciler performs `wanted`, or `ticks` are spent. Returns the action. */
async function tickUntil(reconciler, { store, fleet, clock, ticks, wanted }) {
  const mine = fleet.calls.length;
  for (let i = 0; i < ticks; i += 1) {
    clock.advance(TICK_MS);
    // eslint-disable-next-line no-await-in-loop
    const result = await reconciler.tickOnce();
    if (!result || result.ran !== true) break;
    if (result.action === wanted) return result;
  }
  throw new Error(`never reached '${wanted}' (fleet calls since start: ${fleet.calls.length - mine})`);
}
// =================================================================================================
// The switch establishes the copy's PRECONDITIONS
//
// The copy itself is the ordinary push feed from the old primary, and a rehearsal showed a
// planned switch does not establish what that feed needs. The fake fleet above now models both
// preconditions the way production enforces them (the receiver's own `memory-home` row, and the store's
// authorisation of a responsibility move), so these tests are the rehearsal's three findings.
// =================================================================================================

/** Put every member on the copy assignment `[O,T]@R+1` — the state the copy phase runs in. */
function applyCopyEverywhere(fleet, ids = [OLD, TARGET, BOX]) {
  for (const id of ids) {
    const member = fleet.get(id);
    member.heldRevision = COPY;
    member.appliedPrimary = OLD;
    member.appliedCoordinatorIds = [OLD, TARGET];
  }
}
test('a coded Memda refusal is recorded as its own code, never as `machine_unreachable`', async () => {
  const { clock, store, fleet } = createScenario();
  startOrchestratorRow(store, { at: clock.now() });
  // Memda's stale-marker refusal: `{ok:false, error:'brain_rehome_stale', homeRevision:3}` — an
  // `error` field, no `code`, which is exactly the shape that used to read as "refused".
  fleet.failNext({
    instanceId: OLD, route: 'switchRehome', status: 409,
    payload: { ok: false, error: 'brain_rehome_stale', homeRevision: 3 },
  });

  const errors = [];
  await runTicks({
    store, fleet, clock, ticks: 60,
    onTick: (_i, _result, reconciler) => {
      const snap = reconciler.snapshot();
      if (snap && snap.lastError) errors.push(snap.lastError);
    },
  });

  assert.equal(errors.length, 1, `exactly one refusal was recorded (${JSON.stringify(errors)})`);
  assert.equal(errors[0].code, 'brain_rehome_stale', 'the answering machine names the cause');
  assert.equal(errors[0].action, 'rehome');

  // The refusal is a recorded step failure, not a stall: the next tick re-derives and converges.
  const row = opRow(store);
  assert.equal(row.phase, 'done', 'the retry converged');
  assert.equal(row.details.lastError, null, 'the successful retry cleared the error');
  assert.equal(fleet.callsFor('switchRehome').filter((call) => call.instanceId === OLD).length, 2,
    'the refused rehome was retried exactly once');
});
test('a planned switch enables the target hub with the revision its FACTS published', async () => {
  const { clock, store, fleet } = createScenario();
  startOrchestratorRow(store, { at: clock.now() });
  const reconciler = createReconciler(depsFor({ store, fleet, clock }));

  const result = await tickUntil(reconciler, { store, fleet, clock, ticks: 6, wanted: 'enableTargetHub' });
  assert.equal(result.result.ok, true, JSON.stringify(result.result));

  const preflights = fleet.callsFor('rolePreflight');
  assert.equal(preflights.length, 1, 'one preflight, on the target');
  assert.equal(preflights[0].instanceId, TARGET);
  assert.equal(preflights[0].body.expectedRevision, 0, 'the revision the target facts published');
  assert.equal(fleet.callsFor('manifest').length, 0, 'the facts carried the revision — the manifest fallback is never read');
  assert.equal(fleet.get(TARGET).role.enabled, true, 'the hub role really was enabled');
});
test('a target whose facts carry no revision is read through its MANIFEST', async () => {
  const { clock, store, fleet } = createScenario();
  fleet.get(TARGET).factsRoleOmitsRevision = true;
  fleet.get(TARGET).role = { enabled: false, state: 'unconfigured', revision: 2 };
  startOrchestratorRow(store, { at: clock.now() });
  const reconciler = createReconciler(depsFor({ store, fleet, clock }));

  const result = await tickUntil(reconciler, { store, fleet, clock, ticks: 6, wanted: 'enableTargetHub' });
  assert.equal(result.result.ok, true, JSON.stringify(result.result));

  const manifests = fleet.callsFor('manifest');
  assert.equal(manifests.length, 1, 'the fallback route was read once');
  assert.equal(manifests[0].instanceId, TARGET);
  assert.equal(manifests[0].route, 'manifest', 'the route NAME the closed vocabulary admits');
  const preflights = fleet.callsFor('rolePreflight');
  assert.equal(preflights.length, 1);
  assert.equal(preflights[0].body.expectedRevision, 2, "the target's own hub.revision");
  assert.equal(fleet.get(TARGET).role.enabled, true);
});
// =================================================================================================
// A takeover whose ORCHESTRATOR IS THE TARGET (the defect: it stalled in `fenced` with
// `owner_channel_route_invalid` because the reconciler's local owner route had no entry for the two
// responsibility moves)
// =================================================================================================

test('a takeover where the orchestrator IS the target converges through the LOCAL owner route', async () => {
  const { clock, store, fleet } = createScenario();
  const hubRole = require('../lib/hub-role');
  const moves = [];
  // The REAL facade over a store that answers this contract's one row. The local route calls the
  // facade, so the move must land BOTH in the recorded call and on the member the planner reads back
  // next tick — otherwise the reconciler would re-issue the identical step forever.
  hubRole.configure({
    selfInstanceId: () => TARGET,
    db: {
      hubRoleStoreMutate: async (op, args) => {
        if (op !== 'responsibilityMove') throw storeError('role_invalid', `unexpected hub-role op ${op}`, 400, {});
        const name = String(args.name);
        const assigneeInstanceId = String(args.assigneeInstanceId);
        moves.push({ name, assigneeInstanceId, assignmentRevision: args.assignmentRevision });
        fleet.get(TARGET).responsibilities[name] = assigneeInstanceId;
        return { ok: true, responsibility: { name, assigneeInstanceId, revision: 1 } };
      },
    },
  });
  try {
    startOrchestratorRow(store, { kind: 'takeover', at: clock.now(), targetId: TARGET, oldPrimaryId: OLD });
    const { actions, snapshot } = await runTicks({
      store, fleet, clock, ticks: 40, self: TARGET,
      // Only the two responsibility moves are routed locally: every other verb of this machine has a
      // fake participant route in the fleet, and the point under test is the SELF branch of the route
      // surface the real `_defaultForward` runs.
      forward: (instanceId, routeName, body) => (
        String(instanceId) === TARGET && String(routeName).startsWith('responsibilityMove')
          ? localOwnerRoute(routeName, body)
          : fleet.forward(instanceId, routeName, body)
      ),
    });

    assert.equal(opRow(store).phase, 'done', `the takeover converged (actions: ${actions.map((a) => a.action).join(',')})`);
    assert.deepEqual(moves.map((move) => move.name), ['memory-home', 'fleet-updates'],
      'both moves went through the LOCAL owner route, memory-home first');
    assert.ok(moves.every((move) => move.assigneeInstanceId === TARGET), 'each names the machine the assignment names');
    assert.ok(moves.every((move) => move.assignmentRevision === R + 1), 'and the final revision');
    assert.equal(actions.some((action) => action.result && action.result.code === 'owner_channel_route_invalid'), false,
      'no local move is ever refused as an unregistered route');
    assert.equal(snapshot.lastError, null, 'nothing was refused');
    // The fleet half still moved the other members — the local door is a door, not a shortcut.
    assert.deepEqual(fleet.get(OLD).responsibilities, { 'memory-home': TARGET, 'fleet-updates': TARGET });
    assert.equal(fleet.get(OLD).heldRevision, R + 1);
  } finally {
    hubRole._resetForTests();
  }
});
// =================================================================================================
// A CANCELLED row still owes the rollback and the target's claim release (the defect: a
// cancel left the target's claim in place, wedging every later switch to that machine)
// =================================================================================================

test('a cancelled switch rolls back, releases the claim exactly once, then stops being reconciled', async () => {
  const { clock, store, fleet } = createScenario();
  startOrchestratorRow(store, { at: clock.now(), phase: 'copying' });
  const reconciler = createReconciler(depsFor({ store, fleet, clock }));

  // One tick of copy, so the old primary is the member that has to be rolled back.
  clock.advance(TICK_MS);
  await reconciler.tickOnce();
  assert.equal(fleet.get(OLD).heldRevision, COPY, 'O applied R+1');

  // The switch was already claimed on the target; the owner then cancels before the pivot.
  fleet.get(TARGET).targetClaim = { switchId: SWITCH_ID };
  store.call('switchAdvance', {
    switchId: SWITCH_ID, role: 'orchestrator', fromPhase: 'copying', toPhase: 'cancelled', at: clock.now(),
  });
  assert.equal(opRow(store).phase, 'cancelled', 'the row is TERMINAL — `switchRead({active:true})` no longer lists it');

  // Tick 1: the rollback the planner already owns (`planCancelled` → the prior list at R+2).
  clock.advance(TICK_MS);
  const rollback = await reconciler.tickOnce();
  assert.equal(rollback.ran, true, 'a cancelled row is still reconciled');
  assert.equal(rollback.action, 'applyAssignment');
  assert.equal(fleet.get(OLD).heldRevision, FINAL, 'O is back on the prior list at R+2');
  assert.deepEqual(fleet.get(OLD).appliedCoordinatorIds, [OLD]);
  assert.equal(fleet.callsFor('switchClaimRelease').length, 0, 'the claim is released only after the rollback');

  // Tick 2: the target's claim, released exactly once.
  clock.advance(TICK_MS);
  const released = await reconciler.tickOnce();
  assert.equal(released.action, 'releaseClaim');
  assert.equal(fleet.callsFor('switchClaimRelease').length, 1);
  assert.equal(fleet.get(TARGET).targetClaim, null, "the target's claim is gone — a later switch is not wedged");
  assert.equal(opRow(store).details.cancelSettledAt, undefined, 'the settlement is stamped by the tick AFTER the release');

  // Tick 3: the planner answers `complete`, which IS the settlement — one write, and the last one.
  clock.advance(TICK_MS);
  const settled = await reconciler.tickOnce();
  assert.equal(settled.action, 'wait');
  assert.equal(settled.result.ok, true);
  assert.equal(typeof opRow(store).details.cancelSettledAt, 'number', 'the settlement is stamped');
  const writes = store.count('switchAdvance');
  const calls = fleet.calls.length;

  // …and every tick after it costs ONE store read and nothing else: no gather, no call, no write.
  for (let i = 0; i < 2; i += 1) {
    clock.advance(TICK_MS);
    // eslint-disable-next-line no-await-in-loop
    const after = await reconciler.tickOnce();
    assert.deepEqual(after, { ran: false, reason: 'no_active_switch' });
  }
  assert.equal(store.count('switchAdvance'), writes, 'a settled cancel writes nothing');
  assert.equal(fleet.calls.length, calls, 'and calls nobody');
  assert.equal(fleet.callsFor('switchClaimRelease').length, 1, 'the release happened exactly once');
});
// =================================================================================================
// `complete` over a PARTIAL gather is not settlement
//
// `planCancelled` SKIPS an unreachable member (`if (!member || member.reachable !== true) continue;`)
// and releases the target's claim only when `reachableIn(facts, op.targetId)`. An unreachable target
// publishes no `targetClaim` at all, so a cancel whose target — or a member still holding the copy —
// is asleep this tick ALSO reads `{action:'wait', reason:'complete'}` without having released the
// claim or rolled that member back. Stamping that as settlement would strand the target's claim
// and leave the member on the `[old, target]` list, with the row terminal and this
// fallback the only reconciler that would ever look at it again.
// =================================================================================================

test('a cancel whose TARGET is asleep is not settled until it wakes and releases the claim', async () => {
  const { clock, store, fleet } = createScenario();
  startOrchestratorRow(store, { at: clock.now(), phase: 'copying' });
  const reconciler = createReconciler(depsFor({ store, fleet, clock }));

  // One tick of copy, so the old primary is the member that has to be rolled back.
  clock.advance(TICK_MS);
  await reconciler.tickOnce();
  assert.equal(fleet.get(OLD).heldRevision, COPY, 'O applied R+1');

  // The switch was claimed on the target, the owner cancels before the pivot — and the target then
  // goes to sleep. Its claim is therefore INVISIBLE to the planner: its facts answer is a 503.
  fleet.get(TARGET).targetClaim = { switchId: SWITCH_ID };
  store.call('switchAdvance', {
    switchId: SWITCH_ID, role: 'orchestrator', fromPhase: 'copying', toPhase: 'cancelled', at: clock.now(),
  });
  fleet.get(TARGET).reachable = false;
  assert.equal(opRow(store).phase, 'cancelled');

  // Tick 1: the rollback the planner still owns — O is reachable, so it is rolled back regardless.
  clock.advance(TICK_MS);
  const rollback = await reconciler.tickOnce();
  assert.equal(rollback.ran, true, 'a cancelled row is still reconciled');
  assert.equal(rollback.action, 'applyAssignment');
  assert.equal(fleet.get(OLD).heldRevision, FINAL, 'O is back on the prior list');
  assert.equal(opRow(store).details.cancelSettledAt, undefined);

  // Tick 2 — the discriminating one. Every member that COULD be rolled back has been, and the claim
  // is invisible, so the planner answers `complete`; nothing is left for it to do. That is exactly
  // the answer that must NOT be read as settlement while the target is asleep.
  clock.advance(TICK_MS);
  const asleep = await reconciler.tickOnce();
  assert.equal(asleep.ran, true, 'the row keeps being reconciled');
  assert.equal(asleep.action, 'wait');
  assert.equal(asleep.result.ok, true);
  assert.equal(fleet.callsFor('switchClaimRelease').length, 0, 'a sleeping target cannot be told to release');
  assert.equal(opRow(store).details.cancelSettledAt, undefined,
    '`complete` over a gather that missed the target is NOT settlement — the claim is still out there');

  // The target wakes: the claim is released, exactly once, and only the tick AFTER that settles.
  fleet.get(TARGET).reachable = true;
  clock.advance(TICK_MS);
  const released = await reconciler.tickOnce();
  assert.equal(released.action, 'releaseClaim');
  assert.equal(fleet.callsFor('switchClaimRelease').length, 1);
  assert.equal(fleet.get(TARGET).targetClaim, null, "the target's claim is gone — a later switch is not wedged");
  assert.equal(opRow(store).details.cancelSettledAt, undefined, 'the release tick is not the settlement tick');

  clock.advance(TICK_MS);
  const settled = await reconciler.tickOnce();
  assert.equal(settled.action, 'wait');
  assert.equal(settled.result.ok, true);
  assert.equal(typeof opRow(store).details.cancelSettledAt, 'number', 'now, and only now, is it settled');
  assert.equal(fleet.callsFor('switchClaimRelease').length, 1, 'the release happened exactly once');

  clock.advance(TICK_MS);
  assert.deepEqual(await reconciler.tickOnce(), { ran: false, reason: 'no_active_switch' });
});
test('a cancel with a non-target member still off the list is not settled until it returns', async () => {
  const { clock, store, fleet } = createScenario();
  startOrchestratorRow(store, { at: clock.now(), phase: 'copying' });
  const reconciler = createReconciler(depsFor({ store, fleet, clock }));

  clock.advance(TICK_MS);
  await reconciler.tickOnce();
  assert.equal(fleet.get(OLD).heldRevision, COPY, 'O applied R+1');

  fleet.get(TARGET).targetClaim = { switchId: SWITCH_ID };
  store.call('switchAdvance', {
    switchId: SWITCH_ID, role: 'orchestrator', fromPhase: 'copying', toPhase: 'cancelled', at: clock.now(),
  });
  // O — the member that took the copy assignment — is the one asleep, so the rollback cannot run.
  fleet.get(OLD).reachable = false;

  // Tick 1: the claim does not wait for O (the planner's release is gated on the TARGET, not on O).
  clock.advance(TICK_MS);
  const released = await reconciler.tickOnce();
  assert.equal(released.action, 'releaseClaim');
  assert.equal(fleet.get(OLD).heldRevision, COPY, 'the asleep member was not rolled back');
  assert.equal(opRow(store).details.cancelSettledAt, undefined,
    'a member still on the [old, target] list is NOT settlement');

  // Tick 2 — the discriminating one: the claim is gone, so the planner answers `complete` over the
  // reachable subset while O is still holding R+1.
  clock.advance(TICK_MS);
  const stuck = await reconciler.tickOnce();
  assert.equal(stuck.ran, true, 'the row keeps being reconciled');
  assert.equal(stuck.action, 'wait');
  assert.equal(stuck.result.ok, true);
  assert.equal(opRow(store).details.cancelSettledAt, undefined,
    '`complete` with a member unrolled is NOT settlement — the member is still off the prior list');

  // O returns: it is rolled back to the cancel revision, and only THEN is the row settled.
  fleet.get(OLD).reachable = true;
  clock.advance(TICK_MS);
  const rollback = await reconciler.tickOnce();
  assert.equal(rollback.action, 'applyAssignment');
  assert.equal(fleet.get(OLD).heldRevision, FINAL, 'O is back on the prior list at the cancel revision');
  assert.deepEqual(fleet.get(OLD).appliedCoordinatorIds, [OLD]);
  assert.equal(opRow(store).details.cancelSettledAt, undefined);

  clock.advance(TICK_MS);
  const settled = await reconciler.tickOnce();
  assert.equal(settled.action, 'wait');
  assert.equal(settled.result.ok, true);
  assert.equal(typeof opRow(store).details.cancelSettledAt, 'number', 'now, and only now, is it settled');
  assert.equal(fleet.callsFor('switchClaimRelease').length, 1, 'the release happened exactly once');

  clock.advance(TICK_MS);
  assert.deepEqual(await reconciler.tickOnce(), { ran: false, reason: 'no_active_switch' });
});
test('a target with no memory-home row is moved to the old primary during the copy, then pivots', async () => {
  const { clock, store, fleet } = createScenario();
  // The rehearsal's state: the target holds NO memory-home row at all, so the feed would
  // refuse every row it is pushed (`memory_home_required`).
  fleet.get(TARGET).responsibilities['memory-home'] = null;
  startOrchestratorRow(store, { at: clock.now(), phase: 'copying' });

  const ticks = [];
  const { actions } = await runTicks({
    store, fleet, clock, ticks: 80,
    onTick: (_i, result, reconciler) => {
      if (result.ran !== true) return; // the tick after `done` reconciles nothing and has no snapshot
      const snap = reconciler.snapshot();
      ticks.push({
        action: result.action,
        phase: snap.phase,
        home: fleet.get(TARGET).responsibilities['memory-home'],
        moves: fleet.callsFor('responsibilityMoveHome').length,
        total: snap.progress ? snap.progress.total : null,
      });
    },
  });

  // Exactly one COPY-phase move, on the target, naming the old primary at the copy revision.
  const copyMoves = fleet.callsFor('responsibilityMoveHome')
    .filter((call) => call.body.assigneeInstanceId === OLD && call.body.assignmentRevision === COPY);
  assert.equal(copyMoves.length, 1, `one memory-home move at the copy revision (${JSON.stringify(fleet.callsFor('responsibilityMoveHome').map((call) => call.body))})`);
  assert.equal(copyMoves[0].instanceId, TARGET, 'and it is the TARGET row the feed reads');

  // It is legal only because the target already HOLDS the copy revision: the assignment that gives it
  // that revision is applied first, in the same copying phase.
  const targetCopy = fleet.calls.findIndex((call) => call.route === 'populationSet' && call.instanceId === TARGET);
  const moved = fleet.calls.findIndex((call) => call.route === 'responsibilityMoveHome');
  assert.ok(targetCopy >= 0 && targetCopy < moved, 'the copy assignment landed on the target before the move');
  assert.equal(ticks.find((tick) => tick.moves === 1).phase, 'copying', 'the move is a COPYING-phase step');
  assert.equal(fleet.callsFor('responsibilityMoveHome').filter((call) => call.refused).length, 0,
    'no responsibility move was refused');

  // The feed really was gated on that row: nothing moved while it was missing.
  const beforeMove = ticks.slice(0, ticks.findIndex((tick) => tick.moves === 1))
    .map((tick) => tick.total)
    .filter((total) => total !== null);
  assert.ok(beforeMove.length > 0, 'the copy was measured while the row was missing');
  assert.deepEqual([...new Set(beforeMove)], [2700], 'no domain moved while the target had no memory-home row');

  // While the op is still COPYING the row names the old primary …
  for (const tick of ticks.filter((entry) => entry.phase === 'copying' && entry.moves > 0)) {
    assert.equal(tick.home, OLD, 'the row names the old primary for the rest of the copy');
  }

  // … and the pivot moves it to the target, which is where the op finishes.
  const row = opRow(store);
  assert.equal(row.phase, 'done', `the switch converged (actions: ${actions.map((a) => a.action).join(',')})`);
  for (const id of [OLD, TARGET, BOX]) {
    assert.equal(fleet.get(id).responsibilities['memory-home'], TARGET, `${id}'s memory-home names the new coordinator`);
    assert.equal(fleet.get(id).heldRevision, FINAL, `${id} applied R+2`);
  }
  assert.equal(ticks[ticks.length - 1].home, TARGET, 'the last tick sees the target as its own home');
  assert.equal(ticks[ticks.length - 1].total, 0, 'and the copy finished');
  assert.ok(!row.details.lastError, 'nothing was refused');
});
test('a memory-home row naming the TARGET ITSELF is repaired the same way', async () => {
  const { clock, store, fleet } = createScenario();
  // The damage: the automatic main-machine promotion had the target assign ITSELF memory-home.
  fleet.get(TARGET).responsibilities['memory-home'] = TARGET;
  startOrchestratorRow(store, { at: clock.now(), phase: 'copying' });

  const { actions } = await runTicks({ store, fleet, clock, ticks: 80 });
  const copyMoves = fleet.callsFor('responsibilityMoveHome')
    .filter((call) => call.body.assigneeInstanceId === OLD && call.body.assignmentRevision === COPY);
  assert.equal(copyMoves.length, 1, 'the self-assigned row is moved back to the old primary exactly once');
  assert.equal(copyMoves[0].instanceId, TARGET);
  assert.equal(opRow(store).phase, 'done', `the switch converged (actions: ${actions.map((a) => a.action).join(',')})`);
  for (const id of [OLD, TARGET, BOX]) {
    assert.equal(fleet.get(id).responsibilities['memory-home'], TARGET, `${id}'s memory-home names the new coordinator`);
  }
});
test('the copy waits while the old primary has NOT admitted the target, then proceeds', async () => {
  const { clock, store, fleet } = createScenario();
  startOrchestratorRow(store, { at: clock.now(), phase: 'copying' });
  // The target holds the copy revision and its memory-home names the old primary, but the old primary's
  // own admission list (`admittedPeerIds`) does not name it — the direction the push feed reads
  // (lib/population-data-native.js:115). In this fleet that is the target's coordinator list not naming O.
  applyCopyEverywhere(fleet, [OLD, BOX]);
  const target = fleet.get(TARGET);
  target.heldRevision = COPY;
  target.appliedPrimary = OLD;
  target.appliedCoordinatorIds = [];
  const reconciler = createReconciler(depsFor({ store, fleet, clock }));

  clock.advance(TICK_MS);
  const waiting = await reconciler.tickOnce();
  assert.equal(waiting.action, 'wait');
  assert.equal(opRow(store).details.lastWait.reason, 'target_not_admitted_on_old');
  assert.equal(opRow(store).phase, 'copying', 'the wait never advances the phase');
  assert.equal(reconciler.snapshot().lastError, null, 'a wait is not a refusal');
  assert.equal(opRow(store).details.lastStep.action, 'wait');

  // The reason is stable and nothing is pushed behind it: the fan-out the copy's own ordering needs
  // (the copy assignment on every member) is never issued while the admission is missing.
  const pushes = fleet.callsFor('populationSet').length;
  clock.advance(TICK_MS);
  const again = await reconciler.tickOnce();
  assert.equal(again.action, 'wait');
  assert.equal(opRow(store).details.lastWait.reason, 'target_not_admitted_on_old', 'the reason is stable');
  assert.equal(opRow(store).phase, 'copying', 'and the phase never advances');
  assert.equal(fleet.callsFor('populationSet').length, pushes, 'no member is pushed the copy assignment');

  // The old primary admits it: the copy path resumes and the op converges on its own.
  target.appliedCoordinatorIds = [OLD, TARGET];
  clock.advance(TICK_MS);
  const proceeded = await reconciler.tickOnce();
  assert.equal(proceeded.action, 'advance', 'the copy path resumes the moment the target is admitted');
  assert.equal(opRow(store).phase, 'ready', 'and the op moves on');
  const resumed = await runTicks({ store, fleet, clock, ticks: 40 });
  assert.equal(opRow(store).phase, 'done', `the switch converged (actions: ${resumed.actions.map((a) => a.action).join(',')})`);
  for (const id of [OLD, TARGET, BOX]) assert.equal(fleet.get(id).heldRevision, FINAL, `${id} applied R+2`);
});
