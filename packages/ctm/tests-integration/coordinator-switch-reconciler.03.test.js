'use strict';
// The coordinator-switch RECONCILER, end to end
// (the coordinator-switch design).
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
test('an unreadable vector domain names itself in the wait and is never counted as done', async () => {
  const { clock, store, fleet } = createScenario();
  startOrchestratorRow(store, { at: clock.now(), phase: 'copying' });
  applyCopyEverywhere(fleet);
  // The facts route could not read the target's conversation vector: `{unavailable: ['vectors.conversation']}`.
  fleet.get(TARGET).unavailable = ['vectors.conversation'];
  const reconciler = createReconciler(depsFor({ store, fleet, clock }));

  clock.advance(TICK_MS);
  const result = await reconciler.tickOnce();
  assert.equal(result.action, 'wait');
  assert.equal(opRow(store).details.lastWait.reason, 'vectors_unavailable:conversation');
  const progress = reconciler.snapshot().progress;
  assert.deepEqual(progress.unavailable, ['conversation'], 'the unreadable domain is recorded, not hidden');
  assert.deepEqual(progress.domains.conversation, { remaining: null, unavailable: true });
  assert.equal(typeof progress.domains.brain.remaining, 'number', 'the readable domains are still measured');
  assert.equal(progress.total, progress.domains.brain.remaining + progress.domains.history.remaining,
    'an unreadable domain contributes nothing — and is never read as done');

  // Even a fully drained reading of the other two domains never advances while one is unknown.
  fleet.get(TARGET).vectors = clone(COPY_SOURCE);
  clock.advance(TICK_MS);
  const drained = await reconciler.tickOnce();
  assert.equal(drained.action, 'wait');
  assert.equal(opRow(store).details.lastWait.reason, 'vectors_unavailable:conversation');
  assert.equal(opRow(store).phase, 'copying', 'unknown is never done');
  assert.equal(reconciler.snapshot().progress.total, 0, 'the readable domains are drained');

  // The domain becomes readable: the very next tick goes back to the ordinary copy path, and a drained,
  // fully readable copy advances — the unreadable domain was the only thing holding it back.
  fleet.get(TARGET).unavailable = [];
  clock.advance(TICK_MS);
  const readable = await reconciler.tickOnce();
  assert.equal(readable.action, 'advance', 'readable and drained is what lets the copy finish');
  assert.equal(opRow(store).phase, 'ready');
  assert.equal(opRow(store).details.lastWait.reason, 'vectors_unavailable:conversation',
    'the last recorded wait is still the named one');
});
