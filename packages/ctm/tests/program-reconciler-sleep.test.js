'use strict';

// @test-inputs: ../lib/program/reconcile.js ../lib/program/program-ops.js ../lib/program/peer-handlers.js ../lib/program/peer-transport.js ../lib/program/pool-flag.js ../lib/storage/program-store.js ../lib/storage/program-peer-store.js ../lib/migrations/v64-program-store.js ../lib/migrations/v66-program-peer.js

// The META case the
// whole saga exists for — the sleeping laptop.
//
// The shape: an EM on machine A adopts a session that lives on machine B, and B stops answering mid
// adopt. Two endings, both asserted here over SIX SIMULATED HOURS of 60 s watchdog ticks:
//
//   * B stays asleep → nothing may be ended on silence before the window, and it closes the
//     window (10 failed attempts ACROSS at least 30 min) into One `join_failed` with `join_timeout` —
//     once, never twice, and never later (the announcement row is parked).
//   * B comes back inside the window → the next tick re-sends the SAME delivery id, the inbox makes
//     the resends one effect, and the lane is `active` with exactly ONE claim.
//
// Tier: unit — two in-memory program stores, a fake 60 s clock, the real op registry and the real store
// ops. Nothing here reads the wall clock, opens a port or spawns a process.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { startProgram, adoptSession, sessionExistsIn } = require('../lib/program/program-ops');
const { createProgramPeerHandlers } = require('../lib/program/peer-handlers');
const { registerProgramOps, sendToMachine } = require('../lib/program/peer-transport');
const { createReconciler, RECONCILE } = require('../lib/program/reconcile');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const INST_A = 'inst-home-a';
const INST_B = 'inst-box-b';
const EM = 'sess-em';
const TL = 'sess-tl';
const T0 = Date.parse('2026-11-10T00:00:00.000Z');
const MIN = 60_000;
const SECOND = 1_000;
/** The watchdog's own cadence (lib/program/watchdog.js#WATCHDOG.tickMs) — the loop it rides on. */
const TICK = 60 * SECOND;
/** "B stopped for a simulated 6 h": the whole span these tests tick across. */
const SIX_HOURS = 6 * 60 * MIN;

// --- harness (the same in-process pool as tests/program-reconciler.test.js, trimmed to what the meta
// case needs: no digest, no prune — only the home's join saga) ---------------------------------------

const clock = {
  t: T0,
  set(ms) { clock.t = ms; return clock.t; },
};

function openStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  db.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, title TEXT)');
  return { db, store };
}

function machine(instanceId, sessions = {}) {
  const { db, store } = openStore();
  const registry = new Map();
  registerProgramOps(
    { registerOp: (op, spec) => { registry.set(op, spec); } },
    {
      handlers: createProgramPeerHandlers({
        db,
        mutate: store.mutate,
        getSession: (id) => sessions[String(id)] || null,
        now: () => clock.t,
      }),
    },
  );
  return { instanceId, db, store, registry };
}

/** The pool: the machines a frame can reach, every frame ever sent, and the machines that are ASLEEP —
 *  a frame addressed to one of those is never delivered and the call expires (the box lane's deadline). */
const pool = {
  machines: new Map(),
  frames: [],
  asleep: new Set(),
};

function boxFor(callerInstanceId) {
  return {
    call: async ({ machine: target, callerSessionId, op, args }) => {
      pool.frames.push({ from: callerInstanceId, machine: target, callerSessionId, op, args, at: clock.t });
      const name = String(target || '');
      if (pool.asleep.has(name)) return { ok: false, error: { code: 'hub_unreachable', message: 'deadline' } };
      const peer = pool.machines.get(name);
      if (!peer) return { ok: false, error: { code: 'hub_unreachable', message: 'no link to that machine' } };
      const spec = peer.registry.get(op);
      if (!spec) return { ok: false, error: { code: 'op_unknown', message: `unknown op ${op}` } };
      try {
        const result = await spec.run(args, { machineInstanceId: callerInstanceId, callerSessionId, op, tier: spec.tier });
        return { ok: true, result };
      } catch (thrown) {
        return { ok: false, error: { code: (thrown && thrown.code) || 'op_failed', message: String((thrown && thrown.message) || thrown) } };
      }
    },
  };
}

function depsFor(a) {
  return {
    db: a.db,
    mutate: a.store.mutate,
    staffingDeps: { getSetting: () => null, listModelOptions: () => [] },
    now: () => new Date(clock.t),
    sessionExists: (id) => sessionExistsIn(a.db, id),
    selfInstanceId: INST_A,
    getMirrorSessionMachine: (id) => (String(id) === TL ? { machineInstanceId: INST_B, machineName: 'box-b', source: 'hello' } : null),
    mirrorRowFor: () => ({ status: 'live' }),
    directLinkFor: () => false,
    machineInPool: () => true,
    sendToMachine: (req) => sendToMachine(req, { hubBridgeBox: boxFor(a.instanceId) }),
  };
}

function homeReconciler(a) {
  return createReconciler({
    db: () => a.db,
    mutate: a.store.mutate,
    now: () => clock.t,
    selfInstanceId: a.instanceId,
    sendToMachine: (req) => sendToMachine(req, { hubBridgeBox: boxFor(a.instanceId) }),
    poolEnabled: () => true,
  });
}

function laneRow(db, ticketId) {
  return db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(ticketId);
}

function joinEvent(db) {
  return db.prepare("SELECT * FROM program_events WHERE kind = 'program.join' ORDER BY id ASC LIMIT 1").get();
}

function inboxRows(db) {
  return db.prepare('SELECT delivery_id, kind FROM program_inbox ORDER BY delivery_id ASC').all();
}

function claimRows(db) {
  return db.prepare('SELECT * FROM program_member_claims ORDER BY ctm_session_id ASC').all();
}

/** A program on A whose one lane's session (TL) lives on B, adopted while B is ASLEEP. */
async function adoptAcrossASleepingBox() {
  pool.machines.clear();
  pool.frames.length = 0;
  pool.asleep.clear();
  clock.set(T0);
  const b = machine(INST_B, { [TL]: { id: TL, _lifecycleState: 'live' } });
  const a = machine(INST_A, {});
  pool.machines.set(INST_B, b);
  pool.machines.set(INST_A, a);
  const started = await startProgram(
    { callerSessionId: EM, title: 'prog-sleep', charter: { repos: [{ root: '/repo/one' }] } },
    depsFor(a),
  );
  // B is asleep for the whole adopt: the join frame is never delivered and its call expires (the
  // "answer lost" shape — the one that leaves a lane 'joining' for the reconciler).
  pool.asleep.add(INST_B);
  const adopted = await adoptSession({
    callerSessionId: EM,
    program_id: started.program_id,
    ctm_session_id: TL,
    lane_slug: 'lane-x',
    lane_class: 'implementation',
    scope_md: 'the scope',
  }, depsFor(a));
  // `adoptFrames` is where the reconciler's own sends start: the adopt put exactly one frame on the
  // wire (its own join) and everything after it belongs to the reconciler.
  return { a, b, ticketId: adopted.ticket_id, joinState: adopted.join_state, adoptFrames: pool.frames.length };
}

/** Every 60 s tick from `from` to `to` inclusive; `each(t, summary)` may assert per tick. */
async function tickEveryMinute(home, from, to, each) {
  for (let t = from + TICK; t <= to; t += TICK) {
    clock.set(t);
    const summary = await home.reconcileHome();
    if (each) each(t, summary);
  }
}

// --- the meta case 1: B never comes back ------------------------------------------------------------

test('sleep: B is asleep for 6 h → "joining" for the whole window, then ONE join_failed/join_timeout', async () => {
  const { a, ticketId, adoptFrames } = await adoptAcrossASleepingBox();
  assert.equal(laneRow(a.db, ticketId).join_state, 'joining', 'the adopt left the saga open');

  const home = homeReconciler(a);
  const event = joinEvent(a.db);
  const firstId = `${INST_A}:join:${event.id}`;
  const windowCloses = T0 + RECONCILE.joinTimeoutMs;

  // Six hours of ticks. Nothing may end the lane on silence before the window, and exactly one tick —
  // the first at or after it — closes the saga.
  let failedAt = null;
  const early = [];
  const late = [];
  await tickEveryMinute(home, T0, T0 + SIX_HOURS, (t) => {
    const state = laneRow(a.db, ticketId).join_state;
    if (failedAt === null && state === 'join_failed') failedAt = t;
    if (failedAt === null && t < windowCloses) { if (state !== 'joining') early.push({ t, state }); return; }
    if (state !== 'join_failed') late.push({ t, state });
  });

  assert.deepEqual(early, [], 'not one tick inside the window ends the lane');
  assert.equal(failedAt !== null, true, 'the window does close');
  assert.ok(failedAt >= windowCloses, `the first failure is AT the window, not before (${(failedAt - T0) / MIN} min)`);
  assert.ok(failedAt - T0 < windowCloses + TICK, `…and within one tick of it (${(failedAt - T0) / MIN} min)`);
  assert.deepEqual(late, [], 'and it never comes back: one ending, not a flapping saga');

  // The ending itself: the compensating half with its own code.
  const lane = laneRow(a.db, ticketId);
  assert.equal(lane.join_state, 'join_failed');
  const ended = JSON.parse(lane.ended_json);
  assert.equal(ended.outcome, 'dropped');
  assert.equal(ended.reason, 'join_timeout');
  assert.equal(ended.by, 'em');

  // The attempt history lives on the ANNOUNCEMENT row (no new columns): at least ten attempts, the
  // first at T0 (the adopt's own write), and never a second one after the saga closed.
  const counted = joinEvent(a.db);
  assert.ok(Number(counted.attempt_count) >= RECONCILE.joinMaxAttempts, `at least 10 attempts (${counted.attempt_count})`);
  const sends = pool.frames.slice(adoptFrames);
  assert.equal(sends.length, Number(counted.attempt_count), 'one resend frame per counted attempt');
  assert.equal(pool.frames.length, adoptFrames + sends.length, 'a join saga puts nothing else on the wire');
  assert.deepEqual([...new Set(sends.map((frame) => frame.args.delivery_id))], [firstId], 'ONE delivery id for the whole saga');
  const settled = joinEvent(a.db);
  // The closed saga keeps the queued state the CHECK list already has (`parkedRetryMs` is why nothing
  // new was invented — see lib/program/reconcile.js#RECONCILE): no lease, and a retry time far past any
  // drain's clock, so the announcement is a dead letter rather than a row the next tick re-sends.
  assert.equal(settled.state, 'pending');
  assert.equal(settled.lease_owner, null, 'a closed saga holds no lease');
  assert.ok(Number(settled.next_retry_at_ms) > T0 + 300 * 24 * 60 * MIN, 'the row is parked beyond any retry');

  // No claim was ever written on the sleeping machine: this is about not LOSING work, never about
  // inventing a membership.
  assert.equal(claimRows(a.db).length, 0);
});

test('sleep: the resend cadence is 120 s — a 6 h sleep never backs off, and never floods', async () => {
  const { a, ticketId, adoptFrames } = await adoptAcrossASleepingBox();
  const home = homeReconciler(a);
  await tickEveryMinute(home, T0, T0 + SIX_HOURS);

  const sends = pool.frames.slice(adoptFrames);
  // The first resend is one window after the adopt; every later one is exactly the cadence later. The
  // watchdog's 60 s tick is finer than the cadence, so the gaps must be EXACTLY `joinResendAfterMs`
  // (a coarser tick could only make them longer, and 120 s is the smallest honest answer).
  assert.equal(sends[0].at, T0 + RECONCILE.joinResendAfterMs, 'the first resend waits 120 s');
  for (let index = 1; index < sends.length; index += 1) {
    assert.equal(sends[index].at - sends[index - 1].at, RECONCILE.joinResendAfterMs, `resend ${index + 1}`);
  }
  // Ten-plus attempts over 6 h is the intended bound, not a runaway: at a 120 s cadence the 30 min window
  // admits at most (30 min / 120 s) attempts, and the tick that closes it compensates instead of
  // sending — so a six-hour sleep costs a bounded number of frames, not one per minute.
  assert.ok(sends.length >= RECONCILE.joinMaxAttempts, `${sends.length} attempts is at least ten`);
  assert.ok(sends.length <= RECONCILE.joinTimeoutMs / RECONCILE.joinResendAfterMs, `${sends.length} attempts is inside the window`);
  assert.equal(laneRow(a.db, ticketId).join_state, 'join_failed');
});

// --- the meta case 2: B comes back inside the window -------------------------------------------------

test('sleep: B returns inside the window → "active" with exactly ONE claim, on the ORIGINAL delivery id', async () => {
  const { a, b, ticketId } = await adoptAcrossASleepingBox();
  const home = homeReconciler(a);
  const event = joinEvent(a.db);
  const firstId = `${INST_A}:join:${event.id}`;
  const wakeAt = T0 + 26 * MIN; // inside the 30 min window, well past the 120 s resend threshold

  // Sleep until the wake: 'joining' at every single tick, and B holds nothing at all.
  const early = [];
  await tickEveryMinute(home, T0, wakeAt - TICK, (t) => {
    if (laneRow(a.db, ticketId).join_state !== 'joining') early.push({ t, state: laneRow(a.db, ticketId).join_state });
    if (t % (10 * MIN) === 0) assert.equal(claimRows(b.db).length, 0, 'a sleeping machine has no claim');
  });
  assert.deepEqual(early, [], 'still joining after 25 minutes of silence');
  assert.equal(claimRows(b.db).length, 0);

  // The lid opens. ONE tick of the 60 s loop is all it needs: the next resend carries the SAME
  // delivery id, B's inbox is empty for it, and the member claims the lane.
  pool.asleep.delete(INST_B);
  clock.set(wakeAt);
  const wake = await home.reconcileHome();
  assert.equal(wake.lanes, 1, 'the lane is still the reconciler\'s business');
  assert.equal(wake.activated, 1, 'the very next resend gets an answer');
  assert.equal(laneRow(a.db, ticketId).join_state, 'active');

  const resend = pool.frames[pool.frames.length - 1];
  assert.equal(resend.op, 'program.join');
  assert.equal(resend.args.delivery_id, firstId, 'the id never changes, the effect is exactly-once');

  // Exactly one claim, exactly one inbox row — even though A sent the join a dozen times.
  const claims = claimRows(b.db);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].ticket_id, ticketId);
  assert.equal(claims[0].ctm_session_id, TL);
  assert.equal(claims[0].home_instance_id, INST_A);
  assert.equal(claims[0].state, 'active');
  assert.equal(Number(claims[0].member_revision), 1);
  assert.equal(claims[0].label, 'prog-sleep');
  assert.deepEqual(inboxRows(b.db).map((row) => row.delivery_id), [firstId]);
  const sends = pool.frames.filter((frame) => frame.op === 'program.join').length;
  assert.ok(sends > RECONCILE.joinMaxAttempts, `the resends really did pile up while B slept (${sends})`);
  assert.equal(inboxRows(b.db).length, 1, 'the inbox collapsed every one of them into one effect');

  // The outbox row is settled and the lane needs no further reconciling: the rest of the 6 h is silent.
  const settled = joinEvent(a.db);
  assert.equal(settled.state, 'delivered');
  assert.ok(Number(settled.delivered_at_ms) > 0);
  const framesWhenActive = pool.frames.length;
  await tickEveryMinute(home, wakeAt, T0 + SIX_HOURS, (t, summary) => {
    assert.deepEqual(summary, { lanes: 0, resent: 0, activated: 0, refused: 0, timedOut: 0 }, `no work at ${(t - T0) / MIN} min`);
    assert.equal(laneRow(a.db, ticketId).join_state, 'active');
  });
  assert.equal(pool.frames.length, framesWhenActive, 'an active lane puts nothing on the wire');
  assert.equal(claimRows(b.db).length, 1, 'and no second claim ever appears');
});
