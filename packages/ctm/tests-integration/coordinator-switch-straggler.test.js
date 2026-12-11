'use strict';
// @test-inputs: ../lib/coordinator-switch.js ../lib/coordinator-switch-reconciler.js
//
// A finished coordinator switch must not leave a member on the old assignment.
//
// THE DEFECT THIS FILE REPRODUCES. A switch ran to `done` with `pendingMembers: null`, while
// a member — an enabled pool member — still held the OLD assignment (revision 1, the pre-switch
// list). Nothing in the op named it, so nothing would ever reconcile it: a `done` row is terminal, and
// the only thing that looks at one again is the reconciler's terminal-row fallback, which needed the
// row's own convergence list to be non-empty. That is the hole:
//
//   • an unreachable member was REPORTED as pending but never as a PROBLEM (`lastProblem: null`), so
//     `done` looked healthy while a machine was missing;
//   • the member set the op was responsible for lived only in ONE box's pool file — per-box state a
//     membership push REPLACES — so the moment the roster moved under the switch, the member stopped
//     being dialled and vanished from the op's own convergence list (`pendingMembers: null`);
//   • and once the row was `done` with an empty pending list, the terminal fallback had nothing to
//     act on and stopped looking at it for good.
//
// WHAT THIS FILE IS. An in-memory fake fleet plus an in-memory fake store, driving the REAL reconciler
// and the REAL pure planner. Nothing boots a server, opens a database, touches the network or reads
// the environment. Time is fake: one tick = one hosted-sync interval (15 s).
//
// The revision arithmetic: the pool sits at revision 1 when the switch starts, so the copy is
// revision 2 and the final assignment the straggler owes is revision 3.

const test = require('node:test');
const assert = require('node:assert/strict');
const planner = require('../lib/coordinator-switch');
const { createReconciler } = require('../lib/coordinator-switch-reconciler');

const SWITCH_ID = 'sw-00000000';
// The three machines, by role: the orchestrator IS the old primary (it drives its own
// switch), the target is the machine the role moves to, and the member is the one that never heard.
const SELF = 'ctm-origin-3456';
const OLD = SELF;
const TARGET = 'ctm-target-3456';
const MEMBER = 'ctm-member-3456';
const R = 1; // baseRevision: the pool is at revision 1 when the switch starts
const FINAL = R + 2;
const POOL = 'example-pool-1';
const TICK_MS = 15000;
// The CTM instance ids above are NOT the Memda brain ids: every member publishes its own
// (`nativeIds.brain`) and a home marker read back from Memda carries a brain id.
const BRAIN = Object.freeze({ [OLD]: 'memda-contoso', [TARGET]: 'memda-box-a', [MEMBER]: 'memda-laptop-a' });
const RESPONSIBILITY_NAMES = ['memory-home', 'fleet-updates'];

// --- small helpers ------------------------------------------------------------------------------

function storeError(code, message, status) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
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
      throw storeError('switch_identity_conflict', 'a different identity was already started', 409);
    }
    const row = {
      switchId: args.switchId, role: args.role, kind: args.kind, poolId: args.poolId,
      orchestratorId: args.orchestratorId,
      oldPrimaryId: args.oldPrimaryId === undefined ? null : args.oldPrimaryId,
      targetId: args.targetId, priorIds: prior, baseRevision: args.baseRevision,
      finalRevision: args.finalRevision === undefined ? null : args.finalRevision,
      phase: args.phase === undefined || args.phase === null ? 'preparing' : args.phase,
      reason: String(args.reason || ''), details: clone(args.details || {}),
      createdAt: args.at, updatedAt: args.at, seq: seq++,
    };
    byKey.set(keyOf(row.switchId, row.role), row);
    return { row: toView(row), replayed: false };
  }

  function advance(args) {
    const existing = byKey.get(keyOf(args.switchId, args.role));
    if (!existing) throw storeError('switch_not_found', `no ${args.role} row`, 404);
    if (existing.phase !== args.fromPhase) {
      throw storeError('switch_phase_conflict', `stored phase is ${existing.phase}`, 409);
    }
    if (args.fromPhase !== args.toPhase
      && !planner.canAdvance({ kind: existing.kind, phase: args.fromPhase }, args.toPhase)) {
      throw storeError('switch_transition_invalid', `${args.fromPhase} -> ${args.toPhase}`, 409);
    }
    existing.phase = args.toPhase;
    // The store SHALLOW-MERGES details, exactly as lib/storage/coordinator-switch-store.js does.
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
    calls,
    call(op, args) {
      calls.push({ op, args });
      if (op === 'switchStart') return start(args || {});
      if (op === 'switchAdvance') return advance(args || {});
      if (op === 'switchRead') return read(args || {});
      throw storeError('switch_store_op_unknown', `unknown store op ${op}`, 500);
    },
    count: (op) => calls.filter((call) => call.op === op).length,
    row(switchId, role) {
      return toView(byKey.get(keyOf(switchId, role)));
    },
  };
}

// --- the fake fleet (each member mutates exactly like the participant routes) --------------------

function createFleet(clock) {
  const members = new Map();
  const calls = [];

  function add(instanceId, over = {}) {
    const member = {
      instanceId,
      reachable: true,
      // the member whose facts call THROWS `machine_unreachable` for the whole switch — the
      // owner channel is stuck, so the call never arrives at all.
      factsThrows: false,
      heldRevision: 0,
      appliedPrimary: null,
      appliedCoordinatorIds: [],
      assignment: null,
      assignmentDigest: null,
      populationRevision: 0,
      responsibilities: { 'memory-home': null, 'fleet-updates': null },
      role: { enabled: false, state: 'unconfigured', revision: 0 },
      rehome: null,
      nativeIds: { brain: null, conversation: null },
      targetClaim: null,
      sourceFence: null,
      vectors: { brain: {}, conversation: {}, history: {} },
      unavailable: [],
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

  /** Every machine whose assignment names this one a coordinator, plus itself (the feed's admit set). */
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

  function factsOf(member) {
    return {
      ok: true,
      instanceId: member.instanceId,
      heldRevision: member.heldRevision,
      appliedPrimary: member.appliedPrimary,
      assignmentDigest: member.assignmentDigest,
      responsibilities: { ...member.responsibilities },
      role: { enabled: member.role.enabled === true, state: String(member.role.state || 'unconfigured'), revision: Number(member.role.revision) || 0 },
      rehome: member.rehome ? { ...member.rehome } : null,
      targetClaim: member.targetClaim ? { ...member.targetClaim } : null,
      sourceFence: member.sourceFence ? { ...member.sourceFence } : null,
      admittedPeerIds: admittedOn(member.instanceId),
      nativeIds: { ...member.nativeIds },
      vectors: clone(member.vectors),
      embeddingModel: null,
      at: clock.now(),
      unavailable: [...member.unavailable],
    };
  }

  async function forward(instanceId, route, body) {
    const member = get(instanceId);
    // a member that never answers at all. The facts route THROWS for a member whose owner
    // channel is stuck (the reconciler's `forwardCall` turns any throw into `machine_unreachable`);
    // `reachable: false` is the refusal flavour of the same thing.
    if (member && member.factsThrows === true && route === 'switchFacts') {
      record(instanceId, route, body, { threw: true });
      throw storeError('machine_unreachable', `${instanceId} did not answer`);
    }
    if (!member || member.reachable !== true) {
      record(instanceId, route, body, { unreachable: true });
      return { ok: false, status: 503, payload: { ok: false, code: 'machine_unreachable' } };
    }
    const b = body || {};
    switch (route) {
      case 'switchFacts':
        record(instanceId, route, b);
        return { ok: true, status: 200, payload: factsOf(member) };
      case 'manifest':
        record(instanceId, route, b);
        return { ok: true, status: 200, payload: { instanceId, hub: { ...member.role }, at: clock.now() } };
      case 'switchClaim':
        member.targetClaim = { switchId: String(b.switchId), finalRevision: Number.isSafeInteger(b.finalRevision) ? b.finalRevision : null };
        record(instanceId, route, b);
        return { ok: true, status: 200, payload: { ok: true } };
      case 'switchClaimRelease':
        member.targetClaim = null;
        record(instanceId, route, b);
        return { ok: true, status: 200, payload: { ok: true, released: true } };
      case 'switchFence':
        member.sourceFence = {
          switchId: String(b.switchId), targetId: String(b.targetId), finalRevision: b.finalRevision, reason: 'switch',
        };
        record(instanceId, route, b);
        return { ok: true, status: 200, payload: { ok: true } };
      case 'populationRead':
        record(instanceId, route, b);
        return { ok: true, status: 200, payload: { ok: true, revision: member.populationRevision, assignment: member.assignment ? clone(member.assignment) : null } };
      case 'populationSet': {
        if (member.assignmentDigest === digestOf(route, instanceId, b)) {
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
        applyAssignment(member, b.assignment);
        record(instanceId, route, b);
        return { ok: true, status: 200, payload: { ok: true } };
      }
      case 'rolePreflight':
        record(instanceId, route, b);
        return { ok: true, status: 200, payload: { ok: true, preflightId: `pf-${instanceId}-${member.role.revision}`, enabled: true, historyMode: 'existing' } };
      case 'roleCommit':
        record(instanceId, route, b);
        member.role = { ...member.role, enabled: true, state: 'enabled', revision: (Number(member.role.revision) || 0) + 1 };
        member.commits[b.requestId] = true;
        return { ok: true, status: 202, payload: { ok: true, role: { ...member.role } } };
      case 'switchRehome': {
        if (String(b.role) === 'home' && String(b.homeInstanceId) !== member.nativeIds.brain) {
          record(instanceId, route, b, { refused: true });
          return { ok: false, status: 400, payload: { ok: false, error: 'BRAIN_REHOME_INVALID' } };
        }
        member.rehome = { role: String(b.role), homeInstanceId: String(b.homeInstanceId), homeRevision: b.revision };
        record(instanceId, route, b);
        return { ok: true, status: 200, payload: { ok: true } };
      }
      case 'responsibilityMoveHome':
      case 'responsibilityMoveUpdates': {
        const name = route === 'responsibilityMoveHome' ? 'memory-home' : 'fleet-updates';
        if (member.appliedPrimary !== b.assigneeInstanceId || !(member.heldRevision >= b.assignmentRevision)) {
          record(instanceId, route, b, { refused: true });
          return { ok: false, status: 409, payload: { ok: false, code: 'responsibility_move_refused' } };
        }
        member.responsibilities[name] = b.assigneeInstanceId;
        record(instanceId, route, b);
        return { ok: true, status: 200, payload: { ok: true } };
      }
      default:
        record(instanceId, route, b);
        return { ok: false, status: 400, payload: { ok: false, code: 'owner_channel_route_invalid' } };
    }
  }

  return {
    add,
    get,
    forward,
    calls,
  };
}

// --- the scenario -------------------------------------------------------------------------------

function createClock(start = Date.parse('2024-01-01T00:00:00.000Z')) {
  let now = start;
  return { now: () => now, advance: (ms) => { now += ms; } };
}

/** The starting fleet: all three machines hold the pre-switch assignment `[OLD] @ R`. */
function createScenario() {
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
    rehome: { role: 'home', homeInstanceId: BRAIN[OLD], homeRevision: R },
    role: { enabled: true, state: 'enabled', revision: 7 },
  });
  fleet.add(TARGET, { ...base });
  fleet.add(MEMBER, { ...base, rehome: { role: 'member', homeInstanceId: BRAIN[OLD], homeRevision: R } });
  for (const [instanceId, brain] of Object.entries(BRAIN)) {
    fleet.get(instanceId).nativeIds = { brain, conversation: `${brain}-conv` };
  }
  return { clock, store, fleet };
}

/**
 * The reconciler's dependencies. `dial` is a FUNCTION so a test can move the roster under a running
 * switch — exactly what a received membership push does to `machine-pool.json`.
 */
function depsFor({ store, fleet, clock, dial }) {
  return {
    store: (op, args) => store.call(op, args),
    forward: (instanceId, routeName, body) => fleet.forward(instanceId, routeName, body),
    selfInstanceId: () => SELF,
    members: () => dial(),
    now: () => clock.now(),
    enabled: () => true,
    log: () => {},
  };
}

function startOrchestratorRow(store, { phase, at = 0, details } = {}) {
  return store.call('switchStart', {
    switchId: SWITCH_ID, role: 'orchestrator', kind: 'switch', poolId: POOL, orchestratorId: SELF,
    oldPrimaryId: OLD, targetId: TARGET, priorIds: [OLD], baseRevision: R, at,
    ...(phase ? { phase } : {}),
    ...(details ? { details } : {}),
    finalRevision: FINAL,
  });
}

function opRow(store) {
  return store.call('switchRead', { switchId: SWITCH_ID, role: 'orchestrator' }).rows[0] || null;
}

/** Run `ticks` ticks, each with its OWN reconciler (the durable row is the only state). */
async function runTicks({ store, fleet, clock, dial, ticks, onTick }) {
  const actions = [];
  const snapshots = [];
  for (let i = 0; i < ticks; i += 1) {
    clock.advance(TICK_MS);
    const reconciler = createReconciler(depsFor({ store, fleet, clock, dial }));
    // eslint-disable-next-line no-await-in-loop
    const result = await reconciler.tickOnce();
    actions.push(result);
    if (result.ran === true) snapshots.push(reconciler.snapshot());
    if (onTick) onTick(i, result, reconciler);
    if (result.ran === false && result.reason === 'no_active_switch') break;
  }
  return { actions, snapshots, last: snapshots.length ? snapshots[snapshots.length - 1] : null };
}

/**
 * The reconciler's dial list (`_defaultMembers`): THIS machine plus the machines the pool file names —
 * the pool file lists the OTHER members, so self is prepended exactly as production does it.
 */
function poolDial(...ids) {
  const list = [SELF, ...ids];
  return () => list.slice();
}

// =================================================================================================
// The planner RULE behind all of it, pinned on its own (lib/coordinator-switch.js is pure, so the
// rule needs no reconciler at all)
//
// WHY IT LIVES HERE AND NOT IN tests/coordinator-switch-plan.test.js: that file is at 1493 of its
// 1500-line cap, and the file-size lint holds files at the cap rather than raising it.
// =================================================================================================

test('rule: a member the op OWES that produced no facts answer counts as heldRevision 0 and stays pending', () => {
  const settled = (id, home) => ({
    instanceId: id,
    reachable: true,
    heldRevision: FINAL,
    appliedPrimary: home,
    responsibilities: { 'memory-home': home, 'fleet-updates': home },
    rehome: { role: id === home ? 'home' : 'member', homeInstanceId: home, homeRevision: FINAL },
  });
  const op = { switchId: SWITCH_ID, kind: 'switch', phase: 'done', poolId: POOL, oldPrimaryId: OLD, targetId: TARGET, priorIds: [OLD], baseRevision: R };
  const facts = (members, extra = {}) => ({ members, ...extra });

  // The op's own old primary never answered this tick: never dialled, or its facts call threw for the
  // whole switch. It is still owed, so it is still pending — it never disappears.
  assert.deepEqual(planner.pendingMembersOf(op, facts([settled(TARGET, TARGET)])), [OLD]);
  assert.deepEqual(planner.unreachedMembersOf(op, facts([settled(TARGET, TARGET)])), [OLD]);
  // The row's OWN recorded member set (`facts.owedMembers`) is owed in exactly the same way: a member
  // that fell out of this box's pool file is still the switch's responsibility.
  assert.deepEqual(planner.pendingMembersOf(op, facts([settled(TARGET, TARGET), settled(OLD, TARGET)], { owedMembers: [MEMBER] })), [MEMBER]);
  // A converged world has nobody pending and nobody unreached.
  assert.deepEqual(planner.pendingMembersOf(op, facts([settled(TARGET, TARGET), settled(OLD, TARGET)])), []);
  assert.deepEqual(planner.unreachedMembersOf(op, facts([settled(TARGET, TARGET), settled(OLD, TARGET)])), []);
  // A member that ANSWERED and is merely behind is pending but NOT unreached: it is being worked on,
  // not missing — only an answer that never came is `machine_unreachable`.
  const behind = { instanceId: OLD, reachable: true, heldRevision: R, appliedPrimary: OLD, responsibilities: { 'memory-home': OLD, 'fleet-updates': OLD }, rehome: null };
  assert.deepEqual(planner.pendingMembersOf(op, facts([settled(TARGET, TARGET), behind])), [OLD]);
  assert.deepEqual(planner.unreachedMembersOf(op, facts([settled(TARGET, TARGET), behind])), []);
  assert.deepEqual(planner.unreachedMembersOf(op, facts([settled(TARGET, TARGET), { ...behind, reachable: false }])), [OLD]);
  // The TARGET is always owed: an op can never read as settled with no facts for the machine it moves
  // the role to.
  assert.deepEqual(planner.pendingMembersOf(op, facts([])), [OLD, TARGET]);
  assert.deepEqual(planner.pendingMembersOf({ ...op, oldPrimaryId: null, priorIds: [] }, facts([])), [TARGET]);
});

// =================================================================================================
// a member whose facts call throws `machine_unreachable` the WHOLE switch is named
// =================================================================================================

test('a member unreachable for the whole switch stays pending AND is named in lastProblem', async () => {
  const { clock, store, fleet } = createScenario();
  fleet.get(MEMBER).factsThrows = true; // the owner channel to it is stuck: the call never arrives
  startOrchestratorRow(store);

  const { actions } = await runTicks({
    store, fleet, clock, dial: poolDial(TARGET, MEMBER), ticks: 80,
  });

  const row = opRow(store);
  assert.equal(row.phase, 'done', `the switch finished (actions: ${actions.map((a) => a.action || a.reason).join(',')})`);

  // The member never applied the final revision — it never even took the copy (its facts never came).
  assert.equal(fleet.get(MEMBER).heldRevision, R, 'the missing member is still on the OLD assignment');
  assert.deepEqual(fleet.get(MEMBER).appliedCoordinatorIds, [OLD]);

  // …and the op SAYS so: the pending list names it, and the problem record names WHY. A finished
  // switch that is missing a machine must never read as healthy (whole point).
  assert.deepEqual(row.details.pendingMembers, [MEMBER], 'the missing member is pending');
  assert.ok(row.details.lastProblem, 'the op names the member it could not reach');
  assert.equal(row.details.lastProblem.code, 'machine_unreachable');
  assert.equal(row.details.lastProblem.memberId, MEMBER);
  assert.deepEqual(row.details.lastProblem.memberIds, [MEMBER]);
  assert.ok(row.details.lastProblem.message.includes(MEMBER), 'the message names the member');
  assert.ok(Number.isFinite(row.details.lastProblem.since), 'the reading has a since');
});

// =================================================================================================
// the finished op keeps reconciling and delivers the final assignment when it returns
// =================================================================================================

test('the finished switch converges the straggler as soon as it answers, and clears the problem', async () => {
  const { clock, store, fleet } = createScenario();
  fleet.get(MEMBER).factsThrows = true;
  startOrchestratorRow(store);
  await runTicks({ store, fleet, clock, dial: poolDial(TARGET, MEMBER), ticks: 80 });
  assert.equal(opRow(store).phase, 'done');
  assert.equal(fleet.get(MEMBER).heldRevision, R, 'it missed the switch');

  // It comes back: the terminal `done` row is reconciled again (its own record says a machine is
  // missing), and the final assignment lands on it.
  fleet.get(MEMBER).factsThrows = false;
  const pending = [];
  await runTicks({
    store, fleet, clock, dial: poolDial(TARGET, MEMBER), ticks: 20,
    onTick: (_i, result) => { if (result.ran) pending.push(result.action); },
  });

  const member = fleet.get(MEMBER);
  assert.equal(member.heldRevision, FINAL, 'the straggler applied the FINAL revision');
  assert.deepEqual(member.appliedCoordinatorIds, [TARGET, OLD], 'the final list, target first');
  for (const name of RESPONSIBILITY_NAMES) assert.equal(member.responsibilities[name], TARGET, `${name} moved to the target`);
  assert.deepEqual(member.rehome, { role: 'member', homeInstanceId: BRAIN[TARGET], homeRevision: FINAL });

  const row = opRow(store);
  assert.deepEqual(row.details.pendingMembers, [], 'nobody is pending any more');
  assert.equal(row.details.lastProblem, null, 'the problem is cleared by REACHING the member');
  // …and with nobody left to converge the op finally lets go: the extra read finds nothing to do.
  const after = await runTicks({ store, fleet, clock, dial: poolDial(TARGET, MEMBER), ticks: 3 });
  assert.deepEqual(after.actions, [{ ran: false, reason: 'no_active_switch' }]);
});

// =================================================================================================
// the roster moves under the switch: the member must NOT disappear from the op
// =================================================================================================

test('a member dropped from the pool mid-switch is still owed, still pending, and still named', async () => {
  const { clock, store, fleet } = createScenario();
  const roster = [SELF, TARGET, MEMBER];
  fleet.get(MEMBER).factsThrows = true; // a stuck owner channel
  startOrchestratorRow(store);

  // The roster moves under the running switch exactly the way a received membership push moves it:
  // the pool file no longer names the member, so it stops being dialled. Everything the switch has
  // already promised it must not evaporate with the roster.
  const { actions } = await runTicks({
    store, fleet, clock, dial: () => roster.slice(), ticks: 80,
    onTick: (i) => { if (i === 3) roster.splice(roster.indexOf(MEMBER), 1); },
  });

  const row = opRow(store);
  assert.equal(row.phase, 'done', `the switch finished (actions: ${actions.map((a) => a.action || a.reason).join(',')})`);
  assert.equal(fleet.get(MEMBER).heldRevision, R, 'the dropped member never took the final revision');
  assert.deepEqual(row.details.pendingMembers, [MEMBER], 'the dropped member is still owed, so still pending');
  assert.ok(row.details.lastProblem, 'the op names the member it could not reach');
  assert.equal(row.details.lastProblem.code, 'machine_unreachable');
  assert.equal(row.details.lastProblem.memberId, MEMBER);
  assert.deepEqual(row.details.switchMembers.slice().sort(), [SELF, TARGET, MEMBER].slice().sort(),
    'the op recorded the member set it is responsible for — the roster moved, the obligation did not');

  // The roster comes back (a re-pair, a push that names it again) AND its channel recovers: the next
  // tick delivers the final assignment and the op settles for good.
  roster.push(MEMBER);
  fleet.get(MEMBER).factsThrows = false;
  await runTicks({ store, fleet, clock, dial: () => roster.slice(), ticks: 20 });
  assert.equal(fleet.get(MEMBER).heldRevision, FINAL, 'the returning member converges');
  assert.deepEqual(opRow(store).details.pendingMembers, []);
  assert.equal(opRow(store).details.lastProblem, null);
});

test('a member dropped from the pool mid-switch is still converged, not silently abandoned', async () => {
  const { clock, store, fleet } = createScenario();
  const roster = [SELF, TARGET, MEMBER];
  startOrchestratorRow(store);

  // Same roster move, but the member is perfectly reachable: the op keeps the promise it made when the
  // switch started, instead of forgetting a machine the moment one box's pool file stops naming it.
  await runTicks({
    store, fleet, clock, dial: () => roster.slice(), ticks: 80,
    onTick: (i) => { if (i === 3) roster.splice(roster.indexOf(MEMBER), 1); },
  });

  assert.equal(opRow(store).phase, 'done');
  assert.equal(fleet.get(MEMBER).heldRevision, FINAL, 'the dropped member still received the final assignment');
  assert.deepEqual(fleet.get(MEMBER).appliedCoordinatorIds, [TARGET, OLD]);
  assert.deepEqual(opRow(store).details.pendingMembers, []);
  assert.equal(opRow(store).details.lastProblem ?? null, null);
});

// =================================================================================================
// the row's own record is enough: a done row with an EMPTY pending list is still reconciled
// =================================================================================================

test('a done row whose pending list was lost but whose record names an unreached member is still reconciled', async () => {
  const { clock, store, fleet } = createScenario();
  // The two principals HAVE converged (both principals at the final revision), so the member is the
  // only machine the op still owes.
  const finalAssignment = { poolId: POOL, authorityId: SWITCH_ID, revision: FINAL, coordinatorIds: [TARGET, OLD] };
  for (const id of [OLD, TARGET]) {
    const principal = fleet.get(id);
    // eslint-disable-next-line no-await-in-loop
    await fleet.forward(id, 'populationSet', { expectedRevision: principal.populationRevision, assignment: finalAssignment });
    principal.responsibilities = { 'memory-home': TARGET, 'fleet-updates': TARGET };
    principal.rehome = { role: id === TARGET ? 'home' : 'member', homeInstanceId: BRAIN[TARGET], homeRevision: FINAL };
  }
  // The row a failed switch leaves behind: `done`, NO pending member recorded, and one durable problem
  // record naming the machine the switch could not reach (own row).
  startOrchestratorRow(store, {
    phase: 'done',
    details: {
      pendingMembers: [],
      switchMembers: [SELF, TARGET, MEMBER],
      lastProblem: {
        code: 'machine_unreachable', memberId: MEMBER, memberIds: [MEMBER],
        message: `no answer from ${MEMBER}`, since: clock.now(), lastSeen: clock.now(),
      },
    },
  });

  const { actions } = await runTicks({ store, fleet, clock, dial: poolDial(TARGET), ticks: 20 });
  assert.notDeepEqual(actions[0], { ran: false, reason: 'no_active_switch' },
    'the terminal-row fallback acts on the durable record, not only on the pending list');
  assert.equal(fleet.get(MEMBER).heldRevision, FINAL, 'the straggler converged from the recorded set alone');
  assert.deepEqual(opRow(store).details.pendingMembers, []);
  assert.equal(opRow(store).details.lastProblem, null);

  // A settled done row (nobody pending, no unreached record) still costs exactly one read and stops.
  const settled = await runTicks({ store, fleet, clock, dial: poolDial(TARGET, MEMBER), ticks: 2 });
  assert.deepEqual(settled.actions, [{ ran: false, reason: 'no_active_switch' }]);
});

// =================================================================================================
// A live switch must not be slowed down by any of this: an ordinary three-member switch still
// converges with no pending member and no problem.
// =================================================================================================

test('a fully reachable three-member switch ends with nobody pending and no problem record', async () => {
  const { clock, store, fleet } = createScenario();
  startOrchestratorRow(store);
  await runTicks({ store, fleet, clock, dial: poolDial(TARGET, MEMBER), ticks: 80 });

  const row = opRow(store);
  assert.equal(row.phase, 'done');
  for (const id of [OLD, TARGET, MEMBER]) {
    assert.equal(fleet.get(id).heldRevision, FINAL, `${id} holds the final revision`);
    assert.deepEqual(fleet.get(id).appliedCoordinatorIds, [TARGET, OLD]);
  }
  assert.deepEqual(row.details.pendingMembers, []);
  assert.equal(row.details.lastProblem ?? null, null, 'a healthy switch records no problem');
});
