'use strict';

// The HONEST
// ETA, the stall, and the problem that sticks.
//
// WHY. The ETA was a two-point derivative taken only when the total changed
// (coordinator-switch.js:680-690, samples .slice(-2)), so an adjacent pair of samples could swing the
// displayed ETA wildly with nothing happening in between; a stalled copy kept showing a
// healthy countdown because only 1 of 10 wait reasons was ever rendered; and `lastError` was
// cleared on the next clean tick, so a problem flashed and vanished.
//
// The tests, verbatim: a two-sample burst gives `estimating`; 60 s of samples gives a stable rate;
// flat samples for 120 s give `stalled`. The VIEW is then checked to carry the new fields.

const test = require('node:test');
const assert = require('node:assert/strict');

const cs = require('../lib/coordinator-switch');
const reconcilerModule = require('../lib/coordinator-switch-reconciler');
const api = require('../lib/api/coordinator-switch');

const T0 = 1_700_000_000_000;

/** One sample in the shape the reconciler writes: `{at, total, gatingTotal, history}`. */
function sample(at, { total, gatingTotal, history = 0 }) {
  return { at, total, gatingTotal: gatingTotal === undefined ? total : gatingTotal, history };
}

/** `n` samples `stepMs` apart, the GATING count draining `perTick` rows each while history holds still. */
function series({ count, stepMs = 15000, start = 100000, perTick = 100, history = 0, at = T0 }) {
  return Array.from({ length: count }, (_unused, index) => {
    const gatingTotal = start - index * perTick;
    return { at: at + index * stepMs, gatingTotal, history, total: gatingTotal + history };
  });
}

/* ------------------------------------------------------------------------------------------------
 * A two-sample burst gives estimating (gh-ost: no ETA before there is enough signal)
 * ---------------------------------------------------------------------------------------------- */

test('a two-sample burst has movement but not enough window — estimating', () => {
  const burst = [sample(T0, { total: 40000 }), sample(T0 + 5000, { total: 35000 })];
  assert.deepEqual(cs.etaOf(burst), { estimating: true });
});

test('the window opens as soon as the span reaches 60 s — the same burst, one tick later', () => {
  const samples = [
    sample(T0, { total: 40000 }),
    sample(T0 + 5000, { total: 35000 }),
    sample(T0 + 60000, { total: 30000 }),
  ];
  const eta = cs.etaOf(samples);
  // The rate is measured between the NEWEST sample and the oldest one still ≥ 60 s behind it: the
  // 5000 ms sample is inside the window, so the pair is (T0, T0+60000) → 10 000 rows in 60 s.
  assert.deepEqual(cs.etaOf(samples.slice(0, 2)), { estimating: true }, 'the burst alone is still estimating');
  assert.equal(eta.estimating, undefined);
  assert.equal(eta.msRemaining, 30000 / (10000 / 60000));
});

test('too little signal is null, never a fabricated countdown', () => {
  assert.equal(cs.etaOf([]), null);
  assert.equal(cs.etaOf(null), null);
  assert.equal(cs.etaOf([sample(T0, { total: 10 })]), null);
  // A window that is not coming DOWN is null — the stall is `stallOf`'s answer, not a countdown.
  assert.equal(cs.etaOf([sample(T0, { total: 100 }), sample(T0 + 60000, { total: 100 })]), null, 'flat');
  assert.equal(cs.etaOf([sample(T0, { total: 100 }), sample(T0 + 60000, { total: 200 })]), null, 'growing');
});

/* ------------------------------------------------------------------------------------------------
 * 60 s of samples gives a stable rate
 * ---------------------------------------------------------------------------------------------- */

test('a 60 s window gives a stable rate and a plausible ETA', () => {
  const samples = series({ count: 5, stepMs: 15000, start: 100000, perTick: 1000 }); // 1000 rows / 15 s
  const eta = cs.etaOf(samples);
  // 60000 ms of samples, 4000 rows copied → 15000 rows per 60000 ms.
  assert.equal(eta.msRemaining, 96000 / (4000 / 60000));
  // …and a SIXTH sample (75 s of history, still 1000 rows per tick) does not move the rate: the window
  // is the freshest one spanning the floor, not the whole 12-sample array.
  const longer = cs.etaOf([...samples, sample(T0 + 75000, { total: 95000, history: 40000 })]);
  assert.equal(longer.msRemaining, 95000 / (4000 / 60000));
});

test('the ETA is measured on the GATING domains, and history has its own estimate', () => {
  // Gating is drained (0 left) while 40000 history rows remain: no countdown to the pivot, but a
  // backfill estimate of its own.
  const samples = [
    { at: T0, total: 40000, gatingTotal: 4000, history: 36000 },
    { at: T0 + 60000, total: 30000, gatingTotal: 0, history: 30000 },
  ];
  assert.deepEqual(cs.etaOf(samples), { msRemaining: 0 }, 'gating total is 0 — the pivot is due now');
  const history = cs.etaOf(samples, { field: 'history' });
  assert.equal(history.msRemaining, 30000 / (6000 / 60000), 'the backfill keeps its own reading');
});

test('an unreadable gating domain is never silently replaced by `total`', () => {
  const samples = [
    { at: T0, total: 40000, gatingTotal: null, history: 40000 },
    { at: T0 + 60000, total: 20000, gatingTotal: null, history: 20000 },
  ];
  assert.equal(cs.etaOf(samples), null, 'no gating reading at all — no gating ETA');
  assert.ok(cs.etaOf(samples, { field: 'history' }).msRemaining > 0, '…while history still answers');
});

/* ------------------------------------------------------------------------------------------------
 * Flat samples for 120 s give stalled
 * ---------------------------------------------------------------------------------------------- */

test('a flat 120 s is stalled, and stalledSinceMs names the plateau', () => {
  const flat = series({ count: 9, stepMs: 15000, start: 40000, perTick: 0 });
  const now = T0 + 8 * 15000;
  assert.deepEqual(cs.stallOf(flat, now), { stalledSinceMs: T0 });
  // One row short of the threshold is NOT stalled yet.
  assert.equal(cs.stallOf(flat, T0 + 8 * 15000 - 1), null);
});

test('a copy that moved 10 s ago is not stalled', () => {
  const moving = [
    sample(T0, { total: 90000 }),
    sample(T0 + 60000, { total: 50000 }),
    sample(T0 + 110000, { total: 40000 }),
  ];
  assert.equal(cs.stallOf(moving, T0 + 120000), null, 'the plateau started 10 s ago');
  assert.equal(cs.stallOf(moving, T0 + 229999), null, 'still under the 120 s floor');
  assert.deepEqual(cs.stallOf(moving, T0 + 230000), { stalledSinceMs: T0 + 110000 });
});

test('a DRAINED copy is finished, not stalled', () => {
  const done = series({ count: 9, stepMs: 15000, start: 0, perTick: 0 });
  assert.equal(cs.stallOf(done, T0 + 120000), null, 'nothing left to copy');
  assert.equal(cs.stallOf([sample(T0, { total: 0 })], T0 + 120000), null, 'too little signal');
});

/* ------------------------------------------------------------------------------------------------
 * The switch view carries the new fields
 * ---------------------------------------------------------------------------------------------- */

/** The API module's view over one row, with a stub store — no database, no listener, no clock. */
async function viewOf(row, { snapshot = null, now = T0 + 200000 } = {}) {
  api._resetForTests();
  api.configure({
    flagEnabled: () => true,
    hubRole: { switchStoreCall: async () => ({ rows: [row], row }) },
    reconciler: snapshot ? () => snapshot : null,
    now: () => now,
    selfInstanceId: () => 'box-self',
  });
  return api.currentSwitchView();
}

function rowWith(details, over = {}) {
  return {
    switchId: 'sw-1',
    role: 'orchestrator',
    kind: 'switch',
    poolId: 'pool-1',
    orchestratorId: 'box-self',
    oldPrimaryId: 'box-old',
    targetId: 'box-new',
    priorIds: ['box-old', 'box-new'],
    baseRevision: 1,
    finalRevision: 3,
    phase: 'copying',
    reason: '',
    details,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

test('the view carries steps, both ETAs, the stall, the problem, the reason and safety', async () => {
  // One consistent story: brain 100 000 → 60 000 over 60 s, the session list already drained, history
  // 40 000 → 20 000 on the same window. The row's own progress is the LAST of those readings.
  const samples = [
    { at: T0, total: 140000, gatingTotal: 100000, history: 40000 },
    { at: T0 + 60000, total: 80000, gatingTotal: 60000, history: 20000 },
  ];
  const view = await viewOf(rowWith({
    samples,
    progress: {
      domains: { brain: { remaining: 60000 }, conversation: { remaining: 0 }, history: { remaining: 20000 } },
      total: 80000,
    },
    lastWait: { reason: 'copying', at: T0 },
    lastError: null,
    lastProblem: { code: 'machine_unreachable', message: 'the target did not answer', since: T0 - 600000, lastSeen: T0 - 15000 },
  }), { now: T0 + 60000 });

  assert.deepEqual(view.steps.map((step) => step.id), ['memory', 'sessions', 'switch', 'history']);
  assert.deepEqual(view.steps.map((step) => step.state), ['active', 'done', 'waiting', 'pending']);
  assert.equal(view.steps[3].remaining, 20000, 'the backfill count is on screen');
  assert.equal(view.gatingEta.msRemaining, 60000 / (40000 / 60000), 'the pivot countdown: 40k rows per 60 s');
  assert.equal(view.historyEta.msRemaining, 20000 / (20000 / 60000), 'the backfill keeps its own clock');
  assert.equal(view.stalledSinceMs, null, 'the gating copy is still moving');
  assert.deepEqual(view.lastProblem, {
    code: 'machine_unreachable', message: 'the target did not answer', since: T0 - 600000, lastSeen: T0 - 15000,
  });
  assert.equal(view.waitReason, 'copying');
  assert.equal(view.safeToCancel, true, 'copying is before the pivot — cancel puts everything back');
  assert.equal(view.cancellable, view.safeToCancel, 'the new name and the old field agree');
  // The legacy `eta` field keeps the two-point reading the current UI is pinned to.
  assert.deepEqual(view.eta, { msRemaining: 90000 });
});

test('past the pivot the steps are done and the history backfill is `background`', async () => {
  const view = await viewOf(rowWith({
    progress: {
      domains: { brain: { remaining: 0 }, conversation: { remaining: 0 }, history: { remaining: 40000 } },
      total: 40000,
    },
  }, { phase: 'fenced' }), {
    snapshot: {
      switchId: 'sw-1',
      progress: {
        domains: { brain: { remaining: 0 }, conversation: { remaining: 0 }, history: { remaining: 40000 } },
        total: 40000,
      },
      gatingEta: { msRemaining: 0 },
      historyEta: { msRemaining: 1200000 },
      stalledSinceMs: null,
      lastProblem: null,
      pendingMembers: [],
      lastWait: null,
      lastError: null,
      at: T0,
    },
  });
  assert.deepEqual(view.steps.map((step) => step.state), ['done', 'done', 'done', 'background']);
  assert.deepEqual(view.gatingEta, { msRemaining: 0 });
  assert.deepEqual(view.historyEta, { msRemaining: 1200000 });
  assert.equal(view.safeToCancel, false, 'past the pivot the switch only rolls forward');
});

test('a stalled copy says since when, and its ETA is null rather than a countdown', async () => {
  const flat = series({ count: 9, stepMs: 15000, start: 40000, perTick: 0, at: T0 });
  const view = await viewOf(rowWith({ samples: flat }));
  assert.equal(view.stalledSinceMs, T0, 'the plateau began at the oldest sample');
  assert.equal(view.gatingEta, null, 'a stall is not a countdown');
  assert.equal(view.steps[0].state, 'waiting', 'the step line says the memory copy is stuck');
});

test('the reconciler keeps a 12-sample window, appended every copying tick', async () => {
  const row = {
    switchId: 'sw-3',
    role: 'orchestrator',
    kind: 'switch',
    poolId: 'pool-1',
    orchestratorId: 'box-self',
    oldPrimaryId: 'box-old',
    targetId: 'box-new',
    priorIds: ['box-old', 'box-new'],
    baseRevision: 1,
    finalRevision: 3,
    phase: 'copying',
    reason: '',
    // A FULL, FLAT window: 12 samples of 60 000 rows left, one per tick, none of them moving.
    details: { samples: Array.from({ length: 12 }, (_u, index) => sample(T0 - 15000 * (12 - index), { total: 60000 })) },
    createdAt: T0,
    updatedAt: T0,
  };
  const clock = { t: T0 };
  const store = async (operation, args) => {
    if (operation === 'switchRead') return { rows: [{ ...row, details: { ...row.details } }] };
    if (operation === 'switchAdvance') {
      row.details = { ...row.details, ...(args.details || {}) };
      return { row: { ...row, details: { ...row.details } } };
    }
    return {};
  };
  const forward = async (instanceId, routeName) => {
    if (routeName === 'switchFacts') {
      return {
        ok: true,
        status: 200,
        payload: {
          ok: true,
          instanceId,
          heldRevision: 1,
          responsibilities: { 'memory-home': 'box-old', 'fleet-updates': 'box-old' },
          nativeIds: { brain: `brain-${instanceId}`, conversation: null },
          // The OLD primary holds 100 000 brain rows and the target 40 000 → 60 000 gating rows left,
          // unchanged (a STALLED copy); history is 9 on the source, 4 on the target → 5 to backfill.
          vectors: {
            brain: { 'brain-box-old': instanceId === 'box-old' ? 100000 : 40000 },
            conversation: {},
            history: { 'box-old': instanceId === 'box-old' ? 9 : 4 },
          },
          admittedPeerIds: [],
          knownMachineIds: ['box-old', 'box-new'],
          at: clock.t,
        },
      };
    }
    return { ok: true, status: 200, payload: { ok: true, revision: 1 } };
  };
  const reconciler = reconcilerModule.createReconciler({
    store,
    forward,
    members: () => ['box-old', 'box-new'],
    selfInstanceId: () => 'box-self',
    now: () => clock.t,
    enabled: () => true,
    log: () => {},
  });
  for (let tick = 0; tick < 3; tick += 1) {
    clock.t += 15000;
    // eslint-disable-next-line no-await-in-loop
    await reconciler.tickOnce();
  }
  assert.equal(row.details.samples.length, 12, 'the window is capped, never unbounded');
  const last = row.details.samples[row.details.samples.length - 1];
  assert.equal(last.at, T0 + 45000, 'a sample is appended on EVERY copying tick');
  assert.equal(last.gatingTotal, 60000, 'the sample carries the gating reading the ETA is measured on');
  assert.equal(last.history, 5, 'and the backfill reading beside it');
  assert.equal(row.details.progress.domains.brain.remaining, 60000);
  // A flat window is a stall, not a countdown: three ticks of no movement exceed nothing yet…
  assert.equal(reconciler.snapshot().gatingEta, null, 'no rate to report while the window is flat');
});

/* ------------------------------------------------------------------------------------------------
 * A problem STICKS until an action succeeds AND the copy moves
 * ------------------------------------------------------------------------------------------------ */

test('a refusal is recorded as lastProblem with a stable `since`, and cleared only by a moving copy', async () => {
  const row = {
    switchId: 'sw-2',
    role: 'orchestrator',
    kind: 'switch',
    poolId: 'pool-1',
    orchestratorId: 'box-self',
    oldPrimaryId: 'box-old',
    targetId: 'box-new',
    priorIds: ['box-old', 'box-new'],
    baseRevision: 1,
    finalRevision: 3,
    phase: 'copying',
    reason: '',
    details: {},
    createdAt: T0,
    updatedAt: T0,
  };
  const calls = [];
  const store = async (operation, args) => {
    calls.push({ operation, args });
    if (operation === 'switchRead') return { rows: [{ ...row, details: { ...row.details } }] };
    if (operation === 'switchAdvance') {
      row.details = { ...row.details, ...(args.details || {}) };
      row.updatedAt = args.at;
      return { row: { ...row, details: { ...row.details } } };
    }
    return {};
  };
  // Tick 1: the target refuses the copy assignment (`population_revision_conflict`).
  let refuse = true;
  const forward = async (instanceId, routeName) => {
    if (routeName === 'switchFacts') {
      return {
        ok: true,
        status: 200,
        payload: {
          ok: true,
          instanceId,
          heldRevision: 0,
          responsibilities: { 'memory-home': 'box-old', 'fleet-updates': 'box-old' },
          nativeIds: { brain: `brain-${instanceId}`, conversation: null },
          vectors: { brain: {}, conversation: {}, history: {} },
          admittedPeerIds: [],
          knownMachineIds: ['box-old', 'box-new'],
          at: T0,
        },
      };
    }
    if (routeName === 'populationRead') return { ok: true, status: 200, payload: { ok: true, revision: 0 } };
    if (refuse) return { ok: false, status: 409, payload: { ok: false, code: 'population_revision_conflict' } };
    return { ok: true, status: 200, payload: { ok: true, revision: 1 } };
  };
  const clock = { t: T0 + 1000 };
  const reconciler = reconcilerModule.createReconciler({
    store,
    forward,
    members: () => ['box-old', 'box-new'],
    selfInstanceId: () => 'box-self',
    now: () => clock.t,
    enabled: () => true,
    log: () => {},
  });

  clock.t += 15000;
  const first = await reconciler.tickOnce();
  assert.equal(first.result.ok, false, `the refusal is reported (${JSON.stringify(first)})`);
  assert.equal(row.details.lastProblem.code, 'population_revision_conflict');
  assert.equal(row.details.lastProblem.since, clock.t);
  assert.equal(row.details.lastProblem.lastSeen, clock.t);
  assert.equal(row.details.lastError.code, 'population_revision_conflict', 'lastError keeps its own behaviour');

  // Tick 2: the SAME problem, a different instant — `since` does not move.
  clock.t += 15000;
  await reconciler.tickOnce();
  assert.equal(row.details.lastProblem.code, 'population_revision_conflict');
  assert.equal(row.details.lastProblem.since, clock.t - 15000, 'the problem is STICKY — it did not restart');
  assert.equal(row.details.lastProblem.lastSeen, clock.t);

  // Tick 3: the write lands and the copy moves. The problem is cleared; so is the flash-length lastError.
  refuse = false;
  row.details.samples = [{ at: clock.t - 15000, total: 10000, gatingTotal: 10000, history: 0 }];
  clock.t += 15000;
  await reconciler.tickOnce();
  assert.equal(row.details.lastProblem, null, 'a successful, moving tick clears the problem');
  assert.equal(row.details.lastError, null);
});
