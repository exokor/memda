'use strict';

// History leaves the PIVOT
// GATE. The copying→ready and ready→fenced checks, and the fenced drain's coverage, consider brain and
// conversation ONLY; `history` stays a REPORTED domain (progressOf, the wait reason, the view's steps)
// and is backfilled after the switch.
//
// WHY. Memory reads are served only by the coordinator's own brain, with no fallback
// (lib/population-readthrough.js), while a history read is routed to the session's OWNER machine and
// falls back to a replica (lib/session-context-locator.js). Gating on history therefore held the role
// back for ~1 h of backfill the new coordinator does not need (history was 100% of the
// remaining time after brain drained).
//
// The META test below is the ratchet: it fails if 'history' is put back into the gating list, both on
// the exported constant and on the behaviour that constant drives.

const test = require('node:test');
const assert = require('node:assert/strict');

const cs = require('../lib/coordinator-switch');
const reconcilerModule = require('../lib/coordinator-switch-reconciler');

const SELF = 'box-self';
const O = 'box-old';
const T = 'box-new';
const B = 'box-leaf';
const POOL = 'pool-1';
const SW = 'sw-gate';
const R = 1;
const COPY = R + 1;
const FINAL = R + 2;
const BRAIN = { [O]: 'brain-old', [T]: 'brain-new', [B]: 'brain-leaf', [SELF]: 'brain-self' };

/* ------------------------------------------------------------------------------------------------
 * The planner fixture: a `switch` in phase `copying` with the copy assignment already laid on every
 * member, the target claiming, both machines reachable. Only the per-domain counts vary.
 * ---------------------------------------------------------------------------------------------- */

function op(phase = 'copying') {
  return {
    switchId: SW,
    kind: 'switch',
    phase,
    poolId: POOL,
    orchestratorId: SELF,
    oldPrimaryId: O,
    targetId: T,
    priorIds: [O, B],
    baseRevision: R,
  };
}

function member(id, over = {}) {
  return {
    instanceId: id,
    reachable: true,
    heldRevision: COPY,
    appliedPrimary: O,
    responsibilities: { 'memory-home': O, 'fleet-updates': O },
    rehome: null,
    ...over,
  };
}

function facts({ brain, conversation, history, ...over }) {
  return {
    members: [member(T), member(O), member(B)],
    targetClaim: { switchId: SW },
    targetRole: { enabled: true, state: 'ready' },
    admittedOnTarget: [O, B],
    admittedOnOld: [T],
    progress: {
      domains: {
        brain: { remaining: brain },
        conversation: { remaining: conversation },
        history: { remaining: history },
      },
      total: brain + conversation + history,
    },
    ...over,
  };
}

/* ------------------------------------------------------------------------------------------------
 * The gate test: history remaining 40 000 with brain/conversation ≤ 500 ⇒ advance('ready')
 * ---------------------------------------------------------------------------------------------- */

test('a copying switch advances to ready with 40 000 history rows still to copy', () => {
  const step = cs.planNextStep(op(), facts({ brain: 500, conversation: 0, history: 40000 }));
  assert.deepEqual(step, { action: 'advance', toPhase: 'ready' });
});

test('history alone never holds the copy — 250 000 rows and still `ready`', () => {
  const step = cs.planNextStep(op(), facts({ brain: 0, conversation: 500, history: 250000 }));
  assert.deepEqual(step, { action: 'advance', toPhase: 'ready' });
});

test('the GATING domains still hold it — one page over the threshold is a wait', () => {
  // > COPY_DONE_THRESHOLD rows left in a gating domain is still copying, and the reason is the
  // gating set's own (history is drained here, so the wait cannot be blamed on it).
  const step = cs.planNextStep(op(), facts({ brain: 0, conversation: cs.COPY_DONE_THRESHOLD + 1, history: 0 }));
  assert.deepEqual(step, { action: 'wait', reason: 'copying' });
});

test('an unreadable GATING domain is still unknown-is-never-done; an unreadable history is not', () => {
  const gating = cs.planNextStep(op(), facts({ brain: 0, conversation: 0, history: 0, vectorsUnavailable: ['conversation'] }));
  assert.deepEqual(gating, { action: 'wait', reason: 'vectors_unavailable:conversation' });
  const backfill = cs.planNextStep(op(), facts({ brain: 0, conversation: 0, history: 0, vectorsUnavailable: ['history'] }));
  assert.deepEqual(backfill, { action: 'advance', toPhase: 'ready' });
});

test('ready→fenced drops the same history backlog instead of rolling back to copying', () => {
  const factsReady = facts({ brain: 0, conversation: 0, history: 40000 });
  factsReady.members = factsReady.members.map((m) => member(m.instanceId, { heldRevision: COPY }));
  assert.deepEqual(cs.planNextStep(op('ready'), factsReady), { action: 'advance', toPhase: 'fenced' });
});

/* ------------------------------------------------------------------------------------------------
 * Meta — the ratchet on the gating list itself
 * ---------------------------------------------------------------------------------------------- */

test('META: GATING_DOMAINS is brain+conversation+phoneAuth, history is a BACKFILL domain, and both are exported', () => {
  // phoneAuth joins the
  // gate — the phone URL lands on the coordinator, so the coordinator must hold the pool's phone
  // sign-in before the role moves.
  assert.deepEqual([...cs.GATING_DOMAINS], ['brain', 'conversation', 'phoneAuth']);
  assert.deepEqual([...cs.BACKFILL_DOMAINS], ['history']);
  assert.equal(cs.GATING_DOMAINS.includes('history'), false, "putting 'history' back in GATING_DOMAINS fails this test");
  // The VECTOR domains are still all REPORTED (progressOf), which is what keeps the count on screen.
  // `phoneAuth` is deliberately absent from `progressOf`: its reading is a COUNT PARITY
  // (`facts.phoneAuth`, lib/coordinator-switch-reconciler.js#phoneAuthProgressFor), not a per-origin
  // watermark, so it is reported and gated by that fact instead of by a `domains[]` entry.
  assert.deepEqual(cs.progressOf({ brain: { o: 4 } }, { brain: { o: 1 } }, { journalLast: 9, replicaThrough: 2 }).domains, {
    brain: { remaining: 3 },
    conversation: { remaining: 0 },
    history: { remaining: 7 },
  });
});

test('META: the same list drives the behaviour — the gate is green only while history is out of it', () => {
  // The behavioural half of the ratchet: a gate test that re-added 'history' would have to WAIT here.
  const step = cs.planNextStep(op(), facts({ brain: 0, conversation: 0, history: 40000 }));
  const vectorDomains = cs.GATING_DOMAINS.filter((domain) => domain !== 'phoneAuth');
  const gated = vectorDomains.some((domain) => cs.progressOf({}, {}, null).domains[domain] === undefined);
  assert.equal(gated, false, 'every VECTOR gating domain must be a domain progressOf reports');
  // …and the one non-vector gating domain is gated by its own fact, asserted here so a future edit
  // cannot quietly drop it out of the list.
  assert.equal(cs.GATING_DOMAINS.includes('phoneAuth'), true);
  assert.equal(cs.phoneAuthBehind({ phoneAuth: { remaining: 1, unavailable: false } }), true);
  assert.equal(cs.phoneAuthBehind({ phoneAuth: { remaining: 0, unavailable: false } }), false);
  assert.deepEqual(step, { action: 'advance', toPhase: 'ready' }, 'history remaining > 0 must not gate');
});

/* ------------------------------------------------------------------------------------------------
 * The fenced drain and on to `done`, with history still behind
 *
 * A whole mini-fleet in memory: the store (one orchestrator row), the owner channel (two machines,
 * each with its own assignment, responsibilities and Memda home marker), and the REAL reconciler
 * driving it. The target is CAUGHT UP on brain and conversation and 5 history rows behind — exactly
 * the state the switch was in when the ask arrived.
 * ---------------------------------------------------------------------------------------------- */

/** The orchestrator row the tick acts on: fenced, with the fence snapshot taken over every domain. */
function fencedRow() {
  return {
    switchId: SW,
    role: 'orchestrator',
    kind: 'switch',
    poolId: POOL,
    orchestratorId: SELF,
    oldPrimaryId: O,
    targetId: T,
    priorIds: [O, T],
    baseRevision: R,
    finalRevision: FINAL,
    phase: 'fenced',
    reason: '',
    details: {
      fenceSnapshot: { brain: { [BRAIN[O]]: 10 }, conversation: {}, history: { [O]: 9 } },
      // The last reading the copying phase wrote — 5 history rows left, the gating domains drained.
      progress: {
        domains: { brain: { remaining: 0 }, conversation: { remaining: 0 }, history: { remaining: 5 } },
        total: 5,
        unavailable: [],
      },
    },
    createdAt: 1000,
    updatedAt: 1000,
  };
}

/**
 * One machine of the fleet. `brainThrough`/`historyThrough` are its vectors — the SOURCE holds 10
 * brain rows and 9 history rows, the TARGET has received all 10 brain rows and only `historyThrough`
 * of the history ones, and neither number ever moves during the switch (a real drain moves them; this
 * fixture holds history still precisely to prove it cannot gate).
 */
function machine(id, { held = COPY, responsibilities, rehome = null } = {}) {
  return {
    instanceId: id,
    held,
    responsibilities: responsibilities || { 'memory-home': O, 'fleet-updates': O },
    rehome,
    brainThrough: id === O ? 10 : 10,
    historyThrough: id === O ? 9 : 4,
  };
}

function fleetWorld() {
  const row = fencedRow();
  const fleet = new Map([
    [O, machine(O)],
    [T, machine(T)],
  ]);
  const calls = [];
  const factsFor = (id) => {
    const state = fleet.get(id);
    return {
      ok: true,
      instanceId: id,
      heldRevision: state.held,
      appliedPrimary: state.held >= FINAL ? T : O,
      assignmentDigest: 'digest-1',
      responsibilities: { ...state.responsibilities },
      rehome: state.rehome ? { ...state.rehome } : null,
      targetClaim: null,
      sourceFence: { switchId: SW, targetId: T, finalRevision: FINAL, reason: 'switch' },
      admittedPeerIds: [],
      knownMachineIds: [O, T],
      nativeIds: { brain: BRAIN[id], conversation: null },
      vectors: {
        brain: { [BRAIN[O]]: state.brainThrough },
        conversation: {},
        history: { [O]: state.historyThrough },
      },
      at: 1000,
    };
  };
  const store = async (operation, args) => {
    calls.push({ operation, args });
    if (operation === 'switchRead') {
      const active = row.phase !== 'done' && row.phase !== 'cancelled';
      return { rows: active || args.active !== true ? [{ ...row, details: { ...row.details } }] : [] };
    }
    if (operation === 'switchAdvance') {
      row.phase = String(args.toPhase || row.phase);
      row.details = { ...row.details, ...(args.details || {}) };
      row.updatedAt = args.at;
      return { row: { ...row, details: { ...row.details } } };
    }
    return {};
  };
  const forward = async (instanceId, routeName, body) => {
    calls.push({ instanceId, routeName });
    const state = fleet.get(instanceId);
    if (!state) return { ok: false, status: 503, payload: { ok: false, code: 'machine_unreachable' } };
    if (routeName === 'switchFacts') return { ok: true, status: 200, payload: factsFor(instanceId) };
    if (routeName === 'populationRead') return { ok: true, status: 200, payload: { ok: true, revision: state.held } };
    if (routeName === 'populationSet') {
      state.held = Number(body.assignment.revision) || state.held;
      return { ok: true, status: 200, payload: { ok: true, revision: state.held } };
    }
    if (routeName === 'switchRehome') {
      // Memda stores the BRAIN id it was given; the reconciler translates it back on the next read.
      state.rehome = { role: String(body.role), homeInstanceId: String(body.homeInstanceId), homeRevision: body.revision };
      return { ok: true, status: 200, payload: { ok: true } };
    }
    if (routeName === 'responsibilityMoveHome' || routeName === 'responsibilityMoveUpdates') {
      const name = routeName === 'responsibilityMoveHome' ? 'memory-home' : 'fleet-updates';
      state.responsibilities = { ...state.responsibilities, [name]: String(body.assigneeInstanceId) };
      return { ok: true, status: 200, payload: { ok: true } };
    }
    return { ok: true, status: 200, payload: { ok: true } };
  };
  const clock = { t: 200000 };
  const reconciler = reconcilerModule.createReconciler({
    store,
    forward,
    members: () => [O, T],
    selfInstanceId: () => SELF,
    now: () => clock.t,
    enabled: () => true,
    log: () => {},
  });
  return { reconciler, row, fleet, clock, calls };
}

test('coverage is asked about brain and conversation only, while every domain is still reported', () => {
  assert.deepEqual([...reconcilerModule.COVERAGE_DOMAINS], ['brain', 'conversation'],
    'the drain waits on the gating domains only');
  assert.deepEqual([...reconcilerModule.VECTOR_DOMAINS], ['brain', 'conversation', 'history'],
    'every domain is still reported — the fence snapshot is taken over all three');
});

test('a target 5 history rows behind is COVERED — the drain does not wait for it', async () => {
  const world = fleetWorld();
  const result = await world.reconciler.tickOnce();
  assert.equal(result.ran, true);
  assert.notEqual(result.action, 'wait', `history must not gate the drain (got ${JSON.stringify(result)})`);
  assert.equal(world.row.details.lastWait, undefined, 'no wait reason was recorded at all');
});

test('the same drain STILL waits when a gating domain is behind', async () => {
  const world = fleetWorld();
  // One brain row of the source's 10 has not arrived: not covered, so `draining` — the gate works.
  world.fleet.get(T).brainThrough = 9;
  const result = await world.reconciler.tickOnce();
  assert.equal(result.action, 'wait');
  assert.equal(world.row.details.lastWait.reason, 'draining');
  assert.equal(world.row.phase, 'fenced');
});

test('the switch reaches done with 5 history rows still to copy, reported beside it', async () => {
  const world = fleetWorld();
  const steps = [];
  for (let tick = 0; tick < 40 && world.row.phase !== 'done'; tick += 1) {
    world.clock.t += 20000;
    // eslint-disable-next-line no-await-in-loop
    const result = await world.reconciler.tickOnce();
    steps.push(result.action);
  }
  assert.equal(world.row.phase, 'done', `the switch reached done (steps: ${steps.join(',')})`);
  assert.deepEqual([...world.fleet.get(T).responsibilities ? Object.values(world.fleet.get(T).responsibilities) : []], [T, T]);
  // The backfill count is on screen at the moment the role moved — and it is not zero.
  const snapshot = world.reconciler.snapshot();
  assert.equal(snapshot.progress.domains.history.remaining, 5);
  assert.equal(snapshot.progress.domains.brain.remaining, 0);
  assert.equal(world.row.details.progress.domains.history.remaining, 5);
});

test('progress reports every domain, history included', () => {
  const progress = cs.progressOf({ brain: { o: 10 } }, { brain: { o: 4 } }, { journalLast: 9, replicaThrough: 2 });
  assert.deepEqual(progress.domains.history, { remaining: 7 });
  assert.equal(progress.total, 6 + 7, 'the total still sums history — the count on screen stays true');
});
