'use strict';

// @test-inputs: ../lib/program/reconcile.js ../lib/program/peer-handlers.js ../lib/program/peer-transport.js ../lib/program/program-ops.js ../lib/program/watchdog.js ../lib/program/watchdog-wiring.js ../lib/program/store-read.js ../lib/program/report.js ../lib/storage/program-store.js ../lib/storage/program-peer-store.js ../lib/migrations/v64-program-store.js ../lib/migrations/v66-program-peer.js ../lib/program/pool-flag.js

// The RECONCILER, and the stall-count freeze it implies.
//
// Tier: unit. Two in-memory program stores (A = the home, B = the member), the REAL `sendToMachine`
// over a fake box lane that drives the REAL op registry, the REAL member/home handlers, and the REAL
// store ops — so a tick exercises the whole loop (read the lane/claim → build the frame → apply the
// answer), and every clock is a fake. No port, no hub, no child process, no wall-clock decision.
//
// The three facts this file exists to pin:
//   * the resend re-uses the ORIGINAL delivery_id, so the member's inbox makes it a no-op
//     — a reconciler that minted a second id would duplicate the claim;
//   * "unreachable is unknown, not gone": silence never drops a claim and never ends a lane
//     before the compensation window;
//   * and the stall counter must not DECAY on a tick with no evidence (the review note).

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { startProgram, adoptSession, laneEnd, sessionExistsIn } = require('../lib/program/program-ops');
const { createProgramPeerHandlers } = require('../lib/program/peer-handlers');
const { registerProgramOps, sendToMachine } = require('../lib/program/peer-transport');
const { createReconciler, RECONCILE } = require('../lib/program/reconcile');
const { createWatchdog } = require('../lib/program/watchdog');
const { recordReport } = require('../lib/program/report');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// This file tests the close mechanics, not the evidence gate.
let savedLaneEndGate;
test.before(() => {
  savedLaneEndGate = process.env.CTM_PROGRAM_LANE_END_GATE;
  process.env.CTM_PROGRAM_LANE_END_GATE = '0';
});
test.after(() => {
  if (savedLaneEndGate === undefined) delete process.env.CTM_PROGRAM_LANE_END_GATE;
  else process.env.CTM_PROGRAM_LANE_END_GATE = savedLaneEndGate;
});

const INST_A = 'inst-home-a';
const INST_B = 'inst-box-b';
const EM = 'sess-em';
const TL = 'sess-tl';
const T0 = Date.parse('2026-11-10T00:00:00.000Z');
const MIN = 60_000;
const SECOND = 1_000;

function iso(ms) {
  return new Date(ms).toISOString();
}

/** A fake clock the whole fixture reads — the reconciler's own `now`, and every handler's. */
const clock = {
  t: T0,
  set(ms) { clock.t = ms; return clock.t; },
};

// --- harness ---------------------------------------------------------------------------------------

/** One machine's program store: v64's tables and v66's ensure, exactly as boot leaves them. */
function openStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db); // v64 (program tables) then v66 (claims, inbox, the two lane columns)
  // The program's LABEL is its EM session's title — the join lib/program/store-read.js
  // #getProgramLabel makes. A bare store has no ctm_sessions table, so this fixture provides exactly
  // the two columns that read touches.
  db.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, title TEXT)');
  return { db, store };
}

/** A machine: its store, its own sessions (the member handler's liveness verdict) and the op registry
 *  server/init/13.js installs for it. */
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
  return { instanceId, db, store, registry, sessions };
}

/** The pool: the machines a frame can reach, plus the two ways a frame can fail to come back. */
const pool = {
  machines: new Map(),
  frames: [],
  // A machine whose link is HALF-OPEN: the frame is delivered (the peer applies it) and the answer is
  // lost — the exact case lib/program/program-ops.js#answerLost recognises ("the machine had it
  // and we stopped listening").
  loseAnswers: new Set(),
  // A machine that is simply not answering: nothing is delivered, and the box lane settles the call the
  // way lib/hub-bridge-box.js#_send's deadline timer does (`hub_unreachable`/'deadline').
  silent: new Set(),
};

function boxFor(callerInstanceId) {
  return {
    call: async ({ machine: target, callerSessionId, op, args, deadlineMs }) => {
      pool.frames.push({ from: callerInstanceId, machine: target, callerSessionId, op, args, deadlineMs });
      const name = String(target || '');
      if (pool.silent.has(name)) return { ok: false, error: { code: 'hub_unreachable', message: 'deadline' } };
      const peer = pool.machines.get(name);
      if (!peer) return { ok: false, error: { code: 'hub_unreachable', message: 'no link to that machine' } };
      const spec = peer.registry.get(op);
      if (!spec) return { ok: false, error: { code: 'op_unknown', message: `unknown op ${op}` } };
      let result;
      try {
        // The caller is HUB-ATTESTED (lib/program/peer-transport.js's RELAY IDENTITY note): the
        // target's op sees the ORIGINAL caller's machine, taken from the frame.
        result = await spec.run(args, { machineInstanceId: callerInstanceId, callerSessionId, op, tier: spec.tier });
      } catch (thrown) {
        return { ok: false, error: { code: (thrown && thrown.code) || 'op_failed', message: String((thrown && thrown.message) || thrown) } };
      }
      if (pool.loseAnswers.has(name)) return { ok: false, error: { code: 'hub_unreachable', message: 'deadline' } };
      return { ok: true, result };
    },
  };
}

/** The production adopt bundle (lib/program/peer-handlers.js#productionPeerDeps' readers), with the
 *  transport routed in-process. */
function depsFor(a) {
  return {
    db: a.db,
    mutate: a.store.mutate,
    // program_start reads the staffing settings (lib/program/staffing.js); a bare store has none, so
    // the same empty reader lib/program program tests use.
    staffingDeps: { getSetting: () => null, listModelOptions: () => [] },
    now: () => new Date(clock.t),
    // The LOCAL/REMOTE decision lib/program/program-ops.js#adoptSession makes. A's own store has no
    // ctm_sessions row for TL, so the adopt takes the far half — the saga, not the local path.
    sessionExists: (id) => sessionExistsIn(a.db, id),
    selfInstanceId: INST_A,
    getMirrorSessionMachine: (id) => (String(id) === TL ? { machineInstanceId: INST_B, machineName: 'box-b', source: 'hello' } : null),
    mirrorRowFor: (machineId, id) => (String(machineId) === INST_B && String(id) === TL ? { status: 'live' } : null),
    directLinkFor: () => false,
    machineInPool: () => true,
    sendToMachine: (req) => sendToMachine(req, { hubBridgeBox: boxFor(a.instanceId) }),
  };
}

/** The reconciler exactly as lib/program/watchdog-wiring.js builds it: the machine's own store, its
 *  own identity, and the box lane — nothing else. */
function reconcilerFor(m) {
  return createReconciler({
    db: () => m.db,
    mutate: m.store.mutate,
    now: () => clock.t,
    selfInstanceId: m.instanceId,
    sendToMachine: (req) => sendToMachine(req, { hubBridgeBox: boxFor(m.instanceId) }),
    poolEnabled: () => true,
  });
}

function laneRow(db, ticketId) {
  return db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(ticketId);
}

function eventRow(db, id) {
  return db.prepare('SELECT * FROM program_events WHERE id = ?').get(String(id));
}

function joinEvent(db) {
  return db.prepare("SELECT * FROM program_events WHERE kind = 'program.join' ORDER BY id ASC LIMIT 1").get();
}

function claimRow(db, sessionId = TL) {
  return db.prepare('SELECT * FROM program_member_claims WHERE ctm_session_id = ?').get(String(sessionId));
}

function inboxCount(db) {
  return Number(db.prepare('SELECT COUNT(*) AS n FROM program_inbox').get().n);
}

/** Fresh machines and a program on A — no adopt yet, so a test can choose how the join behaves. */
async function setup() {
  pool.machines.clear();
  pool.frames.length = 0;
  pool.loseAnswers.clear();
  pool.silent.clear();
  clock.set(T0);
  const b = machine(INST_B, { [TL]: { id: TL, _lifecycleState: 'live' } });
  pool.machines.set(INST_B, b);
  const a = machine(INST_A, {});
  pool.machines.set(INST_A, a);
  const started = await startProgram(
    { callerSessionId: EM, title: 'prog-pool', charter: { repos: [{ root: '/repo/one' }] } },
    depsFor(a),
  );
  return { a, b, programId: started.program_id };
}

function adopt(a, programId, extra = {}) {
  return adoptSession({
    callerSessionId: EM,
    program_id: programId,
    ctm_session_id: TL,
    lane_slug: 'lane-x',
    lane_class: 'implementation',
    scope_md: 'the scope',
    ...extra,
  }, depsFor(a));
}

/** The common case: a program on A with one lane whose session lives on B. */
async function adoptProgram() {
  const parts = await setup();
  const adopted = await adopt(parts.a, parts.programId);
  return { ...parts, ticketId: adopted.ticket_id, adopted };
}

// --- The answer was lost, the member joined anyway -----------------------------------------

test('an answer lost after B claimed → within 2 ticks A\'s lane is active, on the SAME delivery id', async () => {
  const { a, b, programId } = await setup();

  // The adopt's answer is lost: the lane is left 'joining' for the reconciler (the "answer
  // lost" branch) — and B really did apply it, so a reconciler that minted a NEW delivery id would
  // write a second claim for the same lane.
  pool.loseAnswers.add(INST_B);
  const adopted = await adopt(a, programId);
  assert.equal(adopted.join_state, 'joining', 'the answer was lost: nothing may be decided here');
  const ticketId = adopted.ticket_id;
  assert.equal(laneRow(a.db, ticketId).join_state, 'joining');
  const event = joinEvent(a.db);
  const firstId = `${INST_A}:join:${event.id}`;
  const sentIds = pool.frames.filter((frame) => frame.op === 'program.join').map((frame) => frame.args.delivery_id);
  assert.deepEqual(sentIds, [firstId], 'the adopt sent the join once, with the id its own row mints');

  // B claimed it on that frame, and its inbox holds exactly that one delivery id.
  assert.equal(claimRow(b.db).ticket_id, ticketId);
  const inboxBefore = inboxCount(b.db);

  // One tick, 120 s later: A re-sends the join and B's inbox answers from its stored result — but the
  // link is still half-open, so this answer is lost too and the lane stays 'joining' (silence is
  // never an answer).
  clock.set(T0 + 120 * SECOND);
  const home = reconcilerFor(a);
  const first = await home.reconcileHome();
  assert.equal(first.resent, 1);
  assert.equal(first.activated, 0);
  assert.equal(laneRow(a.db, ticketId).join_state, 'joining', 'a lost answer decides nothing');

  // The second tick — the "within 2 ticks" the rule allows — gets the answer, and the lane becomes 'active'.
  pool.loseAnswers.delete(INST_B);
  clock.set(T0 + 240 * SECOND);
  const second = await home.reconcileHome();
  assert.equal(second.resent, 1);
  assert.equal(second.activated, 1);
  assert.equal(laneRow(a.db, ticketId).join_state, 'active', 'within two ticks of the window');

  // The resend carried the ORIGINAL delivery id, so B wrote nothing new.
  const resend = pool.frames[pool.frames.length - 1];
  assert.equal(resend.op, 'program.join');
  assert.equal(resend.args.delivery_id, firstId, 'the SAME delivery id, never a second one');
  assert.equal(inboxCount(b.db), inboxBefore, 'B deduped the resend: no second inbox row');
  assert.equal(b.db.prepare('SELECT COUNT(*) AS n FROM program_member_claims').get().n, 1, 'and no second claim');

  // The outbox row is settled 'delivered' — the saga is over, so nothing re-sends it.
  const settled = eventRow(a.db, event.id);
  assert.equal(settled.state, 'delivered');
  assert.ok(Number(settled.delivered_at_ms) > 0);
});

test('a settled lane is not re-sent — the reconciler only ever looks at `joining` lanes', async () => {
  const { a, ticketId } = await adoptProgram();
  assert.equal(laneRow(a.db, ticketId).join_state, 'active');
  const before = pool.frames.length;
  clock.set(T0 + 30 * MIN);
  const tick = await reconcilerFor(a).reconcileHome();
  assert.deepEqual(tick, { lanes: 0, resent: 0, activated: 0, refused: 0, timedOut: 0 });
  assert.equal(pool.frames.length, before, 'an active lane puts nothing on the wire');
});

// --- The lane ended while B was down --------------------------------------------------------

test('a lane ended on A while B was down → on B\'s return the claim is released within 1 tick', async () => {
  const { a, b, ticketId } = await adoptProgram();
  assert.equal(claimRow(b.db).state, 'active');

  // B goes away (unknown, never gone) and A's EM ends the lane meanwhile. B's link is to its HOME,
  // so "B is unreachable" is the frame from B to A going nowhere — `silent` is keyed by the TARGET.
  pool.silent.add(INST_A);
  clock.set(T0 + 5 * MIN);
  await laneEnd({ callerSessionId: EM, ticketId, outcome: 'completed', reason: 'done' }, depsFor(a));
  assert.ok(laneRow(a.db, ticketId).ended_json, 'the lane is ended on A');

  // While B is unreachable, B's digest keeps every claim — a failed send is NOT an answer.
  clock.set(T0 + 10 * MIN);
  const member = reconcilerFor(b);
  const away = await member.reconcileClaims();
  assert.equal(away.unreachable, 1);
  assert.equal(away.released, 0);
  assert.equal(claimRow(b.db).state, 'active', 'the claim survives the home being unreachable');

  // B comes back. ONE tick: the digest goes out, A answers 'ended', the claim is released.
  pool.silent.delete(INST_A);
  clock.set(T0 + 11 * MIN);
  const back = await member.reconcileClaims();
  assert.equal(back.homes, 1);
  assert.equal(back.claims, 1);
  assert.equal(back.released, 1, 'one tick is all it gets');
  assert.equal(claimRow(b.db).state, 'released');
  assert.equal(claimRow(b.db).updated_at_ms, T0 + 11 * MIN);

  // The wire: ONE digest, addressed to the home, with a TL of that home as caller, carrying B's index.
  const digest = pool.frames[pool.frames.length - 1];
  assert.equal(digest.from, INST_B);
  assert.equal(digest.machine, INST_A);
  assert.equal(digest.op, 'program.claims_digest');
  assert.equal(digest.callerSessionId, TL);
  assert.equal(digest.args.home, INST_A);
  assert.deepEqual(digest.args.entries.map((entry) => entry.ticket_id), [ticketId]);
  assert.equal(Number(digest.args.entries[0].member_revision), 1, 'the member reports the revision it holds');
});

test('a claim for a ticket the home never had is released too — an ANSWER, not silence', async () => {
  const { b } = await adoptProgram();
  // A claim whose ticket does not exist on A at all (a lane deleted out from under it). The home
  // answers 'unknown', which is a fact the member acts on — this protects it from SILENCE only.
  b.store.mutate('programClaimApply', {
    deliveryId: `${INST_A}:join:999`,
    kind: 'program.join',
    nowMs: T0,
    result: { joined: true },
    claim: {
      ctmSessionId: TL, homeInstanceId: INST_A, programId: 'prog-gone', ticketId: 'lane_gone',
      label: 'gone', laneSlug: 'gone', charterRepos: [], memberRevision: 1, joinedAtMs: T0,
    },
  });
  clock.set(T0 + 1 * MIN);
  const tick = await reconcilerFor(b).reconcileClaims();
  assert.equal(tick.released, 1);
  assert.equal(claimRow(b.db).state, 'released');
});

// --- The EM renamed the program ------------------------------------------------------------

test('the EM\'s rename reaches B\'s claim through the digest (member_revision 1 → 2)', async () => {
  const { a, b, ticketId } = await adoptProgram();
  assert.equal(claimRow(b.db).label, 'prog-pool');
  assert.equal(Number(claimRow(b.db).member_revision), 1);
  assert.equal(Number(laneRow(a.db, ticketId).member_revision), 1);

  // The rename: the label IS the EM session's title, so the rename door writes `ctm_sessions.title`.
  // Nothing in that door knows about lanes — which is exactly why the digest has to notice.
  a.db.prepare('INSERT OR REPLACE INTO ctm_sessions (id, title) VALUES (?, ?)').run(EM, 'renamed-program');

  const member = reconcilerFor(b);
  clock.set(T0 + 2 * MIN);
  const tick = await member.reconcileClaims();
  assert.equal(tick.updated, 1, 'the home answered with the newer fields');
  assert.equal(claimRow(b.db).label, 'renamed-program', 'B\'s claim carries the new label');
  assert.equal(Number(claimRow(b.db).member_revision), 2, 'member_revision 1 → 2');
  assert.equal(claimRow(b.db).lane_slug, 'lane-x', 'the other fields ride along unchanged');

  // The home's own lane row was bumped in the same round trip, durably — so the NEXT reader (a board,
  // a second digest) sees revision 2 too, and a restart cannot lose the drift.
  assert.equal(Number(laneRow(a.db, ticketId).member_revision), 2, 'the home records the revision it answered with');

  // Idempotent: a second digest sends the same (now current) fields, is answered `{state:'active'}`,
  // and writes nothing.
  clock.set(T0 + 3 * MIN);
  const again = await member.reconcileClaims();
  assert.equal(again.updated, 0);
  assert.equal(again.released, 0);
  assert.equal(Number(laneRow(a.db, ticketId).member_revision), 2, 'no second bump');
  assert.equal(claimRow(b.db).label, 'renamed-program');
});

test('a charter-repos change reaches B through the same digest path', async () => {
  const { a, b, programId } = await adoptProgram();
  const ticketId = claimRow(b.db).ticket_id;
  assert.equal(Number(laneRow(a.db, ticketId).member_revision), 1);
  // The charter is a PROGRAM write (`programUpdate`), and nothing on that door knows about lanes — so,
  // exactly like the EM's rename, the member's own reported repos are what notices the change. No manual
  // bump here: the digest's field diff IS the trigger (the "charter repos" case).
  a.store.mutate('programUpdate', { id: programId, charterJson: JSON.stringify({ repos: [{ root: '/repo/two' }] }), updatedAt: iso(T0) });

  clock.set(T0 + 2 * MIN);
  const tick = await reconcilerFor(b).reconcileClaims();
  assert.equal(tick.updated, 1);
  assert.deepEqual(JSON.parse(claimRow(b.db).charter_repos_json), ['/repo/two']);
  assert.equal(Number(claimRow(b.db).member_revision), 2);
  assert.equal(Number(laneRow(a.db, ticketId).member_revision), 2, 'the home records the bump it answered with');
});

// --- B never answers -------------------------------------------------------------------------

test('B never answers for 30 min (≥10 attempts) → A compensates to join_failed with code join_timeout', async () => {
  const { a, programId } = await setup();
  // A sleeping laptop: the frame is never delivered and the call times out (the "answer lost" shape,
  // the only one that leaves a lane 'joining').
  pool.silent.add(INST_B);
  const adopted = await adopt(a, programId);
  assert.equal(adopted.join_state, 'joining');
  const ticketId = adopted.ticket_id;
  const event = joinEvent(a.db);
  assert.equal(Number(event.attempt_count), 0, 'the adopt made no attempt of its own');

  const home = reconcilerFor(a);
  // The 120 s cadence, tick by tick: 10 resends arrive exactly at 20 min — inside the window, so the
  // lane MUST still be 'joining' (the rule requires BOTH ten attempts and thirty minutes).
  for (let n = 1; n <= 10; n += 1) {
    clock.set(T0 + n * 120 * SECOND);
    await home.reconcileHome();
  }
  assert.equal(Number(eventRow(a.db, event.id).attempt_count), 10, 'every failed resend is counted on the outbox row');
  assert.equal(laneRow(a.db, ticketId).join_state, 'joining', '20 min is NOT the window: still joining');
  assert.equal(laneRow(a.db, ticketId).ended_json, null);

  // …and the count alone is never enough: at 29 min the lane is still 'joining'.
  clock.set(T0 + 29 * MIN);
  await home.reconcileHome();
  assert.equal(laneRow(a.db, ticketId).join_state, 'joining', '29 min: still inside the window');

  // The first tick at or past 30 min compensates.
  clock.set(T0 + 30 * MIN);
  const timedOut = await home.reconcileHome();
  assert.equal(timedOut.timedOut, 1);
  const lane = laneRow(a.db, ticketId);
  assert.equal(lane.join_state, 'join_failed');
  const ended = JSON.parse(lane.ended_json);
  assert.equal(ended.outcome, 'dropped');
  assert.equal(ended.reason, 'join_timeout', 'the code the rule names');
  // The announcement row is parked: nothing re-sends a saga that is over.
  const parked = eventRow(a.db, event.id);
  assert.ok(Number(parked.next_retry_at_ms) > T0 + 300 * 24 * 60 * MIN, 'parked far beyond any retry');
  assert.equal(parked.lease_owner, null);
});

test('a member that REFUSES compensates at once — a refusal is terminal, not a timeout', async () => {
  const { a, b, programId } = await setup();
  // The session on B is gone: the member answers, and says no. (`machine()`'s `getSession` closes over
  // the map it was handed, so the session is REMOVED from it rather than the map being replaced.)
  delete b.sessions[TL];
  // Step 4 compensates on the SYNCHRONOUS refusal and the EM sees a typed refusal — so the lane is
  // ALREADY 'join_failed' when the adopt throws, and the reconciler is not what ends it.
  await assert.rejects(() => adopt(a, programId), (error) => !!error && error.code === 'session_not_live');
  const lane = a.db.prepare('SELECT * FROM program_lanes').all()[0];
  assert.equal(lane.join_state, 'join_failed');
  assert.equal(JSON.parse(lane.ended_json).reason, 'session_not_live');
  const tick = await reconcilerFor(a).reconcileHome();
  assert.deepEqual(tick, { lanes: 0, resent: 0, activated: 0, refused: 0, timedOut: 0 }, 'nothing left to reconcile');
});

// --- The inbox retention sweep ----------------------------------------------------------------

test('the tick deletes program_inbox rows older than 30 days, bounded, and leaves the rest', async () => {
  const { b } = await adoptProgram();
  const insert = b.db.prepare('INSERT INTO program_inbox (delivery_id, kind, result_json, applied_at_ms) VALUES (?, ?, ?, ?)');
  const dayMs = 24 * 60 * 60 * 1000;
  insert.run('old-1', 'program.deliver', '{"accepted":true}', T0 - 31 * dayMs);
  insert.run('old-2', 'program.deliver', '{"accepted":true}', T0 - 30 * dayMs - 1);
  insert.run('fresh', 'program.deliver', '{"accepted":true}', T0 - 29 * dayMs);
  clock.set(T0);
  const tick = await reconcilerFor(b).pruneInbox();
  assert.equal(tick.pruned, 2, 'only the rows past the 30-day retention');
  const left = b.db.prepare('SELECT delivery_id FROM program_inbox ORDER BY delivery_id').all().map((row) => row.delivery_id);
  assert.equal(left.includes('old-1'), false, 'a row 31 days old is gone');
  assert.equal(left.includes('old-2'), false, 'a row one ms past 30 days is gone');
  assert.equal(left.includes('fresh'), true, 'a row inside the window stays');
  assert.equal(left.includes(`${INST_A}:join:1`), true, 'and so does the adopt\'s own inbox row');
  // The bound: one statement deletes at most `inboxPruneLimit` rows, so a long-neglected inbox is swept
  // in chunks rather than in one unbounded DELETE.
  const many = b.db.prepare('INSERT INTO program_inbox (delivery_id, kind, result_json, applied_at_ms) VALUES (?, ?, ?, ?)');
  for (let n = 0; n < 12; n += 1) many.run(`bulk-${n}`, 'program.notice', '{}', T0 - 40 * dayMs);
  const bounded = await createReconciler({
    db: () => b.db, mutate: b.store.mutate, now: () => clock.t, selfInstanceId: INST_B,
  }).pruneInbox();
  assert.equal(bounded.pruned, 12, 'under the bound every due row goes');
});

// --- the flag --------------------------------------------------------------------------------------

test('CTM_PROGRAM_POOL=0 makes a whole tick a no-op that touches no link', async () => {
  const { a, programId } = await setup();
  pool.silent.add(INST_B);
  const adopted = await adopt(a, programId);
  assert.equal(laneRow(a.db, adopted.ticket_id).join_state, 'joining');
  const before = pool.frames.length;
  const previous = process.env.CTM_PROGRAM_POOL;
  process.env.CTM_PROGRAM_POOL = '0';
  try {
    // The reconciler EXACTLY as lib/program/watchdog-wiring.js builds it — the flag reader omitted, so
    // the module's own lib/program/pool-flag.js default is what decides. (`reconcilerFor` above pins the
    // flag ON for every other test, so this one builds its own.)
    const tick = await createReconciler({
      db: () => a.db,
      mutate: a.store.mutate,
      now: () => clock.t,
      selfInstanceId: INST_A,
      sendToMachine: (req) => sendToMachine(req, { hubBridgeBox: boxFor(INST_A) }),
    }).reconcileOnce();
    assert.equal(tick.enabled, false);
    assert.deepEqual(tick.home, { lanes: 0, resent: 0, activated: 0, refused: 0, timedOut: 0 });
    assert.deepEqual(tick.prune, { pruned: 0 });
  } finally {
    if (previous === undefined) delete process.env.CTM_PROGRAM_POOL;
    else process.env.CTM_PROGRAM_POOL = previous;
  }
  assert.equal(pool.frames.length, before, 'flag off: not one frame');
});

// =====================================================================================================
// The review note: an evidence-less tick FREEZES the stall count
// =====================================================================================================

/** A world with ONE lane that lives on another machine (or here), its own report and membership row,
 *  and a selectable machine-evidence reading — the shape lib/program/watchdog.js#stallStep consults. */
function watchdogWorld({ machineId = INST_B, stallCount = 2 } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', { title: 'prog-pool', emCtmSessionId: EM, createdAt: iso(T0) }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane-x', title: 'Lane X', laneClass: 'implementation', whySession: 'multi_wp',
    ctmSessionId: TL, machineId, createdAt: iso(T0), stallCount,
  }).ticket_id;
  mutate('programMemberUpsert', { ctmSessionId: TL, programId, role: 'tl', ticketId, joinedAt: iso(T0) });
  return { db, store, mutate, programId, ticketId };
}

function watchdogFor(w, extra = {}) {
  return createWatchdog({
    db: w.db,
    store: w.mutate,
    router: { onWatchdogAlert: () => true },
    now: () => new Date(clock.t),
    // lib/program/watchdog-wiring.js#createLastActivityAt's own answer for a machine that is not
    // answering: "active NOW" — which is exactly what used to read as progress and decay the count.
    lastActivityAt: () => clock.t,
    readLandingJob: null, mainDivergence: null, hostLoad: null, closeDue: null, runBatchLoop: null,
    ...extra,
  });
}

function stallCountOf(w) {
  return Number(w.db.prepare('SELECT stall_count FROM program_lanes WHERE ticket_id = ?').get(w.ticketId).stall_count);
}

test('an unreachable machine FREEZES the stall count across ticks (it used to decay to 0)', async () => {
  const w = watchdogWorld();
  await recordReport(
    { ctmSessionId: TL, state: 'progress', summary: 'working', waiting_on: null, question: null },
    { db: w.db, mutate: w.mutate, now: () => new Date(T0) },
  );
  let evidence = { known: true, reachable: false, updatedAtMs: null };
  const watchdog = watchdogFor(w, { machineEvidence: () => evidence });

  for (const at of [T0 + 20 * MIN, T0 + 40 * MIN, T0 + 60 * MIN]) {
    clock.set(at);
    await watchdog.tickOnce();
    assert.equal(stallCountOf(w), 2, `frozen at ${Math.round((at - T0) / MIN)} min: neither advanced nor decayed`);
  }

  // The box answers again: the SAME "active now" reading is now backed by evidence, so the ordinary
  // decay resumes — the freeze was about the missing evidence, never about the answer itself.
  evidence = { known: true, reachable: true, updatedAtMs: clock.t };
  for (const at of [T0 + 61 * MIN, T0 + 62 * MIN, T0 + 63 * MIN]) {
    clock.set(at);
    await watchdog.tickOnce();
  }
  assert.equal(stallCountOf(w), 0, 'three evidenced ticks decay the frozen count 2 → 1 → 0');
});

test('a reachable machine that does not LIST the session is evidence-less too', async () => {
  const w = watchdogWorld();
  const watchdog = watchdogFor(w, { machineEvidence: () => ({ known: true, reachable: true, updatedAtMs: null }) });
  clock.set(T0 + 20 * MIN);
  await watchdog.tickOnce();
  assert.equal(stallCountOf(w), 2, 'a box that is up and not listing the session is not evidence to decay on');
});

test('a LOCAL lane is untouched — no machine reading at all is the fully-evidenced case', async () => {
  const w = watchdogWorld({ machineId: '' });
  const watchdog = watchdogFor(w, { machineEvidence: () => ({ known: false, reachable: false, updatedAtMs: null }) });
  clock.set(T0 + 20 * MIN);
  await watchdog.tickOnce();
  clock.set(T0 + 40 * MIN);
  await watchdog.tickOnce();
  // The local lane keeps its own behaviour: "active now" on the second tick is progress, so it
  // decays by one exactly as it always did.
  assert.equal(stallCountOf(w), 1);
});

// --- the tick's own contract -------------------------------------------------------------------------

test('the reconciler rides the tick — awaited, reported, and never a tick failure', async () => {
  const w = watchdogWorld({ machineId: '' });
  let calls = 0;
  const watchdog = watchdogFor(w, {
    machineEvidence: () => ({ known: false, reachable: false, updatedAtMs: null }),
    reconcile: async (at) => { calls += 1; return { enabled: true, home: { resent: 0 }, claims: {}, prune: { pruned: 0 }, at }; },
  });
  clock.set(T0);
  const summary = await watchdog.tickOnce();
  assert.equal(calls, 1, 'once per tick');
  assert.equal(summary.reconcile.at, T0, 'the reconciler is AWAITED — its summary is on the tick summary');
  assert.deepEqual(Object.keys(summary).sort(), ['alerts', 'batches', 'lanes', 'programs', 'reconcile']);

  // A throwing reconciler is REPORTED, never thrown into the tick… and the tick keeps its shape.
  const originalError = console.error;
  console.error = () => {};
  try {
    const failing = watchdogFor(w, { reconcile: async () => { throw new Error('peer lane exploded'); } });
    const after = await failing.tickOnce();
    assert.equal(after.reconcile, null);
    assert.equal(after.programs, 1, 'the rest of the tick still ran');
  } finally {
    console.error = originalError;
  }

  // No reconciler at all is exactly the pre-reconciler tick.
  const bare = createWatchdog({
    db: w.db,
    store: w.mutate,
    router: { onWatchdogAlert: () => true },
    now: () => new Date(clock.t),
    lastActivityAt: () => null,
    readLandingJob: null, mainDivergence: null, hostLoad: null, closeDue: null, runBatchLoop: null,
  });
  assert.deepEqual(Object.keys(await bare.tickOnce()).sort(), ['alerts', 'batches', 'lanes', 'programs']);
});

test('RECONCILE is verbatim and the reconciler refuses an unwired dep set', () => {
  assert.deepEqual({ ...RECONCILE }, {
    joinResendAfterMs: 2 * 60_000,
    joinMaxAttempts: 10,
    joinTimeoutMs: 30 * 60_000,
    inboxRetentionMs: 30 * 24 * 60 * 60_000,
    inboxPruneLimit: 500,
    parkedRetryMs: 365 * 24 * 60 * 60_000,
    // The program.lane_launch re-send (same backoff shape as join).
    launchResendAfterMs: 2 * 60_000,
    launchMaxAttempts: 10,
    launchTimeoutMs: 30 * 60_000,
    launchDeadlineMs: 30_000,
    // The report-forward drain — same 2-minute backoff, one bounded
    // chunk per tick.
    forwardResendAfterMs: 2 * 60_000,
    forwardDrainLimit: 20,
  });
  assert.throws(() => createReconciler({}), /deps\.mutate/);
  assert.throws(() => createReconciler({ mutate: () => {} }), /deps\.db/);
});
