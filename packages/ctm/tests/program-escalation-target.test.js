'use strict';

// @test-inputs: ../lib/program/escalation.js ../lib/program/staffing.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/program/program-ops.js

// THE SAME-MODEL ESCALATION REFUSAL — a T1 "escalation" could move a
// lane OFF its model and ONTO the same model (two switches, no change).
//
//   Escalating a lane whose model equals the TL default returns
//   `escalated:false, reason:'escalation_target_same_model'` and writes a `lane.stage` event the
//   EM sees.
//
// The escalation target must DIFFER from the lane's current model. `escalateAtBoundary`
// is the report-boundary application, so this file drives it directly with a real store, an
// injected lead-model switch (a spy — never a session) and an injected event router (a spy — never a
// queue). Tier: unit — an in-memory SQLite handle, no port, no child process, no `process.env` write.
//
// The negative controls matter as much as the refusal: a lane NOT on the TL default still escalates, and
// the refusal covers every verdict (T1/T2/T3) rather than T1 alone.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { startProgram } = require('../lib/program/program-ops');
const { escalationTrigger, escalateAtBoundary, applyReportBoundary, reconcileLaneModel, isOnTlDefault, isOnTlModel, SAME_MODEL_REFUSAL } = require('../lib/program/escalation');
const { getLane } = require('../lib/program/store-read');
const { eventLine } = require('../lib/program/events-render');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// Invented ids and invented model names only — no real vendor, route, host or user appears here.
const AT = '2026-11-20T00:00:00.000Z';
const EM = 'sess-em';
const TL = 'sess-tl';

// The TL staffing default for claude-code on this fixture box (the fixture's frozen staffing row, read through
// staffing.js#readStaffing — the ONE reader `isOnTlDefault` and `resolveStaffing` share).
const TL_STAFFING = Object.freeze({
  v: 1, em: {}, tl: { 'claude-code': { model: 'model-tl-default', effort: 'high' } },
  placement: { prefer_not: [] }, set_by: [],
});

// The lane's stored choice, exactly as the staffing rule would write it: `source:'rule'` for a lane the rule put
// on the TL default (`ON_TL_DEFAULT`), `source:'rule'` + tier economy for one on the delegate default.
const ON_TL_DEFAULT = Object.freeze({
  tier: 'default', model: 'model-tl-default', route: null, effort: 'high', reason: 'tl_staffing_default', source: 'rule',
});
const OFF_TL_DEFAULT = Object.freeze({
  tier: 'economy', model: 'model-alpha', route: 'portkey-example-route', effort: null, reason: 'economy_default', source: 'rule',
});

/** One program (EM = `sess-em`) over the real store, with ONE lane holding `modelChoice`. */
async function world({ modelChoice }) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const deps = {
    db,
    mutate: store.mutate,
    staffingDeps: { getSetting: (key, def) => (key === 'staffing_defaults' ? TL_STAFFING : def), listModelOptions: async () => [] },
    now: () => new Date(AT),
  };
  const started = await startProgram({ callerSessionId: EM, slug: 'prog-same-model' }, deps);
  const lane = store.mutate('programLaneCreate', {
    programId: started.program_id, slug: 'lane-same-model', title: 'lane-same-model', laneClass: 'implementation',
    whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: '/repo', ctmSessionId: TL,
    harness: 'claude-code', modelChoiceJson: JSON.stringify(modelChoice), createdAt: AT,
  });
  return { db, store, deps, programId: started.program_id, ticketId: lane.ticket_id };
}

/** The two spies a boundary is driven with: the lead-model switch (park+relaunch) and the event router. */
function boundarySpies() {
  const switched = [];
  const events = [];
  return {
    switched,
    events,
    deps: {
      switchLeadModel: async (args) => { switched.push(args); return { ok: true }; },
      router: { enqueue: async (event) => { events.push(event); return { ok: true }; } },
    },
  };
}

/** The T1 verdict shape: two consecutive blocked/failed reports, newest first. */
const T1_REPORTS = Object.freeze([{ state: 'blocked' }, { state: 'blocked' }]);

test('the escalation target that equals the lane\'s own model is refused by name, and the EM sees one lane.stage event', async () => {
  const w = await world({ modelChoice: ON_TL_DEFAULT });
  const lane = getLane(w.db, w.ticketId);
  assert.equal(isOnTlDefault(lane, w.deps), true, 'the fixture lane really runs the TL staffing default');

  const spies = boundarySpies();
  const result = await escalateAtBoundary(
    { lane, reports: T1_REPORTS, landingJobs: [], stallCount: 0 },
    { ...w.deps, ...spies.deps },
  );

  assert.equal(result.escalated, false, 'nothing is switched');
  assert.equal(result.reason, SAME_MODEL_REFUSAL);
  assert.equal(result.reason, 'escalation_target_same_model', 'the refusal name is exact');
  assert.equal(result.model, 'model-tl-default', 'the refusal names the model the lane already runs');
  assert.equal(result.trigger, 'T1', 'the verdict that was NOT applied is still reported');
  assert.deepEqual(result.evidence, { states: ['blocked', 'blocked'] });

  assert.equal(spies.switched.length, 0, 'never a same-model park+relaunch');
  assert.equal(getLane(w.db, w.ticketId).modelChoice.source, 'rule', 'the recorded choice is untouched');

  assert.equal(spies.events.length, 1, 'exactly one event: the EM sees the refusal');
  const [event] = spies.events;
  assert.equal(event.kind, 'lane.stage');
  assert.equal(event.programId, w.programId);
  assert.equal(event.target, EM, "raised to the program's EM session (the EM sees it)");
  assert.equal(event.payload.reason, SAME_MODEL_REFUSAL);
  assert.equal(event.payload.model, 'model-tl-default', 'the EM can see WHICH model the refusal is about');
  assert.equal(event.payload.trigger, 'T1');
  assert.equal(event.payload.lane, 'lane-same-model');
});

test('a same-model refusal on a lane whose lead was never handed its messages says so — a delivery fault, not the model', async () => {
  const w = await world({ modelChoice: ON_TL_DEFAULT });
  // Three messages the EM sent this lead are STILL on the queue (never typed into the session).
  const sentAt = Date.parse(AT) - 30 * 60_000;
  for (let index = 0; index < 3; index += 1) {
    w.store.mutate('programEventEnqueue', {
      programId: w.programId, targetCtmSessionId: TL, kind: 'lane.message',
      payloadJson: JSON.stringify({ text: `work item ${index}` }),
      nextRetryAtMs: sentAt, createdAtMs: sentAt,
    });
  }
  const spies = boundarySpies();
  const result = await escalateAtBoundary(
    { lane: getLane(w.db, w.ticketId), reports: T1_REPORTS, landingJobs: [], stallCount: 0 },
    { ...w.deps, ...spies.deps },
  );

  assert.equal(result.escalated, false);
  assert.equal(spies.events.length, 1, 'still exactly one refusal row');
  const { payload } = spies.events[0];
  assert.deepEqual(payload.undelivered_messages, { count: 3, since: new Date(sentAt).toISOString() },
    'the refusal carries what the lead never received, and since when');
  const line = eventLine({ kind: 'lane.stage', payload });
  assert.match(line, /3 message\(s\) to this lead have not been delivered since /, `got ${JSON.stringify(line)}`);
  assert.match(line, /this looks like a delivery fault, not the model/);
  assert.match(line, /escalation T1 not applied/, 'the verdict that was not applied is still named');
});

test('a same-model refusal with nothing undelivered says the lead has stalled and names the two next steps', async () => {
  const w = await world({ modelChoice: ON_TL_DEFAULT });
  const spies = boundarySpies();
  await escalateAtBoundary(
    { lane: getLane(w.db, w.ticketId), reports: T1_REPORTS, landingJobs: [], stallCount: 0 },
    { ...w.deps, ...spies.deps },
  );

  const { payload } = spies.events[0];
  assert.equal(payload.undelivered_messages, undefined, 'no pending messages, no delivery-fault evidence');

  const line = eventLine({ kind: 'lane.stage', payload });
  assert.match(line, /The lead on model-tl-default has stalled 2 times/, `got ${JSON.stringify(line)}`);
  assert.match(line, /memda_program_lane_model/, 'names the ONE tool that switches it');
  assert.match(line, /end the lane/, 'or the EM ends it');

  // T3's own stall count is what its sentence reports.
  const t3 = boundarySpies();
  await escalateAtBoundary(
    { lane: getLane(w.db, w.ticketId), reports: [], landingJobs: [], stallCount: 7 },
    { ...w.deps, ...t3.deps },
  );
  assert.match(eventLine({ kind: 'lane.stage', payload: t3.events[0].payload }),
    /The lead on model-tl-default has stalled 7 times/);
});

test('a fault in the delivery read never costs the EM its refusal, and is REPORTED', async () => {
  const w = await world({ modelChoice: ON_TL_DEFAULT });
  // Only the delivery read fails: every other read the boundary makes still works, so the refusal is
  // raised with no delivery evidence rather than not raised at all.
  const faulting = {
    prepare: (sql) => {
      if (String(sql).includes("state <> 'delivered'")) throw new Error('SQLITE_IOERR: disk I/O error');
      return w.db.prepare(sql);
    },
  };
  const errors = [];
  const original = console.error;
  console.error = (...args) => { errors.push(args.map(String).join(' ')); };
  const spies = boundarySpies();
  try {
    await escalateAtBoundary(
      { lane: getLane(w.db, w.ticketId), reports: T1_REPORTS, landingJobs: [], stallCount: 0 },
      { ...w.deps, db: faulting, ...spies.deps },
    );
  } finally {
    console.error = original;
  }

  assert.equal(spies.events.length, 1, 'a read fault is never a reason to lose the refusal');
  assert.equal(spies.events[0].payload.undelivered_messages, undefined, 'no evidence, no delivery claim');
  const faults = errors.filter((line) => line.includes('undelivered lane-message read failed'));
  assert.equal(faults.length, 1, `REPORT: the fault is named, never swallowed — got ${JSON.stringify(errors)}`);
  assert.match(faults[0], /SQLITE_IOERR/);
});

test('a lane whose store has no program_events table keeps the ordinary refusal without a report', async () => {
  const w = await world({ modelChoice: ON_TL_DEFAULT });
  const empty = { prepare: () => { throw new Error('no such table: program_events'); } };
  const errors = [];
  const original = console.error;
  console.error = (...args) => { errors.push(args.map(String).join(' ')); };
  const spies = boundarySpies();
  try {
    await escalateAtBoundary(
      { lane: getLane(w.db, w.ticketId), reports: T1_REPORTS, landingJobs: [], stallCount: 0 },
      { ...w.deps, db: empty, ...spies.deps },
    );
  } finally {
    console.error = original;
  }

  assert.equal(spies.events.length, 1, 'the refusal is still raised');
  assert.equal(spies.events[0].payload.undelivered_messages, undefined);
  assert.deepEqual(errors.filter((line) => line.includes('undelivered lane-message read failed')), [],
    'expected: a database that never ran a program is not a fault');
});

test('with no verdict at the boundary there is nothing to raise — the same-model request still refuses', async () => {
  const w = await world({ modelChoice: ON_TL_DEFAULT });
  const spies = boundarySpies();
  const result = await escalateAtBoundary(
    { lane: getLane(w.db, w.ticketId), reports: [{ state: 'ok' }, { state: 'ok' }], landingJobs: [], stallCount: 0 },
    { ...w.deps, ...spies.deps },
  );

  assert.equal(result.escalated, false);
  assert.equal(result.reason, SAME_MODEL_REFUSAL);
  assert.equal(result.trigger, undefined, 'there was no verdict to report');
  assert.equal(spies.events.length, 0, 'no verdict, nothing raised: the event carries evidence, and there is none');
  assert.equal(spies.switched.length, 0);
});

test('the refusal covers T2 and T3 too — every verdict at a boundary is refused by name', async () => {
  const w = await world({ modelChoice: ON_TL_DEFAULT });
  const lane = getLane(w.db, w.ticketId);

  // T2: two failed landing jobs on ONE branch.
  const t2 = boundarySpies();
  const t2Result = await escalateAtBoundary(
    { lane, reports: [], landingJobs: [{ state: 'failed', branch: 'lane-same-model-abc123' }, { state: 'failed', branch: 'lane-same-model-abc123' }], stallCount: 0 },
    { ...w.deps, ...t2.deps },
  );
  assert.equal(t2Result.escalated, false);
  assert.equal(t2Result.reason, SAME_MODEL_REFUSAL);
  assert.equal(t2Result.trigger, 'T2');
  assert.deepEqual(t2Result.evidence, { branch: 'lane-same-model-abc123', failures: 2 });
  assert.equal(t2.events.length, 1);
  assert.equal(t2.events[0].payload.reason, SAME_MODEL_REFUSAL);
  assert.equal(t2.switched.length, 0);

  // T3: the watchdog's stall count reached 3.
  const t3 = boundarySpies();
  const t3Result = await escalateAtBoundary(
    { lane, reports: [], landingJobs: [], stallCount: 3 },
    { ...w.deps, ...t3.deps },
  );
  assert.equal(t3Result.escalated, false);
  assert.equal(t3Result.reason, SAME_MODEL_REFUSAL);
  assert.equal(t3Result.trigger, 'T3');
  assert.deepEqual(t3Result.evidence, { stall_count: 3 });
  assert.equal(t3.events.length, 1);
  assert.equal(t3.switched.length, 0);
});

test('the SAME MODEL through a DIFFERENT route still refuses — the guard compares the model id only', async () => {
  // The escalation target must differ from "target === current" MODEL. isOnTlDefault also compared the route,
  // which would let a lane on the same model through another route be "escalated" onto that model again.
  const w = await world({
    modelChoice: { tier: 'default', model: 'model-tl-default', route: 'route-other', effort: 'high', reason: 'rule', source: 'rule' },
  });
  const lane = getLane(w.db, w.ticketId);
  assert.equal(isOnTlModel(lane, w.deps), true, 'the model id matches the TL default — the route is not compared');
  assert.equal(isOnTlDefault(lane, w.deps), false, 'isOnTlDefault keeps its model-AND-route reading for its own callers');

  const spies = boundarySpies();
  const result = await escalateAtBoundary(
    { lane, reports: T1_REPORTS, landingJobs: [], stallCount: 0 },
    { ...w.deps, ...spies.deps },
  );

  assert.equal(result.escalated, false, 'nothing is switched');
  assert.equal(result.reason, SAME_MODEL_REFUSAL);
  assert.equal(result.reason, 'escalation_target_same_model');
  assert.equal(result.model, 'model-tl-default');
  assert.equal(spies.switched.length, 0, 'never a same-model park+relaunch through another route');
  assert.equal(spies.events.length, 1, 'the EM still sees the refusal');
  assert.equal(spies.events[0].payload.reason, SAME_MODEL_REFUSAL);
  assert.equal(getLane(w.db, w.ticketId).modelChoice.route, 'route-other', 'the recorded choice is untouched');
});

test('the refusal is specific: a lane NOT on the TL default still escalates onto it', async () => {
  const w = await world({ modelChoice: OFF_TL_DEFAULT });
  const lane = getLane(w.db, w.ticketId);
  assert.equal(isOnTlDefault(lane, w.deps), false, 'an economy lane is off the TL default');

  const spies = boundarySpies();
  const result = await escalateAtBoundary(
    { lane, reports: T1_REPORTS, landingJobs: [], stallCount: 0 },
    { ...w.deps, ...spies.deps },
  );

  assert.equal(result.escalated, true);
  assert.equal(result.reason, undefined, 'a real escalation carries no refusal reason');
  assert.equal(result.trigger, 'T1');
  const choice = getLane(w.db, w.ticketId).modelChoice;
  assert.equal(choice.model, 'model-tl-default', 'the TL staffing default');
  assert.equal(choice.route, null);
  assert.equal(choice.source, 'escalation');
  assert.equal(choice.reason, 'T1', 'the trigger IS the reason');
  assert.deepEqual(spies.switched, [
    { sessionId: TL, model: 'model-tl-default', route: null, effort: 'high', reason: 'T1' },
  ], 'park + relaunch once, at the boundary — never mid-turn');
  assert.equal(spies.events.length, 1);
  assert.equal(spies.events[0].payload.reason, 'economy_escalation', 'a real escalation keeps its own reason');
});

// A refused switch is SURFACED, never silently recorded as applied. The failure:
// the production dep returns `{ok:false, error}` (it never throws), so the old throw-only
// catch dropped every refusal and the row was rewritten as if the lane now ran the target model.
test('a refused switch ({ok:false}) records model_switch_failed on the row, and the boundary reports it', async () => {
  const w = await world({ modelChoice: OFF_TL_DEFAULT });
  const switched = [];
  const result = await escalateAtBoundary(
    { lane: getLane(w.db, w.ticketId), reports: T1_REPORTS, landingJobs: [], stallCount: 0 },
    { ...w.deps, switchLeadModel: async (args) => { switched.push(args); return { ok: false, error: 'model_owner_not_ready' }; } },
  );

  assert.equal(result.escalated, true, 'the escalation itself still happened (the recorded target is the truth)');
  assert.equal(switched.length, 1, 'the switch WAS requested');
  assert.equal(result.model_switch_failed.reason, 'model_owner_not_ready', 'the refusal is reported, never dropped');
  const choice = getLane(w.db, w.ticketId).modelChoice;
  assert.equal(choice.model, 'model-tl-default', 'the target model is still recorded');
  assert.equal(choice.model_switch_failed.reason, 'model_owner_not_ready', 'the row carries WHY the switch did not take');
  assert.equal(choice.model_switch_failed.attempts, 1);
  assert.match(choice.model_switch_failed.at, /^\d{4}-\d{2}-\d{2}T/, 'the failure is timestamped');
});

test('a numeric status >= 400 and a thrown switch are both failures', async () => {
  const refused = await world({ modelChoice: OFF_TL_DEFAULT });
  const r1 = await escalateAtBoundary(
    { lane: getLane(refused.db, refused.ticketId), reports: T1_REPORTS, landingJobs: [], stallCount: 0 },
    { ...refused.deps, switchLeadModel: async () => ({ ok: false, status: 409, code: 'lead_switch_unsupported' }) },
  );
  assert.equal(r1.model_switch_failed.reason, 'lead_switch_unsupported', 'the service refusal code is the reason');

  const thrown = await world({ modelChoice: OFF_TL_DEFAULT });
  const r2 = await escalateAtBoundary(
    { lane: getLane(thrown.db, thrown.ticketId), reports: T1_REPORTS, landingJobs: [], stallCount: 0 },
    { ...thrown.deps, switchLeadModel: async () => { throw Object.assign(new Error('boom'), { code: 'relaunch_failed' }); } },
  );
  assert.equal(r2.model_switch_failed.reason, 'relaunch_failed', 'a throw is a failure verdict too, never rethrown');
});

test('the NEXT report boundary retries a lane carrying model_switch_failed, and success clears it', async () => {
  const w = await world({ modelChoice: OFF_TL_DEFAULT });
  const calls = [];
  // first boundary: the switch is refused; the retry (next boundary) is where it takes.
  let ok = false;
  const deps = { ...w.deps, switchLeadModel: async (args) => { calls.push(args); return ok ? { ok: true } : { ok: false, error: 'model_owner_not_ready' }; } };

  await escalateAtBoundary({ lane: getLane(w.db, w.ticketId), reports: T1_REPORTS, landingJobs: [], stallCount: 0 }, deps);
  assert.equal(getLane(w.db, w.ticketId).modelChoice.model_switch_failed.attempts, 1);

  // The retry must run BEFORE the same-model guard — the row already reads the TARGET model, which
  // `isOnTlModel` would otherwise refuse forever (the incident's second half).
  ok = true;
  const second = await escalateAtBoundary({ lane: getLane(w.db, w.ticketId), reports: [], landingJobs: [], stallCount: 0 }, deps);
  assert.equal(calls.length, 2, 'the failed switch was retried at the next boundary, before the same-model guard');
  assert.equal(getLane(w.db, w.ticketId).modelChoice.model_switch_failed, undefined, 'success clears the failure marker');
  assert.equal(second.reason, SAME_MODEL_REFUSAL, 'the lane is now genuinely on the target — the same-model refusal is correct');
});

// PROGRAM-LEVEL CONVERGENCE. The service's registry is in-memory, so a
// request a restart dropped is invisible from the lane row; `reconcileLaneModel` compares the
// lane's RECORDED choice against the model its lead process actually RUNS (both durable readers wired in
// lib/program/economy-wiring.js#buildEconomyDeps) and re-requests when they differ — and never churns a
// relaunch when they already agree.
test('a lane whose process RUNS a different model than it records is switched at the boundary', async () => {
  const w = await world({
    modelChoice: { tier: 'default', model: 'model-opus-5-5', route: null, effort: 'high', reason: 'em_override', source: 'em_override' },
  });
  const spies = boundarySpies();
  const result = await reconcileLaneModel(getLane(w.db, w.ticketId), {
    ...w.deps, ...spies.deps, leadRunningModel: () => ({ model: 'model-deepseek', route: 'route-deepseek' }),
  });

  assert.equal(result.reconciled, true);
  assert.equal(result.reason, 'switch_requested');
  assert.deepEqual(spies.switched, [
    { sessionId: TL, model: 'model-opus-5-5', route: null, effort: 'high', reason: 'em_override' },
  ], 'the recorded choice is requested once');
  const choice = getLane(w.db, w.ticketId).modelChoice;
  assert.equal(choice.model, 'model-opus-5-5', 'the recorded choice is unchanged');
  assert.match(choice.switch_requested_at, /^\d{4}-\d{2}-\d{2}T/, 'the request is stamped');
  assert.equal(choice.model_switch_failed, undefined, 'a successful request records no failure');
});

test('a lane launched WITH its choice is never reconciled — a lagging session pin cannot relaunch it', async () => {
  const w = await world({
    modelChoice: { tier: 'economy', model: 'model-deepseek', route: 'route-deepseek', effort: null, reason: 'economy', source: 'economy' },
  });
  const spies = boundarySpies();
  const result = await reconcileLaneModel(getLane(w.db, w.ticketId), {
    ...w.deps, ...spies.deps, leadRunningModel: () => ({ model: 'model-opus-5-5', route: null }),
  });
  assert.equal(result.reconciled, false);
  assert.equal(result.reason, 'launch_choice');
  assert.equal(spies.switched.length, 0, 'a choice the lane launched with is trusted, never re-requested');
});

test('reconciliation requests are capped — after 3 the lane records switch_not_applied and stops relaunching', async () => {
  const w = await world({
    modelChoice: {
      tier: 'default', model: 'model-opus-5-5', route: null, effort: null, reason: 'T4', source: 'escalation',
      switch_requested_at: AT, switch_attempts: 2,
    },
  });
  const spies = boundarySpies();
  const deps = { ...w.deps, ...spies.deps, leadRunningModel: () => ({ model: 'model-deepseek', route: 'route-deepseek' }) };
  const third = await reconcileLaneModel(getLane(w.db, w.ticketId), deps);
  assert.equal(third.reason, 'switch_requested');
  assert.equal(getLane(w.db, w.ticketId).modelChoice.switch_attempts, 3);
  const capped = await reconcileLaneModel(getLane(w.db, w.ticketId), deps);
  assert.equal(capped.reason, 'switch_not_applied');
  assert.equal(getLane(w.db, w.ticketId).modelChoice.model_switch_failed.reason, 'switch_not_applied');
  const after = await reconcileLaneModel(getLane(w.db, w.ticketId), deps);
  assert.equal(after.reconciled, false, 'a recorded switch_not_applied is not rewritten every tick');
  assert.equal(spies.switched.length, 1, 'only the one request under the cap was sent');
});

test('a request still pending past the stuck window is recorded model_switch_failed switch_stuck_queued', async () => {
  const requestedAt = new Date(Date.parse(AT) - 20 * 60 * 1000).toISOString();
  const w = await world({
    modelChoice: {
      tier: 'default', model: 'model-opus-5-5', route: null, effort: null, reason: 'em_override', source: 'em_override',
      switch_requested_at: requestedAt,
    },
  });
  const spies = boundarySpies();
  const result = await reconcileLaneModel(getLane(w.db, w.ticketId), {
    ...w.deps, ...spies.deps,
    leadRunningModel: () => ({ model: 'model-deepseek', route: null }),
    leadSwitchPending: () => true,
  });

  assert.equal(result.reconciled, true);
  assert.equal(result.reason, 'switch_stuck_queued');
  assert.equal(spies.switched.length, 0, 'a pending request is never re-requested');
  const failed = getLane(w.db, w.ticketId).modelChoice.model_switch_failed;
  assert.equal(failed.reason, 'switch_stuck_queued', 'the stuck request is visible on the row');
  assert.ok(failed.attempts >= 1);
});

test('a process already running the recorded choice clears the failure marker without switching', async () => {
  const w = await world({
    modelChoice: {
      tier: 'default', model: 'model-opus-5-5', route: null, effort: null, reason: 'em_override', source: 'em_override',
      switch_requested_at: AT, model_switch_failed: { reason: 'model_owner_not_ready', at: AT, attempts: 2 },
    },
  });
  const spies = boundarySpies();
  const result = await reconcileLaneModel(getLane(w.db, w.ticketId), {
    ...w.deps, ...spies.deps, leadRunningModel: () => ({ model: 'model-opus-5-5', route: null }),
  });

  assert.equal(result.reconciled, true);
  assert.equal(result.reason, 'in_sync_cleared');
  assert.equal(spies.switched.length, 0, 'nothing to switch to — the process already runs it');
  const choice = getLane(w.db, w.ticketId).modelChoice;
  assert.equal(choice.model_switch_failed, undefined, 'the stale failure is cleared');
  assert.equal(choice.switch_requested_at, undefined, 'and so is the request stamp');
});

test('a pending em_override that matches what the lead process RUNS does not churn a relaunch', async () => {
  const w = await world({ modelChoice: OFF_TL_DEFAULT });
  await w.store.mutate('programLaneUpdate', {
    ticketId: w.ticketId,
    modelChoiceJson: JSON.stringify({ ...OFF_TL_DEFAULT, pending: { tier: 'default', reason: 'run the TL default' } }),
    updatedAt: AT,
  });
  const spies = boundarySpies();
  const result = await applyReportBoundary({ ticketId: w.ticketId }, {
    ...w.deps, ...spies.deps, leadRunningModel: () => ({ model: 'model-tl-default', route: null }),
  });

  assert.equal(result.applied, true, 'the pending change is still applied to the row');
  assert.equal(spies.switched.length, 0, 'the process already runs the target — no relaunch churn');
  assert.equal(getLane(w.db, w.ticketId).modelChoice.model, 'model-tl-default');
});

test('retrying is bounded — after 5 attempts the failure stays visible but no further switch is requested', async () => {
  const w = await world({ modelChoice: OFF_TL_DEFAULT });
  let calls = 0;
  const deps = { ...w.deps, switchLeadModel: async () => { calls += 1; return { ok: false, error: 'model_owner_not_ready' }; } };

  await escalateAtBoundary({ lane: getLane(w.db, w.ticketId), reports: T1_REPORTS, landingJobs: [], stallCount: 0 }, deps);
  for (let i = 0; i < 10; i += 1) {
    await escalateAtBoundary({ lane: getLane(w.db, w.ticketId), reports: [], landingJobs: [], stallCount: 0 }, deps);
  }
  assert.equal(calls, 5, 'the switch is attempted at most MAX_SWITCH_ATTEMPTS times');
  const failed = getLane(w.db, w.ticketId).modelChoice.model_switch_failed;
  assert.ok(failed, 'the failure stays on the row — a stuck switch is never silent');
  assert.equal(failed.attempts, 5, 'and the count stops at the bound');
});

// ===================================================================================================
// T6 is RETIRED. The spend cap is gone: a final lane that spent 3.00 with
// no APPROVE on its head, and nothing else firing, is NO LONGER a takeover. Spend stays reported data
// (bin/final-review-report.js, the board) and never acts. The old T6 inputs are now inert.
// ===================================================================================================

test('spend over the retired cap with no approved head is NOT a trigger (T6 is gone)', () => {
  // The exact inputs the old T6 clause read — now inert. Before this change, each of these answered
  // `{ trigger: 'T6', … }`; the trigger must now be `null`.
  assert.equal(escalationTrigger({ laneSpendUsd: 3.0, approvedHead: false }), null);
  assert.equal(escalationTrigger({ laneSpendUsd: 2.55 }), null);
  assert.equal(escalationTrigger({ laneSpendUsd: 9.99, approvedHead: true }), null);
  assert.equal(escalationTrigger({ laneSpendUsd: null }), null);
  assert.equal(escalationTrigger({ laneSpendUsd: '2.55' }), null);
  assert.equal(escalationTrigger({}), null);
});

test('the retired cap constant is gone from the module surface', () => {
  // v30: no exported name of either module carries the retired spend cap (matched by pattern, so the old
  // literal name is spelled nowhere in the tree).
  const surfaces = {
    constants: require('../lib/lane-review/constants'),
    'final-review': require('../lib/lane-review/final-review'),
  };
  for (const [name, mod] of Object.entries(surfaces)) {
    assert.deepEqual(Object.keys(mod).filter((key) => /SPEND_CAP/.test(key)), [], name);
  }
});

test('T1..T5 are unchanged — a real trigger still escalates, spend or not', async () => {
  const w = await world({ modelChoice: OFF_TL_DEFAULT });
  const spies = boundarySpies();
  const result = await escalateAtBoundary(
    { lane: getLane(w.db, w.ticketId), reports: T1_REPORTS, landingJobs: [], stallCount: 0, laneSpendUsd: 9.99 },
    { ...w.deps, ...spies.deps },
  );

  assert.equal(result.escalated, true, 'a T1 lane still escalates');
  assert.equal(result.trigger, 'T1');
  assert.equal(spies.switched.length, 1, 'one park+relaunch request, to the TL default');
  assert.deepEqual(result.landing_reds, [], 'no terminal-red jobs on this lane');
});

test('a boundary with no trigger at all never escalates and asks for nothing', async () => {
  const w = await world({ modelChoice: OFF_TL_DEFAULT });
  const spies = boundarySpies();
  const result = await escalateAtBoundary(
    { lane: getLane(w.db, w.ticketId), reports: [], landingJobs: [], stallCount: 0 },
    { ...w.deps, ...spies.deps },
  );
  assert.equal(result.escalated, false);
  assert.equal(result.reason, 'no_trigger');
  assert.equal(spies.switched.length, 0);
});

// ===================================================================================================
// AN ACCEPTED SWITCH THAT LATER FAILS IS NEVER STRANDED. The failure: the program's switch was
// ACCEPTED, then failed inside the service
// (relaunch_failed). The boundary had already returned, so nothing was written back to the lane row;
// the next boundary then read the recorded TARGET (= the TL default) and refused
// `escalation_target_same_model` forever. The durable write-back below is what re-arms the existing
// bounded retry (`retryFailedSwitch`).
// ===================================================================================================

/** Flush the detached settle-observer's promise continuations. */
async function flushAsync() {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

test('an ACCEPTED switch that later settles failed is written back, and the next boundary re-requests', async () => {
  const w = await world({ modelChoice: OFF_TL_DEFAULT });
  const calls = [];
  let settleFirst;
  const firstSettle = new Promise((resolve) => { settleFirst = resolve; });
  let n = 0;
  const deps = {
    ...w.deps,
    switchLeadModel: async (args) => {
      calls.push(args);
      n += 1;
      // The FIRST request is ACCEPTED (`ok:true`, still queued) and carries the service's settle
      // promise; the second (the retry) resolves immediately as applied.
      return { ok: true, request: { id: `req-${n}`, state: 'queued' }, settled: n === 1 ? firstSettle : Promise.resolve({ state: 'applied' }) };
    },
  };

  const first = await escalateAtBoundary({ lane: getLane(w.db, w.ticketId), reports: T1_REPORTS, landingJobs: [], stallCount: 0 }, deps);
  assert.equal(first.escalated, true, 'the escalation is applied and the switch requested');
  assert.equal(calls.length, 1, 'exactly one park + relaunch request');
  assert.equal(getLane(w.db, w.ticketId).modelChoice.model_switch_failed, undefined, 'an ACCEPTED request records no failure yet');

  // The service finishes it FAILED, long after the boundary returned.
  settleFirst({ state: 'failed', reason: 'relaunch_failed' });
  await flushAsync();
  const failed = getLane(w.db, w.ticketId).modelChoice.model_switch_failed;
  assert.ok(failed, 'the asynchronous failure is written back onto the lane row');
  assert.equal(failed.reason, 'relaunch_failed');
  assert.equal(failed.attempts, 1, 'the first write-back is attempt 1, the shape retryFailedSwitch reads');
  assert.match(failed.at, /^\d{4}-\d{2}-\d{2}T/);

  // The NEXT report boundary retries — a SECOND request. Without the write-back the recorded choice is
  // the TARGET (= the TL default) and the same-model guard refuses, so today this second request is ZERO.
  await escalateAtBoundary({ lane: getLane(w.db, w.ticketId), reports: [], landingJobs: [], stallCount: 0 }, deps);
  assert.equal(calls.length, 2, 'the failed switch is retried at the next boundary');
});

test('a write-back is dropped when a NEWER choice already owns the row', async () => {
  const w = await world({ modelChoice: OFF_TL_DEFAULT });
  let settleFirst;
  const firstSettle = new Promise((resolve) => { settleFirst = resolve; });
  let n = 0;
  const deps = {
    ...w.deps,
    switchLeadModel: async () => { n += 1; return { ok: true, request: { id: `req-${n}`, state: 'queued' }, settled: n === 1 ? firstSettle : Promise.resolve({ state: 'applied' }) }; },
  };
  await escalateAtBoundary({ lane: getLane(w.db, w.ticketId), reports: T1_REPORTS, landingJobs: [], stallCount: 0 }, deps);

  // A newer EM override lands on the row before the first request settles.
  await w.store.mutate('programLaneUpdate', {
    ticketId: w.ticketId,
    modelChoiceJson: JSON.stringify({ tier: 'economy', model: 'model-other', route: null, effort: null, reason: 'em_override', source: 'em_override' }),
    updatedAt: AT,
  });

  settleFirst({ state: 'failed', reason: 'relaunch_failed' });
  await flushAsync();
  const choice = getLane(w.db, w.ticketId).modelChoice;
  assert.equal(choice.model, 'model-other', 'the newer choice is untouched');
  assert.equal(choice.model_switch_failed, undefined, 'a stale settle never stamps a superseded choice');
});
