// @test-inputs: ../../../lib/program/watchdog.js ../../../lib/program/events.js ../../../lib/program/rulings.js ../../../lib/program/report.js ../../../lib/program/store-read.js ../../../lib/program/stage.js ../../../lib/storage/program-store.js ../../../lib/migrations/v64-program-store.js ../../../lib/program/owner-questions.js ../../../lib/program/owner-question-reminders.js ../../../lib/program/watchdog-wiring.js ../../../lib/program/events/
'use strict';
const S = require('../state');
const piso = require('../parts/01-iso');
const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const MIN = 60_000;
// Synthetic owner-ask fixtures (not a real session): the ask text, its how-to-answer line and the ids.
const OQ_TEXT = 'Say "go" and I will run the read-only check of the example trees?';
// The store refuses an open with no `ask` (`ask_required`)
// and none with no `how_to_answer` (`invalid_request`, 1..300) — OQ_TEXT is itself the ask.
const OQ_HOW = 'Reply "go" or "stop".';
const OQ_EM = 'sess-oq-em';



test('the tick is a no-op with no store, the flag off, or a store with no dueReminders', async () => {
  // No store wired at all: never a throw, never a delivery.
  const bare = S.createOwnerQuestionReminders({ broadcast: () => { throw new Error('never delivered'); } });
  assert.equal(await bare.tick(), 0);
  assert.equal(await S.createOwnerQuestionReminders({ store: () => null, notifyMobile: () => { throw new Error('never'); } }).tick(), 0);
  assert.equal(await S.createOwnerQuestionReminders({ store: () => ({}) }).tick(), 0);

  // CTM_OWNER_QUESTIONS=0 silences the tick even with a due row (set and restored here).
  const w = piso.reminderWorld();
  await w.questions.open({ ask: OQ_TEXT, askerSessionId: OQ_EM, question: OQ_TEXT, howToAnswer: OQ_HOW });
  w.clock.ms = S.T0 + 30 * MIN;
  const saved = process.env.CTM_OWNER_QUESTIONS;
  process.env.CTM_OWNER_QUESTIONS = '0';
  try {
    assert.equal(await w.reminders.tick(), 0);
    assert.equal(w.frames.length, 0);
    assert.equal(w.pushes.length, 0);
    assert.deepEqual(piso.remindCounts(w), [{ asker_session_id: OQ_EM, remind_count: 0 }], 'nothing is booked while the flag is off');
  } finally {
    if (saved === undefined) delete process.env.CTM_OWNER_QUESTIONS;
    else process.env.CTM_OWNER_QUESTIONS = saved;
  }
});

test('a throw for one row is REPORTED and the next row still reminds', async () => {
  const w = piso.reminderWorld();
  await w.questions.open({ ask: OQ_TEXT, askerSessionId: 'sess-oq-a', question: OQ_TEXT, howToAnswer: OQ_HOW });
  await w.questions.open({ ask: OQ_TEXT, askerSessionId: 'sess-oq-b', question: OQ_TEXT, howToAnswer: OQ_HOW });

  const reported = [];
  const realError = console.error;
  console.error = (...args) => { reported.push(args.map(String).join(' ')); };
  let first = true;
  try {
    const reminders = S.createOwnerQuestionReminders({
      store: () => w.questions,
      broadcast: (frame) => { if (first) { first = false; throw new Error('socket gone'); } w.frames.push(frame); },
      notifyMobile: (input) => w.pushes.push(input),
      nowMs: () => w.clock.ms,
    });
    w.clock.ms = S.T0 + 30 * MIN;
    assert.equal(await reminders.tick(), 1, 'the second row still reminded');
  } finally {
    console.error = realError;
  }
  assert.equal(w.frames.length, 1, 'only the row that was delivered reached the browser');
  assert.equal(w.pushes.length, 1, 'the failed row never pushed either');
  // The failed row is NOT booked, so its reminder is tried again on the next tick rather than eaten.
  assert.deepEqual(piso.remindCounts(w), [
    { asker_session_id: 'sess-oq-a', remind_count: 0 },
    { asker_session_id: 'sess-oq-b', remind_count: 1 },
  ]);
  assert.equal(reported.length, 1, 'the fault was REPORTED');
  assert.match(reported[0], /owner-question-reminders.*socket gone/);
});

test('wiring: the tick needs all three delivery surfaces, or it is not started at all', () => {
  const broadcastToAll = () => {};
  const dispatchMobileNotification = () => {};
  const mobileNotifications = { notifyWaitingInput: (input) => input };
  // A half-wired bundle is refused: a tick with no broadcast would still book markReminded and eat the reminder.
  assert.equal(S.ownerQuestionReminderDeps(), null);
  assert.equal(S.ownerQuestionReminderDeps({ broadcastToAll }), null);
  assert.equal(S.ownerQuestionReminderDeps({ broadcastToAll, dispatchMobileNotification }), null);
  assert.equal(S.ownerQuestionReminderDeps({ broadcastToAll, dispatchMobileNotification, mobileNotifications: {} }), null);

  const deps = S.ownerQuestionReminderDeps({ broadcastToAll, dispatchMobileNotification, mobileNotifications });
  assert.deepEqual(Object.keys(deps).sort(), ['broadcast', 'notifyMobile']);
  assert.equal(deps.broadcast, broadcastToAll, 'the browser fan-out is used as handed in');
  // `notifyMobile(input)` is the idle-notify pair, verbatim.
  let pushed = null;
  const seen = [];
  const wired = S.ownerQuestionReminderDeps({
    broadcastToAll,
    dispatchMobileNotification: (promise) => { pushed = promise; },
    mobileNotifications: { notifyWaitingInput: (input) => { seen.push(input); return { input }; } },
  });
  const input = { sessionId: 's1' };
  wired.notifyMobile(input);
  assert.deepEqual(seen, [input]);
  assert.deepEqual(pushed, { input });
});

test('wiring: the reminder loop rides WATCHDOG.tickMs, is unref\'d, and stops with the watchdog', () => {
  // The loop is what startProgramWatchdog creates beside its own interval: same beat, unref'd, cleared
  // by the same stop(). A fake setInterval makes the cadence, the unref and the stop all observable.
  const realSet = global.setInterval;
  const realClear = global.clearInterval;
  const timers = [];
  const cleared = [];
  global.setInterval = (fn, ms) => { const timer = { fn, ms, unref: () => { timer.unrefd = true; } }; timers.push(timer); return timer; };
  global.clearInterval = (timer) => { cleared.push(timer); };
  try {
    const stop = S.startOwnerQuestionReminderLoop({ broadcast: () => {}, notifyMobile: () => {} }, () => {});
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, S.WATCHDOG.tickMs, 'the same 60 s beat as the watchdog');
    assert.equal(timers[0].unrefd, true, 'unref\'d: the tick never holds the process open');
    stop();
    assert.deepEqual(cleared, [timers[0]], 'stop() clears the timer');
  } finally {
    global.setInterval = realSet;
    global.clearInterval = realClear;
  }
});

// --- The stall escalation -----------------
//
// The seam in lib/program/watchdog.js existed and was unit-tested, yet a lane
// hung inside a tool call — the one case never crossing a report boundary — was never escalated.

// The lane the escalation is applied to: an economy choice (source 'rule'), so `isOnTlDefault` is false.
S.ECONOMY_CHOICE = Object.freeze({
  tier: 'economy', model: 'deepseek-v4p1-flash', route: null, effort: null,
  reason: 'lane_class_economy_eligible', source: 'rule',
});

// The owner's stored TL default, read through the injected `staffingDeps.getSetting` — the same
// row lib/program/staffing.js#readStaffing materializes (the shape tests/program-ops.test.js uses too).
S.TL_STAFFING = Object.freeze({
  v: 1, em: {}, tl: { 'claude-code': { model: 'claude-opus-4-5', effort: 'high' } },
  placement: { prefer_not: [] }, set_by: [],
});

test('the production createWatchdog deps carry onStallEscalate (the regression guard)', () => {
  const wiringPath = path.join(S.__dirname, '..', 'lib', 'program', 'watchdog-wiring.js');
  const source = S.readLogicalSource(wiringPath);
  const fn = S.extractFunctionSource(source, 'startProgramWatchdog', { sourcePath: wiringPath }).text;
  const { keys, slice } = piso.objectLiteralAfter(S.maskStringsAndComments(fn), fn, 'createWatchdog(');
  assert.ok(
    keys.includes('onStallEscalate'),
    `startProgramWatchdog must hand lib/program/watchdog.js an onStallEscalate; the deps object carries: ${keys.join(', ')}`,
  );
  assert.match(slice, /onStallEscalate:\s*createStallEscalation\(/, 'the key is the one hook builder, not a bare value');
});

test('the hook calls lib/program/escalation.js#applyReportBoundary — the report door\'s entry point', async () => {
  const w = piso.escalationWorld();
  const seen = [];
  const { deps, calls } = piso.stallEscalationDeps(w, {
    apply: async (input, d) => { seen.push({ input, d }); return { applied: false, escalated: true, trigger: 'T3' }; },
  });
  const lane = S.getLane(w.db, w.ticketId);
  const result = await S.createStallEscalation(deps)({ lane, stallCount: 3, reports: [] });

  assert.deepEqual(result, { applied: false, escalated: true, trigger: 'T3' }, 'the entry point\'s own answer is returned');
  assert.equal(seen.length, 1);
  // The report door's input — `{ticketId, readLandingJob}` (parts/02-handle-post.js#applyBoundarySafely).
  assert.deepEqual(seen[0].input, { ticketId: w.ticketId, readLandingJob: null });
  assert.equal(seen[0].d.db, w.db, 'the entry point reads the lane over the tick\'s own handle');
  assert.equal(typeof seen[0].d.mutate, 'function');
  assert.equal(seen[0].d.staffingDeps.getSetting('staffing_defaults', null), S.TL_STAFFING);
  assert.equal(typeof seen[0].d.switchLeadModel, 'function');
  assert.equal(calls.switched.length, 0, 'the hook itself never switches a model — that is escalation.js\'s call');
});

test('the tick escalates the lane ONCE, and no later tick — nor a fresh hook — repeats it', async () => {
  const w = piso.escalationWorld();
  const clock = piso.fakeClock();
  await piso.report(w, { at: S.T0 });
  const sessionAt = { [w.laneSessionId]: S.T0 };
  const { deps, calls } = piso.stallEscalationDeps(w, { now: () => clock.t });
  const invocations = [];
  const pending = [];
  // A FRESH hook per invocation (no in-memory carry-over); watchdog.js:1157 does NOT await it.
  const withHook = () => piso.makeWatchdog({
    db: w.db, store: w.store, clock,
    lastActivityAt: (id) => sessionAt[id] ?? null,
    onStallEscalate: (args) => { invocations.push(args); const p = S.createStallEscalation(deps)(args); pending.push(p); return p; },
  });

  // The count is ONE PER TICK: T0+20 → 1, T0+40 → 2, T0+60 → 3 = WATCHDOG.stallAlertAt.
  for (const n of [20, 40, 60]) {
    clock.set(S.T0 + n * MIN);
    await withHook().watchdog.tickOnce();
    await Promise.all(pending.splice(0));
  }
  assert.equal(Number(piso.laneRow(w).stall_count), S.WATCHDOG.stallAlertAt, 'the count reached the threshold');
  assert.equal(invocations.length, 1, 'the first two ticks were under the threshold; only the third invoked the hook');
  assert.equal(calls.switched.length, 1, 'exactly one park + relaunch request');
  assert.deepEqual(calls.switched[0], {
    sessionId: w.laneSessionId, model: 'claude-opus-4-5', route: null, effort: 'high', reason: 'T3',
  });
  const choice = JSON.parse(piso.laneRow(w).model_choice_json);
  assert.equal(choice.source, 'escalation');
  assert.equal(choice.model, 'claude-opus-4-5', 'the TL default resolved');
  assert.equal(piso.escalationEvents(w).length, 1, 'the EM hears it ONCE');

  // Five more ticks keep INVOKING the hook and deliver NOTHING — a long stall still escalates once.
  for (const n of [1, 2, 3, 4, 5]) {
    clock.set(S.T0 + (60 + n) * MIN);
    await withHook().watchdog.tickOnce();
    await Promise.all(pending.splice(0));
  }
  assert.equal(invocations.length, 6, 'the hook is invoked on every tick past the threshold — the dedup is the hook\'s, not the caller\'s');
  assert.equal(Number(piso.laneRow(w).stall_count), S.WATCHDOG.stallAlertAt + 5, 'and the counter really did keep climbing');
  assert.equal(calls.switched.length, 1, 'still exactly one switch across the whole episode');
  assert.equal(piso.escalationEvents(w).length, 1, 'still exactly one escalation event');
});

test('an episode whose escalation is ALREADY recorded delivers nothing', async () => {
  const w = piso.world({
    laneOverrides: {
      harness: 'claude-code',
      stallCount: 4,
      modelChoiceJson: JSON.stringify({ ...S.ECONOMY_CHOICE, tier: 'default', model: 'claude-opus-4-5', source: 'escalation', reason: 'T3' }),
    },
  });
  const lane = S.getLane(w.db, w.ticketId);
  const { deps, calls } = piso.stallEscalationDeps(w);
  const result = await S.createStallEscalation(deps)({ lane, stallCount: 4, reports: [] });

  assert.deepEqual(result, { escalated: false, reason: 'already_escalated', stall_count: 4 });
  assert.equal(calls.switched.length, 0, 'the recorded episode is not switched a second time');
  assert.equal(piso.escalationEvents(w).length, 0, 'and nothing is delivered at all');
});

test('the idle tick RETRIES a failed switch on an already-escalated lane', async () => {
  const w = piso.world(piso.escalatedLaneOverrides({ model_switch_failed: { reason: 'relaunch_failed', at: piso.iso(S.T0), attempts: 1 } }));
  const lane = S.getLane(w.db, w.ticketId);
  const { deps, calls } = piso.stallEscalationDeps(w);
  const result = await S.createStallEscalation(deps)({ lane, stallCount: S.WATCHDOG.stallAlertAt, reports: [] });

  assert.equal(calls.switched.length, 1, 'the failed switch is retried by the idle tick');
  assert.deepEqual(calls.switched[0], { sessionId: w.laneSessionId, model: 'claude-opus-4-5', route: null, effort: 'high', reason: 'T3' });
  assert.equal(result.escalated, false, 'a retry is not a second escalation');
  assert.notEqual(result.reason, 'already_escalated', 'the retry is reported, not swallowed by the de-dup');
  assert.equal(JSON.parse(piso.laneRow(w).model_choice_json).model_switch_failed, undefined, 'success clears the failure marker');
  assert.equal(piso.escalationEvents(w).length, 0, 'and no second escalation event is delivered');
});

test('the retry is BOUNDED: at MAX_SWITCH_ATTEMPTS the idle tick stops switching', async () => {
  const w = piso.world(piso.escalatedLaneOverrides({ model_switch_failed: { reason: 'relaunch_failed', at: piso.iso(S.T0), attempts: 5 } }));
  const lane = S.getLane(w.db, w.ticketId);
  const { deps, calls } = piso.stallEscalationDeps(w);
  const result = await S.createStallEscalation(deps)({ lane, stallCount: S.WATCHDOG.stallAlertAt, reports: [] });

  assert.equal(calls.switched.length, 0, 'the bound is respected — no unbounded relaunch loop');
  assert.deepEqual(result, { escalated: false, reason: 'already_escalated', stall_count: S.WATCHDOG.stallAlertAt });
  assert.equal(JSON.parse(piso.laneRow(w).model_choice_json).model_switch_failed.reason, 'relaunch_failed', 'the failure stays visible');
});

test('the idle tick RECONCILES an escalated lane whose running model differs — and an in-sync one still answers already_escalated', async () => {
  // Divergence: the process runs a different model than the lane records -> re-request + stamp.
  const diverged = piso.world(piso.escalatedLaneOverrides());
  const divergedLane = S.getLane(diverged.db, diverged.ticketId);
  const a = piso.stallEscalationDeps(diverged, { leadRunningModel: () => ({ model: 'deepseek-v4p1-flash', route: null }) });
  const result = await S.createStallEscalation(a.deps)({ lane: divergedLane, stallCount: S.WATCHDOG.stallAlertAt, reports: [] });

  assert.equal(a.calls.switched.length, 1, 'the running-vs-recorded divergence is re-requested');
  assert.equal(result.escalated, false);
  assert.match(JSON.parse(piso.laneRow(diverged).model_choice_json).switch_requested_at, /^\d{4}-\d{2}-\d{2}T/, 'the request is stamped');
  assert.equal(piso.escalationEvents(diverged).length, 0, 'still one escalation, never a second');

  // In sync: the process already runs the recorded choice -> nothing to converge, already_escalated.
  const synced = piso.world(piso.escalatedLaneOverrides());
  const syncedLane = S.getLane(synced.db, synced.ticketId);
  const b = piso.stallEscalationDeps(synced, { leadRunningModel: () => ({ model: 'claude-opus-4-5', route: null }) });
  const inSync = await S.createStallEscalation(b.deps)({ lane: syncedLane, stallCount: S.WATCHDOG.stallAlertAt, reports: [] });

  assert.deepEqual(inSync, { escalated: false, reason: 'already_escalated', stall_count: S.WATCHDOG.stallAlertAt });
  assert.equal(b.calls.switched.length, 0, 'an in-sync escalated lane is never relaunched');
});

test('below the threshold the hook is never invoked, and nothing is delivered', async () => {
  const w = piso.escalationWorld();
  const clock = piso.fakeClock();
  await piso.report(w, { at: S.T0 });
  const sessionAt = { [w.laneSessionId]: S.T0 };
  const { deps, calls } = piso.stallEscalationDeps(w, { now: () => clock.t });
  const invocations = [];
  const { watchdog } = piso.makeWatchdog({
    db: w.db, store: w.store, clock,
    lastActivityAt: (id) => sessionAt[id] ?? null,
    onStallEscalate: (args) => { invocations.push(args); return S.createStallEscalation(deps)(args); },
  });

  for (const at of [S.T0 + 20 * MIN, S.T0 + 40 * MIN]) {
    clock.set(at);
    await watchdog.tickOnce();
  }
  assert.equal(Number(piso.laneRow(w).stall_count), S.WATCHDOG.stallAlertAt - 1, 'the control: the count is still under the threshold');
  assert.equal(invocations.length, 0, 'the hook is not invoked at all');
  assert.equal(calls.switched.length, 0, 'nothing was parked, relaunched or re-modelled');
  assert.equal(JSON.parse(piso.laneRow(w).model_choice_json).source, 'rule', 'the lane keeps its pre-escalation choice');
  assert.equal(piso.escalationEvents(w).length, 0, 'and no escalation event was enqueued');
});

test('(risk): a lane with a landing job IN FLIGHT is not escalated — a dead runner is not "in flight"', async () => {
  const w = piso.escalationWorld();
  // The entry point RE-READS the lane (escalation.js#escalateAfterReport → getLane), so the count under
  // test has to be the ROW's, not a local copy's — exactly as the tick leaves it.
  w.mutate('programLaneUpdate', { ticketId: w.ticketId, stallCount: S.WATCHDOG.stallAlertAt, updatedAt: piso.iso(S.T0) });
  await piso.report(w, { at: S.T0, landingJobId: 'job-1' });
  const lane = S.getLane(w.db, w.ticketId);
  const reports = [{ id: 1, state: 'progress', landingJobId: 'job-1', waitingOn: null, at: piso.iso(S.T0) }];
  const job = () => ({ id: 'job-1', state: 'running', branch: 'b1' });

  const live = piso.stallEscalationDeps(w, { readLandingJob: job, readRunnerAlive: () => true });
  const held = await S.createStallEscalation(live.deps)({ lane, stallCount: S.WATCHDOG.stallAlertAt, reports });
  assert.equal(held.escalated, false);
  assert.equal(held.reason, 'in_flight', 'the queue bounds this wait, so the hook does not act on it');
  assert.equal(live.calls.switched.length, 0);

  // The runner is provably DEAD: the broken queue IS the lane's stall, exactly as the counter reads it.
  const dead = piso.stallEscalationDeps(w, { readLandingJob: job, readRunnerAlive: () => false });
  const escalated = await S.createStallEscalation(dead.deps)({ lane, stallCount: S.WATCHDOG.stallAlertAt, reports });
  assert.equal(escalated.escalated, true);
  assert.equal(escalated.trigger, 'T3');
  assert.equal(dead.calls.switched.length, 1);
});

test('a failing entry point REPORTS and resolves — it never throws into the tick', async () => {
  const w = piso.escalationWorld();
  const lane = { ...S.getLane(w.db, w.ticketId), stallCount: S.WATCHDOG.stallAlertAt };
  const originalError = console.error;
  for (const apply of [() => { throw new Error('sync boom'); }, async () => { throw new Error('async boom'); }]) {
    const { deps } = piso.stallEscalationDeps(w, { apply });
    const reported = [];
    console.error = (...args) => reported.push(args.join(' '));
    try {
      let promise;
      assert.doesNotThrow(() => {
        promise = S.createStallEscalation(deps)({ lane, stallCount: S.WATCHDOG.stallAlertAt, reports: [] });
      }, 'a synchronous throw would abort every remaining step of that lane\'s tick');
      assert.deepEqual(await promise, { escalated: false, reason: 'error' }, 'the promise RESOLVES');
      assert.ok(reported.some((line) => line.includes('stall escalation failed')), 'and the fault is REPORTed');
    } finally {
      console.error = originalError;
    }
  }
});