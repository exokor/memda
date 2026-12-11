'use strict';
// The coordinator-switch RECONCILER, end to end:
// the reconciler acceptance cases.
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
const RESPONSIBILITY_NAMES = ['memory-home', 'fleet-updates'];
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

  /**
   * The HOST store's monotonic assignment write CLOSES the switch rows it satisfies —
   * `closeSwitchRows`, lib/storage/coordinator-switch-store.js:348-361: "a target
   * claim or a source fence is over once the machine applies the assignment the switch was moving to",
   * marked `done` in the SAME transaction as the assignment. So a member that applies an assignment at
   * or past a row's `final_revision` stops publishing that `sourceFence` / `targetClaim` — the exact
   * state an old primary reaches (its facts answer `sourceFence: null` while the orchestrator
   * is still in `fenced`), which the planner must survive. A row with a null/absent `final_revision`
   * is never closed, exactly as `final_revision IS NOT NULL AND final_revision <= ?` says.
   */
  function closeSwitchRows(member, heldRevision) {
    const closes = (row) => Boolean(row) && Number.isSafeInteger(row.finalRevision)
      && row.finalRevision <= heldRevision;
    if (closes(member.sourceFence)) member.sourceFence = null;
    if (closes(member.targetClaim)) member.targetClaim = null;
  }

  function applyAssignment(member, assignment) {
    member.assignment = clone(assignment);
    member.assignmentDigest = digestOf('populationSet', member.instanceId, { assignment });
    member.heldRevision = assignment.revision;
    member.appliedPrimary = assignment.coordinatorIds[0] || null;
    member.appliedCoordinatorIds = assignment.coordinatorIds.slice();
    member.populationRevision += 1;
    closeSwitchRows(member, Number.isSafeInteger(member.heldRevision) ? member.heldRevision : 0);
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
      // The SOURCE-side reading — what this box can still SHIP, which at a top hole sits
      // BELOW `vectors`. Omitted entirely for a member that publishes none, like an older CTM's facts.
      ...(member.shippable ? { shippable: clone(member.shippable) } : {}),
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
        // The real route persists the whole claim body (`handleClaim` → `switchStart` role 'target'),
        // `finalRevision` included; the fake used to drop it, so `closeSwitchRows` had no revision to
        // compare against.
        const outcome = accept(member, route, digest, () => {
          member.targetClaim = {
            switchId: String(b.switchId),
            finalRevision: Number.isSafeInteger(b.finalRevision) ? b.finalRevision : null,
          };
        });
        record(instanceId, route, b, outcome);
        return { ok: true, status: 200, payload: { ok: true, ...outcome } };
      }
      case 'switchClaimRelease': {
        member.targetClaim = null;
        record(instanceId, route, b);
        return { ok: true, status: 200, payload: { ok: true, released: true } };
      }
      case 'switchFence': {
        // The real route refuses a caller that is not the APPLIED primary BEFORE any
        // write — `appliedPrimary !== self` → 409 `switch_not_primary`
        // (lib/api/coordinator-switch.js:315-322). That refusal is the other half of the
        // deadlock: re-issuing the fence after `closeSwitchRows` closed the row is not a no-op, it is
        // an error for ever, so the plan never reaches the fan-out, the moves or `done`.
        const appliedPrimary = member.appliedPrimary;
        if (!appliedPrimary || appliedPrimary !== member.instanceId) {
          record(instanceId, route, b, { refused: true });
          return {
            ok: false, status: 409,
            payload: { ok: false, code: 'switch_not_primary', appliedPrimary, heldRevision: member.heldRevision },
          };
        }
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
function createScenario({ oldReachable = true, oldShippable = null, targetShippable = null } = {}) {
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
    ...(oldShippable ? { shippable: clone(oldShippable) } : {}),
  });
  fleet.add(TARGET, { ...base, ...(targetShippable ? { shippable: clone(targetShippable) } : {}) });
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
// A planned 3-member switch reaches `done` purely by repeated tickOnce() calls
// =================================================================================================

test('a 3-member switch converges to done, with the copy dropping by a fixed amount per tick', async () => {
  const { clock, store, fleet } = createScenario();
  startOrchestratorRow(store, { at: clock.now() });
  assert.equal(opRow(store).phase, 'preparing');

  const totals = [];
  const { actions, snapshot } = await runTicks({
    store, fleet, clock, ticks: 60,
    onTick: (_i, _result, reconciler) => {
      const snap = reconciler.snapshot();
      if (snap && snap.progress) totals.push(snap.progress.total);
    },
  });

  const row = opRow(store);
  assert.equal(row.phase, 'done', `the switch reached done (actions: ${actions.map((a) => a.action).join(',')})`);

  // Every member holds [T,O] at R+2; both responsibilities name T.
  for (const id of [OLD, TARGET, BOX]) {
    const member = fleet.get(id);
    assert.equal(member.heldRevision, FINAL, `${id} holds R+2`);
    assert.deepEqual(member.appliedCoordinatorIds, [TARGET, OLD], `${id} holds [T,O]`);
    for (const name of RESPONSIBILITY_NAMES) {
      assert.equal(member.responsibilities[name], TARGET, `${id}'s ${name} names T`);
    }
  }
  // T's marker is home; O and B are members of T.
  assert.deepEqual(fleet.get(TARGET).rehome, { role: 'home', homeInstanceId: BRAIN[TARGET], homeRevision: FINAL });
  for (const id of [OLD, BOX]) {
    assert.deepEqual(fleet.get(id).rehome, { role: 'member', homeInstanceId: BRAIN[TARGET], homeRevision: FINAL }, `${id} is a member of T`);
  }

  // The copy progress drops by exactly 900 = 400 + 300 + 200 per tick, until it is done.
  const runStart = totals.findIndex((total) => total < 2600);
  assert.ok(runStart > 0, 'the copy started');
  const run = totals.slice(runStart, totals.indexOf(0) + 1);
  assert.deepEqual(run, [1800, 900, 0], 'the copy drains in fixed 900 steps');
  for (let i = 1; i < run.length; i += 1) {
    assert.equal(run[i - 1] - run[i], 900, `tick ${i} drops the copy by 900`);
  }

  // `fenceSnapshot` is recorded the tick AFTER the fence, BEFORE any coverage is evaluated.
  const fenceAt = actions.findIndex((action) => action.action === 'fenceSource');
  assert.ok(fenceAt >= 0, 'the source was fenced');
  assert.equal(actions[fenceAt + 1].action, 'recordFenceSnapshot', 'the snapshot is its own single step');
  assert.deepEqual(row.details.fenceSnapshot, COPY_SOURCE, "the snapshot is the old primary's vectors, verbatim");
  assert.equal(actions.filter((action) => action.action === 'recordFenceSnapshot').length, 1, 'recorded exactly once');
  assert.ok(actions.findIndex((action) => action.action === 'wait') > fenceAt, 'coverage waits come after the fence');

  // The target's home rehome happens >= 65 s (fake clock) after the old primary's member rehome.
  const oldMemberRehome = fleet.events.rehomes.find((event) => event.instanceId === OLD && event.role === 'member');
  const targetHomeRehome = fleet.events.rehomes.find((event) => event.instanceId === TARGET && event.role === 'home');
  assert.ok(oldMemberRehome && targetHomeRehome, 'both rehomes happened');
  assert.ok(oldMemberRehome.at < targetHomeRehome.at, 'the old primary becomes a member first');
  assert.ok(targetHomeRehome.at - oldMemberRehome.at >= DERIVATION_CACHE_WAIT_MS,
    `the home rehome waited out the 60 s derivation cache (${targetHomeRehome.at - oldMemberRehome.at} ms)`);

  // The snapshot the API reads reports the finished row, no pending member and no error.
  assert.equal(snapshot.phase, 'done');
  assert.deepEqual(snapshot.pendingMembers, []);
  assert.equal(snapshot.lastError, null);
  assert.equal(snapshot.step.action, 'advance');
  assert.equal(row.details.lastStep.action, 'advance');
  // ... and the finished row is no longer ACTIVE: the reconciler stops looking at it.
  const after = await runTicks({ store, fleet, clock, ticks: 2 });
  assert.deepEqual(after.actions, [{ ran: false, reason: 'no_active_switch' }]);
});
// =================================================================================================
// The source is snapshotted by what it can SHIP; the target by what it RECEIVED
// =================================================================================================

test('(a) the recorded fenceSnapshot is the old primary\'s SHIPPABLE high-water', async () => {
  // OLD has RECEIVED O:1200 in brain_vv, but the highest seq any of its rows still carries is 1100 —
  // a top hole.
  const { clock, store, fleet } = createScenario({ oldShippable: { brain: { [OLD]: 1100 } } });
  startOrchestratorRow(store, { at: clock.now() });
  const { actions } = await runTicks({ store, fleet, clock, ticks: 60 });

  const row = opRow(store);
  assert.ok(actions.some((a) => a.action === 'recordFenceSnapshot'), 'the snapshot was recorded');
  assert.deepEqual(row.details.fenceSnapshot.brain, { [OLD]: 1100 },
    'the source side snapshots what it can still SHIP, not brain_vv');
  assert.deepEqual(row.details.fenceSnapshot.conversation, COPY_SOURCE.conversation,
    'a domain with no shippable reading falls back to vectors');
  assert.deepEqual(row.details.fenceSnapshot.history, COPY_SOURCE.history);
});

test('(b) the target is measured by its MONOTONE received vector, not its own shippable', async () => {
  const { clock, store, fleet } = createScenario({
    oldShippable: { brain: { [OLD]: 1100 } },
    // After the fence the target keeps writing and re-stamps the row carrying O's top seq, so ITS
    // shippable.brain falls far below the snapshot it already met.
    targetShippable: { brain: { [OLD]: 100 } },
  });
  startOrchestratorRow(store, { at: clock.now() });
  const { actions } = await runTicks({ store, fleet, clock, ticks: 90 });
  assert.equal(opRow(store).phase, 'done',
    `coverage is met by vectors.brain reaching the snapshot (actions: ${actions.map((a) => a.action).join(',')})`);
});

test('(c) facts without shippable keep the verbatim vectors snapshot', async () => {
  const { clock, store, fleet } = createScenario();
  startOrchestratorRow(store, { at: clock.now() });
  await runTicks({ store, fleet, clock, ticks: 60 });
  assert.deepEqual(opRow(store).details.fenceSnapshot, COPY_SOURCE, 'the legacy snapshot, key for key');
});

// =================================================================================================
// Crash safety: a NEW reconciler every tick, state only in the store
// =================================================================================================

test('recreating the reconciler after every tick converges, and every duplicate call is a replay', async () => {
  const { clock, store, fleet } = createScenario();
  // The async-apply lag that makes the orchestrator re-issue a step it already performed.
  fleet.get(OLD).lag = { switchClaim: 0, switchFence: 1, populationSet: 2 };
  fleet.get(TARGET).lag = { switchClaim: 1, switchFence: 0, populationSet: 0 };
  startOrchestratorRow(store, { at: clock.now() });

  const { actions } = await runTicks({ store, fleet, clock, ticks: 90, recreate: true });
  assert.equal(opRow(store).phase, 'done', `converged with no in-memory state (actions: ${actions.map((a) => a.action).join(',')})`);

  for (const id of [OLD, TARGET, BOX]) {
    const member = fleet.get(id);
    assert.equal(member.heldRevision, FINAL);
    assert.deepEqual(member.appliedCoordinatorIds, [TARGET, OLD]);
    for (const name of RESPONSIBILITY_NAMES) assert.equal(member.responsibilities[name], TARGET);
  }
  assert.deepEqual(fleet.get(TARGET).rehome, { role: 'home', homeInstanceId: BRAIN[TARGET], homeRevision: FINAL });

  // The lag re-issued claim / fence / assignment steps; each duplicate is the SAME digest and a REPLAY.
  const idempotent = fleet.duplicates().filter((group) => ['switchClaim', 'switchFence', 'populationSet'].includes(group.route));
  assert.ok(idempotent.length >= 3, `the lag produced duplicate claim/fence/assignment calls (${JSON.stringify(fleet.duplicates().map((g) => g.key))})`);
  for (const group of idempotent) {
    const [, ...rest] = group.list;
    for (const call of rest) {
      assert.equal(call.replayed, true, `duplicate ${group.key} is a replay, not a second effect`);
    }
  }
  for (const route of ['switchClaim', 'switchFence', 'populationSet']) {
    assert.ok(fleet.callsFor(route).length >= 2, `${route} was re-issued`);
  }
});
test('a failed row write is reported, never thrown, and the next tick re-derives from the row', async () => {
  const { clock, store, fleet } = createScenario();
  startOrchestratorRow(store, { at: clock.now(), phase: 'copying' });
  const logged = [];
  const reconciler = createReconciler(depsFor({ store, fleet, clock, log: (line) => logged.push(line) }));

  store.faults.advance = 1;
  clock.advance(TICK_MS);
  const failed = await reconciler.tickOnce();
  assert.equal(failed.ran, true, 'the tick itself does not throw');
  assert.equal(failed.result.ok, false);
  assert.equal(failed.result.code, 'switch_store_busy');
  assert.equal(opRow(store).phase, 'copying', 'the row is untouched by the failed write');
  assert.equal(opRow(store).details.lastStep, undefined, 'nothing half-written');
  assert.equal(reconciler.snapshot().phase, 'copying', 'the snapshot never claims an unpersisted phase');

  clock.advance(TICK_MS);
  const next = await reconciler.tickOnce();
  assert.equal(next.ran, true);
  assert.equal(next.result.ok, true);
  assert.equal(fleet.get(OLD).heldRevision, COPY, 'the step landed and later ticks moved on');
});
// =================================================================================================
// A member unreachable through `fenced` stays pending, then converges
// =================================================================================================

test('a member unreachable through `fenced` finishes done with it pending, then converges', async () => {
  const { clock, store, fleet } = createScenario();
  startOrchestratorRow(store, { at: clock.now() });

  const pendingRun = [];
  const first = await runTicks({
    store, fleet, clock, ticks: 60,
    onTick: (_i, result, reconciler) => {
      if (result.ran) pendingRun.push({ phase: reconciler.snapshot().phase, pending: reconciler.snapshot().pendingMembers });
      if (opRow(store).phase === 'fenced') fleet.get(BOX).reachable = false;
    },
  });
  assert.equal(opRow(store).phase, 'done');
  const doneTick = pendingRun.find((entry) => entry.phase === 'done');
  assert.deepEqual(doneTick.pending, [BOX], 'the unreachable member is reported pending');
  assert.equal(fleet.get(BOX).heldRevision, COPY, 'the pending member never applied the FINAL revision');
  assert.ok(first.actions.length > 0);

  // Bring it back: the `done` phase keeps reconciling and converges it.
  fleet.get(BOX).reachable = true;
  const late = [];
  await runTicks({
    store, fleet, clock, ticks: 20,
    onTick: (_i, result, reconciler) => { if (result.ran) late.push(reconciler.snapshot().pendingMembers); },
  });
  assert.equal(fleet.get(BOX).heldRevision, FINAL, 'the late member applied R+2');
  assert.deepEqual(fleet.get(BOX).appliedCoordinatorIds, [TARGET, OLD]);
  assert.equal(fleet.get(BOX).responsibilities['memory-home'], TARGET);
  assert.deepEqual(fleet.get(BOX).rehome, { role: 'member', homeInstanceId: BRAIN[TARGET], homeRevision: FINAL });
  assert.deepEqual(late[late.length - 1], [], 'pendingMembers is emptied');
});
// =================================================================================================
// An owner-channel refusal is recorded as lastError and retried next tick
// =================================================================================================

test('an owner-channel refusal is recorded as lastError and the next tick succeeds', async () => {
  const { clock, store, fleet } = createScenario();
  startOrchestratorRow(store, { at: clock.now(), phase: 'copying' });
  const logged = [];
  const deps = depsFor({ store, fleet, clock, log: (line) => logged.push(line) });

  fleet.failNext({ instanceId: OLD, route: 'populationSet', code: 'population_revision_conflict', status: 409 });
  clock.advance(TICK_MS);
  const failed = await createReconciler(deps).tickOnce();
  assert.equal(failed.ran, true);
  assert.equal(failed.action, 'applyAssignment');
  assert.equal(failed.result.ok, false);
  assert.equal(failed.result.code, 'population_revision_conflict');

  const row = opRow(store);
  assert.equal(row.details.lastError.code, 'population_revision_conflict');
  assert.equal(row.details.lastError.action, 'applyAssignment');
  assert.ok(row.details.lastError.message.length <= 200, 'the message is bounded');
  assert.equal(row.phase, 'copying', 'a refusal never advances the phase');
  assert.equal(fleet.get(OLD).heldRevision, R, 'the member did not apply the refused write');

  // The next tick re-reads the local CAS revision and succeeds.
  clock.advance(TICK_MS);
  const retried = await createReconciler(deps).tickOnce();
  assert.equal(retried.result.ok, true);
  assert.equal(fleet.get(OLD).heldRevision, COPY, 'the assignment landed on the retry');
  assert.equal(opRow(store).details.lastError, null, 'the error is cleared by the next success');

  // REPORTed once per distinct code, never per tick.
  assert.equal(logged.filter((line) => line.includes('population_revision_conflict')).length, 1);
});
// =================================================================================================
// Single flight
// =================================================================================================

test('two concurrent tickOnce calls run one tick: the second answers busy', async () => {
  const { clock, store, fleet } = createScenario();
  startOrchestratorRow(store, { at: clock.now() });
  const reconciler = createReconciler(depsFor({ store, fleet, clock }));
  clock.advance(TICK_MS);
  const results = await Promise.all([reconciler.tickOnce(), reconciler.tickOnce()]);
  assert.equal(results.filter((result) => result.ran === true).length, 1, 'exactly one tick ran');
  assert.deepEqual(results.find((result) => result.ran === false), { ran: false, reason: 'busy' });
  // The guard releases: a later call runs again.
  clock.advance(TICK_MS);
  assert.equal((await reconciler.tickOnce()).ran, true);
});
// =================================================================================================
// Flag off
// =================================================================================================

test('with the flag off a tick answers {ran:false} and makes no call at all', async () => {
  const { clock, store, fleet } = createScenario();
  startOrchestratorRow(store, { at: clock.now() });
  const before = store.calls.length;
  const reconciler = createReconciler(depsFor({ store, fleet, clock, enabled: () => false }));
  clock.advance(TICK_MS);
  const result = await reconciler.tickOnce();
  assert.equal(result.ran, false);
  assert.equal(result.reason, 'disabled');
  assert.equal(store.calls.length, before, 'no store call');
  assert.deepEqual(fleet.calls, [], 'no owner-channel call');
  assert.equal(reconciler.snapshot(), null);
});
// =================================================================================================
// A takeover with the old coordinator unreachable
// =================================================================================================

test('a takeover with O unreachable converges T and B, then converges O when it returns', async () => {
  const { clock, store, fleet } = createScenario({ oldReachable: false });
  startOrchestratorRow(store, { kind: 'takeover', at: clock.now() });

  const pendingRun = [];
  await runTicks({
    store, fleet, clock, ticks: 40,
    onTick: (_i, result, reconciler) => { if (result.ran) pendingRun.push(reconciler.snapshot().pendingMembers); },
  });
  assert.equal(opRow(store).phase, 'done');
  assert.deepEqual(pendingRun[pendingRun.length - 1], [OLD], 'only the unreachable old coordinator is pending');

  for (const id of [TARGET, BOX]) {
    assert.equal(fleet.get(id).heldRevision, R + 1, `${id} applied R+1`);
    assert.deepEqual(fleet.get(id).appliedCoordinatorIds, [TARGET], `${id} holds [T]`);
    for (const name of RESPONSIBILITY_NAMES) assert.equal(fleet.get(id).responsibilities[name], TARGET);
    assert.deepEqual(fleet.get(id).rehome, { role: id === TARGET ? 'home' : 'member', homeInstanceId: BRAIN[TARGET], homeRevision: R + 1 });
  }
  assert.equal(fleet.get(OLD).heldRevision, R, 'the unreachable member never moved');

  // It comes back: later ticks apply [T]@R+1, rehome it as a member and move its responsibilities.
  fleet.get(OLD).reachable = true;
  const late = [];
  await runTicks({
    store, fleet, clock, ticks: 20,
    onTick: (_i, result, reconciler) => { if (result.ran) late.push(reconciler.snapshot().pendingMembers); },
  });
  const old = fleet.get(OLD);
  assert.equal(old.heldRevision, R + 1, 'O applied [T] at R+1');
  assert.deepEqual(old.appliedCoordinatorIds, [TARGET]);
  assert.deepEqual(old.responsibilities, { 'memory-home': TARGET, 'fleet-updates': TARGET });
  assert.deepEqual(old.rehome, { role: 'member', homeInstanceId: BRAIN[TARGET], homeRevision: R + 1 });
  assert.deepEqual(late[late.length - 1], [], 'pendingMembers is emptied');
});
// =================================================================================================
// A wait with an unchanged reason writes nothing
// =================================================================================================

test('a repeating wait reason performs no store write', async () => {
  const { clock, store, fleet } = createScenario();
  startOrchestratorRow(store, { at: clock.now(), phase: 'copying' });
  fleet.get(TARGET).reachable = false; // planCopying → wait('target_unreachable'), forever
  const reconciler = createReconciler(depsFor({ store, fleet, clock }));

  clock.advance(TICK_MS);
  const first = await reconciler.tickOnce();
  assert.equal(first.action, 'wait');
  assert.equal(opRow(store).details.lastWait.reason, 'target_unreachable');
  const afterFirst = store.count('switchAdvance');

  for (let i = 0; i < 5; i += 1) {
    clock.advance(TICK_MS);
    // eslint-disable-next-line no-await-in-loop
    const result = await reconciler.tickOnce();
    assert.equal(result.action, 'wait');
    assert.equal(result.result.ok, true);
  }
  assert.equal(store.count('switchAdvance'), afterFirst, 'five identical waits wrote nothing');

  // A CHANGED reason does write once.
  fleet.get(TARGET).reachable = true;
  clock.advance(TICK_MS);
  await reconciler.tickOnce();
  assert.ok(store.count('switchAdvance') > afterFirst, 'a new reason is recorded');
  assert.equal(store.advances().length, afterFirst + 1, 'exactly one write for the changed reason');
});
// =================================================================================================
// The hosted-sync wiring
// =================================================================================================

test('the machines-only sweep runs the switch reconciler exactly once, and a throwing one never breaks the sweep', async () => {
  const { startHostedSyncWorker, resolveSwitchReconciler, resolveHubRoleReconciler, NOOP_HUB_ROLE_RECONCILER } = require('../lib/hosted-sync-worker');
  const { waitFor } = require('../../../tools/wait-for');
  const moduleSingleton = require('../lib/coordinator-switch-reconciler');
  assert.equal(resolveSwitchReconciler(undefined), moduleSingleton, 'a standalone caller gets the real (flag-gated) reconciler');
  assert.equal(typeof moduleSingleton.tickOnce, 'function');
  assert.equal(moduleSingleton.DERIVATION_CACHE_WAIT_MS, 65000, 'the derivation-cache wait is 65 s');
  assert.equal(resolveHubRoleReconciler(undefined), NOOP_HUB_ROLE_RECONCILER, 'the lifecycle reconciler keeps its NOOP default');
  assert.equal(typeof resolveSwitchReconciler({ nope: true }).tickOnce, 'function', 'a malformed injection falls back to the NOOP');
  assert.deepEqual(await resolveSwitchReconciler({ nope: true }).tickOnce(), { ran: false, reason: 'not_configured' }, 'the NOOP does nothing');

  function workerWith(tick) {
    let calls = 0;
    const started = startHostedSyncWorker({
      env: { CTM_INSTANCE_ID: 'worker-local' },
      db: { listMachineRows: () => [], getSyncHighWaterMark: () => 0, upsertMachineRow: () => 1, recordMachineProbe: () => 1 },
      fetch: async () => ({ ok: true, status: 200, headers: {}, json: async () => ({}) }),
      intervalMs: 60 * 60 * 1000,
      reconcileCoordinatorSwitch: () => ({
        tickOnce: async () => {
          calls += 1;
          return tick();
        },
      }),
    });
    return { started, calls: () => calls };
  }

  const healthy = workerWith(() => ({ ran: true, switchId: 'sw-1', action: 'wait', result: { ok: true } }));
  try {
    await waitFor(() => {
      const machines = healthy.started.status().machines;
      return !!(machines && machines.coordinatorSwitch);
    }, { label: 'the machines-only tick runs the switch reconciler once' });
    assert.equal(healthy.calls(), 1, 'exactly ONE pass per sweep');
    assert.equal(healthy.started.status().machines.coordinatorSwitch.action, 'wait');
    assert.equal(healthy.started.status().machines.coordinatorSwitch.switchId, 'sw-1');
    assert.equal(healthy.started.status().machines.probed, 0, 'zero scope is still swept — no per-machine loop');
  } finally {
    healthy.started.stop();
  }

  // A THROWING reconciler is REPORTED as `machines.coordinatorSwitch` and never breaks the sweep.
  const broken = workerWith(() => { throw new Error('switch reconciler exploded'); });
  try {
    await waitFor(() => {
      const machines = broken.started.status().machines;
      return !!(machines && machines.coordinatorSwitch);
    }, { label: 'the sweep still reaches the switch reconciler' });
    const machines = broken.started.status().machines;
    assert.equal(machines.coordinatorSwitch.ran, false);
    assert.equal(machines.coordinatorSwitch.code, 'coordinator_switch_tick_failed');
    assert.equal(machines.coordinatorSwitch.error, 'switch reconciler exploded');
    assert.equal(machines.ok, true, 'a reconciler fault is not a probe failure');
  } finally {
    broken.started.stop();
  }
});
// =================================================================================================
// Two active orchestrator rows — the reconciler survives the impossible state
// =================================================================================================

test('more than one active orchestrator row: the oldest is acted on and the others are stamped', async () => {
  const { clock, store, fleet } = createScenario();
  startOrchestratorRow(store, { at: clock.now(), phase: 'copying' });
  store.seed({
    switchId: 'sw-shadow', role: 'orchestrator', kind: 'switch', poolId: POOL, orchestratorId: SELF,
    oldPrimaryId: OLD, targetId: TARGET, priorIds: [OLD], baseRevision: R, finalRevision: null,
    phase: 'copying', reason: '', details: {}, createdAt: clock.now() + 1000, updatedAt: clock.now() + 1000,
  });
  const reconciler = createReconciler(depsFor({ store, fleet, clock }));
  clock.advance(TICK_MS);
  const result = await reconciler.tickOnce();
  assert.equal(result.ran, true);
  assert.equal(result.switchId, SWITCH_ID, 'the OLDEST row is the one acted on');
  assert.equal(store.row('sw-shadow', 'orchestrator').details.lastError.code, 'multiple_active');
  assert.equal(opRow(store).details.lastError, undefined, 'the acted-on row is not stamped');
});
// =================================================================================================
// The CTM ↔ Memda BRAIN id translation (the defect: every rehome was refused as a foreign id)
//
// The fleet in this file publishes CTM ids in `members()` and brain ids in `nativeIds.brain`, and its
// `switchRehome` answers the coded 400 Memda answers when `role:'home'` names anything but the node's
// own brain id. So the three tests below are the whole translation: outbound (the call's args) and
// inbound (the marker read back).
// =================================================================================================

test('a switch converges with exactly one rehome per member, each naming the home in brain ids', async () => {
  const { clock, store, fleet } = createScenario();
  startOrchestratorRow(store, { at: clock.now() });

  const { actions, snapshot } = await runTicks({ store, fleet, clock, ticks: 60 });
  const row = opRow(store);
  assert.equal(row.phase, 'done', `the switch reached done (actions: ${actions.map((a) => a.action).join(',')})`);
  assert.equal(snapshot.lastError, null, 'no step was refused');

  const rehomes = fleet.callsFor('switchRehome');
  assert.equal(rehomes.filter((call) => call.refused).length, 0,
    'no rehome was refused as a foreign id (the fake answers Memda’s BRAIN_REHOME_INVALID 400)');
  for (const id of [OLD, TARGET, BOX]) {
    const mine = rehomes.filter((call) => call.instanceId === id);
    assert.equal(mine.length, 1, `${id} was rehomed exactly once (${JSON.stringify(mine.map((call) => call.digest))})`);
    assert.equal(mine[0].body.homeInstanceId, BRAIN[TARGET], `${id}'s rehome names the home in brain ids`);
    assert.equal(mine[0].body.role, id === TARGET ? 'home' : 'member');
  }

  // The marker that LANDS is a brain id (Memda stored it), and the next tick reads it back as a CTM
  // id — otherwise the planner would never see its own step and would re-issue it forever.
  assert.deepEqual(fleet.get(TARGET).rehome, { role: 'home', homeInstanceId: BRAIN[TARGET], homeRevision: FINAL });
  assert.deepEqual(fleet.get(BOX).rehome, { role: 'member', homeInstanceId: BRAIN[TARGET], homeRevision: FINAL });
  assert.deepEqual(fleet.get(OLD).rehome, { role: 'member', homeInstanceId: BRAIN[TARGET], homeRevision: FINAL });
});
test('a home machine with no published brain id waits — and never makes a rehome call', async () => {
  const { clock, store, fleet } = createScenario();
  // T is the home every rehome names, and it publishes no `nativeIds.brain` this tick.
  fleet.get(TARGET).nativeIds = { brain: null, conversation: null };
  startOrchestratorRow(store, { at: clock.now() });

  const { actions, snapshot } = await runTicks({ store, fleet, clock, ticks: 60 });
  assert.equal(fleet.callsFor('switchRehome').length, 0, 'no rehome was attempted in CTM ids');
  const row = opRow(store);
  assert.equal(row.phase, 'fenced', `the switch waits (actions: ${actions.map((a) => a.action).join(',')})`);
  assert.equal(row.details.lastWait.reason, 'home_brain_id_unknown');
  assert.equal(snapshot.lastError, null, 'a missing brain id is not a refusal');

  // One write for the new wait reason, none after: the wait is stable, exactly like any other.
  const settled = store.advances().length;
  clock.advance(TICK_MS);
  const again = await createReconciler(depsFor({ store, fleet, clock })).tickOnce();
  assert.equal(again.action, 'wait');
  assert.equal(store.advances().length, settled, 'a repeating wait reason writes nothing');
});
