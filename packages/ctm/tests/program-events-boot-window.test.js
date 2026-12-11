'use strict';

// @test-inputs: ../lib/boot-restore-state.js ../lib/program/events.js ../lib/program/events-wiring.js ../lib/program/lane-liveness.js ../lib/program/lane-wake.js ../lib/program/ask-undeliverable.js ../lib/program/stage.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/env-flags.js ../lib/program/events/

// The events relay's terminal branch during CTM's boot window. A `lane.message` can be settled
// `target_gone`/`not_in_map` before the session host adopts the lane's session, in which case the
// instruction is lost. The boot-restore guard makes that verdict a RETRY until the restore head has
// finished.
//
//   held   a `lane.message` claimed while bootRestoreSettled() is false and the target absent stays
//          pending with last_error='boot_restore_pending', and is delivered once the target appears.
//   closed after settle, the same case settles target_gone/not_in_map exactly as today.
//   flag   CTM_BOOT_RESTORE_GUARD=0 restores the old (immediate target_gone) behaviour.
//
// TIER: unit. The relay is the real createEventRouter over an in-memory better-sqlite3 program store,
// with injected sessionAlive/isIdle maps and an injected clock — exactly the harness
// tests/program-events-relay.test.js uses. No port, no real session.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createEventRouter } = require('../lib/program/events');
const { createLaneOf } = require('../lib/program/events-wiring');
const { laneLiveness } = require('../lib/program/lane-liveness');
const bootRestore = require('../lib/boot-restore-state');

const EM = 'sess-em';
const T0 = 1_000_000;

const OPEN_DBS = [];
test.after(() => { for (const db of OPEN_DBS) db.close(); });

// --- fixtures (copied from tests/program-events-relay.test.js) -----------------------------------

function world({ laneSessionId = 'sess-tl-1', waitingOn = null, programOverrides = {} } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-05T00:00:00.000Z', ...programOverrides,
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane-one', title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: laneSessionId,
    waitingOnJson: waitingOn ? JSON.stringify(waitingOn) : null, createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  mutate('programMemberUpsert', {
    ctmSessionId: laneSessionId, programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  return { db, store, mutate, programId, ticketId, laneSessionId };
}

function fakeClock(t = T0) {
  const clock = { t };
  clock.now = () => clock.t;
  clock.advance = (ms) => { clock.t += ms; return clock.t; };
  return clock;
}

function makeRouter({
  db, mutate, clock, sessionAlive = () => true, isIdle = () => true, readLandingJob = null,
  noteLaneApproval = null, readGrant = null, submit, laneOf = null, laneLiveness: liveness = null,
  wakeSession = null, sessionStatus = null, laneWakeEnabled, machineOf = null,
} = {}) {
  const calls = [];
  const router = createEventRouter({
    store: mutate,
    db,
    now: clock.now,
    sessionAlive,
    isIdle,
    readLandingJob,
    noteLaneApproval,
    readGrant,
    ...(laneOf ? { laneOf } : {}),
    ...(liveness ? { laneLiveness: liveness } : {}),
    ...(wakeSession ? { wakeSession } : {}),
    ...(sessionStatus ? { sessionStatus } : {}),
    ...(machineOf ? { machineOf } : {}),
    ...(laneWakeEnabled === undefined ? {} : { laneWakeEnabled }),
    submit: submit
      ? async (args) => { calls.push(args); return submit(args, calls.length); }
      : async (args) => { calls.push(args); return { ok: true }; },
  });
  return { router, calls };
}

function eventRows(db, where = '', params = []) {
  return db.prepare(`SELECT * FROM program_events ${where} ORDER BY id ASC`).all(...params);
}

/** The parker's / restore placeholder's record (lib/session-park.js:663-666, server/parts/53-restore-task.js:167-200). */
function parkedSession(id, { at = T0 - 60_000, reason = 'rss-budget', lifecycle = 'parked' } = {}) {
  return {
    id, status: 'active', ptyProcess: null, _restoreDeferred: true, _lifecycleState: lifecycle,
    _parkedAt: at, _parkReason: reason,
  };
}

/** The live half of the same record: a woken lane has a pty and no deferral. */
function liveSession(id) {
  return { id, status: 'active', ptyProcess: {}, _restoreDeferred: false, _lifecycleState: 'active' };
}

function laneRouter({
  db, mutate, clock, sessions, submit = null, wakeSession = null, sessionAlive = null, laneWakeEnabled,
  machineOf = null,
}) {
  const wakeCalls = [];
  const { router, calls } = makeRouter({
    db, mutate, clock,
    laneOf: createLaneOf(() => db),
    laneLiveness: (id) => laneLiveness(sessions[id]),
    sessionStatus: (id) => (sessions[id] ? String(sessions[id].status || '') : null),
    sessionAlive: sessionAlive || ((id) => {
      const session = sessions[id];
      return Boolean(session) && session.status !== 'exited' && session.status !== 'closed';
    }),
    isIdle: (id) => Boolean(sessions[id] && sessions[id].ptyProcess),
    wakeSession: wakeSession || (async (id, opts) => { wakeCalls.push({ id, opts }); return true; }),
    ...(machineOf ? { machineOf } : {}),
    ...(laneWakeEnabled === undefined ? {} : { laneWakeEnabled }),
    ...(submit ? { submit } : {}),
  });
  return { router, calls, wakeCalls };
}

function enqueueLaneMessage(w, text, extra = {}) {
  return w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message',
    payloadJson: JSON.stringify({ text }), nextRetryAtMs: 0, createdAtMs: 0, ...extra,
  });
}

async function withFlag(value, fn) {
  const previous = process.env.CTM_BOOT_RESTORE_GUARD;
  if (value === undefined) delete process.env.CTM_BOOT_RESTORE_GUARD;
  else process.env.CTM_BOOT_RESTORE_GUARD = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.CTM_BOOT_RESTORE_GUARD;
    else process.env.CTM_BOOT_RESTORE_GUARD = previous;
  }
}

// --- boot-window tests ----------------------------------------------------------------------------------

test('a lane.message claimed while the boot window is open and the target absent is held pending, then delivered', async () => {
  let t = T0;
  bootRestore._resetForTest({ now: () => t });
  assert.equal(bootRestore.bootRestoreSettled(), false, 'window open: the head has not reported');

  const w = world();
  const clock = fakeClock();
  const sessions = {}; // the lane's session is not in the map yet — the boot is still restoring it
  const { router, calls } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions });
  enqueueLaneMessage(w, 'GO: run the gate');

  const first = await router.drainOnce({ owner: 'a' });
  assert.equal(first.gone, 0, 'nothing is settled target_gone while the restore window is open');
  assert.equal(first.pending, 1, 'the row is held pending');
  assert.equal(calls.length, 0, 'nothing is typed into a target that is not there yet');
  let row = eventRows(w.db)[0];
  assert.equal(row.state, 'pending');
  assert.equal(row.last_error, 'boot_restore_pending');

  // The restore finished adopting the lane: the session appears under the same ctm session id.
  sessions[w.laneSessionId] = liveSession(w.laneSessionId);
  clock.t = row.next_retry_at_ms;
  const second = await router.drainOnce({ owner: 'a' });
  assert.equal(second.delivered, 1, 'the held instruction is delivered once the target appears');
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /GO: run the gate/);
  row = eventRows(w.db)[0];
  assert.equal(row.state, 'delivered');
});

test('after the window closes the same case settles target_gone/not_in_map exactly as today', async () => {
  // Close the window the head way (the restore head reported done).
  bootRestore._resetForTest({ now: () => T0 });
  bootRestore.markBootRestoreHeadDone();

  const w = world();
  const clock = fakeClock();
  const sessions = {};
  const { router, calls } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions });
  enqueueLaneMessage(w, 'go');

  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(summary.gone, 1);
  assert.equal(summary.pending, 0);
  assert.equal(calls.length, 0, 'a gone target is never typed into');
  const rows = eventRows(w.db).filter((r) => r.state === 'target_gone' && r.kind !== 'lane.unreachable');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].last_error, 'not_in_map');
});

test('the window also closes on the BOOT_RESTORE_SETTLE_MAX_MS ceiling (injected clock), restoring target_gone', async () => {
  let t = T0;
  bootRestore._resetForTest({ now: () => t });

  const w = world();
  const clock = fakeClock();
  const sessions = {};
  const { router } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions });

  // First tick inside the window: held.
  enqueueLaneMessage(w, 'go');
  const held = await router.drainOnce({ owner: 'a' });
  assert.equal(held.pending, 1);
  assert.equal(eventRows(w.db)[0].last_error, 'boot_restore_pending');

  // The head never reports; the ceiling elapses. The next tick settles today's verdict.
  t = T0 + bootRestore.BOOT_RESTORE_SETTLE_MAX_MS;
  assert.equal(bootRestore.bootRestoreSettled(), true);
  clock.t = eventRows(w.db)[0].next_retry_at_ms;
  const gone = await router.drainOnce({ owner: 'a' });
  assert.equal(gone.gone, 1);
  assert.equal(eventRows(w.db)[0].state, 'target_gone');
  assert.equal(eventRows(w.db)[0].last_error, 'not_in_map');
});

test('flag: CTM_BOOT_RESTORE_GUARD=0 restores the old behaviour (target_gone on the first tick)', async () => {
  await withFlag('0', async () => {
    bootRestore._resetForTest({ now: () => T0 }); // head never reports; window would be open with the flag on
    assert.equal(bootRestore.bootRestoreSettled(), true, 'flag off => the window does not exist');

    const w = world();
    const clock = fakeClock();
    const sessions = {};
    const { router } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions });
    enqueueLaneMessage(w, 'go');

    const summary = await router.drainOnce({ owner: 'a' });
    assert.equal(summary.gone, 1, 'flag off: the row settles gone immediately, as before the guard');
    assert.equal(summary.pending, 0);
    assert.equal(eventRows(w.db)[0].state, 'target_gone');
    assert.equal(eventRows(w.db)[0].last_error, 'not_in_map');
  });
});

test('the boot window does not change a live target: the window open does not hold a deliverable row', async () => {
  bootRestore._resetForTest({ now: () => T0 });
  assert.equal(bootRestore.bootRestoreSettled(), false);

  const w = world();
  const clock = fakeClock();
  const sessions = { [w.laneSessionId]: liveSession(w.laneSessionId) };
  const { router, calls } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions });
  enqueueLaneMessage(w, 'hello');

  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(summary.delivered, 1, 'a live, idle target is delivered to normally during boot');
  assert.equal(calls.length, 1);
  assert.equal(eventRows(w.db)[0].state, 'delivered');
});
