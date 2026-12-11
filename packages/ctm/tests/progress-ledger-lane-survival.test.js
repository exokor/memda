'use strict';

// @test-inputs: ../lib/program/progress-ledger.js ../lib/program/watchdog-wiring.js ../lib/program/watchdog-wiring-steps.js ../lib/program/watchdog-wiring-deps.js ../lib/program/lane-silence.js ../lib/program/lane-landing-sweep.js ../lib/program/lane-unlanded.js ../lib/program/watchdog-lane-resume.js ../lib/program/lane-close.js ../lib/program/lane-machine.js ../lib/program/board.js ../lib/program/stage.js ../lib/boot-restore-state.js ../lib/storage/program-store.js ../lib/program/store-read.js ../lib/program/events.js ../lib/program/report.js

// The ledger SURFACES the three things a restart used to leave invisible — a lane CTM
// could not bring back, a branch holding commits that are not on its target, and the restart itself.
//
// The claim this file exists to pin is that the EM learns all three from the ONE ledger surface it
// already reads, on the NEXT tick, and never as a per-tick repetition of a standing fact:
//
//   A lane whose automatic resume was CAPPED or FAILED after the boot's restore settled
//          and is still absent gets `lane_gone` — `needs_em`, named by slug — and it OUTRANKS every
//          pre-change reason; before the restore settles the branch is inert;
//   A lane whose branch tip is ahead of its target with no carrying job, and whose session is
//          not live or whose stage is `ready`/`ended`, gets `unlanded_work` naming slug, branch, tip
//          and ahead; the fact's identity is STABLE (no per-tick `since`), so the second tick rides on
//          the ladder instead of pushing again — and once the tip lands the fact is gone;
//   One boot writes exactly ONE `machine_restarted` row per program that has a non-ended lane
//          ON THIS BOX, carrying `startedBecause.kind` and each lane's
//          `resumed|adopted|gone`; a program with no local lane writes none;
//   The boot pass runs once, 60 s after the restore head settles, on its OWN clock — never the
//          CTM_PROGRAM_LEDGER_MS beat — and stopping it before the delay fires means it never runs.
//
// Tier: unit. A real in-memory program store, the REAL event router, a fake clock, injected timers and
// an explicit `env` — no port, no process, no wall clock for a decision.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createEventRouter } = require('../lib/program/events');
const { recordReport } = require('../lib/program/report');
const { createProgressLedgerTick } = require('../lib/program/watchdog-wiring');
const { ledgerRowFor, machineRestartedPayload, BOOT_LANE_STATES } = require('../lib/program/progress-ledger');
const { decideLaneSilence, LANE_SILENT_NUDGE_MS } = require('../lib/program/lane-silence');
const { wantsUnlandedWork, unlandedWorkFactFor } = require('../lib/program/lane-landing-sweep');
const {
  startBootLedgerPass, bootLaneState, machineRestartedRowFor, unlandedFactsFor, laneEndedMs,
  BOOT_LEDGER_PASS_DELAY_MS, UNLANDED_ENDED_WINDOW_MS,
} = require('../lib/program/watchdog-wiring-steps');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em';
const T0 = Date.parse('2026-12-05T12:00:00.000Z');
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();

// --- fixtures -------------------------------------------------------------------------------------

/**
 * A program with `laneCount` open lanes, every row written through the real store. `lane` overrides are
 * applied per lane so a case can hand one of them a git PLACEMENT (the git read needs a branch), a
 * `machineId` or an adopted mark (`adopted` state).
 */
function world({ laneCount = 1, lane = () => ({}) } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'prog-one', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}',
    createdAt: iso(T0),
  }).id;
  const tickets = [];
  for (let index = 0; index < laneCount; index += 1) {
    const slug = `lane-${index + 1}`;
    const sessionId = `sess-tl-${index + 1}`;
    const extra = lane(index) || {};
    const ticketId = mutate('programLaneCreate', {
      programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
      scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: sessionId, createdAt: iso(T0),
      ...extra,
    }).ticket_id;
    mutate('programMemberUpsert', { ctmSessionId: sessionId, programId, role: 'tl', ticketId, joinedAt: iso(T0) });
    tickets.push({ ticketId, sessionId, slug });
  }
  return { db, store, mutate, programId, tickets };
}

function programRow(w) {
  return w.db.prepare('SELECT * FROM programs WHERE id = ?').get(w.programId);
}

/** The REAL router (push/ride verdicts are the production ones) over a caller-owned clock. */
function makeRouter(w, { clock }) {
  const router = createEventRouter({
    store: w.mutate, db: w.db, now: () => clock.t, sessionAlive: () => true, isIdle: () => true,
    env: {}, submit: async () => ({ ok: true }),
  });
  return router;
}

/** The tick over one world, with every seam a caller wants to drive. */
function tickFor(w, opts = {}) {
  const {
    clock, router, env = {}, laneLiveness = null, cappedLanes = null, unlandedDeps = null,
    bootSettled = null, machineId = null, bootCause = null, catalog = undefined,
  } = opts;
  return createProgressLedgerTick({
    db: () => w.db, router, now: () => clock.t, env,
    readLandingJob: null, silenceReaders: null, laneLiveness,
    cappedLanes: cappedLanes || undefined, unlandedDeps: unlandedDeps || undefined,
    bootRestoreSettled: bootSettled || undefined, machineId: machineId || undefined, bootCause: bootCause || undefined,
    // The machine catalog seam. `undefined` = the production board catalog; `null` = a
    // single-machine install; a plain object = a test fleet.
    catalog,
  });
}

function ledgerRows(w) {
  return w.db.prepare("SELECT * FROM program_events WHERE kind = 'program.ledger' ORDER BY id ASC").all()
    .map((row) => ({ ...row, payload: JSON.parse(row.payload_json) }));
}

/** A lane row as the store's own reader hands it to `listLanes` (placement parsed, ended parsed). */
function laneById(w, ticketId) {
  return w.db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(ticketId);
}

/**
 * The git seam (`laneUnlandedWork`'s `{git, landingView}` deps): a branch `ahead` commits ahead of
 * `target` with `tip` at its head, and an EMPTY landing queue — so nothing carries the tip.
 */
function gitSeam({ ahead = 2, tip = 'a1b2c3d4e5f6', target = 'main', jobs = [] } = {}) {
  return {
    git: { aheadOf: async () => ({ ahead, tip }) },
    landingView: async () => ({ target, jobs }),
  };
}

/** A lane with a git PLACEMENT (`{kind:'git', path, branch}`, exactly lib/program/lane-workspace.js). */
function gitLane(branch = 'conv-composer-lane-1') {
  return { placementJson: { workspace: { kind: 'git', path: `/wt/${branch}`, branch } } };
}

// --- A lane CTM could not bring back ---------------------------------------------------------

test('an absent lane whose resume was capped or failed is `lane_gone` — and never before settle', () => {
  const lane = { ctmSessionId: 'sess-1', ended: null, machineId: null };
  const base = { lane, stage: { stage: 'idle', action: null }, latestReport: null, at: T0, silenceSinceMs: T0 - 5 * MIN };
  // Two failure modes, both after the boot's restore settled.
  assert.deepEqual(
    decideLaneSilence({ ...base, liveness: 'absent', bootSettled: true, resumeCapped: true }),
    { action: 'none', reason: 'lane_gone', silenceMs: 5 * MIN },
    'a capped resume on an absent local lane is `lane_gone`',
  );
  assert.equal(
    decideLaneSilence({ ...base, liveness: { state: 'absent' }, bootSettled: true, resumeFailed: true }).reason,
    'lane_gone', 'a FAILED resume is the same fact (the raw liveness verdict object is accepted too)',
  );
  // Nothing is gone before the boot's restore head settles — the same inputs, no settle.
  assert.notEqual(
    decideLaneSilence({ ...base, liveness: 'absent', bootSettled: false, resumeCapped: true }).reason,
    'lane_gone', 'before settle the lane is not called gone',
  );
  // A parked/deferred lane (the other RESUMABLE_STATES) is not gone, and neither is a live one.
  assert.notEqual(decideLaneSilence({ ...base, liveness: 'parked', bootSettled: true, resumeCapped: true }).reason, 'lane_gone');
  assert.notEqual(decideLaneSilence({ ...base, liveness: 'live', bootSettled: true, resumeFailed: true }).reason, 'lane_gone');
  // An ENDED lane and a REMOTE lane answer their own reason first (this path is for a local, non-ended lane).
  assert.equal(decideLaneSilence({ ...base, lane: { ...lane, ended: { at: iso(T0) } }, liveness: 'absent', bootSettled: true, resumeCapped: true }).reason, 'ended');
  assert.equal(decideLaneSilence({ ...base, lane: { ...lane, machineId: 'box-b' }, liveness: 'absent', bootSettled: true, resumeCapped: true }).reason, 'remote');

  // The row itself: needs_em, the reason, and the slug names it.
  const row = ledgerRowFor(
    { ticketId: 'lane_9', slug: 'lane-nine', stallCount: 0 },
    [], { lane_gone: { since: iso(T0 - 3 * MIN) } }, T0,
  );
  assert.equal(row.reason, 'lane_gone');
  assert.equal(row.needs_em, true, 'the EM is paged');
  assert.equal(row.slug, 'lane-nine', 'the row names the lane by slug');
  assert.equal(row.since, iso(T0 - 3 * MIN));
  assert.equal(row.ticket_id, 'lane_9');
});

test('the tick reads the resume step\'s cap — lane_gone pushes, and outranks every older fact', async () => {
  const w = world({ laneCount: 1 });
  const lane = w.tickets[0];
  // A fact the pre-change tick would have used: an unverifiable `ready` report.
  await recordReport({ ctmSessionId: lane.sessionId, state: 'ready', summary: 'handed in', waiting_on: null, question: null },
    { db: w.db, mutate: w.mutate, now: () => new Date(T0 - 60 * MIN) });
  const clock = { t: T0 };
  const router = makeRouter(w, { clock });
  const tick = tickFor(w, {
    clock, router,
    laneLiveness: () => ({ state: 'absent' }),
    cappedLanes: () => [lane.ticketId],
    bootSettled: () => true,
  });
  assert.deepEqual(await tick.tickOnce(), { programs: 1, rows: 1, pushes: 1 }, 'a lane CTM could not restart is a wake');
  const row = ledgerRows(w)[0];
  assert.equal(row.payload.reason, 'needs_em');
  assert.equal(row.payload.lanes.length, 1);
  assert.equal(row.payload.lanes[0].reason, 'lane_gone', 'lane_gone outranks the unverified_ready beside it');
  assert.equal(row.payload.lanes[0].needs_em, true);
  assert.equal(row.payload.lanes[0].slug, lane.slug);
  assert.equal(row.payload.needs_em_count, 1);
});

test('with the flag off the tick is the pre-change tick — no lane_gone fact at all', async () => {
  const w = world({ laneCount: 1 });
  const lane = w.tickets[0];
  await recordReport({ ctmSessionId: lane.sessionId, state: 'ready', summary: 'handed in', waiting_on: null, question: null },
    { db: w.db, mutate: w.mutate, now: () => new Date(T0 - 60 * MIN) });
  const clock = { t: T0 };
  const tick = tickFor(w, {
    clock, router: makeRouter(w, { clock }), env: { CTM_LEDGER_LANE_GONE: '0' },
    laneLiveness: () => ({ state: 'absent' }), cappedLanes: () => [lane.ticketId], bootSettled: () => true,
  });
  await tick.tickOnce();
  assert.equal(ledgerRows(w)[0].payload.lanes[0].reason, 'unverified_ready', 'the pre-change reason stands');
});

// --- Commits on a branch that nobody carried -------------------------------------------------

test('the fact filter is — not live, or stage ready/ended', async () => {
  const lane = { ticketId: 'tk_1' };
  assert.equal(wantsUnlandedWork(lane, { livenessState: 'live', stage: { stage: 'working' } }), false, 'a live, working lane is not reported');
  assert.equal(wantsUnlandedWork(lane, { livenessState: 'absent', stage: { stage: 'working' } }), true, 'a dead session is');
  assert.equal(wantsUnlandedWork(lane, { livenessState: 'parked', stage: null }), true, 'parked is not live');
  assert.equal(wantsUnlandedWork(lane, { livenessState: 'live', stage: { stage: 'person', action: 'review' } }), true, 'a handed-in lane is');
  assert.equal(wantsUnlandedWork(lane, { livenessState: 'live', stage: { stage: 'ended' } }), true, 'an ended lane is');
  assert.equal(wantsUnlandedWork(null, { livenessState: 'absent' }), false);
  // The rule: "cannot check" is never a row.
  assert.equal(await unlandedWorkFactFor({ ticketId: 'tk_1' }, { livenessState: 'absent', deps: gitSeam() }), null, 'no worktree → checked:false → no fact');
  assert.equal(await unlandedWorkFactFor(lane, { livenessState: 'live', stage: { stage: 'working' }, deps: gitSeam() }), null, 'a live lane is filtered before the read');
});

test('a tip ahead of its target with no carrying job is a fact naming branch, tip and ahead', async () => {
  const lane = {
    ticketId: 'tk_1', slug: 'lane-one', repoRoot: '/repo',
    placement: { workspace: { kind: 'git', path: '/wt/b1', branch: 'conv-x' } },
  };
  const fact = await unlandedWorkFactFor(lane, { livenessState: 'absent', stage: { stage: 'working' }, deps: gitSeam({ ahead: 3, tip: 'deadbeef' }) });
  assert.deepEqual(fact, { branch: 'conv-x', tip: 'deadbeef', target: 'main', ahead: 3 });
  // A carrying job (the tip is on its way) is NOT unlanded work; neither is a zero-ahead branch.
  const carried = gitSeam({ ahead: 3, tip: 'deadbeef', jobs: [{ id: 'job_1', branch: 'conv-x', tip: 'deadbeef', state: 'queued' }] });
  assert.equal(await unlandedWorkFactFor(lane, { livenessState: 'absent', deps: carried }), null, 'a queued job carrying the tip is not unlanded work');
  const landed = gitSeam({ ahead: 3, tip: 'deadbeef', jobs: [{ id: 'job_2', branch: 'conv-x', tip: 'deadbeef', state: 'landed' }] });
  assert.equal(await unlandedWorkFactFor(lane, { livenessState: 'absent', deps: landed }), null, 'a landed job carrying the tip is not either');
  const otherJob = gitSeam({ ahead: 3, tip: 'deadbeef', jobs: [{ id: 'job_3', branch: 'conv-x', tip: 'other-tip', state: 'queued' }] });
  assert.ok(await unlandedWorkFactFor(lane, { livenessState: 'absent', deps: otherJob }), 'a job for ANOTHER tip does not carry this one');
  assert.equal(await unlandedWorkFactFor(lane, { livenessState: 'absent', deps: gitSeam({ ahead: 0 }) }), null, 'nothing ahead is nothing to land');
});

test('the tick reports unlanded_work naming slug/branch/tip, rides on the ladder, and stops when the tip lands', async () => {
  const w = world({ laneCount: 2, lane: (index) => (index === 0 ? gitLane('conv-x') : {}) });
  const wl = w.tickets[0];
  const plain = w.tickets[1];
  // Lane 1 is dead (so "session is not live" holds) with a branch 2 ahead; lane 2 is quiet.
  await recordReport({ ctmSessionId: wl.sessionId, state: 'progress', summary: 'working', waiting_on: null, question: null },
    { db: w.db, mutate: w.mutate, now: () => new Date(T0 - 30 * MIN) });
  const clock = { t: T0 };
  const router = makeRouter(w, { clock });
  const seam = gitSeam({ ahead: 2, tip: 'cafebabe' });
  const tick = tickFor(w, { clock, router, laneLiveness: (id) => ({ state: String(id) === wl.sessionId ? 'absent' : 'live' }), unlandedDeps: seam });

  assert.deepEqual(await tick.tickOnce(), { programs: 1, rows: 1, pushes: 1 }, 'the first tick is the wake');
  const first = ledgerRows(w)[0];
  assert.equal(first.payload.reason, 'needs_em');
  const reported = first.payload.lanes.filter((row) => row.reason === 'unlanded_work');
  assert.equal(reported.length, 1, 'only the lane with unlanded work carries the reason');
  assert.deepEqual(
    { slug: reported[0].slug, branch: reported[0].branch, tip: reported[0].tip, ahead: reported[0].ahead, target: reported[0].target },
    { slug: wl.slug, branch: 'conv-x', tip: 'cafebabe', ahead: 2, target: 'main' },
    'the row names slug, branch, tip and ahead',
  );
  assert.equal(reported[0].needs_em, true);
  assert.equal(reported[0].since, null, 'the fact has no episode start — its identity is the standing condition');
  assert.equal(plain.ticketId !== wl.ticketId, true);

  // The SAME condition one tick later is the SAME fact key: it rides (the ladder), never re-pushes.
  clock.t += 15 * MIN;
  assert.deepEqual(await tick.tickOnce(), { programs: 1, rows: 1, pushes: 0 }, 'an unchanged unlanded branch does not wake');
  assert.equal(ledgerRows(w)[1].payload.reason, 'needs_em_known');
  assert.equal(ledgerRows(w)[1].payload.lanes.filter((row) => row.reason === 'unlanded_work').length, 1);

  // …and once the tip LANDS (ahead 0), the reason is gone: the fact clears rather than ageing out.
  seam.git.aheadOf = async () => ({ ahead: 0, tip: 'cafebabe' });
  clock.t += 15 * MIN;
  await tick.tickOnce();
  const third = ledgerRows(w)[2];
  assert.equal(third.payload.lanes.some((row) => row.reason === 'unlanded_work'), false, 'a landed tip stops the fact');
});

test('an ENDED lane inside the 7-day window still reports, and drops out of it after', async () => {
  const w = world({ laneCount: 1, lane: () => gitLane('conv-ended') });
  const lane = w.tickets[0];
  w.mutate('programLaneUpdate', { ticketId: lane.ticketId, endedJson: JSON.stringify({ outcome: 'stopped', at: iso(T0 - 60 * MIN) }), updatedAt: iso(T0 - 60 * MIN) });
  // An ended lane carries no live session — the reader's own filter — so the git read is all that is needed.
  const entries = await unlandedFactsFor(
    [{ ...lane, ended: { outcome: 'stopped', at: iso(T0 - 60 * MIN) }, repoRoot: '/repo', placement: { workspace: { kind: 'git', path: '/wt/x', branch: 'conv-ended' } } }],
    { latestReports: () => [], laneLiveness: () => null, deps: gitSeam({ ahead: 1, tip: 'feedface' }) },
  );
  assert.equal(entries.length, 1, 'an ended lane with unlanded work still reports');
  assert.equal(entries[0].fact.tip, 'feedface');
  // The window itself: the constant and the reader agree, and a 8-day-old end is outside it.
  assert.equal(UNLANDED_ENDED_WINDOW_MS, 7 * 24 * 60 * 60 * 1000);
  assert.equal(laneEndedMs({ ended: { at: iso(T0 - 60 * MIN) } }), T0 - 60 * MIN);
  assert.equal(laneEndedMs({ ended: { at: iso(T0 - 8 * 24 * 60 * MIN) } }) >= T0 - UNLANDED_ENDED_WINDOW_MS, false, '8 days is outside');
  assert.equal(laneEndedMs({ ended: null }), null);
  // The real tick reads the window off the lane row it listed.
  const clock = { t: T0 };
  const tick = tickFor(w, { clock, router: makeRouter(w, { clock }), unlandedDeps: gitSeam({ ahead: 1, tip: 'feedface' }) });
  await tick.tickOnce();
  const row = ledgerRows(w)[0].payload.lanes.find((r) => r.ticket_id === lane.ticketId);
  assert.equal(row.reason, 'unlanded_work');
  assert.equal(row.since, null);
  // The row's raw stage still carries the store's `ended` (already asserted above).
  assert.ok(laneById(w, lane.ticketId).ended_json, 'the fixture really ended the lane');
});

// --- A lane on a machine the catalog does not know -------------------------------------------

/** The catalog `laneMachineUnknown` asks (lib/program/lane-machine.js): `box-known` is in the fleet,
 *  every other non-empty id is not. The `isLocalOwnerId`/`hasEnabledMachines` pair is the module's
 *  own duck-typed surface, so a plain object is a faithful stand-in for lib/remote-machine-catalog.js. */
function machineCatalog() {
  return {
    hasEnabledMachines: () => true,
    isLocalOwnerId: () => false,
    findMachine: (id) => (String(id) === 'box-known' ? { instanceId: 'box-known' } : null),
  };
}

test('an id the catalog does not know is `lane_machine_unknown`; empty and known ids carry no fact', async () => {
  const w = world({
    laneCount: 3,
    lane: (index) => ({ machineId: ['box-unknown', '', 'box-known'][index] }),
  });
  const clock = { t: T0 };
  const tick = tickFor(w, { clock, router: makeRouter(w, { clock }), catalog: machineCatalog() });
  assert.deepEqual(await tick.tickOnce(), { programs: 1, rows: 1, pushes: 1 }, 'an unplaceable lane is a wake');

  const payload = ledgerRows(w)[0].payload;
  assert.equal(payload.reason, 'needs_em');
  assert.equal(payload.needs_em_count, 1, 'only the unplaceable lane needs the EM');
  const bySlug = Object.fromEntries(payload.lanes.map((row) => [row.slug, row]));
  assert.equal(bySlug['lane-1'].reason, 'lane_machine_unknown', 'the catalog does not know box-unknown');
  assert.equal(bySlug['lane-1'].needs_em, true, 'the EM is told, named by slug');
  assert.equal(bySlug['lane-1'].slug, 'lane-1');
  assert.equal(bySlug['lane-1'].since, null, 'names no episode start — the fact is the standing identity');
  assert.equal(bySlug['lane-2'].reason, null, "'' = this machine (or no machine) — never unknown");
  assert.equal(bySlug['lane-3'].reason, null, 'a catalog-known machine is not unknown');
  assert.equal(bySlug['lane-2'].needs_em, false);
  assert.equal(bySlug['lane-3'].needs_em, false);
});

test('no catalog (single-machine install) or the flag off means the fact is never asked', async () => {
  // No catalog at all: even an unplaceable id carries NO fact — the pre-change world, byte for byte.
  const bare = world({ laneCount: 1, lane: () => ({ machineId: 'box-unknown' }) });
  const bareClock = { t: T0 };
  const bareTick = tickFor(bare, { clock: bareClock, router: makeRouter(bare, { clock: bareClock }), catalog: null });
  await bareTick.tickOnce();
  assert.equal(ledgerRows(bare)[0].payload.lanes[0].reason, null, 'no catalog = no claim');

  // CTM_LEDGER_LANE_GONE off: the catalog is never even consulted (the caller passes null).
  const off = world({ laneCount: 1, lane: () => ({ machineId: 'box-unknown' }) });
  const offClock = { t: T0 };
  const offTick = tickFor(off, {
    clock: offClock, router: makeRouter(off, { clock: offClock }),
    env: { CTM_LEDGER_LANE_GONE: '0' }, catalog: machineCatalog(),
  });
  await offTick.tickOnce();
  const offRow = ledgerRows(off)[0].payload.lanes[0];
  assert.equal(offRow.reason, null, 'flag off: the identity fact is not asked');
  assert.equal(offRow.needs_em, false);
});

// --- The one-shot machine_restarted row -----------------------------------------------------

test('bootLaneState is gone | adopted | resumed', () => {
  assert.deepEqual([...BOOT_LANE_STATES], ['resumed', 'adopted', 'gone']);
  assert.equal(bootLaneState({ ticketId: 'tk_1' }, { capped: new Set(['tk_1']) }), 'gone', 'past the cap');
  assert.equal(bootLaneState({ ticketId: 'tk_1', modelChoice: { source: 'adopted' } }, { capped: [] }), 'adopted', 'the session survived the restart');
  assert.equal(bootLaneState({ ticketId: 'tk_1' }, {}), 'resumed', 'CTM woke it');
  // The payload is closed over the same three words — an unknown state degrades to `resumed`.
  const payload = machineRestartedPayload({ startedBecause: { kind: 'api-restart', restartId: 'r_1' }, at: T0, lanes: [{ ticket_id: 'tk_1', slug: 'l1', state: 'nonsense' }] });
  assert.equal(payload.reason, 'machine_restarted');
  assert.deepEqual(payload.started_because, { kind: 'api-restart' }, 'the boot cause rides the row');
  assert.equal(payload.lanes[0].state, 'resumed');
  assert.equal(machineRestartedPayload({ at: T0 }).started_because.kind, 'unknown', 'no cause reads `unknown`');
  // The box's display name is OPTIONAL — carried when the producer resolves one, omitted
  // (never `''`) when it does not, so the row stays byte-compatible for an unwired producer.
  assert.equal('machine' in payload, false, 'no machine passed -> the field is omitted');
  assert.equal(machineRestartedPayload({ at: T0, machine: 'box-a' }).machine, 'box-a', 'a box name rides the row');
});

test('exactly one row per program that has a non-ended lane ON THIS BOX', async () => {
  const w = world({
    laneCount: 3,
    lane: (index) => {
      if (index === 1) return { machineId: 'box-b' };            // another box: not ours
      if (index === 2) return { modelChoice: { source: 'adopted' } };
      return {};
    },
  });
  const clock = { t: T0 };
  const tick = tickFor(w, {
    clock, router: makeRouter(w, { clock }), machineId: 'box-a', bootCause: { kind: 'manager_restart' },
  });
  const done = await tick.bootPassOnce();
  assert.deepEqual(done, { programs: 1, rows: 1 }, 'exactly one row for the one program');
  const rows = w.db.prepare("SELECT payload_json FROM program_events WHERE kind = 'program.ledger'").all();
  assert.equal(rows.length, 1, 'ONE row, not one per lane');
  const payload = JSON.parse(rows[0].payload_json);
  assert.equal(payload.reason, 'machine_restarted');
  assert.deepEqual(payload.started_because, { kind: 'manager_restart' });
  assert.equal(payload.lane_count, 2, 'the remote lane is not this box\'s');
  assert.deepEqual(
    payload.lanes.map((lane) => lane.state).sort(),
    ['adopted', 'resumed'],
  );
  assert.deepEqual(payload.lanes.map((lane) => lane.slug).sort(), [w.tickets[0].slug, w.tickets[2].slug].sort());
  assert.equal(payload.tick_ms > 0, true, 'the row carries the beat it would have had on the loop');
  // …and the tick's own pass (the 15-minute loop) writes NO machine_restarted row: the boot row is
  // one-shot, never a per-tick fact.
  await tick.tickOnce();
  const after = w.db.prepare("SELECT payload_json FROM program_events WHERE kind = 'program.ledger'").all()
    .map((r) => JSON.parse(r.payload_json)).filter((p) => p.reason === 'machine_restarted');
  assert.equal(after.length, 1, 'the loop never re-writes it');
});

test('a program with only remote lanes writes nothing; a capped lane reports `gone`', async () => {
  const remote = world({ laneCount: 1, lane: () => ({ machineId: 'box-b' }) });
  const clock = { t: T0 };
  assert.equal(await machineRestartedRowFor(programRow(remote), {
    listLanes: () => remote.db.prepare('SELECT * FROM program_lanes').all()
      .map((row) => ({ ticketId: row.ticket_id, slug: row.slug, ended: null, machineId: row.machine_id })),
    machineId: () => 'box-a', bootCause: () => ({ kind: 'crash' }), cappedLanes: () => [],
    router: { enqueue: async () => 1 }, at: T0,
  }), null, 'not one lane of this program is on this box — no row');

  const local = world({ laneCount: 1 });
  const laneRow = local.db.prepare('SELECT * FROM program_lanes').all()
    .map((row) => ({ ticketId: row.ticket_id, slug: row.slug, ended: null, machineId: row.machine_id }));
  const row = await machineRestartedRowFor(programRow(local), {
    listLanes: () => laneRow, machineId: () => 'box-a', bootCause: () => ({ kind: 'crash' }),
    cappedLanes: () => [laneRow[0].ticketId], router: { enqueue: async () => 7 }, at: T0,
  });
  assert.equal(row, 7, 'the enqueued id is returned');
});

// --- The boot pass' own clock -----------------------------------------------------------------

/** A deterministic timer queue: `advance()` runs the earliest scheduled callback at its virtual time. */
function fakeTimers(startMs) {
  let t = startMs;
  const queue = [];
  return {
    now: () => t,
    setTimer: (fn, ms) => { const handle = { fn, at: t + Math.max(0, Number(ms) || 0) }; queue.push(handle); return handle; },
    clearTimer: (handle) => { const index = queue.indexOf(handle); if (index >= 0) queue.splice(index, 1); },
    pending: () => queue.length,
    advance() {
      if (!queue.length) return null;
      queue.sort((a, b) => a.at - b.at);
      const handle = queue.shift();
      t = handle.at;
      handle.fn();
      return t;
    },
  };
}

test('the boot pass runs ONCE, 60 s after restore settles, on its own clock', async () => {
  assert.equal(BOOT_LEDGER_PASS_DELAY_MS, 60_000);
  const timers = fakeTimers(0);
  const ran = [];
  let settled = false;
  const pass = startBootLedgerPass({
    runOnce: () => { ran.push(timers.now()); },
    bootRestoreSettled: () => settled,
    now: timers.now, setTimer: timers.setTimer, clearTimer: timers.clearTimer,
  });
  // The restore is still running: the pass polls and does NOT fire.
  assert.equal(timers.advance(), 5_000, 'the first poll is at +5 s');
  assert.equal(ran.length, 0);
  assert.equal(timers.advance(), 10_000, 'still settling');
  assert.equal(ran.length, 0);
  // The restore settles at +15 s: the clock starts there and the pass fires 60 s later — never sooner.
  settled = true;
  assert.equal(timers.advance(), 15_000, 'the poll that observes the settle');
  assert.deepEqual(ran, [], 'settle alone does not run the pass');
  assert.equal(timers.advance(), 75_000, 'settle + the 60 s delay');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ran, [75_000], 'exactly one run, 60 s after settle');
  // It is one-shot: nothing is left scheduled, and another advance is a no-op.
  assert.equal(timers.pending(), 0);
  assert.equal(timers.advance(), null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ran.length, 1, 'never a second run');
  pass.stop();
});

test('stopping before the delay fires means it never runs — and CTM_PROGRAM_LEDGER_MS is not its clock', async () => {
  const timers = fakeTimers(0);
  const ran = [];
  const pass = startBootLedgerPass({
    runOnce: () => ran.push(1), bootRestoreSettled: () => true,
    now: timers.now, setTimer: timers.setTimer, clearTimer: timers.clearTimer,
  });
  pass.stop();
  assert.equal(timers.pending(), 0, 'the timer is cleared');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ran, [], 'a stopped pass never runs');
  assert.doesNotThrow(() => startBootLedgerPass({}).stop(), 'no runOnce → an inert stop');
  // The delay is the module's own constant, not the ledger's cadence: a caller cannot move it with the
  // beat flag, because the pass never reads it.
  const slow = fakeTimers(0);
  let firedAt = null;
  const beat = Number(process.env.CTM_PROGRAM_LEDGER_MS || 0);
  assert.equal(beat, 0, 'this test asserts the pass is independent of an env beat it never reads');
  const second = startBootLedgerPass({
    runOnce: () => { firedAt = slow.now(); }, bootRestoreSettled: () => true,
    now: slow.now, setTimer: slow.setTimer, clearTimer: slow.clearTimer,
  });
  assert.equal(slow.advance(), 5_000);
  assert.equal(slow.advance(), 65_000, 'settle is immediate here: 5 s poll + 60 s delay');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(firedAt, 65_000);
  second.stop();
  assert.equal(LANE_SILENT_NUDGE_MS, 20 * 60_000, 'the module\'s other constant is untouched');
});
