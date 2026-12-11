// @test-inputs: ../../../lib/program/events.js ../../../lib/program/rulings.js ../../../lib/program/report.js ../../../lib/program/store-read.js ../../../lib/program/stage.js ../../../lib/storage/program-store.js ../../../lib/migrations/v64-program-store.js ../../../lib/program/events/
'use strict';
const S = require('../state');
const Database = require('better-sqlite3');
const EM = 'sess-em';
const T0 = 1_000_000;
const SHA = '000000003f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c';



// --- fixtures -------------------------------------------------------------------------------------

// One program, one lane (optionally waiting on a landing job) and the membership row the drain's
// approval note resolves through — all written with the real store, so the tests exercise the same
// rows production writes.
function world({ laneSessionId = 'sess-tl-1', waitingOn = null, programOverrides = {} } = {}) {
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  const store = S.createProgramStore({ getCoreDb: () => db });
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

// A router whose platform facts are all fake and recorded: `submit` records every call (so
// clientMessageId reuse and coalescing are directly assertable), liveness/idleness are plain maps.
// The readers (lane rule, lane liveness, the status a gone verdict saw, the wake primitive
// and `laneWakeEnabled`) live on the COPY of this helper in tests/program-events-relay.test.js, where
// the only tests that supply them were moved.
function makeRouter({ db, mutate, clock, sessionAlive = () => true, isIdle = () => true, readLandingJob = null, noteLaneApproval = null, readGrant = null, submit } = {}) {
  const calls = [];
  const router = S.createEventRouter({
    store: mutate,
    db,
    now: clock.now,
    sessionAlive,
    isIdle,
    readLandingJob,
    noteLaneApproval,
    readGrant,
    // These tests pin the pre-fix ruling fan-out (EM + every live lane);
    // the quiet-lanes default has its own file, tests/program-ruling-quiet-lanes.test.js.
    env: { CTM_PROGRAM_RULINGS_QUIET_LANES: '0', CTM_WAKE_BUDGET: '0' },
    submit: submit
      ? async (args) => { calls.push(args); return submit(args, calls.length); }
      : async (args) => { calls.push(args); return { ok: true }; },
  });
  return { router, calls };
}

function eventRows(db, where = '', params = []) {
  return db.prepare(`SELECT * FROM program_events ${where} ORDER BY id ASC`).all(...params);
}

// --- A TL's reply to the EM wakes the EM --
//
// The EM→TL tool promises the TL "answers with memda_program_report" (packages/agent/lib/program-tools.js:127),
// but the producer woke the EM only on a STAGE change: a reply that leaves the lane in the same stage
// was stored and never delivered. The fix derives the reply edge from rows already stored — a DELIVERED
// `lane.message` to the lane's session, timestamped after the lane's previous report — so no schema,
// column or TL-echoed id is added.

// One delivered `lane.message` to `target` at `deliveredAtMs`. Written through the very store ops the
// drain settles with, so the reader sees production's row shape (`state='delivered'`, delivered_at_ms).
function deliveredLaneMessage(w, { target = w.laneSessionId, deliveredAtMs, text = 'please confirm' } = {}) {
  const { id } = w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: target, kind: 'lane.message',
    payloadJson: JSON.stringify({ text }), nextRetryAtMs: 0, createdAtMs: 0,
  });
  w.mutate('programEventSettle', { id, state: 'delivered', deliveredAtMs });
  return id;
}

function appendReport(w, { state, summary = '', waitingOn = null, at }) {
  return w.mutate('programReportAppend', {
    ticketId: w.ticketId, ctmSessionId: w.laneSessionId, state, summary,
    waitingOnJson: waitingOn ? JSON.stringify(waitingOn) : null, at,
  });
}

// --- The ruling delta rides the same drain --------------------------------------

function addRuling(w, { scope = null, text, filedBySession = null, filedByLine = null, context = null }) {
  return w.mutate('programRulingAdd', {
    programId: w.programId, scope: scope || w.programId, textVerbatim: text, saidAt: '2026-11-05T01:00:00.000Z',
    ...(filedBySession ? { filedBySession } : {}),
    ...(filedByLine ? { filedByLine } : {}),
    ...(context ? { context } : {}),
  });
}

function seenVersion(db, ctmSessionId) {
  const row = db.prepare('SELECT rulings_seen_version FROM program_members WHERE ctm_session_id = ?').get(String(ctmSessionId));
  return row ? row.rulings_seen_version : null;
}
function grantFixture(overrides = {}) {
  return {
    id: 'g-1',
    programId: 'prog-one',
    granteeSessionId: 'sess-tl-1',
    action: 'git_push',
    target: { remote_url: 'git@github.com:owner/repo.git', ref: 'refs/heads/main', sha: SHA },
    quote: 'push example-repo 00000000',
    state: 'active',
    attestation: { kind: 'owner_words', at: '2026-11-06T13:01:00.000Z' },
    expiresAt: '2026-11-06T15:01:00.000Z',
    ...overrides,
  };
}

// --- the db-owner PROMISE store (the production shape) ---------------------------------------------

// In production EVERY program-store write is dispatched to the db-owner worker and answers a PROMISE on
// the main thread (server/init/01.js:260 -> lib/db-owner-client.js#invokeOwnerMutation -> request(...)).
// A module that reads a mutation result without awaiting it therefore reads `undefined`: the created id
// vanishes, `changes` reads 0, a claim looks like it claimed nothing. This wrapper reproduces exactly
// that shape over the same real store, and counts how many writes are ever in flight together — the fix
// must keep them strictly sequential (`await`), never `Promise.all`.
function promisedStore(store) {
  const ops = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const mutate = (op, args) => {
    ops.push(op);
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    return Promise.resolve(store.mutate(op, args)).finally(() => { inFlight -= 1; });
  };
  return { mutate, ops, maxInFlight: () => maxInFlight };
}
exports.world = world;
exports.fakeClock = fakeClock;
exports.makeRouter = makeRouter;
exports.eventRows = eventRows;
exports.deliveredLaneMessage = deliveredLaneMessage;
exports.appendReport = appendReport;
exports.addRuling = addRuling;
exports.seenVersion = seenVersion;
exports.grantFixture = grantFixture;
exports.promisedStore = promisedStore;
