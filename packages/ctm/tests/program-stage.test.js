'use strict';

// @test-inputs: ../lib/program/stage.js

// lib/program/stage.js is PURE, so this is a table test — one case per stage-table row, in the
// table's order, plus the precedence cases
// (the rows are first-match, so an earlier row must win over a later one when both would fire).
//
// Tier: unit. No db, no handle, no port, no process.env.

const assert = require('node:assert/strict');
const test = require('node:test');

const { computeLaneStage, validateWaitingOn, WAITING_ON_KINDS, WAITING_ON_SHAPES, TIMER_MAX_MS } = require('../lib/program/stage');
const { laneLaunchFailure, FIRST_REPORT_DEADLINE_MS } = require('../lib/program/lane-launch-failure');

const lane = (overrides = {}) => ({ ended: null, deliveryError: null, ctmSessionId: 'sess-tl', ...overrides });
const report = (overrides = {}) => ({ state: 'progress', question: null, waitingOn: null, at: '2026-11-05T00:00:00.000Z', ...overrides });

// --- rows 1-5: TL-REPORTED facts ----------------------------------------------------------------

test('row 1: an ended lane is `ended`, whatever else is true', () => {
  assert.deepEqual(computeLaneStage(lane({ ended: { by: 'tl', outcome: 'dropped' } }), [], () => true, 'needs_you'),
    { stage: 'ended' });
  assert.deepEqual(
    computeLaneStage(lane({ ended: { by: 'owner' }, deliveryError: 'boom' }), [report({ question: 'why?' })], () => true),
    { stage: 'ended' },
    'ended beats delivery_error, a question and a needs_you verdict',
  );
});

test('row 2: a delivery_error is `person`/`delivery`, whatever the reports say', () => {
  assert.deepEqual(
    computeLaneStage(lane({ deliveryError: 'event to TL failed' }), [report({ state: 'ready' })], () => false, 'idle'),
    { stage: 'person', action: 'delivery' },
    'delivery beats a ready report and an idle verdict',
  );
});

test('row 3: the newest report carrying a question is `person`/`answer`', () => {
  assert.deepEqual(computeLaneStage(lane(), [report({ question: 'which branch?' })], () => false, 'idle'),
    { stage: 'person', action: 'answer' },
    'with no ledger reader wired the question holds the lane — the original answer');
  assert.deepEqual(computeLaneStage(lane(), [report({ state: 'ready', question: 'which branch?' })], () => false),
    { stage: 'person', action: 'answer' },
    'answer beats review when the same report is both',
  );
  assert.deepEqual(computeLaneStage(lane(), [report({ state: 'progress', question: '   ' })], () => false),
    { stage: 'working' },
    'a whitespace-only question is not a question',
  );
});

// With TL decisions ON, the question only holds the lane when the LEDGER says it is blocking.
test('row 3: an open non-blocking question does not hold the lane; an open blocking one does', () => {
  const asked = report({ question: 'which fixture?' });
  assert.deepEqual(
    computeLaneStage(lane(), [asked], () => false, null, null, () => false),
    { stage: 'working' },
    'the TL proceeds on its stated default',
  );
  assert.deepEqual(
    computeLaneStage(lane(), [asked], () => false, null, null, () => true),
    { stage: 'person', action: 'answer' },
    'a blocking question still stops the lane',
  );
  assert.deepEqual(
    computeLaneStage(lane(), [asked], () => false, null, null, (seen) => seen.ticketId === 'lane-1'),
    { stage: 'working' },
    'the predicate is asked about the LANE, so a caller can answer per ticket',
  );
});

test('row 4: the newest report is `ready` -> `person`/`review`', () => {
  assert.deepEqual(computeLaneStage(lane(), [report({ state: 'ready' })], () => false, 'needs_you'),
    { stage: 'person', action: 'review' });
  assert.deepEqual(computeLaneStage(lane(), [report({ state: 'progress' }), report({ state: 'ready' })], () => false),
    { stage: 'working' },
    'only the NEWEST report decides; an older ready does not',
  );
});

test('row 5: blocked/failed -> person/<state>, until the owner speaks after that report', () => {
  const blocked = report({ state: 'blocked', at: '2026-11-05T01:00:00.000Z' });
  const failed = report({ state: 'failed', at: '2026-11-05T01:00:00.000Z' });

  assert.deepEqual(computeLaneStage(lane(), [blocked], () => false), { stage: 'person', action: 'blocked' });
  assert.deepEqual(computeLaneStage(lane(), [failed], () => false), { stage: 'person', action: 'failed' });
  assert.deepEqual(computeLaneStage(lane(), [blocked], () => true), { stage: 'working' },
    'an owner message after the blocked report clears it');
  assert.deepEqual(computeLaneStage(lane(), [blocked], () => false, 'idle'), { stage: 'person', action: 'blocked' },
    'a blocked report beats the platform idle verdict');
  assert.deepEqual(computeLaneStage(lane({ ctmSessionId: null }), [blocked], () => false), { stage: 'person', action: 'blocked' },
    'a blocked report beats queued');

  const seen = [];
  computeLaneStage(lane(), [blocked], (iso) => { seen.push(iso); return false; });
  assert.deepEqual(seen, ['2026-11-05T01:00:00.000Z'], 'the predicate is asked about the newest report time');
});

// --- rows 6-10: platform facts -------------------------------------------------------------------

test('row 6: a lane with no session is `working`/`queued`', () => {
  assert.deepEqual(computeLaneStage(lane({ ctmSessionId: null }), [], () => false, 'needs_you'),
    { stage: 'working', action: 'queued' });
  assert.deepEqual(computeLaneStage(lane({ ctmSessionId: '' }), [report()], () => false), { stage: 'working', action: 'queued' });
  assert.deepEqual(
    computeLaneStage(lane({ ctmSessionId: null }), [report({ state: 'waiting', waitingOn: { kind: 'owner', question: 'q' } })], () => false),
    { stage: 'working', action: 'queued' },
    'queued beats waiting — an unplaced lane is not blocked on anything yet',
  );
});

test('row 7: a waiting report with a valid waiting_on is `waiting`', () => {
  const waitingOn = { kind: 'owner', question: 'which branch?' };
  assert.deepEqual(computeLaneStage(lane(), [report({ state: 'waiting', waitingOn })], () => false, 'needs_you'),
    { stage: 'waiting', waiting_on: waitingOn });
  assert.deepEqual(
    computeLaneStage(lane(), [report({ state: 'waiting', waitingOn: { kind: 'owner' } })], () => false),
    { stage: 'working' },
    'a waiting report that names nothing is not a wait — it falls through',
  );
  assert.deepEqual(computeLaneStage(lane(), [report({ state: 'waiting' })], () => false), { stage: 'working' });
});

test('row 8: a needs_you verdict with no stronger TL fact is `person`/`approval`', () => {
  assert.deepEqual(computeLaneStage(lane(), [report()], () => false, 'needs_you'), { stage: 'person', action: 'approval' });
  assert.deepEqual(computeLaneStage(lane(), [], () => false, 'needs_you'), { stage: 'person', action: 'approval' });
});

test('row 9: an idle verdict is `idle`', () => {
  assert.deepEqual(computeLaneStage(lane(), [], () => false, 'idle'), { stage: 'idle' });
  assert.deepEqual(computeLaneStage(lane(), [report()], () => false, 'idle'), { stage: 'idle' });
});

// --- the interrupted verdict -------------
//
// The stage table gains ONE row between `waiting` and `person/approval`: the 'interrupted' session
// verdict (a turn the CTM restart cut mid-flight, which keeps the session at its prompt) reads as WORK,
// never as "waiting on a person". The first block is the new row's own case; the second is the "every earlier
// row keeps its priority" half, asserted once per row that precedes it.

test('row 8: the interrupted session verdict is `working`/`interrupted`', () => {
  assert.deepEqual(computeLaneStage(lane(), [report()], () => false, 'interrupted'),
    { stage: 'working', action: 'interrupted' });
  assert.deepEqual(computeLaneStage(lane(), [], () => false, 'interrupted'),
    { stage: 'working', action: 'interrupted' }, 'no report at all is still an interrupted lane');
  assert.deepEqual(computeLaneStage(lane(), [report()], () => false, 'needs_you'),
    { stage: 'person', action: 'approval' }, 'needs_you keeps its own row — only the new spelling moved');
});

test('precedence: every earlier row wins over the interrupted verdict', () => {
  const waitingOn = { kind: 'owner', question: 'which branch?' };

  assert.deepEqual(computeLaneStage(lane({ ended: { by: 'tl', outcome: 'dropped' } }), [], () => true, 'interrupted'),
    { stage: 'ended' }, 'row 1 ended');
  assert.deepEqual(computeLaneStage(lane({ deliveryError: 'event to TL failed' }), [report()], () => false, 'interrupted'),
    { stage: 'person', action: 'delivery' }, 'row 2 person/delivery');
  assert.deepEqual(computeLaneStage(lane(), [report({ question: 'which branch?' })], () => false, 'interrupted'),
    { stage: 'person', action: 'answer' }, 'row 3 person/answer');
  assert.deepEqual(computeLaneStage(lane(), [report({ state: 'ready' })], () => false, 'interrupted'),
    { stage: 'person', action: 'review' }, 'row 4 person/review');
  assert.deepEqual(computeLaneStage(lane(), [report({ state: 'blocked' })], () => false, 'interrupted'),
    { stage: 'person', action: 'blocked' }, 'row 5 person/blocked');
  assert.deepEqual(computeLaneStage(lane({ ctmSessionId: null }), [], () => false, 'interrupted'),
    { stage: 'working', action: 'queued' }, 'row 6 working/queued');
  assert.deepEqual(computeLaneStage(lane(), [report({ state: 'waiting', waitingOn })], () => false, 'interrupted'),
    { stage: 'waiting', waiting_on: waitingOn }, 'row 7 waiting');
  assert.deepEqual(computeLaneStage(lane(), [], () => false, 'interrupted', { state: 'parked' }),
    { stage: 'parked' }, 'the parked row keeps its priority too');
});

test('row 10: everything else is `working`', () => {
  for (const status of ['running', 'stalled', 'exited', 'unknown', null, undefined]) {
    assert.deepEqual(computeLaneStage(lane(), [report()], () => false, status), { stage: 'working' },
      `sessionStatus ${String(status)} falls through to working`);
  }
  assert.deepEqual(computeLaneStage(undefined, undefined, undefined, undefined), { stage: 'working', action: 'queued' },
    'a missing lane still answers — and with no session it is queued');
});

// --- validateWaitingOn: the waiting_on kinds ----------------------------------------------------------

test('validateWaitingOn accepts each kind with its required field', () => {
  const now = Date.parse('2026-11-05T00:00:00.000Z');
  assert.equal(validateWaitingOn({ kind: 'landing_job', id: 'job_1' }, now), true);
  assert.equal(validateWaitingOn({ kind: 'lane', ticket_id: 'lane_1' }, now), true);
  assert.equal(validateWaitingOn({ kind: 'worker', ctm_session_id: 'sess_1' }, now), true);
  assert.equal(validateWaitingOn({ kind: 'owner', question: 'which?' }, now), true);
  // The TL waits on the QUESTION it filed.
  assert.equal(validateWaitingOn({ kind: 'em', question_id: 'q_0123456789abcdef' }, now), true);
  assert.equal(validateWaitingOn({ kind: 'timer', until: now + 60_000 }, now), true);
  assert.equal(validateWaitingOn({ kind: 'timer', until: new Date(now + 60_000).toISOString() }, now), true);
  assert.equal(validateWaitingOn({ kind: 'external', url: 'https://example.test/x', check: 'status 200' }, now), true);
  // `owner` stays in the vocabulary (persisted rows still read), and `em` sits beside it: the table's
  // keys are exactly WAITING_ON_KINDS, which this line pins together with it.
  assert.deepEqual([...WAITING_ON_KINDS], ['landing_job', 'lane', 'worker', 'owner', 'em', 'timer', 'external']);
  assert.deepEqual([...WAITING_ON_KINDS].sort(), Object.keys(WAITING_ON_SHAPES).sort(), 'the shape table covers every kind');
});

test('validateWaitingOn refuses an unknown kind or a kind missing the field that makes it checkable', () => {
  const now = Date.parse('2026-11-05T00:00:00.000Z');
  assert.equal(validateWaitingOn(null, now), false);
  assert.equal(validateWaitingOn('', now), false);
  assert.equal(validateWaitingOn('not json', now), false);
  assert.equal(validateWaitingOn({ kind: 'vibes' }, now), false);
  assert.equal(validateWaitingOn({ kind: 'landing_job' }, now), false);
  assert.equal(validateWaitingOn({ kind: 'lane' }, now), false);
  assert.equal(validateWaitingOn({ kind: 'worker' }, now), false);
  assert.equal(validateWaitingOn({ kind: 'owner' }, now), false);
  assert.equal(validateWaitingOn({ kind: 'em' }, now), false, 'an em wait must name the question id');
  assert.equal(validateWaitingOn({ kind: 'em', question_id: '   ' }, now), false);
  assert.equal(validateWaitingOn({ kind: 'external', url: 'https://example.test/x' }, now), false);
  assert.equal(validateWaitingOn({ kind: 'external', check: 'status 200' }, now), false);
});

test('validateWaitingOn bounds a timer at 24h and refuses a past/unparseable one', () => {
  const now = Date.parse('2026-11-05T00:00:00.000Z');
  assert.equal(validateWaitingOn({ kind: 'timer', until: now + TIMER_MAX_MS }, now), true, 'exactly 24h is allowed');
  assert.equal(validateWaitingOn({ kind: 'timer', until: now + TIMER_MAX_MS + 1 }, now), false, 'a hair over 24h is not');
  assert.equal(validateWaitingOn({ kind: 'timer', until: 'soon' }, now), false);
  assert.equal(validateWaitingOn({ kind: 'timer' }, now), false);
});

test('validateWaitingOn reads a JSON string (the column is TEXT)', () => {
  const now = Date.parse('2026-11-05T00:00:00.000Z');
  assert.equal(validateWaitingOn('{"kind":"owner","question":"which?"}', now), true);
  assert.equal(validateWaitingOn('{"kind":"owner"}', now), false);
});

// --- launch-failure (board): a lead that never produced a turn --------------------------------------
//
// Rows 1-6 are the TL's reported facts; the launch-failure row (row 7) is the PLATFORM's fact about a
// lane that never got that far — a PLACED session whose lead filed no report at all. The caller
// computes it (lib/program/lane-launch-failure.js) and hands it in as `lane.launchFailure`; with the
// field absent the table is exactly today's.

test('launch-failure row: a placed lane with no reports and a launchFailure is blocked/launch_failed', () => {
  const failure = { reason: 'lead_exited', detail: 'The lead session exited before its first report.', at: null };
  assert.deepEqual(
    computeLaneStage(lane({ launchFailure: failure }), [], () => false, 'exited'),
    { stage: 'blocked', block_code: 'launch_failed', reason: 'lead_exited', detail: failure.detail });
  // The SAME lane with no launchFailure is today's answer, byte for byte.
  assert.deepEqual(computeLaneStage(lane(), [], () => false, 'exited'), { stage: 'working' });
});

test('launch-failure row: a parked/blocked liveness verdict does not hide the launch failure', () => {
  const failure = { reason: 'brief_unconfirmed', detail: 'The lead never showed the brief as a turn.', at: '2026-11-05T00:00:00.000Z' };
  assert.deepEqual(
    computeLaneStage(lane({ launchFailure: failure }), [], () => false, null, { state: 'parked' }),
    { stage: 'blocked', block_code: 'launch_failed', reason: 'brief_unconfirmed', detail: failure.detail },
    'the launch-failure row sits BEFORE the liveness rows');
  assert.deepEqual(
    computeLaneStage(lane({ launchFailure: failure }), [], () => false, null, { state: 'blocked', block_code: 'quarantined' }),
    { stage: 'blocked', block_code: 'launch_failed', reason: 'brief_unconfirmed', detail: failure.detail });
});

test('launch-failure row: every earlier row wins over the launch failure', () => {
  const failure = { reason: 'no_first_report', detail: 'x', at: null };
  assert.deepEqual(computeLaneStage(lane({ ended: { by: 'tl' }, launchFailure: failure }), [], () => false),
    { stage: 'ended' }, 'row 1 ended');
  assert.deepEqual(computeLaneStage(lane({ launchFailure: failure }), [report({ state: 'ready' })], () => false),
    { stage: 'person', action: 'review' }, 'row 4 review');
  assert.deepEqual(computeLaneStage(lane({ ctmSessionId: null, launchFailure: failure }), [], () => false),
    { stage: 'working', action: 'queued' }, 'row 6 queued');
});

// --- laneLaunchFailure: the PURE reader behind the row ---------------------------------------------

test('laneLaunchFailure: an exited session with no report is lead_exited', () => {
  assert.deepEqual(
    laneLaunchFailure({
      lane: lane(), reports: [], sessionStatus: 'exited',
      brief: { state: 'delivered', at: '2026-11-05T00:00:00.000Z' }, nowMs: 0,
    }),
    { reason: 'lead_exited', detail: 'The lead session exited before its first report.', at: null },
    'exited wins over a delivered brief');
});

test('laneLaunchFailure: an unconfirmed brief is brief_unconfirmed, carrying the brief time', () => {
  assert.deepEqual(
    laneLaunchFailure({
      lane: lane(), reports: [], sessionStatus: 'running',
      brief: { state: 'unconfirmed', at: '2026-11-05T00:00:00.000Z' }, nowMs: 0,
    }),
    { reason: 'brief_unconfirmed', detail: 'The lead never showed the brief as a turn.', at: '2026-11-05T00:00:00.000Z' });
});

test('laneLaunchFailure: a delivered brief with no report after 20 min is no_first_report, and the bound is strict', () => {
  const at = '2026-11-05T00:00:00.000Z';
  const deliveredMs = Date.parse(at);
  const base = { lane: lane(), reports: [], sessionStatus: 'running', brief: { state: 'delivered', at } };
  assert.equal(FIRST_REPORT_DEADLINE_MS, 20 * 60 * 1000, 'the window is 20 minutes');
  assert.equal(laneLaunchFailure({ ...base, nowMs: deliveredMs + FIRST_REPORT_DEADLINE_MS }), null,
    'exactly the deadline is not yet over');
  assert.deepEqual(
    laneLaunchFailure({ ...base, nowMs: deliveredMs + FIRST_REPORT_DEADLINE_MS + 1 }),
    { reason: 'no_first_report', detail: 'No report 20 min after the brief was delivered.', at });
});

test('laneLaunchFailure: any report, an ended lane, no session, or no brief reading is null', () => {
  const args = { reports: [], sessionStatus: 'exited', brief: { state: 'delivered', at: '2026-11-05T00:00:00.000Z' }, nowMs: 0 };
  assert.equal(laneLaunchFailure({ ...args, lane: lane(), reports: [report()] }), null, 'one report means the lead started');
  assert.equal(laneLaunchFailure({ ...args, lane: lane({ ended: { by: 'tl' } }) }), null, 'an ended lane has its own row');
  assert.equal(laneLaunchFailure({ ...args, lane: lane({ ctmSessionId: null }) }), null, 'an unplaced lane is queued, not failed');
  assert.equal(laneLaunchFailure({ lane: lane(), reports: [], sessionStatus: 'running', brief: { state: null, at: null }, nowMs: 10 ** 12 }),
    null, 'a brief nobody watched never fires the deadline');
  assert.equal(laneLaunchFailure({ lane: lane(), reports: [], sessionStatus: 'running', brief: null, nowMs: 10 ** 12 }), null);
});

// A relaunch is a NEW launch: a report filed by the FIRST process must not clear the failure of the
// one CTM just started. These fixtures are synthetic (made-up ticket ids, session ids and times).
test('laneLaunchFailure: with launched_at, only a report from THIS launch counts', () => {
  const T = '2026-01-01T16:50:00.000Z';
  const Tms = Date.parse(T);
  const before = report({ at: '2026-01-01T01:47:00.000Z' });
  const after = report({ at: new Date(Tms + 5 * 60 * 1000).toISOString() });
  const nowMs = Tms + 21 * 60 * 1000;

  // A report from BEFORE this launch is not evidence this launch started: the deadline still fires.
  assert.deepEqual(
    laneLaunchFailure({ lane: lane(), reports: [before], sessionStatus: 'running', brief: { state: 'delivered', at: T, launched_at: T }, nowMs }),
    { reason: 'no_first_report', detail: 'No report 20 min after the brief was delivered.', at: T });
  // An unconfirmed brief for the same launch fires too, whatever the older report says.
  assert.deepEqual(
    laneLaunchFailure({ lane: lane(), reports: [before], sessionStatus: 'running', brief: { state: 'unconfirmed', at: T, launched_at: T }, nowMs }),
    { reason: 'brief_unconfirmed', detail: 'The lead never showed the brief as a turn.', at: T });
  // A report filed AT or AFTER the launch is the lead speaking — no failure.
  assert.equal(
    laneLaunchFailure({ lane: lane(), reports: [after], sessionStatus: 'running', brief: { state: 'delivered', at: T, launched_at: T }, nowMs }),
    null, 'a report after the launch clears it');
  assert.equal(
    laneLaunchFailure({ lane: lane(), reports: [report({ at: T })], sessionStatus: 'running', brief: { state: 'delivered', at: T, launched_at: T }, nowMs }),
    null, 'a report exactly at the launch instant counts');
  // No launched_at → today's behaviour: ANY report clears the failure, whatever its time.
  assert.equal(
    laneLaunchFailure({ lane: lane(), reports: [before], sessionStatus: 'running', brief: { state: 'delivered', at: T }, nowMs }),
    null, 'a brief with no launch stamp keeps the old "any report" rule');
  // An unreadable launched_at keeps today's behaviour too (never a spurious failure).
  assert.equal(
    laneLaunchFailure({ lane: lane(), reports: [before], sessionStatus: 'running', brief: { state: 'delivered', at: T, launched_at: 'not-a-date' }, nowMs }),
    null, 'an unparseable launch stamp is ignored, not treated as the epoch');
});
