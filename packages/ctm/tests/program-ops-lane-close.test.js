'use strict';

// @test-inputs: ../lib/program/program-ops.js ../lib/program/lane-close.js ../lib/program/lane-create.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/api/programs.js ../lib/api/programs/

// The lane_end / lane_resume doors:
// `lane_end` CLOSES the lane's session through the owner's own close, and `lane_resume` RELAUNCHES a
// closed lane under its own id.
//
//   *  lane_end on a live, idle local lane: ended_json written, then closeLaneRuntime called once
//      with the lane's id; session.state 'closed'; ended_json.close.state 'closed'
//   *  keep_session:true -> session.state 'kept', no close call, ended_json.keep_session true
//   *  a DEFERRED close (the gate said running/draft/background-shell) never fails the end:
//      session.state 'deferred' with its blockers, recorded in ended_json.close.blockers
//   *  a close that carried a stale draft records ended_json.close.draft
//   *  remote -> 'remote' with no close call; absent -> 'already_closed'; no session -> 'no_session';
//      an unwired runtime -> 'failed'/'close_unavailable'
//   *  lane_resume on an ended lane whose session is CLOSED (liveness absent) -> resumeLaneRuntime
//      called with the lane's harness/model/effort, ended_json cleared, {state:'relaunched',
//          reopened:true}; a refused relaunch leaves the lane ended with its typed code
//   *  the HTTP doors: keep_session rides the body, lane_cap_reached answers 409, and the resume
//      door answers 200 with the relaunch verdict
//
// Tier: unit. Real lib/storage/program-store.js over an in-memory better-sqlite3 handle, fake
// closeLaneRuntime / resumeLaneRuntime / wakeSession / laneLiveness, no port, no child process, no
// process.env write.

const assert = require('node:assert/strict');
const test = require('node:test');
const { Readable } = require('node:stream');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { startProgram, laneEnd, laneResume } = require('../lib/program/program-ops');
const { getLane, listLanes } = require('../lib/program/store-read');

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

function openStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  return { db, store };
}

// A program, its EM and the fake close/relaunch primitives. `states` is the session map the injected
// laneLiveness reads, so the close phase can assert "and laneLiveness THEN reads absent" — the close is real
// state, not just a response field.
async function world({ charter = {}, close, wake, resume } = {}) {
  const { db, store } = openStore();
  const states = new Map();
  const calls = { close: [], wake: [], resume: [] };
  const deps = {
    db,
    mutate: store.mutate,
    // program_start reads the staffing defaults; none are set here, so every role/harness is "unset"
    // (the same deps bundle tests/program-ops.test.js's harness builds).
    staffingDeps: { getSetting: () => null, listModelOptions: () => [] },
    now: () => new Date('2026-11-14T12:00:00.000Z'),
    laneLiveness: (id) => ({ state: states.get(id) || 'live', parked_at: null, park_reason: null }),
    // The ONE owner close. The fake mirrors the runtime's own first step (`S.sessions.get`
    // → none → `absent`) and its effect (a close leaves NO runtime record) — so a subsequent
    // `lane_resume` reads `absent`.
    closeLaneRuntime: async (id, opts) => {
      calls.close.push([id, opts]);
      if (states.get(id) === 'absent') return { state: 'absent' };
      if (typeof close === 'function') return close(id, opts);
      states.set(id, 'absent');
      return { state: 'closed' };
    },
    // The closed-lane relaunch — the same id comes back live.
    resumeLaneRuntime: async (input) => {
      calls.resume.push(input);
      if (typeof resume === 'function') return resume(input);
      states.set(input.ctmSessionId, 'live');
      return { ok: true, id: input.ctmSessionId };
    },
    wakeSession: async (id, opts) => {
      calls.wake.push([id, opts]);
      if (typeof wake === 'function') return wake(id, opts);
      states.set(id, 'live');
      return true;
    },
  };
  const started = await startProgram({ callerSessionId: 'sess-em', title: 'prog-close', ...charter }, deps);
  return { db, store, deps, calls, states, programId: started.program_id };
}

/** One lane row (local unless `machineId` is given). */
function addLane(w, {
  slug, ctmSessionId = 'sess-tl-0001', machineId = '', createdAt = '2026-11-14T00:00:00.000Z',
  harness = 'claude-code', modelChoice = { model: 'opus-4-5', effort: 'high' },
} = {}) {
  return w.store.mutate('programLaneCreate', {
    programId: w.programId, slug, title: `prog-close/${slug}`, laneClass: 'implementation',
    whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: '/repo',
    ctmSessionId, machineId, createdAt, harness, modelChoice,
  });
}

// --- lane_end closes through closeLaneRuntime --------------------------------------

test('lane_end closes a live, idle local lane — one runtime call, state closed, ended_json.close', async () => {
  const w = await world();
  const lane = addLane(w, { slug: 'lane-one' });
  w.states.set('sess-tl-0001', 'live');

  const result = await laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'completed', reason: 'delivered' }, w.deps);

  assert.equal(result.ok, true);
  assert.deepEqual(result.session, { state: 'closed' });
  assert.equal(w.calls.close.length, 1, 'the close happened exactly once');
  assert.equal(w.calls.close[0][0], 'sess-tl-0001');
  assert.equal(typeof w.calls.close[0][1].now, 'number', 'the runtime is handed the gate clock');
  assert.equal(w.deps.laneLiveness('sess-tl-0001').state, 'absent', 'the session really is gone afterwards');
  const after = getLane(w.db, lane.ticket_id);
  assert.equal(after.ended.outcome, 'completed');
  assert.equal(after.ended.reason, 'delivered');
  assert.equal(after.ctmSessionId, 'sess-tl-0001', 'the transcript stays bound — a close is never a delete');
  assert.equal(after.ended.keep_session, undefined, 'keep_session is written only when asked for');
  assert.deepEqual(after.ended.close, { state: 'closed', at: '2026-11-14T12:00:00.000Z', count: 1 });
});

test('keep_session:true answers kept, spends no close, and records the kept verdict', async () => {
  const w = await world();
  const lane = addLane(w, { slug: 'lane-keep' });

  const result = await laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'completed', keepSession: true }, w.deps);

  assert.deepEqual(result.session, { state: 'kept' });
  assert.deepEqual(w.calls.close, [], 'a kept lane is never closed');
  assert.equal(w.deps.laneLiveness('sess-tl-0001').state, 'live');
  const after = getLane(w.db, lane.ticket_id);
  assert.equal(after.ended.keep_session, true);
  assert.equal(after.ended.close.state, 'kept');
  // Only an exact `true` opts out: a truthy non-boolean is "close it" (the HTTP door coerces first).
  const other = addLane(w, { slug: 'lane-keep-2', ctmSessionId: 'sess-tl-0002' });
  const closed = await laneEnd({ callerSessionId: 'sess-em', ticketId: other.ticket_id, outcome: 'completed', keepSession: 'yes' }, w.deps);
  assert.deepEqual(closed.session, { state: 'closed' });
  assert.equal(getLane(w.db, other.ticket_id).ended.keep_session, undefined);
});

test('a DEFERRED close never fails the end — the blockers are reported and recorded', async () => {
  const w = await world({ close: async () => ({ state: 'deferred', blockers: ['running', 'draft-recent'] }) });
  const lane = addLane(w, { slug: 'lane-deferred' });

  const result = await laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'stopped', reason: 'later' }, w.deps);

  assert.deepEqual(result, { ok: true, session: { state: 'deferred', blockers: ['running', 'draft-recent'] } });
  assert.equal(w.calls.close.length, 1, 'the close was attempted exactly once');
  const after = getLane(w.db, lane.ticket_id);
  assert.equal(after.ended.outcome, 'stopped', 'the end stands');
  assert.deepEqual(after.ended.close, {
    state: 'deferred', at: '2026-11-14T12:00:00.000Z', blockers: ['running', 'draft-recent'],
  });
});

test('a close that carried a stale draft records its text in ended_json.close.draft', async () => {
  const w = await world({ close: async () => ({ state: 'closed', draft: 'finish the work then land' }) });
  const lane = addLane(w, { slug: 'lane-draft' });

  const result = await laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'completed' }, w.deps);

  assert.deepEqual(result.session, { state: 'closed', draft: 'finish the work then land' });
  assert.equal(getLane(w.db, lane.ticket_id).ended.close.draft, 'finish the work then land');
});

// --- remote / already closed / no session / unwired ------------------------------------------

test('lane_end on a remote lane reports remote and never calls the closer', async () => {
  const w = await world();
  const lane = addLane(w, { slug: 'lane-remote', machineId: 'box-1' });

  const result = await laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'completed' }, w.deps);

  assert.deepEqual(result.session, { state: 'remote' });
  assert.deepEqual(w.calls.close, []);
  assert.equal(getLane(w.db, lane.ticket_id).ended.outcome, 'completed');
  assert.equal(getLane(w.db, lane.ticket_id).ended.close.state, 'remote', 'the remote verdict is recorded too');
});

test('an already-closed session is reported already_closed; a lane with no session is no_session', async () => {
  const gone = await world();
  const goneLane = addLane(gone, { slug: 'lane-gone' });
  gone.states.set('sess-tl-0001', 'absent');
  const goneResult = await laneEnd({ callerSessionId: 'sess-em', ticketId: goneLane.ticket_id, outcome: 'completed' }, gone.deps);
  assert.deepEqual(goneResult.session, { state: 'already_closed' });
  assert.equal(gone.calls.close.length, 1, 'the runtime is still the authority on "already gone"');

  const w = await world();
  const noSession = addLane(w, { slug: 'lane-no-session', ctmSessionId: null });
  const result = await laneEnd({ callerSessionId: 'sess-em', ticketId: noSession.ticket_id, outcome: 'dropped' }, w.deps);
  assert.deepEqual(result.session, { state: 'no_session' });
  assert.deepEqual(w.calls.close, []);
});

test('an unwired runtime is reported close_unavailable and the end still stands', async () => {
  const w = await world();
  const lane = addLane(w, { slug: 'lane-bare' });

  const result = await laneEnd(
    { callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'completed' },
    { ...w.deps, closeLaneRuntime: undefined },
  );

  assert.deepEqual(result.session, { state: 'failed', code: 'close_unavailable' });
  const after = getLane(w.db, lane.ticket_id);
  assert.equal(after.ended.outcome, 'completed');
  assert.deepEqual(after.ended.close, { state: 'failed', at: '2026-11-14T12:00:00.000Z' });
});

// --- lane_resume relaunches a CLOSED lane ----------------------------------------------

test('lane_resume on a closed lane relaunches the SAME id and un-ends the lane', async () => {
  const w = await world();
  const lane = addLane(w, { slug: 'lane-reopen' });
  await laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'completed' }, w.deps);
  assert.ok(getLane(w.db, lane.ticket_id).ended, 'the lane starts ended');
  assert.equal(w.deps.laneLiveness('sess-tl-0001').state, 'absent', 'and its session is closed');

  const result = await laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, w.deps);

  assert.equal(result.ok, true);
  assert.equal(result.ticket_id, lane.ticket_id);
  assert.equal(result.state, 'relaunched');
  assert.equal(result.reopened, true);
  assert.deepEqual(w.calls.resume, [{
    ctmSessionId: 'sess-tl-0001',
    harness: 'claude-code',
    model: 'opus-4-5',
    effort: 'high',
    // The route rides too — `null` here because this lane's stored choice is
    // native (no route), the explicit "drop any stored proxy env" the spawn path reads.
    route: null,
    ticketId: lane.ticket_id,
  }], 'the lane row supplies the harness and the model choice');
  assert.deepEqual(w.calls.wake, [], 'a closed lane is relaunched, not woken');
  assert.equal(getLane(w.db, lane.ticket_id).ended, null, 'the ended record is cleared after the relaunch');
  assert.equal(w.deps.laneLiveness('sess-tl-0001').state, 'live', 'and the session is back');
});

test('an ended lane that is already live is reopened without a relaunch; an open lane is unchanged', async () => {
  const w = await world();
  const lane = addLane(w, { slug: 'lane-live-reopen' });
  await laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'completed' }, w.deps);
  w.states.set('sess-tl-0001', 'live'); // the process came back on its own

  const reopened = await laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, w.deps);
  assert.equal(reopened.state, 'live');
  assert.equal(reopened.reopened, true);
  assert.equal(w.calls.resume.length, 0, 'a live lane is never relaunched');
  assert.equal(w.calls.wake.length, 0, 'nor woken');
  assert.equal(getLane(w.db, lane.ticket_id).ended, null);

  // The unchanged case: a lane that never ended answers exactly as before (no `reopened`).
  const open = addLane(w, { slug: 'lane-open', ctmSessionId: 'sess-tl-open' });
  w.states.set('sess-tl-open', 'live');
  const plain = await laneResume({ callerSessionId: 'sess-em', ticketId: open.ticket_id }, w.deps);
  assert.equal(plain.state, 'live');
  assert.equal(plain.reopened, undefined);
});

test('parked and deferred lanes still take the wake path (only `absent` relaunches)', async () => {
  for (const state of ['parked', 'deferred']) {
    const w = await world();
    const lane = addLane(w, { slug: `lane-${state}`, ctmSessionId: `sess-${state}` });
    await laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'completed' }, w.deps);
    w.states.set(`sess-${state}`, state);

    const result = await laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, w.deps);

    assert.equal(result.state, 'waking', state);
    assert.equal(result.reopened, true);
    // The wake now carries the lane's stored model_choice as one-shot launch
    // overrides, so a resume launches the CURRENT model + route rather than replaying the session's
    // original launch. The default lane choice is native (no route) → `launchLeadRoute: null`.
    assert.deepEqual(w.calls.wake, [[`sess-${state}`, {
      source: 'program-lane-resume', launchModelOverride: 'opus-4-5', launchLeadRoute: null,
    }]], state);
    assert.deepEqual(w.calls.resume, [], state);
    assert.equal(getLane(w.db, lane.ticket_id).ended, null, state);
  }
});

// `memda_program_lane_resume` on a parked lane launches the lane's
// CURRENT `model_choice`, not the previous launch's model. The deferred-restore path reads
// `opts.launchModelOverride` / `opts.launchLeadRoute` (server/parts/55-set-deferred.js), so the resume
// door must thread them — without this, a lane switched to opus/deepseek relaunches on the old pin.
test('a parked lane resumes on its CURRENT model_choice — a routed pick rides launchLeadRoute, a native pick nulls it', async () => {
  // Routed choice: the route object rides the launch override.
  const routed = await world();
  const routedLane = addLane(routed, {
    slug: 'lane-routed', ctmSessionId: 'sess-routed',
    modelChoice: { tier: 'default', model: 'model-tl-default', route: 'portkey-int-route', effort: 'high', reason: 'T1', source: 'escalation' },
  });
  routed.states.set('sess-routed', 'parked');
  const routedResult = await laneResume({ callerSessionId: 'sess-em', ticketId: routedLane.ticket_id }, routed.deps);
  assert.equal(routedResult.state, 'waking');
  assert.deepEqual(routed.calls.wake, [['sess-routed', {
    source: 'program-lane-resume',
    launchModelOverride: 'model-tl-default',
    launchLeadRoute: { routeId: 'portkey-int-route', model: 'model-tl-default', display: 'model-tl-default' },
  }]], 'the routed choice rides the launch override — routed, not the session\'s stored pin');

  // Native choice on a session that HAD a route: `launchLeadRoute: null` is the explicit "drop the
  // proxy env" the spawn path reads (parts/01-read-codex.js:176) — the routed→native half of the demand.
  const native = await world();
  const nativeLane = addLane(native, {
    slug: 'lane-native', ctmSessionId: 'sess-native',
    modelChoice: { tier: 'default', model: 'model-tl-default', route: null, effort: 'high', reason: 'T1', source: 'escalation' },
  });
  native.states.set('sess-native', 'deferred');
  const nativeResult = await laneResume({ callerSessionId: 'sess-em', ticketId: nativeLane.ticket_id }, native.deps);
  assert.equal(nativeResult.state, 'waking');
  assert.deepEqual(native.calls.wake, [['sess-native', {
    source: 'program-lane-resume', launchModelOverride: 'model-tl-default', launchLeadRoute: null,
  }]], 'a native choice explicitly nulls the route so the proxy env is dropped');
});

// A CLOSED lane relaunched under its own id passes the route as
// well as the model — the runtime (server/parts/34-api-resume.js#resumeLaneRuntime) consumes both.
test('relaunching a closed (absent) lane passes the recorded route beside the model', async () => {
  const w = await world();
  const lane = addLane(w, {
    slug: 'lane-absent', ctmSessionId: 'sess-absent',
    modelChoice: { tier: 'default', model: 'model-tl-default', route: 'portkey-int-route', effort: 'high', reason: 'T1', source: 'escalation' },
  });
  w.states.set('sess-absent', 'absent');

  const result = await laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, w.deps);
  assert.equal(result.state, 'relaunched');
  assert.equal(w.calls.resume.length, 1, 'the closed lane is relaunched, not woken');
  assert.equal(w.calls.resume[0].route, 'portkey-int-route', 'the route rides the relaunch beside the model');
  assert.equal(w.calls.resume[0].model, 'model-tl-default');
});

// --- A refused relaunch leaves the lane ended ------------------------------------------------

test('a relaunch refused resume_no_transcript / resume_launch_failed keeps the lane ended', async () => {
  for (const code of ['resume_no_transcript', 'resume_launch_failed']) {
    const w = await world({ resume: async () => ({ ok: false, code, message: `${code} for this lane` }) });
    const lane = addLane(w, { slug: `lane-${code}`, ctmSessionId: `sess-${code}` });
    await laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'completed' }, w.deps);
    w.states.set(`sess-${code}`, 'absent');

    await assert.rejects(
      () => laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, w.deps),
      (error) => error.code === code && error.message === `${code} for this lane`,
    );
    assert.ok(getLane(w.db, lane.ticket_id).ended, 'a refused relaunch changes nothing');
  }
});

test('an unwired relauncher is refused resume_launch_failed, and the lane stays ended', async () => {
  const w = await world();
  const lane = addLane(w, { slug: 'lane-no-runtime', ctmSessionId: 'sess-no-runtime' });
  await laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'completed' }, w.deps);
  w.states.set('sess-no-runtime', 'absent');

  await assert.rejects(
    () => laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, { ...w.deps, resumeLaneRuntime: undefined }),
    (error) => error.code === 'resume_launch_failed',
  );
  assert.ok(getLane(w.db, lane.ticket_id).ended);
});

// --- The cap and a failed wake both leave the lane ended -------------------------------------

test('reopening at the cap is refused lane_cap_reached and the lane stays ended', async () => {
  const w = await world({ charter: { max_lanes: 1 } });
  const endedLane = addLane(w, { slug: 'lane-a', ctmSessionId: 'sess-aaaa-0001' });
  await laneEnd({ callerSessionId: 'sess-em', ticketId: endedLane.ticket_id, outcome: 'completed' }, w.deps);
  addLane(w, { slug: 'lane-b', ctmSessionId: 'sess-bbbb-0002' }); // the one open lane fills the cap

  await assert.rejects(
    () => laneResume({ callerSessionId: 'sess-em', ticketId: endedLane.ticket_id }, w.deps),
    (error) => {
      assert.equal(error.code, 'lane_cap_reached');
      assert.equal(error.cap, 1);
      return true;
    },
  );
  assert.ok(getLane(w.db, endedLane.ticket_id).ended, 'a refused reopen changes nothing');
  assert.deepEqual(w.calls.resume, [], 'the admission runs BEFORE the relaunch');
  assert.equal(listLanes(w.db, w.programId).filter((entry) => !entry.ended).length, 1);
});

test('a failed wake is resume_failed and the lane stays ended; a missing wake primitive is the same', async () => {
  for (const wake of [async () => false, async () => { throw new Error('admission refused'); }, undefined]) {
    const w = await world(wake === undefined ? { wake: undefined } : { wake });
    const lane = addLane(w, { slug: 'lane-wake', ctmSessionId: 'sess-wake' });
    await laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'completed' }, w.deps);
    w.states.set('sess-wake', 'parked');
    const deps = wake === undefined ? { ...w.deps, wakeSession: undefined } : w.deps;

    await assert.rejects(
      () => laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, deps),
      (error) => error.code === 'resume_failed',
    );
    assert.ok(getLane(w.db, lane.ticket_id).ended, 'the lane stays ended when the wake fails');
  }
});

// --- The HTTP doors -------------------------------------------------------------------------

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

function jsonReq(payload, { bearer, sessionId } = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  if (bearer) req.headers.authorization = `Bearer ${bearer}`;
  if (sessionId) req.headers['x-ctm-session-id'] = sessionId;
  return req;
}

function withRuntimeToken(token, fn) {
  const previous = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = token;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = previous;
  }
}

/** The programs API configured over a raw store handle, exactly as tests/program-ops.test.js does it. */
function configureApi(w, overrides = {}) {
  const programsApi = require('../lib/api/programs');
  const calls = { close: [], wake: [], resume: [] };
  programsApi.configure({
    dbModule: {
      dbFor: () => w.db,
      getDomainDb: () => w.db,
      programStoreMutate: (op, args) => w.store.mutate(op, args),
      getSetting: (_key, def) => def,
      setSetting: () => {},
      flushWal: () => {},
    },
    // The door's liveness comes from this map: an id that is not in it reads `absent` (lane-liveness.js).
    getSession: (id) => (w.states.has(id) && w.states.get(id) !== 'absent'
      ? { id, _restoreDeferred: w.states.get(id) === 'parked', _lifecycleState: w.states.get(id) === 'parked' ? 'parked' : 'live' }
      : null),
    wakeSession: async (id, opts) => { calls.wake.push([id, opts]); w.states.set(id, 'live'); return true; },
    closeLaneRuntime: async (id, opts) => { calls.close.push([id, opts]); w.states.set(id, 'absent'); return { state: 'closed' }; },
    resumeLaneRuntime: async (input) => { calls.resume.push(input); w.states.set(input.ctmSessionId, 'live'); return { ok: true, id: input.ctmSessionId }; },
    ...overrides,
  });
  return { programsApi, calls };
}

test('POST /api/programs/lanes/:ticket/end forwards keep_session and answers the kept state', async () => {
  const w = await world();
  const { programsApi, calls } = configureApi(w);
  const lane = addLane(w, { slug: 'lane-http-keep', ctmSessionId: 'sess-http-keep' });

  const res = responseRecorder();
  await withRuntimeToken('the-token', () => programsApi._handlers().handlePostLaneEnd(
    jsonReq({ outcome: 'completed', keep_session: true }, { bearer: 'the-token', sessionId: 'sess-em' }), res, lane.ticket_id,
  ));

  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), { ok: true, session: { state: 'kept' } });
  assert.deepEqual(calls.close, [], 'keep_session:true reaches the op as keepSession');
  assert.equal(getLane(w.db, lane.ticket_id).ended.keep_session, true);
});

test('POST /api/programs/lanes/:ticket/end closes the session and answers the close verdict', async () => {
  const w = await world();
  const { programsApi, calls } = configureApi(w);
  const lane = addLane(w, { slug: 'lane-http-close', ctmSessionId: 'sess-http-close' });

  const res = responseRecorder();
  await withRuntimeToken('the-token', () => programsApi._handlers().handlePostLaneEnd(
    jsonReq({ outcome: 'completed' }, { bearer: 'the-token', sessionId: 'sess-em' }), res, lane.ticket_id,
  ));

  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), { ok: true, session: { state: 'closed' } });
  assert.equal(calls.close.length, 1);
  assert.equal(getLane(w.db, lane.ticket_id).ended.close.state, 'closed');
});

test('POST /api/programs/lanes/:ticket/resume relaunches a closed lane and answers 200', async () => {
  const w = await world();
  const { programsApi, calls } = configureApi(w);
  const lane = addLane(w, { slug: 'lane-http-reopen', ctmSessionId: 'sess-http-reopen' });
  await laneEnd({ callerSessionId: 'sess-em', ticketId: lane.ticket_id, outcome: 'completed' }, w.deps);
  w.states.set('sess-http-reopen', 'absent');

  const res = responseRecorder();
  await withRuntimeToken('the-token', () => programsApi._handlers().handlePostLaneResume(
    jsonReq({}, { bearer: 'the-token', sessionId: 'sess-em' }), res, lane.ticket_id,
  ));

  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.state, 'relaunched');
  assert.equal(body.reopened, true);
  assert.equal(calls.resume.length, 1);
  assert.equal(calls.resume[0].ctmSessionId, 'sess-http-reopen');
  assert.equal(getLane(w.db, lane.ticket_id).ended, null);
});

test('POST /api/programs/lanes/:ticket/resume maps lane_cap_reached to 409', async () => {
  const w = await world({ charter: { max_lanes: 1 } });
  const { programsApi, calls } = configureApi(w);
  const endedLane = addLane(w, { slug: 'lane-http-ended', ctmSessionId: 'sess-http-ended' });
  await laneEnd({ callerSessionId: 'sess-em', ticketId: endedLane.ticket_id, outcome: 'completed' }, w.deps);
  addLane(w, { slug: 'lane-http-open', ctmSessionId: 'sess-http-open' });
  // The API's own session map: the ended lane is closed, so only the cap can refuse it.
  w.states.set('sess-http-ended', 'absent');

  const res = responseRecorder();
  await withRuntimeToken('the-token', () => programsApi._handlers().handlePostLaneResume(
    jsonReq({}, { bearer: 'the-token', sessionId: 'sess-em' }), res, endedLane.ticket_id,
  ));

  assert.equal(res.status, 409);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, false);
  assert.equal(body.code, 'lane_cap_reached');
  assert.deepEqual(calls.resume, [], 'nothing was relaunched for a lane the cap refuses');
  assert.ok(getLane(w.db, endedLane.ticket_id).ended, 'the lane is still ended');
});
