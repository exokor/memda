'use strict';
const S = require('../state');
const pworld = require('../parts/01-world');
const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');
const EM = 'sess-em';
const T0 = 1_000_000;

// A `lane.message` now names
// its sender and a program header names the reader's seat. A payload produced BEFORE carries no
// `from_line` (every fixture here is one), so it renders the one anonymous form leaves — and the
// header keeps its historical prefix, with ` · you are its TL` appended for a member target.
const ANON_SENDER = '(sender not recorded)';
const MSG_PREFIX = `message from ${ANON_SENDER}: `;
const LANE_MSG_PREFIX = (lane) => `lane ${lane}: from your EM ${ANON_SENDER}: `;



// @test-inputs: ../../../lib/program/events.js ../../../lib/program/rulings.js ../../../lib/program/report.js ../../../lib/program/store-read.js ../../../lib/program/stage.js ../../../lib/storage/program-store.js ../../../lib/migrations/v64-program-store.js ../../../lib/program/events/

// The program event router.
//
// Tier: unit. The router is driven through its real entry point (createEventRouter) over an
// in-memory SQLite handle with the real program store, and every platform fact (submit, session
// liveness, idle verdict, the landing job reader, the clock) is a fake — so this file never opens a
// port, never spawns a process, never requires ../db or ../lib/api-router, and never reads the wall
// clock for a decision. One measurement is NOT here: it needs a live dev session.
//
// The RULING DELTA rides the same drain: a
// program member behind on the owner's ruling version gets lib/program/rulings.js#renderDelta
// prefixed to the coalesced prompt, and the watermark moves only on a delivered submit. The
// collaborator is the module's own default (built from this router's store/db/now), so the tests
// drive the real wiring rather than a stub.





{ const __split_t = require('../../../lib/storage/program-store'); S.createProgramStore = __split_t.createProgramStore; }
{ const __split_t = require('../../../lib/program/rulings'); S.createRulings = __split_t.createRulings; }
{ const __split_t = require('../../../lib/program/report'); S.recordReport = __split_t.recordReport; }
{ const __split_t = require('../../../lib/program/events'); S.createEventRouter = __split_t.createEventRouter; S.stageBeforeReport = __split_t.stageBeforeReport; S.stageChangeEvent = __split_t.stageChangeEvent; S.backoffMsFor = __split_t.backoffMsFor; S.buildPrompt = __split_t.buildPrompt; S.EVENT_BACKOFF = __split_t.EVENT_BACKOFF; S.EVENT_KINDS = __split_t.EVENT_KINDS; S.LANDING_TERMINAL_STATES = __split_t.LANDING_TERMINAL_STATES; }

S.OPEN_DBS = [];
test.after(() => {
  for (const db of S.OPEN_DBS) db.close();
});




// --- constants and pure helpers -------------------------------------------------------------------

test('EVENT_BACKOFF is DSH\'s 2 s/60 s/60 s triple and EVENT_KINDS is the routing vocabulary', () => {
  assert.deepEqual({ ...S.EVENT_BACKOFF }, { firstMs: 2_000, maxMs: 60_000, leaseMs: 60_000 });
  assert.deepEqual([...S.EVENT_KINDS], [
    'landing.settled', 'lane.stage', 'lane.question', 'lane.approval', 'ruling.changed', 'watchdog.alert', 'lane.message',
    'grant.issued', // the owner-grant delivery kind
    'grant.decided', // the owner's click decision, told to the requesting EM
    'lane.landing', // the one "landed" row to the EM
    'session.ask', 'session.reply', // a session ask and its reply
    'program.watch', 'program.unwatch', // the watch/unwatch notice pair
    'program.relay', 'program.join', 'program.release', // the cross-machine kinds
    'program.notice', // the home's notice to the session it was continued from — the one kind whose target is deliberately NOT a program member
    'program.promoted', 'program.auto_adopted', // the auto-promotion and auto-adopt notices to the new EM
    'lane.unreachable', // the drain's own notice to a program's EM when a lane settled target_gone
    'lane.resume_blocked', // the 2-min stuck-screen notice to a program's EM (lib/program/lane-resume-blocked.js)
    'attention', // a holder's notice, delivered under the fixed-label program_id 'session-notices'
    'ask.settle', // the outbox kind a remote ask's settle goes home under
    'lane.evidence', // the unverified-ready evidence fact
    'program.ledger', // the ONE per-program progress-ledger row per tick
    'lead_policy.cell_move', // one info-only notice to the EM per calibration cell move
    'lead_policy.measured_move', // one info-only notice to the EM per measured rule move (lib/program/events-render.js EVENT_KINDS, classified 'ride' in lib/program/delivery-class.js)
  ]);
  // `parked_conflict` is terminal too.
  assert.deepEqual([...S.LANDING_TERMINAL_STATES], ['landed', 'failed', 'blocked', 'canceled', 'parked_conflict']);
});

test('backoffMsFor doubles from 2 s and caps at 60 s', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 40].map(S.backoffMsFor), [2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
});

test('stageChangeEvent: person/*, ended and a DIFFERENT wait kind move the EM; progress and the same wait do not', () => {
  assert.equal(S.stageChangeEvent({ stage: 'working' }, { stage: 'working' }), null, 'progress never wakes');
  assert.equal(S.stageChangeEvent({ stage: 'waiting', waiting_on: { kind: 'owner' } }, { stage: 'working' }), null);
  assert.equal(S.stageChangeEvent({ stage: 'idle' }, { stage: 'idle' }), null);
  assert.deepEqual(S.stageChangeEvent({ stage: 'working' }, { stage: 'person', action: 'blocked' }), { reason: 'person/blocked' });
  assert.deepEqual(S.stageChangeEvent({ stage: 'working' }, { stage: 'person', action: 'review' }), { reason: 'person/review' });
  assert.deepEqual(S.stageChangeEvent({ stage: 'working' }, { stage: 'ended' }), { reason: 'ended' });
  assert.deepEqual(
    S.stageChangeEvent({ stage: 'waiting', waiting_on: { kind: 'owner' } }, { stage: 'waiting', waiting_on: { kind: 'landing_job', id: 'j1' } }),
    { reason: 'waiting/landing_job' },
  );
  assert.equal(
    S.stageChangeEvent({ stage: 'waiting', waiting_on: { kind: 'owner' } }, { stage: 'waiting', waiting_on: { kind: 'owner', question: 'q?' } }),
    null,
    'the same dependency kind is not news',
  );
});

test('buildPrompt: one short header, one line per fact, and a next action — never a JSON dump', () => {
  const text = S.buildPrompt({
    programLabel: 'prog-one',
    events: [
      { kind: 'lane.stage', payload: { slug: 'lane-one', stage: 'person', action: 'blocked', report: { state: 'blocked', summary: 'stuck on X' } } },
      { kind: 'landing.settled', payload: { slug: 'lane-one', job_id: 'j1', state: 'landed', verdict: 'clear' } },
    ],
  });
  const lines = text.split('\n');
  // The header carries the program LABEL; buildPrompt itself is pure, so this is the
  // value the drain passed in.
  assert.equal(lines[0], '[program prog-one] 2 updates');
  assert.match(lines[1], /^- lane lane-one: person\/blocked/);
  assert.match(lines[2], /^- lane lane-one: landing job j1 is landed/);
  assert.match(lines[3], /^Next: /);
  const long = S.buildPrompt({
    programLabel: 'prog-one',
    events: [{ kind: 'watchdog.alert', payload: { alert: 'x'.repeat(2000) } }],
  });
  for (const line of long.split('\n')) assert.ok(line.length <= 400, 'every line stays inside the 400-char budget');
});

// --- producers: onReport ------------------------------------------------------------------

test('a progress report that leaves the stage alone produces NO EM event; a blocked report produces one', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });

  assert.deepEqual(await router.onReport({
    programId: w.programId, ticketId: w.ticketId,
    before: { stage: 'working' }, after: { stage: 'working' }, report: { state: 'progress', summary: 'still going' },
  }), []);
  assert.equal(pworld.eventRows(w.db).length, 0, 'a progress report writes nothing');

  const ids = await router.onReport({
    programId: w.programId, ticketId: w.ticketId,
    before: { stage: 'working' }, after: { stage: 'person', action: 'blocked' }, report: { state: 'blocked', summary: 'stuck' },
  });
  assert.equal(ids.length, 1);
  const rows = pworld.eventRows(w.db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'lane.stage');
  assert.equal(rows[0].target_ctm_session_id, EM, 'the EM is the only target of a stage change');
  const payload = JSON.parse(rows[0].payload_json);
  assert.equal(payload.stage, 'person');
  assert.equal(payload.action, 'blocked');
  assert.equal(payload.report.state, 'blocked');
  assert.equal(payload.slug, 'lane-one');

  // A question is person/answer — still exactly one event.
  await router.onReport({
    programId: w.programId, ticketId: w.ticketId,
    before: { stage: 'working' }, after: { stage: 'person', action: 'answer' }, report: { state: 'blocked', question: 'which branch?' },
  });
  assert.equal(pworld.eventRows(w.db).length, 2);
});

S.stageEventRows = (db) => pworld.eventRows(db, "WHERE kind = 'lane.stage'");

test('a report that answers a delivered lane.message wakes the EM even with NO stage change', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });
  const owner = { kind: 'owner' };
  pworld.appendReport(w, { state: 'waiting', waitingOn: owner, at: '2026-11-05T00:10:00.000Z' });
  pworld.deliveredLaneMessage(w, { deliveredAtMs: Date.parse('2026-11-05T00:20:00.000Z') });
  pworld.appendReport(w, { state: 'waiting', waitingOn: owner, at: '2026-11-05T00:30:00.000Z' });

  const ids = await router.onReport({
    programId: w.programId, ticketId: w.ticketId,
    before: { stage: 'waiting', waiting_on: owner }, after: { stage: 'waiting', waiting_on: owner },
    report: { state: 'waiting', summary: 'answered the EM' },
  });
  assert.equal(ids.length, 1, 'exactly one event for the reply');
  const rows = S.stageEventRows(w.db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].target_ctm_session_id, EM, 'the EM is the reply\'s target');
  const payload = JSON.parse(rows[0].payload_json);
  assert.equal(payload.reason, 'reply/waiting');
  assert.equal(payload.reply, true);
});

test('a progress report with no EM message produces NO event', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });
  pworld.appendReport(w, { state: 'progress', at: '2026-11-05T00:10:00.000Z' });
  pworld.appendReport(w, { state: 'progress', at: '2026-11-05T00:30:00.000Z' });
  assert.deepEqual(await router.onReport({
    programId: w.programId, ticketId: w.ticketId,
    before: { stage: 'working' }, after: { stage: 'working' }, report: { state: 'progress' },
  }), []);
  assert.equal(S.stageEventRows(w.db).length, 0);
});

test('a message still PENDING has not reached the TL, so a report cannot answer it', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });
  pworld.appendReport(w, { state: 'progress', at: '2026-11-05T00:10:00.000Z' });
  w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message',
    payloadJson: JSON.stringify({ text: 'still queued' }), nextRetryAtMs: 0, createdAtMs: 0,
  });
  pworld.appendReport(w, { state: 'progress', at: '2026-11-05T00:30:00.000Z' });
  assert.deepEqual(await router.onReport({
    programId: w.programId, ticketId: w.ticketId,
    before: { stage: 'working' }, after: { stage: 'working' }, report: { state: 'progress' },
  }), []);
  assert.equal(S.stageEventRows(w.db).length, 0);
});

test('the reply closes the edge — a second report with no newer message enqueues nothing', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });
  const owner = { kind: 'owner' };
  pworld.appendReport(w, { state: 'waiting', waitingOn: owner, at: '2026-11-05T00:10:00.000Z' });
  pworld.deliveredLaneMessage(w, { deliveredAtMs: Date.parse('2026-11-05T00:20:00.000Z') });
  pworld.appendReport(w, { state: 'waiting', waitingOn: owner, at: '2026-11-05T00:30:00.000Z' });
  const args = {
    programId: w.programId, ticketId: w.ticketId,
    before: { stage: 'waiting', waiting_on: owner }, after: { stage: 'waiting', waiting_on: owner },
    report: { state: 'waiting' },
  };
  assert.equal((await router.onReport(args)).length, 1, 'the first report answers the message');
  // A second report, still no newer delivered message: the edge is already closed.
  pworld.appendReport(w, { state: 'waiting', waitingOn: owner, at: '2026-11-05T00:40:00.000Z' });
  assert.deepEqual(await router.onReport(args), []);
  assert.equal(S.stageEventRows(w.db).length, 1);
});

test('a message delivered BEFORE the previous report is not a reply to this one', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });
  const owner = { kind: 'owner' };
  pworld.deliveredLaneMessage(w, { deliveredAtMs: Date.parse('2026-11-05T00:05:00.000Z') });
  pworld.appendReport(w, { state: 'waiting', waitingOn: owner, at: '2026-11-05T00:10:00.000Z' });
  pworld.appendReport(w, { state: 'waiting', waitingOn: owner, at: '2026-11-05T00:30:00.000Z' });
  assert.deepEqual(await router.onReport({
    programId: w.programId, ticketId: w.ticketId,
    before: { stage: 'waiting', waiting_on: owner }, after: { stage: 'waiting', waiting_on: owner },
    report: { state: 'waiting' },
  }), []);
  assert.equal(S.stageEventRows(w.db).length, 0);
});

test('a stage change AND a reply together is ONE event — the stage-change reason, reply: true', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });
  pworld.appendReport(w, { state: 'waiting', waitingOn: { kind: 'owner' }, at: '2026-11-05T00:10:00.000Z' });
  pworld.deliveredLaneMessage(w, { deliveredAtMs: Date.parse('2026-11-05T00:20:00.000Z') });
  pworld.appendReport(w, { state: 'blocked', at: '2026-11-05T00:30:00.000Z' });
  const ids = await router.onReport({
    programId: w.programId, ticketId: w.ticketId,
    before: { stage: 'waiting', waiting_on: { kind: 'owner' } },
    after: { stage: 'person', action: 'blocked' },
    report: { state: 'blocked' },
  });
  assert.equal(ids.length, 1, 'exactly one event, never two');
  const rows = S.stageEventRows(w.db);
  assert.equal(rows.length, 1);
  const payload = JSON.parse(rows[0].payload_json);
  assert.equal(payload.reason, 'person/blocked', 'the stage-change reason wins');
  assert.equal(payload.reply, true);
});

test('a lane\'s FIRST report answers a message delivered after the lane was created', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });
  // The lane row's created_at is world()'s fixed timestamp, and no previous report exists.
  pworld.deliveredLaneMessage(w, { deliveredAtMs: Date.parse('2026-11-05T00:05:00.000Z') });
  pworld.appendReport(w, { state: 'progress', at: '2026-11-05T00:10:00.000Z' });
  const ids = await router.onReport({
    programId: w.programId, ticketId: w.ticketId,
    before: { stage: 'working' }, after: { stage: 'working' }, report: { state: 'progress' },
  });
  assert.equal(ids.length, 1);
  const payload = JSON.parse(S.stageEventRows(w.db)[0].payload_json);
  assert.equal(payload.reason, 'reply/progress', 'a pure reply names the report state');
  assert.equal(payload.reply, true);
});

test('a reply lane.stage line says so; a lane.message with no lane drops the empty "lane :"', () => {
  const { eventLine } = require('../../../lib/program/events');
  const replyLine = eventLine({
    kind: 'lane.stage',
    payload: { slug: 'lane-one', stage: 'waiting', reason: 'reply/waiting', reply: true, waiting_on: { kind: 'owner' } },
  });
  assert.equal(replyLine, 'lane lane-one: waiting — reply to your message — waiting on owner');
  // The screenshot's "lane : <text>" artefact: a message payload carries only `text` (program-ops.js:265).
  // Such a row now names its sender as unrecorded rather than rendering bare text.
  assert.equal(eventLine({ kind: 'lane.message', payload: { text: 'hello EM' } }), `${MSG_PREFIX}hello EM`);
  assert.equal(eventLine({ kind: 'lane.message', payload: { slug: 'lane-one', text: 'hello EM' } }), `${LANE_MSG_PREFIX('lane-one')}hello EM`);
});

test('onReport derives the program from the ticket when the caller passes none, and enqueues nothing without an EM', async () => {
  const w = pworld.world({ programOverrides: { emCtmSessionId: '' } });
  const clock = pworld.fakeClock();
  const { router } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });
  assert.deepEqual(await router.onReport({
    ticketId: w.ticketId, before: { stage: 'working' }, after: { stage: 'ended' },
  }), [], 'no EM session id means nowhere to route');
  assert.equal(pworld.eventRows(w.db).length, 0);
});

test('onRulingChanged: one event to the EM and to every LIVE lane; a dead lane is skipped', async () => {
  const w = pworld.world({ laneSessionId: 'sess-tl-live' });
  w.mutate('programLaneCreate', {
    programId: w.programId, slug: 'lane-two', title: 'Lane Two', laneClass: 'risky', whySession: 'multi_wp',
    ctmSessionId: 'sess-tl-dead', createdAt: '2026-11-05T00:01:00.000Z',
  });
  const clock = pworld.fakeClock();
  const { router } = pworld.makeRouter({
    db: w.db, mutate: w.mutate, clock,
    sessionAlive: (id) => id !== 'sess-tl-dead',
  });
  const ids = await router.onRulingChanged({ programId: w.programId, rulingId: 'rul_1', version: 3 });
  assert.equal(ids.length, 2, 'the EM plus the one live lane');
  const targets = pworld.eventRows(w.db).map((row) => row.target_ctm_session_id).sort();
  assert.deepEqual(targets, [EM, 'sess-tl-live'].sort());
  assert.deepEqual(JSON.parse(pworld.eventRows(w.db)[0].payload_json), { ruling_id: 'rul_1', version: 3 });
  assert.ok(pworld.eventRows(w.db).every((row) => row.kind === 'ruling.changed'));
});

test('onWatchdogAlert: exactly one watchdog.alert to the EM, carrying the alert object', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });
  assert.equal((await router.onWatchdogAlert({ programId: w.programId, alert: { kind: 'stall', lane: w.ticketId } })).length, 1);
  const rows = pworld.eventRows(w.db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'watchdog.alert');
  assert.equal(rows[0].target_ctm_session_id, EM);
});

// --- producers: sweepLandingSettled --------------------------------------------------------

test('a terminal landing job produces EXACTLY ONE landing.settled for the waiting lane; a second sweep adds none', async () => {
  const jobId = '01abcdefghjkmnpq';
  const w = pworld.world({ waitingOn: { kind: 'landing_job', id: jobId } });
  const clock = pworld.fakeClock();
  let job = { id: jobId, state: 'gated' };
  const { router } = pworld.makeRouter({
    db: w.db, mutate: w.mutate, clock, readLandingJob: () => job,
  });

  assert.deepEqual(await router.sweepLandingSettled({ programId: w.programId }), [], 'a non-terminal job settles nothing');
  job = { id: jobId, state: 'landed', verdict: 'clear', reason: null };
  const first = await router.sweepLandingSettled({ programId: w.programId });
  assert.equal(first.length, 1, 'the terminal job enqueues one event');
  assert.deepEqual(await router.sweepLandingSettled({ programId: w.programId }), [], 'the second sweep is a no-op');

  const rows = pworld.eventRows(w.db, 'WHERE kind = ?', ['landing.settled']);
  assert.equal(rows.length, 1, 'exactly one row, not one per sweep');
  assert.equal(rows[0].target_ctm_session_id, w.laneSessionId);
  assert.deepEqual(JSON.parse(rows[0].payload_json), {
    job_id: jobId, state: 'landed', verdict: 'clear', reason: null, slug: 'lane-one',
  });

  // Dedupe holds even after the row is delivered (any state counts).
  w.mutate('programEventSettle', { id: rows[0].id, state: 'delivered', nowMs: clock.now() });
  assert.deepEqual(await router.sweepLandingSettled({ programId: w.programId }), []);
});

test('sweepLandingSettled: an unreadable job file, a lane without a session and a non-landing wait are all skipped', async () => {
  const w = pworld.world({ waitingOn: { kind: 'landing_job', id: 'j-throws' } });
  w.mutate('programLaneCreate', {
    programId: w.programId, slug: 'lane-owner-wait', title: 'Owner wait', laneClass: 'design', whySession: 'owner_conversation',
    ctmSessionId: 'sess-tl-2', waitingOnJson: JSON.stringify({ kind: 'owner', question: 'q?' }), createdAt: '2026-11-05T00:02:00.000Z',
  });
  w.mutate('programLaneCreate', {
    programId: w.programId, slug: 'lane-no-session', title: 'No session', laneClass: 'design', whySession: 'owner_conversation',
    waitingOnJson: JSON.stringify({ kind: 'landing_job', id: 'j-orphan' }), createdAt: '2026-11-05T00:03:00.000Z',
  });
  const clock = pworld.fakeClock();
  const { router } = pworld.makeRouter({
    db: w.db, mutate: w.mutate, clock,
    readLandingJob: () => { throw new Error('torn read'); },
  });
  assert.deepEqual(await router.sweepLandingSettled({ programId: w.programId }), []);
  assert.equal(pworld.eventRows(w.db).length, 0);
});

// --- drain: coalescing, delivery, redelivery -----------------------------------------

test('five events due together for one target arrive as ONE submit call, keyed pe-<first id>', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router, calls } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });
  for (let i = 0; i < 5; i += 1) {
    w.mutate('programEventEnqueue', {
      programId: w.programId, targetCtmSessionId: 'sess-tl-1', kind: 'lane.message',
      payloadJson: JSON.stringify({ text: `update ${i}` }), nextRetryAtMs: 0, createdAtMs: 0,
    });
  }
  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(calls.length, 1, 'one prompt for five facts');
  assert.equal(summary.delivered, 5);
  const firstId = pworld.eventRows(w.db)[0].id;
  assert.equal(calls[0].clientMessageId, `pe-${firstId}`);
  // The target IS this program's TL, so the header names its seat.
  assert.equal(calls[0].text.split('\n')[0], '[program Program One] 5 updates · you are its TL');
  assert.equal(calls[0].text.split('\n').filter((line) => line.startsWith('- ')).length, 5);
  assert.ok(pworld.eventRows(w.db).every((row) => row.state === 'delivered'));
  assert.equal((await router.drainOnce({ owner: 'a' })).claimed, 0, 'a delivered row is never claimed again');
  assert.equal(calls.length, 1);
});

test('a forced redelivery after a lease expiry reuses the SAME clientMessageId (one logical delivery)', async () => {
  const w = pworld.world({ waitingOn: { kind: 'landing_job', id: 'j-1' } });
  const clock = pworld.fakeClock();
  await pworld.makeRouter({ db: w.db, mutate: w.mutate, clock, readLandingJob: () => ({ id: 'j-1', state: 'landed' }) })
    .router.sweepLandingSettled({ programId: w.programId });

  // Drainer A claims the row and dies before settling (a killed drainer leaves a lease behind).
  const rows = pworld.eventRows(w.db);
  const claimedByA = w.mutate('programEventClaim', { leaseOwner: 'A', leaseMs: S.EVENT_BACKOFF.leaseMs, limit: 10, nowMs: clock.now() });
  assert.equal(claimedByA.length, 1);

  // A second drainer cannot take it while the lease is live, and can once it expires.
  assert.equal(w.mutate('programEventClaim', { leaseOwner: 'B', leaseMs: 1000, limit: 10, nowMs: clock.now() }).length, 0);
  clock.advance(S.EVENT_BACKOFF.leaseMs + 1);
  const live = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock, readLandingJob: () => ({ id: 'j-1', state: 'landed' }) });
  const summary = await live.router.drainOnce({ owner: 'B' });
  assert.equal(summary.delivered, 1);
  assert.equal(live.calls.length, 1);
  assert.equal(live.calls[0].clientMessageId, `pe-${rows[0].id}`);
  assert.equal(pworld.eventRows(w.db).length, 1, 'still ONE row — a redelivery is not a second fact');
  assert.match(live.calls[0].text, /landing job j-1 is landed/);
});

// --- drain: refusals, target_gone, busy hold ------------------------------------------------

test('session_waiting_for_approval keeps the rows pending with 2 s doubling to a 60 s cap, then delivers', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const notes = [];
  const { router, calls } = pworld.makeRouter({
    db: w.db, mutate: w.mutate, clock,
    noteLaneApproval: (ticketId) => notes.push(ticketId),
    submit: () => ({ ok: false, error: 'session_waiting_for_approval', retryable: true }),
  });
  w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.stage',
    payloadJson: JSON.stringify({ slug: 'lane-one', stage: 'person', action: 'blocked' }), nextRetryAtMs: 0, createdAtMs: 0,
  });
  const rowId = pworld.eventRows(w.db)[0].id;

  const deltas = [];
  for (let i = 0; i < 7; i += 1) {
    const before = clock.t;
    const summary = await router.drainOnce({ owner: 'a' });
    assert.equal(summary.pending, 1, `attempt ${i} stays pending`);
    const row = w.db.prepare('SELECT * FROM program_events WHERE id = ?').get(rowId);
    assert.equal(row.state, 'pending');
    assert.equal(row.attempt_count, i + 1);
    assert.equal(row.lease_owner, null, 'every settle releases the lease');
    assert.equal(row.last_error, 'session_waiting_for_approval');
    deltas.push(row.next_retry_at_ms - before);
    clock.t = row.next_retry_at_ms; // time passes exactly to the retry deadline
  }
  assert.deepEqual(deltas, [2000, 4000, 8000, 16000, 32000, 60000, 60000]);
  assert.ok(notes.length >= 1 && notes.every((ticketId) => ticketId === w.ticketId), 'the lane is noted for the board');
  assert.equal(calls.length, 7);

  // The approval is answered: the very next drain delivers.
  const ok = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock, submit: () => ({ ok: true }) });
  const summary = await ok.router.drainOnce({ owner: 'a' });
  assert.equal(summary.delivered, 1);
  assert.equal(w.db.prepare('SELECT state FROM program_events WHERE id = ?').get(rowId).state, 'delivered');
});

test('a thrown submit and a non-approval refusal both leave the row pending with backoff (never lost)', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const throwing = pworld.makeRouter({
    db: w.db, mutate: w.mutate, clock,
    submit: () => { throw new Error('boom'); },
  });
  w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.stage', payloadJson: JSON.stringify({ slug: 'lane-x', stage: 'working' }), nextRetryAtMs: 0, createdAtMs: 0,
  });
  assert.equal((await throwing.router.drainOnce({ owner: 'a' })).pending, 1);
  let row = pworld.eventRows(w.db)[0];
  assert.equal(row.state, 'pending');
  assert.equal(row.last_error, 'submit_error:boom');
  assert.equal(row.next_retry_at_ms, T0 + 2000);

  clock.advance(2000);
  const refusing = pworld.makeRouter({
    db: w.db, mutate: w.mutate, clock,
    submit: () => ({ ok: false, error: 'session_resume_not_ready', retryable: true }),
  });
  assert.equal((await refusing.router.drainOnce({ owner: 'a' })).pending, 1);
  row = pworld.eventRows(w.db)[0];
  assert.equal(row.last_error, 'session_resume_not_ready');
  assert.equal(row.next_retry_at_ms, T0 + 2000 + 4000);
});

test('target_gone: an ended target\'s rows close target_gone and submit is never called', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router, calls } = pworld.makeRouter({
    db: w.db, mutate: w.mutate, clock, sessionAlive: () => false,
  });
  for (let i = 0; i < 2; i += 1) {
    w.mutate('programEventEnqueue', {
      programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message', payloadJson: '{}', nextRetryAtMs: 0, createdAtMs: 0,
    });
  }
  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(summary.gone, 2);
  assert.equal(calls.length, 0, 'a dead session is never submitted to');
  assert.ok(pworld.eventRows(w.db).every((row) => row.state === 'target_gone'));
  assert.equal((await router.drainOnce({ owner: 'a' })).claimed, 0, 'target_gone is terminal');
});

test('a busy target is held with backoff and NO submit', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router, calls } = pworld.makeRouter({
    db: w.db, mutate: w.mutate, clock, isIdle: () => false,
  });
  w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message', payloadJson: '{}', nextRetryAtMs: 0, createdAtMs: 0,
  });
  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(summary.pending, 1);
  assert.equal(calls.length, 0, 'mid-turn delivery is unproven, so it does not happen');
  const row = pworld.eventRows(w.db)[0];
  assert.equal(row.last_error, 'target_busy');
  assert.equal(row.next_retry_at_ms, T0 + 2000);
  assert.equal(row.attempt_count, 1);

  // Once idle, the same row goes out.
  const idle = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock, isIdle: () => true });
  clock.t = row.next_retry_at_ms;
  assert.equal((await idle.router.drainOnce({ owner: 'a' })).delivered, 1);
});

// --- lease ("lease-expiry re-claim") ----------------------------------------------------

test('lease: while a lease is live another claimer gets nothing; an expired lease is re-claimable', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message', payloadJson: '{}', nextRetryAtMs: 0, createdAtMs: 0,
  });
  const a = w.mutate('programEventClaim', { leaseOwner: 'A', leaseMs: 1000, limit: 5, nowMs: clock.t });
  assert.equal(a.length, 1);
  assert.equal(a[0].leaseOwner, 'A');
  assert.equal(a[0].leaseExpiresAtMs, clock.t + 1000);
  clock.advance(999);
  assert.equal(w.mutate('programEventClaim', { leaseOwner: 'B', leaseMs: 1000, limit: 5, nowMs: clock.t }).length, 0);
  clock.advance(1);
  const b = w.mutate('programEventClaim', { leaseOwner: 'B', leaseMs: 1000, limit: 5, nowMs: clock.t });
  assert.equal(b.length, 1, 'the expired lease is re-claimable');
  assert.equal(b[0].leaseOwner, 'B');
});

// This test used to pin the STARVATION
// behaviour — a drain delivering only the rows whose own backoff timer had expired, so a target's older
// rows were overtaken by newer ones. The change replaces exactly that: the global claim is still bounded
// by `limit`, but once a target is reached, EVERY pending row for it goes out in the one prompt. The
// property this test exists for — no row is ever delivered twice — is unchanged and still asserted.
test('competing drainers never deliver a message id twice, and one drain takes the target\'s whole queue', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  // The 12 rows alternate between two target sessions, so BOTH must be current
  // addressees of this program — a program-scoped row whose target holds no live lane is settled
  // `target_gone`/`not_current_addressee` at delivery time and never counted as delivered. The world
  // fixture builds lane-one (`sess-tl-1`); this is lane-two and its membership row, through the same
  // store ops the fixture uses.
  const laneTwo = w.mutate('programLaneCreate', {
    programId: w.programId, slug: 'lane-two', title: 'Lane Two', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: 'sess-tl-2', createdAt: '2026-11-05T00:01:00.000Z',
  }).ticket_id;
  w.mutate('programMemberUpsert', {
    ctmSessionId: 'sess-tl-2', programId: w.programId, role: 'tl', ticketId: laneTwo, joinedAt: '2026-11-05T00:01:00.000Z',
  });
  const seen = [];
  const router = S.createEventRouter({
    store: w.mutate, db: w.db, now: clock.now,
    submit: async ({ clientMessageId }) => { seen.push(clientMessageId); return { ok: true }; },
  });
  for (let i = 0; i < 12; i += 1) {
    w.mutate('programEventEnqueue', {
      programId: w.programId, targetCtmSessionId: i % 2 ? 'sess-tl-1' : 'sess-tl-2', kind: 'lane.message',
      payloadJson: JSON.stringify({ text: `e${i}` }), nextRetryAtMs: 0, createdAtMs: 0,
    });
  }
  const first = await router.drainOnce({ owner: 'A', limit: 5 });
  assert.equal(first.claimed, 5, 'the global claim is still bounded by `limit`');
  assert.equal(first.delivered, 12, 'each target reached gets its whole queue, coalesced');
  assert.equal(seen.length, 2, 'one prompt per target, never one per row');
  assert.equal(pworld.eventRows(w.db).filter((row) => row.state === 'delivered').length, 12);
  assert.equal(new Set(seen).size, seen.length, 'no clientMessageId is ever submitted twice');

  const second = await router.drainOnce({ owner: 'B', limit: 5 });
  assert.equal(second.claimed, 0, 'a delivered row is never claimable again');
  assert.equal(seen.length, 2, 'and nothing was submitted a second time');
});

// --- the loop --------------------------------------------------------------------------------------

// The interval is MOCKED (`t.mock.timers`) rather than slept through: with the timer under the test's
// control, "a tick cannot overlap the previous one" and "stop() really ends it" are deterministic
// assertions instead of races against the wall clock.
test('startDrainLoop: one tick at a time, the interval is clamped, and stop() is idempotent', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const flush = () => new Promise((resolve) => { setImmediate(resolve); });
  let inFlight = 0;
  let maxInFlight = 0;
  let resolveSubmit = null;
  const submitted = [];
  const router = S.createEventRouter({
    store: w.mutate, db: w.db, now: clock.now,
    submit: ({ clientMessageId }) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      submitted.push(clientMessageId);
      return new Promise((resolve) => { resolveSubmit = () => { inFlight -= 1; resolve({ ok: true }); }; });
    },
  });
  w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message', payloadJson: '{}', nextRetryAtMs: 0, createdAtMs: 0,
  });

  // A sub-250 ms interval is clamped up, so 249 ms of clock is not a tick.
  const loop = router.startDrainLoop({ intervalMs: 10, owner: 'loop' });
  t.mock.timers.tick(249);
  await flush();
  assert.equal(submitted.length, 0, 'the interval is clamped to at least 250 ms');

  t.mock.timers.tick(1);
  // The tick is async (drainOnce awaits the store's promise), so the timer callback returns before the
  // first submit: one flush is what makes this observation a fact rather than a race.
  await flush();
  assert.equal(submitted.length, 1, 'the tick runs drainOnce');
  t.mock.timers.tick(250);
  t.mock.timers.tick(250);
  await flush();
  assert.equal(submitted.length, 1, 'a tick still in flight makes the next one a no-op (ticks never overlap)');
  assert.equal(maxInFlight, 1);

  // Let the in-flight tick finish, then prove stop() is terminal and idempotent.
  resolveSubmit();
  await flush();
  assert.equal(inFlight, 0);
  assert.equal(pworld.eventRows(w.db)[0].state, 'delivered', 'the tick settled its rows');

  loop.stop();
  loop.stop();
  w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message', payloadJson: '{}', nextRetryAtMs: 0, createdAtMs: 0,
  });
  t.mock.timers.tick(2_500);
  await flush();
  assert.equal(submitted.length, 1, 'stop() ends the loop — no further tick, no further prompt');
  assert.equal(pworld.eventRows(w.db)[1].state, 'pending');
});

// --- the report door's before/after helper ----------------------------------------------------------

test('stageBeforeReport reads the caller\'s own lane and returns null for a session that owns no lane', () => {
  const w = pworld.world({ waitingOn: { kind: 'owner', question: 'go?' } });
  w.mutate('programReportAppend', {
    ticketId: w.ticketId, ctmSessionId: w.laneSessionId, state: 'waiting', summary: 'waiting on you',
    waitingOnJson: JSON.stringify({ kind: 'owner', question: 'go?' }), at: '2026-11-05T02:00:00.000Z',
  });
  const before = S.stageBeforeReport({ db: w.db, ctmSessionId: w.laneSessionId });
  assert.equal(before.programId, w.programId);
  assert.equal(before.ticketId, w.ticketId);
  assert.equal(before.stage.stage, 'waiting');
  assert.equal(before.stage.waiting_on.kind, 'owner');

  assert.equal(S.stageBeforeReport({ db: w.db, ctmSessionId: 'sess-stranger' }), null);
  assert.equal(S.stageBeforeReport({ db: w.db, ctmSessionId: '' }), null);

  // A database that has never run a program has no program tables yet — the read this precedes is
  // what creates them, so it degrades to null instead of taking the report route down with it.
  const virgin = new Database(':memory:');
  S.OPEN_DBS.push(virgin);
  assert.equal(S.stageBeforeReport({ db: virgin, ctmSessionId: w.laneSessionId }), null);
});

test('createEventRouter refuses to build without a store or a handle', () => {
  assert.throws(() => S.createEventRouter({ db: {} }), /deps\.store/);
  assert.throws(() => S.createEventRouter({ store: () => ({}) }), /deps\.db/);
});

test('a member behind on the owner\'s rulings gets the delta PREFIXED to the coalesced prompt, exactly once', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  await pworld.addRuling(w, { text: 'never force-push' });
  await pworld.addRuling(w, { text: 'land on main' });
  w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message',
    payloadJson: JSON.stringify({ text: 'the landing gate is green' }), nextRetryAtMs: 0, createdAtMs: 0,
  });
  const { router, calls } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });

  assert.equal(pworld.seenVersion(w.db, w.laneSessionId), 0, 'the member starts unwatermarked');
  const first = await router.drainOnce({ owner: 'a' });
  assert.equal(first.delivered, 1);
  assert.equal(calls.length, 1, 'the delta rides the ONE coalesced prompt, it is not its own delivery');
  // Each delta entry is the full `owner ruling …` sentence, filer and all.
  const deltaBlock = calls[0].text.slice(0, calls[0].text.indexOf('\n\n'));
  assert.match(deltaBlock, /^Owner rulings changed \(v0→v2\):\n\+ owner ruling rul_[0-9a-f]{16} \(program "Program One", v1\): "never force-push" — said to not recorded \(filed before provenance\) at 01:00Z\n\+ owner ruling rul_[0-9a-f]{16} \(program "Program One", v2\): "land on main" — said to not recorded \(filed before provenance\) at 01:00Z$/);
  // The drain now knows the target's seat, so the same call is rendered with it.
  assert.equal(calls[0].text, `${deltaBlock}\n\n${S.buildPrompt({
    programLabel: 'Program One',
    events: [{ kind: 'lane.message', payload: { text: 'the landing gate is green' } }],
    readerRole: 'TL',
  })}`, 'the ordinary prompt follows the delta, unchanged');
  assert.equal(pworld.seenVersion(w.db, w.laneSessionId), 2, 'the watermark advanced with the delivery');

  // The very next delivery for the same member carries no delta at all.
  w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message',
    payloadJson: JSON.stringify({ text: 'second' }), nextRetryAtMs: 0, createdAtMs: 0,
  });
  await router.drainOnce({ owner: 'a' });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].text.includes('Owner rulings changed'), false, 'a seen delta is never re-sent');
  assert.equal(calls[1].text.split('\n')[0], '[program Program One] 1 update · you are its TL');

  // …and a ruling spoken AFTER the watermark arrives as a one-entry delta.
  await pworld.addRuling(w, { text: 'third' });
  w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message',
    payloadJson: JSON.stringify({ text: 'third delivery' }), nextRetryAtMs: 0, createdAtMs: 0,
  });
  await router.drainOnce({ owner: 'a' });
  assert.equal(calls[2].text.split('\n')[0], 'Owner rulings changed (v2→v3):');
  // The entry names the speaker; the exact bytes are pinned by tests/program-rulings.test.js.
  assert.match(calls[2].text.split('\n')[1], /^\+ owner ruling rul_[0-9a-f]{16} \(program "Program One", v3\): "third" — said to not recorded \(filed before provenance\) at 01:00Z$/);
  assert.equal(pworld.seenVersion(w.db, w.laneSessionId), 3);
});

test('a ruling the lane already consumed is WITHDRAWN to it by the next delivery', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const ruling = await pworld.addRuling(w, { text: 'use fable everywhere' });
  const { router, calls } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });
  const enqueue = (text) => w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message',
    payloadJson: JSON.stringify({ text }), nextRetryAtMs: 0, createdAtMs: 0,
  });

  // v1 is delivered and consumed: the lane is level with the watermark.
  await enqueue('first');
  await router.drainOnce({ owner: 'a' });
  assert.equal(calls[0].text.split('\n')[0], 'Owner rulings changed (v0→v1):');
  assert.match(calls[0].text.split('\n')[1], /^\+ owner ruling rul_[0-9a-f]{16} \(program "Program One", v1\): "use fable everywhere" — said to not recorded \(filed before provenance\) at 01:00Z$/);
  assert.equal(pworld.seenVersion(w.db, w.laneSessionId), 1);

  // The owner withdraws it. The store gives the ruling the scope's NEXT version, so the withdrawal is
  // not dependent on the one-off ruling.changed event having been seen — the next delivery carries it.
  // The entry names WHO withdrew it and WHY, never the old actor-less `− revoked: "…"`.
  assert.deepEqual(w.mutate('programRulingRevoke', {
    id: ruling.id, revokedAt: '2026-11-05T02:00:00.000Z', revokedBySession: 'sess-em', revokedByLine: '"example-program" (EM of program "example-program")', reason: 'filed at wrong scope',
  }), { changes: 1 });
  await enqueue('second');
  await router.drainOnce({ owner: 'a' });
  assert.equal(calls[1].text.split('\n')[0], 'Owner rulings changed (v1→v2):');
  assert.match(calls[1].text.split('\n')[1],
    /^− owner ruling rul_[0-9a-f]{16} \(program "Program One"\) WITHDRAWN by "example-program" \(EM of program "example-program"\) at 02:00Z — reason: "filed at wrong scope"\. The words were: "use fable everywhere"$/);
  assert.equal(calls[1].text.includes('revoked: "'), false, 'the actor-less `revoked:` fragment is gone for good');
  assert.equal(calls[1].text.includes('+ "use fable everywhere"'), false, 'the withdrawn ruling is not re-offered as live');
  assert.equal(pworld.seenVersion(w.db, w.laneSessionId), 2);

  // …and exactly once.
  await enqueue('third');
  await router.drainOnce({ owner: 'a' });
  assert.equal(calls[2].text.includes('Owner rulings changed'), false);
});

test('a session that is NOT a program member gets the superseded prompt, byte for byte', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  await pworld.addRuling(w, { text: 'never force-push' });
  // The vehicle is a SESSION-addressed kind, so a non-member target keeps today's
  // behaviour by construction — a program-scoped kind (`lane.message`) would now be settled
  // `not_current_addressee` at delivery time, which is the property this file's addressee tests pin.
  // The ruling delta is a MEMBER watermark, so a non-member still gets the bare pre-change prompt.
  const payload = { ask_id: 'ask-1', from: 'sess-peer', from_title: 'Peer', state: 'answered', answer: 'done' };
  w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: 'sess-not-a-member', kind: 'session.reply',
    payloadJson: JSON.stringify(payload), nextRetryAtMs: 0, createdAtMs: 0,
  });
  const { router, calls } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });
  assert.equal((await router.drainOnce({ owner: 'a' })).delivered, 1);
  assert.equal(calls[0].text, S.buildPrompt({
    programLabel: 'Program One',
    events: [{ kind: 'session.reply', payload }],
  }));
  assert.equal(calls[0].text.includes('Owner rulings changed'), false);
});

test('a REFUSED delivery (approval pending) carries the delta but does NOT advance the watermark', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  await pworld.addRuling(w, { text: 'never force-push' });
  w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.stage',
    payloadJson: JSON.stringify({ slug: 'lane-one', stage: 'person', action: 'blocked' }), nextRetryAtMs: 0, createdAtMs: 0,
  });
  const refused = pworld.makeRouter({
    db: w.db, mutate: w.mutate, clock,
    noteLaneApproval: () => {},
    submit: () => ({ ok: false, error: 'session_waiting_for_approval', retryable: true }),
  });
  const summary = await refused.router.drainOnce({ owner: 'a' });
  assert.equal(summary.pending, 1);
  assert.equal(refused.calls.length, 1);
  assert.match(refused.calls[0].text, /^Owner rulings changed \(v0→v1\):/, 'the delta was offered');
  assert.equal(pworld.seenVersion(w.db, w.laneSessionId), 0, 'a held prompt is NOT a delivery — the watermark stays put');

  // Same for a thrown submit.
  clock.advance(2000);
  const throwing = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock, submit: () => { throw new Error('boom'); } });
  assert.equal((await throwing.router.drainOnce({ owner: 'a' })).pending, 1);
  assert.equal(pworld.seenVersion(w.db, w.laneSessionId), 0);

  // Once the approval is answered, the delivery lands and the delta rides it (still v0→v1).
  clock.t = pworld.eventRows(w.db)[0].next_retry_at_ms;
  const ok = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });
  await ok.router.drainOnce({ owner: 'a' });
  assert.match(ok.calls[0].text, /^Owner rulings changed \(v0→v1\):/);
  assert.equal(pworld.seenVersion(w.db, w.laneSessionId), 1);
});

test('two captured rulings fan out exactly one ruling.changed to the EM and each live lane, none to an ended lane', async () => {
  const w = pworld.world();
  // A second lane whose session is already over: a ruling must not wake it.
  w.mutate('programLaneCreate', {
    programId: w.programId, slug: 'lane-ended', title: 'Lane Ended', laneClass: 'risky', whySession: 'multi_wp',
    ctmSessionId: 'sess-tl-ended', createdAt: '2026-11-05T00:02:00.000Z',
    endedJson: JSON.stringify({ state: 'ended', at: '2026-11-05T03:00:00.000Z' }),
  });
  const clock = pworld.fakeClock();
  const { router } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock, sessionAlive: (id) => id !== 'sess-tl-ended' });
  // The real wiring: the rulings module drives the real producer, so addRuling's fan-out is measured
  // end to end rather than through a stub.
  const rulings = S.createRulings({ store: w.mutate, db: w.db, router, now: clock.now });

  assert.equal((await rulings.addRuling({ programId: w.programId, textVerbatim: 'never force-push' })).version, 1);
  assert.equal((await rulings.addRuling({ programId: w.programId, textVerbatim: 'land on main' })).version, 2);

  const rows = pworld.eventRows(w.db);
  assert.deepEqual(rows.map((row) => row.target_ctm_session_id), [EM, w.laneSessionId, EM, w.laneSessionId],
    'the EM and the one live lane, once per ruling — the ended lane hears nothing');
  assert.ok(rows.every((row) => row.kind === 'ruling.changed'));
  assert.deepEqual(rows.map((row) => JSON.parse(row.payload_json).version), [1, 1, 2, 2]);
  for (const row of rows) {
    const payload = JSON.parse(row.payload_json);
    // The producer now always knows WHEN the words were said; the identity fields
    // stay absent (no filer was wired) — every field is added only when it is present.
    assert.deepEqual(Object.keys(payload).sort(), ['ruling_id', 'said_at', 'scope', 'version']);
    assert.equal(payload.scope, w.programId, 'the event names the scope the ruling belongs to');
    assert.equal('text_verbatim' in payload, false,
      'a program-scope ruling keeps its event line short — its words ride the delta');
  }
});

test('onRulingChanged widens the payload only when the caller passes the new fields; a global ruling travels in full', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });
  // The producer fans out to the EM AND the live lane, so read one target's copy (the EM's) — the
  // payload is identical either way.
  const emRows = () => pworld.eventRows(w.db, 'WHERE target_ctm_session_id = ?', [EM]);

  // No new fields: exactly the earlier row (the assertion the existing test already pins).
  await router.onRulingChanged({ programId: w.programId, rulingId: 'rul_1', version: 3 });
  assert.deepEqual(JSON.parse(emRows()[0].payload_json), { ruling_id: 'rul_1', version: 3 });

  // A global ruling: the event text IS the delivery (the one integer cannot watermark a second scope).
  await router.onRulingChanged({ programId: w.programId, rulingId: 'rul_g', version: 1, scope: 'global', text: 'no fleet-wide holds' });
  const globalRow = emRows()[1];
  assert.deepEqual(JSON.parse(globalRow.payload_json), {
    ruling_id: 'rul_g', version: 1, scope: 'global', text_verbatim: 'no fleet-wide holds',
  });
  const slide = S.buildPrompt({ programLabel: 'prog-one', events: [{ kind: 'ruling.changed', payload: JSON.parse(globalRow.payload_json) }] });
  assert.match(slide, /- owner ruling rul_g \(global, v1\): "no fleet-wide holds" — said to not recorded \(filed before provenance\)/);

  // A withdrawal carries the withdrawn words too — it names the withdrawer and the
  // reason, never the actor-less `revoked:`.
  await router.onRulingChanged({
    programId: w.programId, rulingId: 'rul_1', version: 3, scope: w.programId, text: 'never force-push', revoked: true,
    revokedByLine: '"example-program" (EM of program "example-program")', revokeReason: 'filed at wrong scope', revokedAt: '2026-11-13T08:30:00.000Z',
  });
  const revokedRow = emRows()[2];
  assert.equal(JSON.parse(revokedRow.payload_json).revoked, true);
  const revokedSlide = S.buildPrompt({ programLabel: 'prog-one', events: [{ kind: 'ruling.changed', payload: JSON.parse(revokedRow.payload_json) }] });
  // A program-scope ruling is named by the batch's program LABEL, never its raw id.
  assert.match(revokedSlide, /- owner ruling rul_1 \(program "prog-one"\) WITHDRAWN by "example-program" \(EM of program "example-program"\) at 08:30Z — reason: "filed at wrong scope"\. The words were: "never force-push"/);
  assert.equal(/revoked: "/.test(revokedSlide), false, 'the word sequence ` revoked: ` is never rendered again');
});

// --- the owner-grant delivery

// One grant as lib/program/grants.js#readGrant returns it (camelCase) — the shape the drain's
// injected reader hands the renderer. A 40-hex sha, so the summary's 12-char form is visible.

// A fixed clock inside the fixture's validity window (expires 15:01): rendering is time-dependent.
S.FIXTURE_NOW_MS = Date.parse('2026-11-06T14:00:00.000Z');

test('onGrantIssued enqueues EXACTLY ONE grant.issued to the GRANTEE — never the EM, never another lane', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });

  const ids = await router.onGrantIssued({ programId: w.programId, grantId: 'g-1', granteeSessionId: w.laneSessionId });
  assert.equal(ids.length, 1, 'one event id came back');

  const rows = pworld.eventRows(w.db);
  assert.equal(rows.length, 1, 'exactly one row exists');
  assert.equal(rows[0].target_ctm_session_id, w.laneSessionId, 'the grantee is the target');
  assert.equal(rows[0].kind, 'grant.issued');
  assert.equal(rows[0].program_id, w.programId);
  // The payload carries the id ALONE: no caller text, no approval prose a producer could forge.
  assert.deepEqual(JSON.parse(rows[0].payload_json), { grant_id: 'g-1' });

  // A caller without a program / grantee / grant enqueues nothing rather than a half-named row.
  assert.deepEqual(await router.onGrantIssued({ programId: w.programId, granteeSessionId: w.laneSessionId }), []);
  assert.deepEqual(await router.onGrantIssued({ grantId: 'g-1', granteeSessionId: w.laneSessionId }), []);
  assert.deepEqual(await router.onGrantIssued({ programId: w.programId, grantId: 'g-1' }), []);
  assert.equal(pworld.eventRows(w.db).length, 1, 'the three refusals added no row');
});

test('drainOnce renders the EXACT CTM grant line, target summary included', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router, calls } = pworld.makeRouter({
    db: w.db, mutate: w.mutate, clock, readGrant: (id) => (id === 'g-1' ? pworld.grantFixture() : null),
  });
  await router.onGrantIssued({ programId: w.programId, grantId: 'g-1', granteeSessionId: w.laneSessionId });

  const summary = await router.drainOnce();
  assert.deepEqual(summary, { claimed: 1, delivered: 1, pending: 0, gone: 0, skipped: null });
  assert.equal(calls.length, 1, 'one coalesced prompt for the grantee');
  assert.equal(calls[0].sessionId, w.laneSessionId);
  assert.equal(
    calls[0].text,
    [
      // The grantee is this program's TL, so the header names its seat.
      '[program Program One] 1 update · you are its TL',
      '- [CTM owner grant g-1] The owner approved git_push git@github.com:owner/repo.git 000000003f4a -> refs/heads/main: "push example-repo 00000000" (2026-11-06T13:01:00.000Z). Verify with memda_program_grant_check before acting; it is valid until 2026-11-06T15:01:00.000Z.',
      'Next: verify the grant with memda_program_grant_check before you act on it.',
    ].join('\n'),
  );
});

test('after revoke the render says revoked; expired and an unreadable row each say do not act', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const states = {
    'g-revoked': pworld.grantFixture({ id: 'g-revoked', state: 'revoked' }),
    'g-expired': pworld.grantFixture({ id: 'g-expired', state: 'expired' }),
  };
  const { router, calls } = pworld.makeRouter({
    db: w.db, mutate: w.mutate, clock, readGrant: (id) => states[id] || null,
  });
  await router.onGrantIssued({ programId: w.programId, grantId: 'g-revoked', granteeSessionId: w.laneSessionId });
  await router.onGrantIssued({ programId: w.programId, grantId: 'g-expired', granteeSessionId: w.laneSessionId });
  await router.onGrantIssued({ programId: w.programId, grantId: 'g-gone', granteeSessionId: w.laneSessionId });

  await router.drainOnce();
  const lines = calls[0].text.split('\n').slice(1, -1);
  assert.equal(lines[0], '- [CTM owner grant g-revoked] revoked, do not act');
  assert.equal(lines[1], '- [CTM owner grant g-expired] expired, do not act');
  assert.equal(lines[2], '- [CTM owner grant g-gone] not found, do not act');

  // A reader that THROWS is the same answer as a missing row: never an approval, never a lost drain.
  const throwing = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock, readGrant: () => { throw new Error('db gone'); } });
  await throwing.router.onGrantIssued({ programId: w.programId, grantId: 'g-1', granteeSessionId: w.laneSessionId });
  await throwing.router.drainOnce();
  assert.match(throwing.calls[0].text, /- \[CTM owner grant g-1\] not found, do not act/);
});