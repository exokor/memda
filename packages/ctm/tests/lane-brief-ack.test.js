'use strict';

// The DELIVERY ACKNOWLEDGEMENT of a program lane's brief.
//
// What this file pins, one acceptance criterion per block, all with FAKE TIMERS and INJECTED deps — no
// server, no PTY, no port, and never a real `~/.claude` or `~/.codex` read:
// A transcript turn carrying the brief flips the submission row to `durable_user_message_seen`
// (stamping `accepted_at`) and the lane to `brief_state='delivered'`;
// No turn within 60 s → row `needs_attention`/`lane_brief_unconfirmed`, lane `unconfirmed`,
// and EXACTLY ONE EM wake, worded `lane <slug>: brief not delivered to the TL session after 60 s
// (session <id8>)`;
// A late turn (after the timeout, inside the 30 min window) flips both to `delivered` with NO
// second wake;
// Boot re-entry selection (30-min bound, statuses) and the driver that re-enters the watch;
// The board row carries `brief_state` / `brief_state_at` (lib/program/board.js);
// A codex-shaped transcript is evidence too;
// The poll schedule itself (ladder → 10 s → the timeout instant → 30 s until 30 min);
// `launchLaneSession` starts the watch with the first line of the delivered text, and a watch
// that throws does not fail the launch.
//
// @test-inputs: ../lib/program/lane-brief-ack.js ../lib/program/lane-launch.js ../lib/remote-submission-status.js ../lib/migrations/v73-program-lane-brief.js ../lib/storage/program-store.js ../lib/program/store-read.js ../lib/program/board.js

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { getLane } = require('../lib/program/store-read');
const { verdictFor } = require('../lib/program/delivery-class');
const { eventLine } = require('../lib/program/events-render');
const { createEventRouter } = require('../lib/program/events');

const {
  LANE_BRIEF_ACK_TIMEOUT_MS,
  LANE_BRIEF_ACK_LATE_WINDOW_MS,
  LANE_BRIEF_UNCONFIRMED_REASON,
  laneBriefPollOffsets,
  laneBriefTurnMatch,
  laneBriefUnconfirmedText,
  laneBriefTicketIdOf,
  selectLaneBriefReentryRows,
  resumeLaneBriefWatches,
  watchLaneBriefDelivery,
  createLaneBriefDelivery,
  laneBriefDeliveryFor,
} = require('../lib/program/lane-brief-ack');
const { launchLaneSession, firstNonEmptyLine } = require('../lib/program/lane-launch');
const { createRemoteSubmissionStatusWriter } = require('../lib/remote-submission-status');

const TICKET = 'lane_abc123';
const SESSION = '00000000-0000-4000-8000-0000000000a1';
const MESSAGE_ID = `lane-brief-${TICKET}`;
const BRIEF = [
  '# Program lane brief',
  '',
  `Lane: radar-alpha (${TICKET})`,
  'Land the alpha piece.',
].join('\n');
const START = Date.parse('2026-11-16T21:38:02.000Z');

// --- the fake clock --------------------------------------------------------------------------------

const flush = async (rounds = 4) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/**
 * A deterministic timer queue: `setTimer(fn, ms)` records a deadline against the fake `now`, `runNext`
 * fires the earliest one and lets the watch's promise chain settle. Nothing here is a real timer, so a
 * 30-minute window costs no wall-clock time.
 */
function fakeClock(startMs = START) {
  let nowMs = startMs;
  let seq = 0;
  const pending = new Map();
  const clock = {
    setTimer(fn, ms) {
      seq += 1;
      pending.set(seq, { id: seq, at: nowMs + Math.max(0, Number(ms) || 0), fn });
      return seq;
    },
    clearTimer(id) { pending.delete(id); },
    now: () => nowMs,
    pendingCount: () => pending.size,
    scheduled() { return [...pending.values()].sort((a, b) => a.at - b.at || a.id - b.id).map((t) => t.at - startMs); },
    async runNext() {
      const [next] = [...pending.values()].sort((a, b) => a.at - b.at || a.id - b.id);
      if (!next) return false;
      pending.delete(next.id);
      nowMs = Math.max(nowMs, next.at);
      next.fn();
      await flush();
      return true;
    },
  };
  return clock;
}

/** Drive a watch to completion over the fake clock (bounded, so a bug can never hang the suite). */
async function driveWatch(clock, input, deps) {
  let settled = false;
  let summary = null;
  let failure = null;
  const promise = watchLaneBriefDelivery(input, { setTimer: clock.setTimer, now: clock.now, ...deps });
  promise.then((value) => { settled = true; summary = value; }, (error) => { settled = true; failure = error; });
  for (let i = 0; i < 400 && !settled; i += 1) {
    const fired = await clock.runNext();
    if (!fired) {
      await flush();
      if (!settled) throw new Error('the watch left no timer pending and never settled');
      break;
    }
  }
  if (failure) throw failure;
  if (!settled) throw new Error('the watch did not settle inside the pump limit');
  return summary;
}

/** The recording deps every watch test uses; `find` is the transcript read under test. */
function watchDeps(over = {}) {
  const calls = { statuses: [], laneStates: [], wakes: [], diagnostics: [], reads: [] };
  const deps = {
    findDurableUserTurn: async (sessionId, options) => {
      calls.reads.push({ sessionId, options });
      return { matched: false };
    },
    storeStatus: async (...args) => { calls.statuses.push(args); return { message_id: args[1] }; },
    markLaneBrief: async (...args) => {
      calls.laneStates.push(args);
      return { lane: { ticketId: TICKET, slug: 'radar-alpha', programId: 'prg_1' }, program: { id: 'prg_1', emCtmSessionId: 'em-sess' } };
    },
    wakeEm: async (args) => { calls.wakes.push(args); return 1; },
    recordDiagnostic: (...args) => { calls.diagnostics.push(args); },
    ...over,
  };
  return { deps, calls };
}

const WATCH_INPUT = Object.freeze({ sessionId: SESSION, ticketId: TICKET, firstLine: '# Program lane brief', startedAt: START });

/** A transcript turn by the brief, stamped `offsetMs` after START (the shape both parsers produce). */
function briefTurn(offsetMs = 500) {
  return { role: 'user', text: BRIEF, timestamp: new Date(START + offsetMs).toISOString() };
}

// --- the poll schedule -------------------------------------------------------------------------

test('the poll offsets are the ladder, then 10 s to the timeout, then the timeout, then 30 s to 30 min', () => {
  const offsets = laneBriefPollOffsets({});
  assert.deepEqual(offsets.slice(0, 9), [250, 1000, 2500, 5500, 11500, 21500, 37500, 47500, 57500],
    'the existing observer ladder, then 10 s steps');
  assert.equal(offsets.includes(LANE_BRIEF_ACK_TIMEOUT_MS), true, 'the 60 s timeout is its own instant');
  assert.equal(offsets[offsets.length - 1], LANE_BRIEF_ACK_LATE_WINDOW_MS, 'the window ends at 30 min');
  assert.equal(offsets[offsets.length - 2], LANE_BRIEF_ACK_LATE_WINDOW_MS - 30_000, 'and steps by 30 s after it');
  assert.equal(offsets.every((value, i) => i === 0 || value > offsets[i - 1]), true, 'ascending, no duplicates');
});

// --- delivered ------------------------------------------------------------------------------

test('a transcript turn carrying the brief flips the row to durable_user_message_seen and the lane to delivered', async () => {
  const clock = fakeClock();
  const reads = [];
  const { deps, calls } = watchDeps({
    findDurableUserTurn: async (sessionId, options) => {
      reads.push({ sessionId, options });
      return { matched: true, timestampMs: START + 600 };
    },
  });
  const summary = await driveWatch(clock, WATCH_INPUT, deps);

  assert.equal(summary.delivered, true);
  assert.equal(summary.state, 'delivered');
  assert.equal(summary.unconfirmed, false);
  assert.equal(summary.emWakes, 0, 'a delivered brief never wakes the EM');
  assert.deepEqual(calls.statuses.map((args) => [args[1], args[2]]), [[MESSAGE_ID, 'durable_user_message_seen']]);
  assert.equal(calls.statuses[0][3].reason, 'lane_brief_transcript_match');
  assert.deepEqual(calls.laneStates.map((args) => [args[0], args[1]]), [[TICKET, 'delivered']]);
  assert.equal(clock.pendingCount(), 0, 'the watch stops as soon as the brief is delivered');
  // The needle pair is what the reader is asked for, and the freshness floor is the launch.
  assert.deepEqual(reads[0].options.mustContain, ['# Program lane brief', TICKET]);
  assert.equal(reads[0].options.minTimestampMs, START);
});

test('the REAL status writer stamps accepted_at for that status', async () => {
  const writer = realStatusWriter();
  await writer.writer(SESSION, MESSAGE_ID, 'durable_user_message_seen', { reason: 'lane_brief_transcript_match' });
  assert.equal(writer.updates[0][2].status, 'durable_user_message_seen');
  assert.ok(writer.updates[0][2].acceptedAt, 'accepted_at is the transcript proof');
  // …while the launch-class row stays non-final (its own assertion, restated here as the contrast
  // the watch relies on being able to move).
  const launched = realStatusWriter();
  await launched.writer(SESSION, MESSAGE_ID, 'launched_with_prompt', { reason: 'launched_with_prompt' });
  assert.equal(launched.updates[0][2].acceptedAt, null);
});

// --- unconfirmed, exactly one EM wake -------------------------------------------------------

test('no turn within 60 s → needs_attention/lane_brief_unconfirmed, lane unconfirmed, ONE EM wake', async () => {
  const clock = fakeClock();
  const { deps, calls } = watchDeps();
  const summary = await driveWatch(clock, WATCH_INPUT, deps);

  assert.equal(summary.unconfirmed, true);
  assert.equal(summary.state, 'unconfirmed');
  const statuses = calls.statuses.map((args) => [args[2], args[3].reason]);
  assert.deepEqual(statuses, [['needs_attention', LANE_BRIEF_UNCONFIRMED_REASON]]);
  assert.equal(calls.statuses[0][3].message,
    'lane radar-alpha: brief not delivered to the TL session after 60 s (session 00000000)');
  assert.deepEqual(calls.laneStates.map((args) => [args[0], args[1]]), [[TICKET, 'unconfirmed']]);
  assert.equal(calls.wakes.length, 1, 'EXACTLY one EM wake, even though the window polls for 30 min');
  assert.deepEqual(calls.wakes[0], {
    ticketId: TICKET,
    sessionId: SESSION,
    message: 'lane radar-alpha: brief not delivered to the TL session after 60 s (session 00000000)',
    timeoutMs: LANE_BRIEF_ACK_TIMEOUT_MS,
    slug: 'radar-alpha',
    programId: 'prg_1',
    emSessionId: 'em-sess',
  });
  assert.equal(summary.emWakes, 1);
});

// --- the EM-wake mechanism, end to end over the REAL program store ---------------------

test('the wake is ONE `lane.unreachable` to the program EM, and the lane row records unconfirmed', async () => {
  const db = new Database(':memory:');
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  store.mutate('programCreate', {
    id: 'prg_1', slug: 'sa-x', title: 'sa-x', emCtmSessionId: 'em-sess', charter: {}, createdAt: new Date(START).toISOString(),
  });
  const lane = store.mutate('programLaneCreate', {
    ticketId: TICKET, programId: 'prg_1', slug: 'radar-alpha', title: 'sa-x/radar-alpha', laneClass: 'implementation',
    whySession: 'multi_wp', ctmSessionId: SESSION, createdAt: new Date(START).toISOString(),
  });
  const statuses = [];
  const enqueued = [];
  const diagnostics = [];
  const clock = fakeClock();
  const delivery = createLaneBriefDelivery({
    store: (op, args) => store.mutate(op, args),
    dbFor: () => db,
    durability: { loadEvidenceSources: async () => ({ indexedMessages: [], sourceTailMessages: [] }) },
    storeStatus: async (...args) => { statuses.push(args); return {}; },
    eventRouter: () => ({ enqueue: async (args) => { enqueued.push(args); return 7; } }),
    recordDiagnostic: (...args) => diagnostics.push(args),
    now: clock.now,
    setTimer: clock.setTimer,
  });
  assert.equal(typeof delivery.watchBriefDelivery, 'function');

  let settled = null;
  delivery.watchBriefDelivery(WATCH_INPUT).then((value) => { settled = value; });
  for (let i = 0; i < 400 && !settled; i += 1) {
    const fired = await clock.runNext();
    if (!fired) { await flush(); break; }
  }
  assert.ok(settled, 'the watch settles');
  assert.equal(settled.emWakes, 1);

  // The EM wake: the program event router's own `enqueue`, addressed to the program's EM session, as
  // `lane.unreachable` (push; delivered on the router's LOCAL path). Never `program.notice`, which the
  // router only sends out of band to a payload-named machine (found it stuck at notice_no_machine).
  assert.equal(enqueued.length, 1, 'exactly one event');
  assert.equal(enqueued[0].programId, 'prg_1');
  assert.equal(enqueued[0].target, 'em-sess');
  assert.equal(enqueued[0].kind, 'lane.unreachable');
  assert.equal(enqueued[0].payload.reason, 'lane_brief_unconfirmed');
  assert.equal(enqueued[0].payload.ticket_id, TICKET);
  assert.equal(enqueued[0].payload.text, 'lane radar-alpha: brief not delivered to the TL session after 60 s (session 00000000)');
  assert.equal(verdictFor(enqueued[0].kind, enqueued[0].payload), 'push', 'the row is delivered and wakes the EM');
  assert.equal(eventLine({ kind: enqueued[0].kind, payload: enqueued[0].payload }),
    'Lane radar-alpha did not confirm its brief within 60 s: lane_brief_unconfirmed. Read the TL session; if the brief never arrived call memda_program_lane_resume({ticket_id}) — never ask the owner.');
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0][2], 'needs_attention');

  // The lane row itself: `brief_state` + `brief_state_at` through the program store's own op, on the
  // ensure-only `brief_json` column (lib/migrations/v73-program-lane-brief.js).
  const row = getLane(db, lane.ticket_id);
  assert.equal(row.brief.state, 'unconfirmed');
  assert.equal(row.brief.session_id, SESSION);
  assert.equal(Number.isFinite(Date.parse(row.brief.at)), true, 'the state carries the instant it was recorded');
  db.close();
});

test('the same binding flips the lane row to delivered when the transcript proves it', async () => {
  const db = new Database(':memory:');
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  store.mutate('programCreate', {
    id: 'prg_2', slug: 'sa-y', title: 'sa-y', emCtmSessionId: 'em-sess', charter: {}, createdAt: new Date(START).toISOString(),
  });
  const lane = store.mutate('programLaneCreate', {
    ticketId: TICKET, programId: 'prg_2', slug: 'radar-alpha', title: 'sa-y/radar-alpha', laneClass: 'implementation',
    whySession: 'multi_wp', ctmSessionId: SESSION, createdAt: new Date(START).toISOString(),
  });
  const enqueued = [];
  const clock = fakeClock();
  const delivery = createLaneBriefDelivery({
    store: (op, args) => store.mutate(op, args),
    dbFor: () => db,
    durability: { loadEvidenceSources: async () => ({ indexedMessages: [], sourceTailMessages: [briefTurn(400)] }) },
    storeStatus: async () => ({}),
    eventRouter: () => ({ enqueue: async (args) => { enqueued.push(args); return 1; } }),
    now: clock.now,
    setTimer: clock.setTimer,
  });
  let settled = null;
  delivery.watchBriefDelivery(WATCH_INPUT).then((value) => { settled = value; });
  for (let i = 0; i < 20 && !settled; i += 1) { if (!(await clock.runNext())) break; }
  assert.ok(settled);
  assert.equal(settled.delivered, true);
  assert.equal(settled.emWakes, 0, 'a delivered brief never wakes the EM');
  assert.deepEqual(enqueued, []);
  assert.equal(getLane(db, lane.ticket_id).brief.state, 'delivered');
  db.close();
});

// --- late delivery, no second wake ---------------------------------------------------------

test('a late turn flips row and lane to delivered with NO second EM wake', async () => {
  const clock = fakeClock();
  let reads = 0;
  const { deps, calls } = watchDeps({
    // Nothing until 90 s in — i.e. after the 60 s timeout and the unconfirmed verdict, inside the window.
    findDurableUserTurn: async () => {
      reads += 1;
      return clock.now() - START >= 90_000 ? { matched: true, timestampMs: clock.now() } : { matched: false };
    },
  });
  const summary = await driveWatch(clock, WATCH_INPUT, deps);

  assert.equal(summary.delivered, true);
  assert.equal(summary.unconfirmed, true, 'the timeout verdict happened first');
  assert.equal(calls.wakes.length, 1, 'and it is still exactly one wake');
  assert.deepEqual(calls.statuses.map((args) => args[2]), ['needs_attention', 'durable_user_message_seen']);
  assert.deepEqual(calls.laneStates.map((args) => args[1]), ['unconfirmed', 'delivered']);
  assert.equal(reads > 1, true);
});

// --- the 30-minute stop ------------------------------------------------------------------------

test('the watch stops at 30 min: one poll per scheduled offset, then no timer is left armed', async () => {
  const clock = fakeClock();
  const { deps, calls } = watchDeps();
  const summary = await driveWatch(clock, { ...WATCH_INPUT, startedAt: 0 }, deps);

  const offsets = laneBriefPollOffsets({});
  assert.equal(summary.attempts, offsets.length, 'every rung of the schedule ran exactly once');
  assert.equal(summary.emWakes, 1);
  assert.equal(calls.reads.length, offsets.length);
  assert.equal(clock.pendingCount(), 0, 'the watch is over — nothing is left polling');
  assert.equal(clock.now() - START, LANE_BRIEF_ACK_LATE_WINDOW_MS);
  assert.equal(calls.diagnostics.at(-1)[1], 'lane-brief-ack-watch-end');
  assert.equal(calls.diagnostics.at(-1)[2].reason, 'late_window_exhausted');
});

// --- codex-shaped evidence ------------------------------------------------------------------

test('a codex-shaped rollout turn is evidence (via the production durability reader)', async () => {
  // Both providers' parsers normalize turns to `{role, text, timestamp}` (lib/jsonl-conversation-parser
  // for claude, lib/session-history.js#parseCodexJsonlIntoMessages for codex rollouts), so the reader
  // below is the shape a codex lane's evidence arrives in — resolution of the rollout path itself lives
  // in the durability reader (lib/session-file-resolver.js), which is injected here.
  const rolloutTurn = {
    role: 'user',
    text: `# Program lane brief\nLane: radar-alpha (${TICKET})\nLand the alpha piece.`,
    timestamp: new Date(START + 900).toISOString(),
  };
  const delivery = createLaneBriefDelivery({
    durability: {
      loadEvidenceSources: async () => ({
        indexedMessages: [],
        sourceTailMessages: [
          { role: 'assistant', text: 'the brief is above', timestamp: new Date(START + 100).toISOString() },
          rolloutTurn,
        ],
      }),
    },
    storeStatus: async () => ({}),
    markLaneBrief: async () => ({ lane: null, program: null }),
  });
  const hit = await delivery.findDurableUserTurn(SESSION, { mustContain: ['# Program lane brief', TICKET], minTimestampMs: START });
  assert.equal(hit.matched, true);
  assert.equal(hit.timestampMs, START + 900);
  // A turn OLDER than the launch is not this brief's delivery (the freshness floor).
  const stale = await delivery.findDurableUserTurn(SESSION, { mustContain: ['# Program lane brief', TICKET], minTimestampMs: START + 10_000 });
  assert.equal(stale.matched, false);
});

test('the needle pair — a turn with the first line but NOT the ticket id is not a match', () => {
  const other = { role: 'user', text: '# Program lane brief\nLane: someone-else (lane_zzz)', timestamp: new Date(START + 10).toISOString() };
  assert.equal(laneBriefTurnMatch([other], { mustContain: ['# Program lane brief', TICKET], minTimestampMs: START }).matched, false);
  const match = laneBriefTurnMatch([other, briefTurn()], { mustContain: ['# Program lane brief', TICKET], minTimestampMs: START });
  assert.equal(match.matched, true);
  // No timestamp, no proof (the observer's own rule for a fresh-turn requirement).
  assert.equal(laneBriefTurnMatch([{ role: 'user', text: BRIEF }], { mustContain: ['# Program lane brief', TICKET], minTimestampMs: START }).matched, false);
});

test('findDurableUserTurn answers no-evidence when no durability reader is wired', async () => {
  const delivery = createLaneBriefDelivery({ storeStatus: async () => ({}) });
  assert.equal(await delivery.findDurableUserTurn(SESSION, { mustContain: ['x'], minTimestampMs: 0 }), null);
});

// --- boot re-entry --------------------------------------------------------------------------

test('the re-entry selection keeps lane-brief rows created within 30 min, and only the right statuses', () => {
  const now = START;
  const rows = [
    { message_id: `lane-brief-${TICKET}`, status: 'launched_with_prompt', created_at: now - 60_000 },
    { message_id: 'lane-brief-lane_obs', status: 'observing', created_at: now - 5 * 60_000 },
    { message_id: 'lane-brief-lane_orph', status: 'needs_attention', result: { reason: 'orphaned_restart' }, created_at: now - 10 * 60_000 },
    // NOT selected — each for one distinct reason:
    { message_id: 'lane-brief-lane_old', status: 'observing', created_at: now - (30 * 60_000) - 1 },
    { message_id: 'lane-brief-lane_done', status: 'durable_user_message_seen', created_at: now - 60_000 },
    { message_id: 'lane-brief-lane_other', status: 'needs_attention', result: { reason: 'no_acceptance_signal' }, created_at: now - 60_000 },
    { message_id: `lane-brief-${TICKET}`, status: 'launched_with_prompt', created_at: now - 31 * 60_000 },
    { message_id: 'web.submit_prompt:abc', status: 'observing', created_at: now - 1000 },
  ];
  const selected = selectLaneBriefReentryRows(rows, { nowMs: now });
  assert.deepEqual(selected.map((row) => row.message_id), [
    `lane-brief-${TICKET}`, 'lane-brief-lane_obs', 'lane-brief-lane_orph',
  ]);
  // The 30-min bound is a parameter (the late window) and never widened by `updated_at`.
  assert.equal(selectLaneBriefReentryRows([{ message_id: 'lane-brief-x', status: 'observing', created_at: now - 20 * 60_000, updated_at: now }], { nowMs: now }).length, 1);
  assert.equal(laneBriefTicketIdOf('lane-brief-lane_x'), 'lane_x');
  assert.equal(laneBriefTicketIdOf('web.submit_prompt:abc'), '');
});

test('the driver re-enters the watch with the recovered first line, and skips a pruned brief', async () => {
  const started = [];
  const diagnostics = [];
  const rows = [
    { sessionId: SESSION, messageId: `lane-brief-${TICKET}`, status: 'launched_with_prompt', createdAt: START - 60_000 },
    { sessionId: 'sess-pruned', messageId: 'lane-brief-lane_gone', status: 'observing', createdAt: START - 60_000 },
  ];
  const reentered = await resumeLaneBriefWatches({
    listRows: () => rows,
    readText: (messageId) => (messageId === `lane-brief-${TICKET}` ? BRIEF : null),
    watchBriefDelivery: (input) => { started.push(input); return Promise.resolve({}); },
    recordDiagnostic: (...args) => diagnostics.push(args),
    nowMs: START,
  });
  assert.deepEqual(reentered, [{ messageId: `lane-brief-${TICKET}`, ticketId: TICKET, sessionId: SESSION }]);
  assert.deepEqual(started, [{
    sessionId: SESSION, ticketId: TICKET, firstLine: '# Program lane brief', startedAt: START - 60_000, timeoutMs: undefined,
  }]);
  // A second start with no text (the row was pruned) is REPORTED, never watched: with no needle the
  // watch could only ever answer "unconfirmed", a claim CTM cannot support.
  assert.deepEqual(diagnostics.map((args) => args[1]), ['lane-brief-reentry-skipped']);
});

test('nothing is re-entered when no production watch is installed', async () => {
  const reentered = await resumeLaneBriefWatches({ listRows: () => [{ messageId: 'lane-brief-x', status: 'observing', createdAt: START }] });
  assert.deepEqual(reentered, []);
});

// --- the launch starts the watch -------------------------------------------------------------

test('launchLaneSession starts the watch with the first line of the DELIVERED text, after the row exists', async () => {
  const order = [];
  const watchInputs = [];
  const result = await launchLaneSession({
    ticketId: TICKET, title: 'oss/radar-alpha', cwd: '/repo', harness: 'claude-code',
    model: 'example-model-1', briefText: BRIEF,
  }, {
    createSession: async (msg) => ({ id: msg.id }),
    recordBriefSubmission: async () => { order.push('record'); return { message_id: MESSAGE_ID }; },
    watchBriefDelivery: (input) => { order.push('watch'); watchInputs.push(input); return Promise.resolve({}); },
    newSessionId: () => 'sess-lane-1',
    resolveGitCommonDir: async () => '',
  });
  assert.equal(result.ok, true);
  assert.deepEqual(order, ['record', 'watch'], 'the watch starts only once the row exists');
  assert.equal(result.brief_watch_error, undefined);
  assert.equal(watchInputs.length, 1);
  assert.equal(watchInputs[0].sessionId, 'sess-lane-1');
  assert.equal(watchInputs[0].ticketId, TICKET);
  assert.equal(watchInputs[0].firstLine, '# Program lane brief');
  assert.equal(Number.isFinite(watchInputs[0].startedAt), true, 'the freshness floor is a real instant');
});

test('a watch that THROWS is reported (`brief_watch_error`) and never fails the launch', async () => {
  const result = await launchLaneSession({
    ticketId: TICKET, title: 'oss/radar-alpha', cwd: '/repo', harness: 'claude-code',
    model: 'example-model-1', briefText: BRIEF,
  }, {
    createSession: async (msg) => ({ id: msg.id }),
    recordBriefSubmission: async () => ({ message_id: MESSAGE_ID }),
    watchBriefDelivery: () => { throw new Error('no reader wired'); },
    newSessionId: () => 'sess-lane-1',
    resolveGitCommonDir: async () => '',
  });
  assert.equal(result.ok, true, 'the session is already running with its brief');
  assert.equal(result.ctm_session_id, 'sess-lane-1');
  assert.equal(result.brief_watch_error, 'no reader wired');
  assert.equal(result.brief_record_error, undefined);

  const missing = await launchLaneSession({
    ticketId: TICKET, title: 'oss/radar-alpha', cwd: '/repo', harness: 'claude-code',
    model: 'example-model-1', briefText: BRIEF,
  }, {
    createSession: async (msg) => ({ id: msg.id }),
    recordBriefSubmission: async () => ({ message_id: MESSAGE_ID }),
    newSessionId: () => 'sess-lane-1',
    resolveGitCommonDir: async () => '',
  });
  assert.equal(missing.brief_watch_error, 'deps.watchBriefDelivery is not configured');
});

test('laneBriefDeliveryFor(S) builds the production bundle ONCE per server state, on S', () => {
  assert.equal(laneBriefDeliveryFor(null), null, 'no server state, no bundle');
  const S = {
    dbModule: { programStoreMutate: () => {}, dbFor: () => null },
    _remoteSubmissionDurability: null, _programEvents: null,
  };
  const first = laneBriefDeliveryFor(S, { storeStatus: async () => ({}), recordDiagnostic: () => {} });
  assert.equal(typeof first.watchBriefDelivery, 'function');
  assert.equal(typeof first.findDurableUserTurn, 'function');
  assert.equal(S._laneBriefDelivery, first, 'the bundle is cached on the server state, not in module scope');
  // A second caller (server/init/07.js loads before 14.js) reuses the SAME bundle, whatever deps it
  // passes — which is why both call sites pass the same production inputs.
  assert.equal(laneBriefDeliveryFor(S, { storeStatus: async () => ({}) }), first);
});

// --- pure helpers ----------------------------------------------------------------------------------

test('the unconfirmed sentence names the lane, the timeout it was given, and the session', () => {
  assert.equal(laneBriefUnconfirmedText({ slug: 'radar-alpha', sessionId: SESSION, timeoutMs: 60_000 }),
    'lane radar-alpha: brief not delivered to the TL session after 60 s (session 00000000)');
  assert.equal(laneBriefUnconfirmedText({ slug: 'x', sessionId: SESSION, timeoutMs: 5_000 }),
    'lane x: brief not delivered to the TL session after 5 s (session 00000000)');
  assert.equal(firstNonEmptyLine('\n\n  # Program lane brief \nrest'), '# Program lane brief');
});

test('a required dep that is missing is a named TypeError, not a later crash', async () => {
  await assert.rejects(
    () => watchLaneBriefDelivery(WATCH_INPUT, { storeStatus: async () => ({}), setTimer: () => 0 }),
    /deps\.findDurableUserTurn is required/,
  );
});

// --- the real status writer harness (as tests/lane-launch-brief-argv.test.js builds it) -------------

function realStatusWriter() {
  const db = {};
  const session = { id: SESSION };
  const current = { db, dbPath: '/fixture/lane-brief-ack.db', instanceId: 'status-instance', session };
  const updates = [];
  const writer = createRemoteSubmissionStatusWriter({
    getDb: () => current.db, getDbPath: () => current.dbPath,
    getInstanceId: () => current.instanceId, getSession: () => current.session,
    updateRemoteSubmission: async (...args) => { updates.push(args); return { message_id: args[1], ...args[2] }; },
    publicSubmission: (row) => row,
    remoteSubmissionIdentity: async () => null,
    broadcastSubmissionStatus: () => {},
    broadcastLegacyLoopbackStatus: () => {},
    isWebPromptSubmission: (row) => row?.message_type === 'web.submit_prompt',
    submitterMap: new Map(), redact: (value) => value,
    buildPromptStatus: (...args) => ({ type: 'submit-prompt-status', status: args[2] }),
    broadcastPromptStatus: (...args) => ({ type: 'submit-prompt-status', status: args[2] }),
    counters: { increment() {} }, runtimeResultForStatus: () => '', recordRuntimeInputResult() {},
    recordSessionDiagnostic() {}, send() {}, clients: () => new Set(),
    broadcastAll() {}, errorSink: { report() {} },
    isRootDeliveryJobLifetimeCurrent: (lifetime) => lifetime?.current === true,
  });
  return { writer, updates };
}

// --- regression: the wake row is DELIVERED by the real router, not parked as notice_no_machine ---

test('the unconfirmed wake reaches the EM through the REAL event router (one submit, row delivered)', async () => {
  const db = new Database(':memory:');
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const mutate = (op, args) => store.mutate(op, args);
  mutate('programCreate', {
    id: 'prg_1', slug: 'sa-x', title: 'sa-x', emCtmSessionId: 'em-sess', charter: {}, createdAt: new Date(START).toISOString(),
  });
  mutate('programLaneCreate', {
    ticketId: TICKET, programId: 'prg_1', slug: 'radar-alpha', title: 'sa-x/radar-alpha', laneClass: 'implementation',
    whySession: 'multi_wp', ctmSessionId: SESSION, createdAt: new Date(START).toISOString(),
  });
  const submits = [];
  const routerClock = { t: START };
  const router = createEventRouter({
    store: mutate, db, now: () => routerClock.t, sessionAlive: () => true, isIdle: () => true,
    submit: async (args) => { submits.push(args); return { ok: true }; },
  });
  const clock = fakeClock();
  const delivery = createLaneBriefDelivery({
    store: mutate,
    dbFor: () => db,
    durability: { loadEvidenceSources: async () => ({ indexedMessages: [], sourceTailMessages: [] }) },
    storeStatus: async () => ({}),
    eventRouter: () => router,
    recordDiagnostic: () => {},
    now: clock.now,
    setTimer: clock.setTimer,
  });
  let settled = null;
  delivery.watchBriefDelivery(WATCH_INPUT).then((value) => { settled = value; });
  for (let i = 0; i < 400 && !settled; i += 1) {
    const fired = await clock.runNext();
    if (!fired) { await flush(); break; }
  }
  assert.ok(settled, 'the watch settles');
  assert.equal(settled.emWakes, 1);
  routerClock.t = clock.now() + 1;
  await router.drainOnce({ owner: 'a' });
  const rows = db.prepare('SELECT kind, state, last_error, target_ctm_session_id FROM program_events').all();
  assert.equal(rows.length, 1, 'exactly one wake row');
  assert.equal(rows[0].kind, 'lane.unreachable');
  assert.equal(rows[0].target_ctm_session_id, 'em-sess');
  assert.notEqual(rows[0].last_error, 'notice_no_machine');
  assert.equal(rows[0].state, 'delivered', `the router delivered the wake (got ${JSON.stringify(rows[0])})`);
  assert.equal(submits.length, 1, 'one prompt submitted');
  assert.match(JSON.stringify(submits[0]), /did not confirm its brief within 60 s/);
  db.close();
});
