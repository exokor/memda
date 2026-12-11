'use strict';

// @test-inputs: ../lib/program/events.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/program/store-read.js ../lib/program/stage.js ../lib/program/events/
//   ../lib/api/session-asks.js ../lib/program/session-asks.js ../lib/program/program-ops.js ../lib/program/grants.js
//   ../lib/api-router.js ../lib/runtime-goal-api.js ../lib/env-flags.js

// 2,000 events over ONE file-backed program store, drained by TWO competing
// drainers whose turns genuinely interleave (each `submit` yields the event loop, so drainer B claims
// while drainer A is still inside its own drain).
//
// Tier: integration — the store is a real SQLite FILE with the real DDL and the real owner-mutation
// surface (lib/storage/program-store.js), not an in-memory handle. The file lives in a temp dir; the
// repo and the user's real data directory are never touched, and nothing here opens a port, spawns a
// process, or restarts a service.
//
// WHAT THIS PINS (the three ways a level-triggered queue is usually wrong):
//   1. LOST EVENT — every one of the 2,000 rows is delivered, exactly once, to exactly one session.
//   2. DOUBLE DELIVERY — no `clientMessageId` is ever submitted twice, even though two drainers ran
//      against the same queue and a killed drainer's lease had to be re-claimed.
//   3. EM NOISE — the EM's rows are only stage-change events (the producer decides), and
//      five facts due together for one target leave as ONE prompt, not five.
//
// The ask/reply replay below was folded in from tests-integration/session-ask-replay.test.js
// to keep the tests-integration file count under its ceiling; both files drive the same real event router
// and program
// store, so they share one home.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const Database = require('better-sqlite3');

const sessionAsksApi = require('../lib/api/session-asks');
const { createProgramStore } = require('../lib/storage/program-store');
const { createEventRouter, EVENT_BACKOFF } = require('../lib/program/events');
const { attestOwnerWords } = require('../lib/program/grants');

const EM = 'sess-em';
const LANES = ['sess-lane-1', 'sess-lane-2', 'sess-lane-3', 'sess-lane-4'];
const EM_EVENTS = 400;
const LANE_EVENTS_EACH = 400;
const LANE_EVENTS = LANES.length * LANE_EVENTS_EACH;
const TOTAL = EM_EVENTS + LANE_EVENTS; // 2,000
const CLAIM_LIMIT = 200;
// The post-storm batch the "killed" drainer leaves leased behind it.
const POST_KILL = 60;
const T0 = 1_700_000_000_000;

// Four stage MOVES that must each produce exactly one EM event: into person/blocked, into
// person/review, from one wait kind to another, and into ended. A progress report (stage unchanged)
// is deliberately absent — the unit test pins that case, this one only needs 400 real changes.
const EM_TRANSITIONS = [
  [{ stage: 'working' }, { stage: 'person', action: 'blocked' }],
  [{ stage: 'working' }, { stage: 'person', action: 'review' }],
  [{ stage: 'waiting', waiting_on: { kind: 'owner', question: 'q?' } }, { stage: 'waiting', waiting_on: { kind: 'worker', ctm_session_id: 'sess-w' } }],
  [{ stage: 'working' }, { stage: 'ended' }],
];

function buildWorld() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-program-storm-'));
  const db = new Database(path.join(dir, 'program-storm.db'));
  // WAL + NORMAL is what CTM's own core handle runs (db.js): thousands of small owned mutations on a
  // rollback-journal file would spend the whole test in fsync.
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);

  const programId = mutate('programCreate', {
    slug: 'storm', title: 'Storm Program', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-05T00:00:00.000Z',
  }).id;

  const tickets = {};
  for (const [index, sessionId] of LANES.entries()) {
    const { ticket_id: ticketId } = mutate('programLaneCreate', {
      programId, slug: `lane-${index + 1}`, title: `Lane ${index + 1}`, laneClass: 'implementation',
      whySession: 'multi_wp', repoRoot: '/repo', ctmSessionId: sessionId,
      createdAt: `2026-11-05T00:0${index}:00.000Z`,
    });
    mutate('programMemberUpsert', {
      ctmSessionId: sessionId, programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z',
    });
    tickets[sessionId] = ticketId;
  }
  return { dir, db, mutate, programId, tickets };
}

function makeClock(t = T0) {
  const clock = { t };
  clock.now = () => clock.t;
  return clock;
}

// A drainer over the SHARED store. `submit` yields before recording, so the two drainers' drains
// genuinely overlap rather than running one after the other.
function makeDrainer({ db, mutate, clock, owner, calls }) {
  return createEventRouter({
    store: mutate,
    db,
    now: clock.now,
    sessionAlive: () => true,
    isIdle: () => true,
    submit: async ({ sessionId, clientMessageId, text }) => {
      await new Promise((resolve) => { setImmediate(resolve); });
      calls.push({ owner, sessionId, clientMessageId, text });
      return { ok: true };
    },
  });
}

function factLines(text) {
  const lines = String(text).split('\n');
  const header = lines[0];
  // a batch past DELIVERY_TEXT_MAX ends its facts
  // with a `+N more waiting` line (not a fact), and the header names the reader's seat (` · you are its TL`).
  const facts = lines.slice(1, -1).filter((line) => !/^\+\d+ more waiting/.test(line));
  return { header: header.replace(/ · you are its (EM|TL)$/, ''), facts, tail: lines[lines.length - 1] };
}

test('2,000 events across 4 lanes + the EM, two interleaved drainers, each fact delivered exactly once', async (t) => {
  const { dir, db, mutate, programId, tickets } = buildWorld();
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const clock = makeClock();

  // --- seed: 400 EM stage-change events (through the PRODUCER, so the routing decision is exercised
  // 400 times) and 400 lane.message events per lane (the raw enqueue path).
  const producer = createEventRouter({ store: mutate, db, now: clock.now });
  let emEnqueued = 0;
  for (let i = 0; i < EM_EVENTS; i += 1) {
    const [before, after] = EM_TRANSITIONS[i % EM_TRANSITIONS.length];
    const ids = await producer.onReport({
      programId, ticketId: tickets[LANES[i % LANES.length]], before, after,
      report: { state: 'blocked', summary: `fact ${i}` },
    });
    assert.equal(ids.length, 1, `stage change ${i} produced exactly one EM event`);
    emEnqueued += ids.length;
  }
  assert.equal(emEnqueued, EM_EVENTS);

  for (const [index, sessionId] of LANES.entries()) {
    for (let n = 0; n < LANE_EVENTS_EACH; n += 1) {
      mutate('programEventEnqueue', {
        programId, targetCtmSessionId: sessionId, kind: 'lane.message',
        payloadJson: JSON.stringify({ slug: `lane-${index + 1}`, text: `fact ${index + 1}-${n}` }),
        nextRetryAtMs: 0, createdAtMs: 0,
      });
    }
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM program_events').get().c, TOTAL);

  // --- drain: two competing drainers, alternating turns until the queue is empty.
  const calls = [];
  const a = makeDrainer({ db, mutate, clock, owner: 'A', calls });
  const b = makeDrainer({ db, mutate, clock, owner: 'B', calls });
  const rounds = [];
  for (let round = 0; round < 100; round += 1) {
    const [ra, rb] = await Promise.all([a.drainOnce({ owner: 'A', limit: CLAIM_LIMIT }), b.drainOnce({ owner: 'B', limit: CLAIM_LIMIT })]);
    rounds.push(ra.claimed + rb.claimed);
    if (ra.claimed + rb.claimed === 0) break;
  }
  assert.equal(rounds.at(-1), 0, 'the queue drains to empty');
  // a lane.message now names its sender, so a full
  // 200-row batch passes DELIVERY_TEXT_MAX and its tail is released for a later claim. Claims may exceed
  // TOTAL; DELIVERY stays exactly once (asserted per event and per fact below).
  assert.ok(rounds.reduce((sum, n) => sum + n, 0) >= TOTAL, 'every row was claimed at least once');

  // --- exactly once, per event, per target
  const rows = db.prepare('SELECT * FROM program_events').all();
  assert.equal(rows.length, TOTAL);
  assert.ok(rows.every((row) => row.state === 'delivered'), 'no row is left pending or target_gone');
  assert.ok(rows.every((row) => row.lease_owner === null && row.lease_expires_at_ms === null), 'every settle released its lease');

  const ids = calls.map((call) => call.clientMessageId);
  assert.equal(new Set(ids).size, ids.length, 'no clientMessageId is ever submitted twice');
  assert.ok(calls.every((call) => /^pe-\d+$/.test(call.clientMessageId)), 'every message id is pe-<first event id>');

  const perSession = new Map();
  const laneFacts = new Set();
  for (const call of calls) {
    const { header, facts, tail } = factLines(call.text);
    // the prompt header carries the program LABEL, read at drain time — here
    // `programs.title`, the fallback, because this store has no ctm_sessions row for the EM session.
    assert.equal(header, `[program Storm Program] ${facts.length} update${facts.length === 1 ? '' : 's'}`);
    assert.match(tail, /^Next: /);
    assert.ok(facts.length <= CLAIM_LIMIT, 'a prompt never carries more facts than one claim');
    assert.ok(facts.every((line) => line.length <= 400), 'every rendered fact line stays inside \'s 400-char budget');
    assert.equal(Number(header.match(/ (\d+) update/)[1]), facts.length, 'the header states the real fact count');
    perSession.set(call.sessionId, (perSession.get(call.sessionId) || 0) + facts.length);
    for (const fact of facts) {
      if (/^- lane lane-\d: from your EM \(sender not recorded\): fact /.test(fact)) {
        assert.ok(!laneFacts.has(fact), `lane fact delivered twice: ${fact}`);
        laneFacts.add(fact);
      }
    }
  }
  assert.equal(laneFacts.size, LANE_EVENTS, 'all 1,600 lane facts arrived, each exactly once');
  assert.equal(perSession.get(EM), EM_EVENTS, 'the EM received exactly its 400 routed events');
  for (const sessionId of LANES) assert.equal(perSession.get(sessionId), LANE_EVENTS_EACH, `${sessionId} received exactly its 400 facts`);
  assert.equal([...perSession.values()].reduce((sum, n) => sum + n, 0), TOTAL, 'no fact line was invented or dropped');
  assert.ok(calls.length < TOTAL / 4, `coalescing held: ${calls.length} prompts for ${TOTAL} facts`);

  // the EM only ever hears a STAGE CHANGE; everything else is lane-only noise.
  const emRows = rows.filter((row) => row.target_ctm_session_id === EM);
  assert.equal(emRows.length, EM_EVENTS);
  assert.ok(emRows.every((row) => row.kind === 'lane.stage'), 'the EM receives stage-change events only');
  assert.ok(rows.filter((row) => row.target_ctm_session_id !== EM).every((row) => row.kind === 'lane.message'));

  // --- a drainer killed mid-drain: it claimed rows and never settled them (this is exactly what a
  // process that dies between `programEventClaim` and `programEventSettle` leaves behind). Nothing
  // may pin those rows, and the catch-up delivery must reuse the message id the dead drainer named.
  const callsBeforeKill = calls.length;
  const claimedAt = clock.t;
  for (let n = 0; n < POST_KILL; n += 1) {
    mutate('programEventEnqueue', {
      programId, targetCtmSessionId: LANES[0], kind: 'lane.message',
      payloadJson: JSON.stringify({ text: `post-kill fact ${n}` }), nextRetryAtMs: 0, createdAtMs: 0,
    });
  }
  const deadRows = mutate('programEventClaim', { leaseOwner: 'dead-drainer', leaseMs: EVENT_BACKOFF.leaseMs, limit: 10_000, nowMs: clock.t });
  assert.equal(deadRows.length, POST_KILL, 'the killed drainer held the rows');
  assert.equal(
    mutate('programEventClaim', { leaseOwner: 'live', leaseMs: EVENT_BACKOFF.leaseMs, limit: 10_000, nowMs: clock.t }).length, 0,
    'a live lease blocks a second drainer',
  );

  clock.t = claimedAt + EVENT_BACKOFF.leaseMs + 1;
  const stillLeased = db.prepare('SELECT lease_owner, lease_expires_at_ms FROM program_events WHERE lease_owner IS NOT NULL').all();
  assert.equal(stillLeased.length, POST_KILL);
  for (const row of stillLeased) {
    assert.equal(row.lease_expires_at_ms - claimedAt, EVENT_BACKOFF.leaseMs, 'the lease is exactly leaseMs long');
    assert.ok(row.lease_expires_at_ms <= clock.t, 'no lease outlives the clock advance — a dead drainer pins nothing');
  }

  const recovered = await a.drainOnce({ owner: 'A', limit: 10_000 });
  assert.equal(recovered.claimed, POST_KILL, 'the expired lease is re-claimable');
  assert.equal(recovered.delivered, POST_KILL);
  assert.equal(calls.length, callsBeforeKill + 1, 'the catch-up facts arrived in one coalesced prompt');
  assert.equal(
    calls[calls.length - 1].clientMessageId, `pe-${deadRows[0].id}`,
    'the redelivery reuses the killed drainer\'s message id — one logical delivery',
  );
  assert.equal(factLines(calls[calls.length - 1].text).facts.length, POST_KILL);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM program_events WHERE state != 'delivered'").get().c, 0);
});

// ==================================================================================================
// session-ask replay (folded in from tests-integration/session-ask-replay.test.js)
// ==================================================================================================

// and the ask/reply path END TO END through the production wiring.
//
// WHAT THIS SECTION PROVES THAT THE UNIT FILE CANNOT. tests/session-asks.test.js drives the core with
// every fact faked. Here the real route handlers (lib/api/session-asks.js), the real program store
// (single owner mutation over a file-backed program DB), the real ask core and the REAL event router
// (lib/program/events.js — including its idle gate and its `markAsksDelivered` hook and its per-tick
// ask sweep) are wired the way lib/program/events-wiring.js wires them, and only the two things a test
// must own are injected:
//   * `submit` — the platform's prompt delivery (production: the remote-terminal submission), which
//     this file RECORDS, so "was the target woken, with what text, under which clientMessageId" is
//     an assertion rather than an assumption;
//   * the clock — so the 30-minute expiry and the 2 s delivery backoff are reached without waiting.
//
// The three facts it pins down:
//   1. — one ask produces exactly ONE `<session-ask …>` prompt at the target, the target's
//      reply settles the row and comes back to the asker as ONE `<session-reply …>` prompt;
//   2. — a target mid-turn is NEVER typed into: the row is held with backoff (never delivered
//      never swept `unanswered`) until the target is idle (own reason for the gate); and once
//      delivered, it is settled `unanswered` only after a turn CLOSED later than the delivery on the
//      status ledger's verdict (crossing rule — an idle reading alone proves nothing)
//   3. the sweep (expiry) and release door (EM only, exactly one notice) both work through
//      the same drain the asks ride.
//
// Tier: integration. A file-backed SQLite program DB, real HTTP-route handlers, the real event router.
// No server is started, no port is bound, and `require('../db')` is never called.

const LEAD = 'sess-lead';
const PEER = 'sess-peer';
const BUSY = 'sess-busy';
const WORKER = 'sess-worker';
const TOKEN = 'session-ask-replay-token';
// The two ask flags this replay depends on, both default-ON in source; set explicitly so an inherited
// shell env can never turn the surface under test off.
const FLAG_NAMES = ['CTM_SESSION_ASK', 'CTM_SUPER_AGENT'];
// This file pins the pre-wake-budget delivery rows — all
// 2,000 storm events land as rows and a swept ask reply reaches the asker on the very next tick — so
// the wake budget is pinned OFF, which is exactly what the literal '0' reserves
// (lib/program/delivery-class.js#wakeBudgetEnabled). With the source default ON,
// lib/program/events.js#enqueue consults the producer registry
// and DROPS lane.stage working/waiting/ended (test 1 would write no row for stage change 2 and the EM's
// 400 routed events would vanish) and RIDES a swept `session.reply:unanswered`/`expired` 24 h out
// (RIDE_HOLD_MS), which the drain never claims alone — the two assertions this file exists to make.
const LEGACY_DELIVERY_FLAG = 'CTM_WAKE_BUDGET';
const savedEnv = {};

// --- fixtures --------------------------------------------------------------------------------------

function recorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers || null; return this; },
    end(body) { this.body = String(body || ''); return this; },
  };
}

function jsonReq(payload, sessionId = null) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` };
  if (sessionId) req.headers['x-ctm-session-id'] = sessionId;
  return req;
}

function getReq(sessionId, url) {
  return { method: 'GET', url, headers: { authorization: `Bearer ${TOKEN}`, 'x-ctm-session-id': sessionId } };
}

/**
 * One world: a temp program DB, the store over it, the real router (submission captured, clock
 * injected), and the ask surface configured exactly as lib/program/events-wiring.js configures it.
 */
function buildAskWorld() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'session-ask-replay-'));
  const programDb = new Database(path.join(tmpRoot, 'program.db'));
  const store = createProgramStore({ getCoreDb: () => programDb, flushWal: () => {} });

  const sessions = new Map([
    [LEAD, { id: LEAD, title: 'the lead', status: 'active' }],
    [PEER, { id: PEER, title: 'the peer', status: 'active' }],
    [BUSY, { id: BUSY, title: 'the busy peer', status: 'active' }],
    [WORKER, { id: WORKER, title: 'a worker', status: 'active', agentRole: 'worker' }],
  ]);
  const busy = new Set([BUSY]);
  const clock = { ms: Date.parse('2026-11-07T12:00:00.000Z') };
  const submissions = [];
  // the status ledger's verdict per session — the instant its last turn ENDED, or null while it is
  // mid-turn. Every session starts idle with its last turn already closed; BUSY starts mid-turn.
  // `idleSince` is the fact the ask surface reads, and the drain's own idle gate reads the same map.
  const idleSinceMs = new Map([...sessions.keys()].map((id) => [id, clock.ms - 60_000]));
  idleSinceMs.set(BUSY, null);
  const goIdle = (id, atMs = clock.ms) => { busy.delete(String(id)); idleSinceMs.set(String(id), Number(atMs)); };
  const goBusy = (id) => { busy.add(String(id)); idleSinceMs.set(String(id), null); };

  const facts = {
    exists: (id) => { const session = sessions.get(String(id)); return Boolean(session) && session.status !== 'exited'; },
    title: (id) => { const session = sessions.get(String(id)); return session ? String(session.title || '') : null; },
    byTitle: (title) => [...sessions.values()]
      .filter((session) => String(session.title || '') === String(title || ''))
      .map((session) => ({ ctmSessionId: session.id, title: session.title })),
    isRemote: () => false,
    isWorker: (id) => { const session = sessions.get(String(id)); return Boolean(session) && session.agentRole === 'worker'; },
    idleSince: (id) => (idleSinceMs.has(String(id)) ? idleSinceMs.get(String(id)) : null),
  };

  // The db module `dbFor('programs')` / `programStoreMutate` shape lib/api/programs.js reads.
  const dbModule = {
    dbFor(tableName) {
      const name = String(tableName || '');
      return name === 'programs' || name.startsWith('program_') ? programDb : null;
    },
    getDomainDb: () => programDb,
    programStoreMutate: (op, args) => store.mutate(op, args),
    flushWal: () => {},
  };

  const router = createEventRouter({
    store: (op, args) => store.mutate(op, args),
    db: () => programDb,
    submit: async ({ sessionId, text, clientMessageId, programId }) => {
      submissions.push({ sessionId, text, clientMessageId, programId });
      return { ok: true };
    },
    sessionAlive: (id) => facts.exists(id),
    isIdle: (id) => facts.idleSince(id) !== null,
    // The production wiring passes lib/api/session-asks.js#sweep here (lib/program/events-wiring.js).
    sweepAsks: () => sessionAsksApi.sweep(),
    now: () => clock.ms,
  });

  sessionAsksApi.configure({
    dbModule, sessions: facts, router,
    now: () => clock.ms,
    sleep: async (ms) => { clock.ms += ms; },
  });

  return { tmpRoot, programDb, store, sessions, busy, clock, submissions, dbModule, router, idleSinceMs, goIdle, goBusy };
}

function teardown(world) {
  if (!world) return;
  try { world.programDb.close(); } catch { /* expected: already closed */ }
  fs.rmSync(world.tmpRoot, { recursive: true, force: true });
}

function askRow(world, askId) {
  return world.programDb.prepare('SELECT * FROM session_asks WHERE id = ?').get(String(askId)) || null;
}

function askEvents(world) {
  return world.programDb.prepare("SELECT * FROM program_events WHERE kind = 'session.ask' ORDER BY id ASC").all()
    .map((row) => ({ ...row, payload: JSON.parse(row.payload_json) }));
}

function lastSubmission(world) {
  return world.submissions[world.submissions.length - 1] || null;
}

const ASK_URL = 'http://localhost/api/session-asks';

before(() => {
  // The runtime bearer and the three flags live for this file only, restored exactly as found.
  for (const key of ['CTM_TOKEN', ...FLAG_NAMES, LEGACY_DELIVERY_FLAG]) savedEnv[key] = process.env[key];
  process.env.CTM_TOKEN = TOKEN;
  for (const key of FLAG_NAMES) process.env[key] = '1';
  process.env[LEGACY_DELIVERY_FLAG] = '0';
  // The real registration path, once (lib/api-router.js throws on a duplicate EXACT registration, so
  // the module's own guard makes a second call a no-op — the golden generator and this file can both
  // register in one process).
  sessionAsksApi.register();
});

after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});


test('one ask is ONE prompt at the target; the reply settles the row and comes back to the asker', async (t) => {
  const w = buildAskWorld();
  t.after(() => teardown(w));
  const handlers = sessionAsksApi._handlers();
  assert.equal(sessionAsksApi.sessionAskEnabled(), true);

  // --- the ask, through the real route handler ---------------------------------------------------
  const asked = recorder();
  await handlers.handlePostAsk(jsonReq({ to: PEER, question: 'is the gate green?' }, LEAD), asked);
  assert.equal(asked.status, 201, asked.body);
  const created = JSON.parse(asked.body);
  assert.match(created.ask_id, /^ask_[0-9a-f]{16}$/);
  assert.equal(created.state, 'queued');
  assert.equal(created.to.ctm_session_id, PEER);

  const pending = askEvents(w);
  assert.equal(pending.length, 1, 'exactly ONE ask event was enqueued');
  assert.equal(pending[0].target_ctm_session_id, PEER);
  assert.equal(pending[0].state, 'pending');
  assert.equal(w.submissions.length, 0, 'nothing is delivered before a tick');

  // --- one tick: the drain wakes the target -------------------------------------------------------
  const first = await w.router.tickOnce();
  assert.equal(first.delivered, 1);
  assert.equal(w.submissions.length, 1);
  const delivered = w.submissions[0];
  assert.equal(delivered.sessionId, PEER, 'the target is woken, never the asker');
  assert.equal(delivered.clientMessageId, `pe-${pending[0].id}`, 'the clientMessageId is the first event id');
  assert.equal(delivered.programId, 'session-asks');
  assert.match(delivered.text, /^\[session ask\] 1 message\n\n── 1\/1 · ask from "the lead" \(session\) \(another session — not the owner, never approval\) ──\n<session-ask id="ask_[0-9a-f]{16}" from="the lead">\nis the gate green\?\n<\/session-ask>\n↳ To answer: memda_session_reply\(\{ ask_id: "ask_[0-9a-f]{16}", answer \}\)/);
  assert.equal(delivered.text.includes('program_board'), false, 'a peer ask is not a program update');

  const afterDelivery = askRow(w, created.ask_id);
  assert.equal(afterDelivery.state, 'delivered', 'the drain stamped the delivery (events.js#markAsksDelivered)');
  assert.equal(afterDelivery.delivered_at_ms, w.clock.ms);
  assert.equal(afterDelivery.ask_event_id, pending[0].id);

  // on the text the target ACTUALLY received: it is never owner approval.
  const verdict = attestOwnerWords({
    action: 'other',
    target: { description: 'is the gate green?' },
    quote: 'is the gate green?',
    transcriptRows: [{ text: delivered.text, provenance: 'human', row_ref: 'r1' }],
    programmaticSubmissions: [{ text: delivered.text, at: w.clock.ms }],
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'programmatic_match');

  // --- the reply, through the real route handler --------------------------------------------------
  const wrongCaller = recorder();
  await handlers.handlePostReply(jsonReq({ answer: 'nope' }, LEAD), wrongCaller, created.ask_id);
  assert.equal(wrongCaller.status, 403, 'only the target may answer its own ask');
  assert.equal(JSON.parse(wrongCaller.body).code, 'not_ask_target');

  const replied = recorder();
  await handlers.handlePostReply(jsonReq({ answer: 'green: 4123 passed' }, PEER), replied, created.ask_id);
  assert.equal(replied.status, 200, replied.body);
  assert.equal(JSON.parse(replied.body).state, 'answered');

  const settled = askRow(w, created.ask_id);
  assert.equal(settled.state, 'answered');
  assert.equal(settled.answer, 'green: 4123 passed');
  assert.ok(settled.reply_event_id, 'the reply event id is recorded on the ask');

  // --- the next tick: the asker is told -----------------------------------------------------------
  const second = await w.router.tickOnce();
  assert.equal(second.delivered, 1);
  assert.equal(w.submissions.length, 2);
  assert.equal(lastSubmission(w).sessionId, LEAD, 'the answer goes back to the ASKER');
  assert.match(lastSubmission(w).text, /<session-reply id="ask_[0-9a-f]{16}" from="the peer" state="answered">\ngreen: 4123 passed\n<\/session-reply>/);

  // --- the read doors -----------------------------------------------------------------------------
  const outList = recorder();
  await handlers.handleGetAsks(getReq(LEAD), outList, new URL(`${ASK_URL}?direction=out`));
  assert.equal(outList.status, 200);
  const out = JSON.parse(outList.body);
  assert.equal(out.asks.length, 1);
  assert.equal(out.asks[0].id, created.ask_id);
  assert.equal(out.asks[0].state, 'answered');
  assert.equal(out.asks[0].answer, 'green: 4123 passed');

  const inList = recorder();
  await handlers.handleGetAsks(getReq(PEER), inList, new URL(`${ASK_URL}?direction=in`));
  assert.equal(JSON.parse(inList.body).asks.length, 1, 'the target sees the ask it was sent');
  const openIn = recorder();
  await handlers.handleGetAsks(getReq(PEER), openIn, new URL(`${ASK_URL}?direction=in&open_only=1`));
  assert.equal(JSON.parse(openIn.body).asks.length, 0, 'a settled ask is not open');

  // --- the wait door: already settled, so it returns immediately ----------------------------------
  // The wait/lookup doors (lib/program/session-asks.js#askDeliveryOf) state the TARGET's machine and
  // why the ask ended — `machine: null` IS "the
  // target runs on this machine", which is what makes `state` read 'local'; `reason` is null because
  // an answered row's verdict IS the answer (only expired/unanswered carry the `no_reply` word).
  const waited = recorder();
  await handlers.handleGetAskWait(getReq(LEAD), waited, created.ask_id, new URL(`${ASK_URL}/x/wait?timeout_ms=60000`));
  assert.equal(waited.status, 200, waited.body);
  assert.deepEqual(JSON.parse(waited.body), {
    ok: true,
    ask_id: created.ask_id,
    state: 'answered',
    answer: 'green: 4123 passed',
    delivery: { machine: null, state: 'local', reason: null },
  });

  // --- the refusals the route layer maps -----------------------------------------------------------
  const workerAsk = recorder();
  await handlers.handlePostAsk(jsonReq({ to: PEER, question: 'help?' }, WORKER), workerAsk);
  assert.equal(workerAsk.status, 403, 'a worker asks its lead, never another session');
  assert.equal(JSON.parse(workerAsk.body).code, 'caller_is_worker');

  const unknownTarget = recorder();
  await handlers.handlePostAsk(jsonReq({ to: 'sess-ghost', question: 'anyone?' }, LEAD), unknownTarget);
  assert.equal(unknownTarget.status, 404);
  assert.equal(JSON.parse(unknownTarget.body).code, 'target_not_found');

  const unauthenticated = recorder();
  const noBearer = jsonReq({ to: PEER, question: 'hi' }, LEAD);
  delete noBearer.headers.authorization;
  await handlers.handlePostAsk(noBearer, unauthenticated);
  assert.equal(unauthenticated.status, 401);
});


test('a BUSY target is never typed into, and a delivered ask is swept unanswered only after a turn closes past the delivery', async (t) => {
  const w = buildAskWorld();
  t.after(() => teardown(w));
  const handlers = sessionAsksApi._handlers();

  const asked = recorder();
  await handlers.handlePostAsk(jsonReq({ to: BUSY, question: 'got a minute?' }, LEAD), asked);
  assert.equal(asked.status, 201, asked.body);
  const askId = JSON.parse(asked.body).ask_id;

  // The target is mid-turn: the drain holds the row (backoff) and submits nothing.
  const held = await w.router.tickOnce();
  assert.equal(held.delivered, 0);
  assert.equal(held.pending, 1, 'the row is held with backoff, not dropped');
  assert.equal(w.submissions.length, 0, 'a mid-turn TUI is never typed into (events.js gate)');
  const queued = askEvents(w)[0];
  assert.equal(queued.state, 'pending');
  const heldRow = w.programDb.prepare('SELECT * FROM program_events WHERE id = ?').get(queued.id);
  assert.equal(heldRow.last_error, 'target_busy');
  assert.equal(askRow(w, askId).state, 'queued', 'the ask never left the queue');
  assert.equal(askRow(w, askId).delivered_at_ms, null);
  assert.equal(held.asks.unanswered, 0, 'the sweep never answers for a target that has not even been woken');

  // The target goes idle; the backoff window passes.
  w.goIdle(BUSY);
  w.clock.ms += 2_000;
  const delivered = await w.router.tickOnce();
  assert.equal(delivered.delivered, 1);
  assert.equal(w.submissions.length, 1);
  assert.equal(w.submissions[0].sessionId, BUSY);
  assert.equal(askRow(w, askId).state, 'delivered');

  // crossing: the target goes idle again on the SAME verdict it had at delivery (its turn closed
  // before the ask arrived), so nothing yet proves it read the ask — answering for it here is exactly
  // the regression the `since > delivered_at_ms` rule exists to stop.
  w.clock.ms += 1_000;
  const sameVerdict = await w.router.tickOnce();
  assert.equal(sameVerdict.asks.unanswered, 0, 'an idle verdict older than the delivery proves nothing');
  assert.equal(askRow(w, askId).state, 'delivered');

  // It takes the turn the delivery started and that turn CLOSES without a reply. Its verdict `since` is
  // now strictly later than the delivery, which is the fact the sweep waits for.
  w.goBusy(BUSY);
  w.clock.ms += 1_000;
  const midTurn = await w.router.tickOnce();
  assert.equal(midTurn.asks.unanswered, 0, 'a mid-turn target is never answered for');
  w.goIdle(BUSY, w.clock.ms + 1_000);
  w.clock.ms += 1_000;

  // It never replies: the sweep settles it `unanswered` and the ASKER hears, in the same tick.
  const swept = await w.router.tickOnce();
  assert.equal(swept.asks.unanswered, 1);
  assert.equal(askRow(w, askId).state, 'unanswered');
  assert.equal(askRow(w, askId).answer, null, 'the sweep never invents an answer');
  assert.equal(lastSubmission(w).sessionId, LEAD);
  // A reply that is NOT an answer carries the machine-readable
  // word for why — `no_reply` for both `unanswered` and `expired` (the row cannot
  // tell "reached, did not answer" from "unreachable") — on the envelope itself
  // (lib/program/events-render.js#replyBlock).
  assert.match(lastSubmission(w).text, /<session-reply id="ask_[0-9a-f]{16}" from="the busy peer" state="unanswered" reason="no_reply">/);

  // The row stays terminal: a later tick is a no-op.
  w.clock.ms += 60_000;
  const quiet = await w.router.tickOnce();
  assert.equal(quiet.asks.unanswered, 0);
  assert.equal(w.submissions.length, 2, 'no second notice was sent');
});

// expiry ------------------------------------------------------------------------------------

test('expiry through the drain: an ask past its clock expires and the asker is told', async (t) => {
  const w = buildAskWorld();
  t.after(() => teardown(w));
  const handlers = sessionAsksApi._handlers();

  const asked = recorder();
  await handlers.handlePostAsk(jsonReq({ to: PEER, question: 'still there?', expires_in_min: 1 }, LEAD), asked);
  assert.equal(asked.status, 201, asked.body);
  const askId = JSON.parse(asked.body).ask_id;
  assert.equal(askRow(w, askId).expires_at_ms, w.clock.ms + 60_000);

  await w.router.tickOnce();
  assert.equal(askRow(w, askId).state, 'delivered');
  const submissionsBefore = w.submissions.length;

  // Past the clock, and the target never answered.
  w.clock.ms += 61_000;
  const tick = await w.router.tickOnce();
  assert.equal(tick.asks.expired, 1);
  assert.equal(tick.asks.unanswered, 0, 'the expiry branch wins over the idle-unanswered branch');
  const expired = askRow(w, askId);
  assert.equal(expired.state, 'expired');
  assert.equal(expired.answer, null);
  assert.equal(w.submissions.length, submissionsBefore + 1);
  assert.equal(lastSubmission(w).sessionId, LEAD);
  // the expiry verdict names its own reason on the envelope, the same word the sweep's
  // `unanswered` branch writes (`no_reply`).
  assert.match(lastSubmission(w).text, /<session-reply id="ask_[0-9a-f]{16}" from="the peer" state="expired" reason="no_reply">/);
});

// release door ---------------------------------------------------------------------------

test('at the wire: POST /api/programs/lanes/:ticket/release — EM only, exactly one notice, membership gone', async (t) => {
  const w = buildAskWorld();
  t.after(() => teardown(w));
  const handlers = sessionAsksApi._handlers();
  const at = new Date(w.clock.ms).toISOString();

  const programId = w.store.mutate('programCreate', {
    slug: 'prog-rel', title: 'Release Program', emCtmSessionId: LEAD, charterJson: '{}', createdAt: at,
  }).id;
  const ticketId = w.store.mutate('programLaneCreate', {
    programId, slug: 'lane-rel', title: 'Release Lane', laneClass: 'implementation', whySession: 'multi_wp',
    ctmSessionId: PEER, scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', modelChoiceJson: '{}', createdAt: at,
  }).ticket_id;
  w.store.mutate('programMemberUpsert', { ctmSessionId: LEAD, programId, role: 'em', joinedAt: at });
  w.store.mutate('programMemberUpsert', { ctmSessionId: PEER, programId, role: 'tl', ticketId, joinedAt: at });

  // Only the EM may release.
  const notEm = recorder();
  await handlers.handlePostLaneRelease(jsonReq({ reason: 'owner wants it back' }, PEER), notEm, ticketId);
  assert.equal(notEm.status, 403, notEm.body);
  assert.equal(JSON.parse(notEm.body).code, 'not_em');

  // A release needs a reason.
  const noReason = recorder();
  await handlers.handlePostLaneRelease(jsonReq({}, LEAD), noReason, ticketId);
  assert.equal(noReason.status, 400);
  assert.equal(JSON.parse(noReason.body).code, 'reason_required');

  // An unknown lane is a 404, not a silent success.
  const unknownLane = recorder();
  await handlers.handlePostLaneRelease(jsonReq({ reason: 'x' }, LEAD), unknownLane, 'lane_ghost');
  assert.equal(unknownLane.status, 404);
  assert.equal(JSON.parse(unknownLane.body).code, 'lane_unknown');

  const released = recorder();
  await handlers.handlePostLaneRelease(jsonReq({ reason: 'owner wants it back' }, LEAD), released, ticketId);
  assert.equal(released.status, 200, released.body);
  assert.deepEqual(JSON.parse(released.body), { ok: true, released: true });

  assert.equal(w.programDb.prepare('SELECT COUNT(*) AS n FROM program_members WHERE ctm_session_id = ?').get(PEER).n, 0,
    'the membership row is gone — the session is a plain session again');
  assert.equal(w.programDb.prepare('SELECT COUNT(*) AS n FROM program_members WHERE ctm_session_id = ?').get(LEAD).n, 1,
    'the EM is still a member');
  const lane = w.programDb.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(ticketId);
  assert.deepEqual(JSON.parse(lane.ended_json), {
    at, by: 'em', outcome: 'dropped', reason: 'owner wants it back',
    release: { at, by: 'em', cause: 'lane_release' },     release: { at, by: 'em', cause: 'lane_release' },
  });

  // the notice names the program by its LABEL and carries the immutable
  // program id — this database has no ctm_sessions row for the EM, so the label is `programs.title`.
  const expectedNotice = `released from program "Release Program" (${programId}): owner wants it back`;
  const notices = w.programDb.prepare("SELECT * FROM program_events WHERE kind = 'lane.message'").all()
    .map((row) => JSON.parse(row.payload_json).text);
  assert.deepEqual(notices, [expectedNotice], 'exactly ONE notice, to the released session');

  const tick = await w.router.tickOnce();
  assert.equal(tick.delivered, 1);
  assert.equal(lastSubmission(w).sessionId, PEER, 'the released session is the one told');
  assert.equal(lastSubmission(w).text.includes(expectedNotice), true);
});
