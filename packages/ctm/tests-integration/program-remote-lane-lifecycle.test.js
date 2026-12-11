'use strict';

// @test-inputs: ../lib/program/peer-handlers-lane-control.js ../lib/program/lane-remote-lifecycle.js ../lib/program/program-ops.js ../lib/program/lane-rebind.js ../lib/program/watchdog-lane-resume.js ../lib/program/reconcile.js ../lib/program/lane-resume-core.js ../lib/program/lane-close.js ../lib/program/lane-marker.js ../lib/program/lane-liveness.js ../lib/storage/program-peer-store.js

// The LIFECYCLE of a lane that was LAUNCHED on another pool machine — resume, end and
// liveness — over the two-machine harness.
//
// The shape under test: the HOME holds the `program_lanes` row, the BOX holds the session and the
// `program_member_claims` row. So a resume/end is a conversation — the home sends ONE
// `program.lane_control` and the box answers. An unreachable box is `unknown`, never gone: the
// home records that and, for an end, leaves the door open through the existing reconciler.
//
// Tier: integration. Two in-memory databases, one real temp git repo, no port, no socket, and NO real
// `claude`/`codex`/`gh`/`gemini` spawn — the box's session launcher is the harness's spy.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createLane } = require('../lib/program/lane-create');
const { laneResume, laneEnd } = require('../lib/program/program-ops');
const { rebindLane } = require('../lib/program/lane-rebind');
const { createReconciler } = require('../lib/program/reconcile');
const { createLaneResumeStep } = require('../lib/program/watchdog-lane-resume');
const { remoteLaneLivenessTick, CONTROL_DEADLINE_MS } = require('../lib/program/lane-remote-lifecycle');
const { laneLiveness } = require('../lib/program/lane-liveness');
const {
  createTwoMachineLane, staffingRow, HOME_ID, BOX_ID, EM, AT, AT_MS,
} = require('./helpers/two-machine-lane');

/** A program on `machine` with an EM member and a charter naming `charterRepos`. */
function seedProgram(machine, { slug = 'prog-one', em = EM, charterRepos = [] } = {}) {
  const programId = machine.mutate('programCreate', {
    slug, title: 'Program One', emCtmSessionId: em,
    charterJson: JSON.stringify({ goal_md: 'go', repos: charterRepos.map((root) => ({ root })) }),
    createdAt: AT,
  }).id;
  machine.mutate('programMemberUpsert', { ctmSessionId: em, programId, role: 'em', ticketId: null, joinedAt: AT });
  return programId;
}

/** The lane door's own args, as `POST /api/programs/:id/lanes` hands them. */
function laneArgs(world, programId, overrides = {}) {
  return {
    program_id: programId,
    caller_session_id: EM,
    slug: 'lane-alpha',
    lane_class: 'implementation',
    why_session: 'multi_wp',
    scope_md: 'Land the alpha piece.',
    source_md: 'source bytes',
    repo_root: world.repo,
    ...overrides,
  };
}

/** The home's `createLane` deps — the store, the placement list, the model rule and the ONE transport. */
function laneDeps(world, { machines, staff = staffingRow(), overrides = {} } = {}) {
  return {
    db: world.home.db,
    mutate: world.home.mutate,
    machines,
    staffingDeps: {
      getSetting: (key, def) => (key === 'staffing_defaults' ? staff : def),
      listModelOptions: async () => ([{ model: 'claude-opus-4-5', health: 'healthy' }]),
    },
    now: () => new Date(world.now()),
    selfInstanceId: () => HOME_ID,
    ...world.homeSeams,
    ...overrides,
  };
}

/** The deps the home's `lane_resume` / `lane_end` doors take (store + clock + the ONE transport). */
function opsDeps(world, overrides = {}) {
  return {
    db: world.home.db,
    mutate: world.home.mutate,
    now: () => new Date(world.now()),
    selfInstanceId: () => HOME_ID,
    ...world.homeSeams,
    ...overrides,
  };
}

/** The home's one lane row (the door writes exactly one per accepted create). */
function homeRow(world) {
  return world.home.db.prepare('SELECT * FROM program_lanes ORDER BY rowid DESC LIMIT 1').get();
}

/** The home row's parsed `placement_json`. */
function homePlacement(world) {
  return JSON.parse(homeRow(world).placement_json);
}

/** The box's claims, `state` filter optional. */
function boxClaims(world, state = null) {
  return state
    ? world.box.db.prepare('SELECT * FROM program_member_claims WHERE state = ? ORDER BY rowid').all(state)
    : world.box.db.prepare('SELECT * FROM program_member_claims ORDER BY rowid').all();
}

/** The `program.lane_control` ops the transport carried, by action. */
function controlOps(world, action) {
  return world.controlCalls.filter((call) => String(call.args && call.args.action) === action);
}

/** Create a lane that ends up LAUNCHED on the box (the launched state), and return its keys. */
async function launchRemoteLane(world, overrides = {}) {
  const programId = seedProgram(world.home, { charterRepos: [world.repo] });
  const machines = await world.homeMachines({ requested: 'box' });
  const result = await createLane(laneArgs(world, programId, { machine: 'box', ...overrides }), laneDeps(world, { machines }));
  const row = homeRow(world);
  return { programId, ticketId: row.ticket_id, ctmSessionId: row.ctm_session_id, result };
}

/** The box's own launched claims, shaped as the watchdog step's second source (`listRemoteClaims`). */
function boxRemoteClaimStubs(world) {
  return boxClaims(world, 'active')
    .filter((claim) => String(claim.origin) === 'launched')
    .map((claim) => ({
      ticketId: String(claim.ticket_id),
      ctmSessionId: String(claim.ctm_session_id),
      programId: String(claim.program_id),
      machineId: '', // the session is HERE: the stub reads local to the box
    }));
}

// ---------------------------------------------------------------------------------------------
// Resume relaunches ON the box; end closes there
// ---------------------------------------------------------------------------------------------

test('lane_resume on a launched remote lane relaunches it ON the box, once', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { ticketId, ctmSessionId } = await launchRemoteLane(w);

  // The launch spent one session — and the box holds none: nothing has put a session in its runtime map.
  assert.equal(w.launchSpies.create.length, 1);
  assert.equal(w.box.lifecycle.sessions.size, 0, 'the box session is absent before the resume');

  const result = await laneResume({ ticketId, callerSessionId: EM }, opsDeps(w));

  // The box's own resumeLaneCore saw `absent` and relaunched the lane — under its OWN id.
  assert.equal(result.ok, true);
  assert.equal(result.state, 'relaunched');
  assert.equal(result.ticket_id, ticketId);
  assert.equal(w.box.lifecycle.resumes.length, 1, 'the box ran its resume core exactly once');
  assert.equal(w.box.lifecycle.resumes[0].opts.actor, 'system:lane-control');
  assert.equal(w.box.lifecycle.relaunches.length, 1, 'the box runtime was asked to relaunch exactly once');
  assert.equal(w.launchSpies.create.length, 2, 'one launch + one relaunch');
  assert.equal(w.launchSpies.create[1].id, ctmSessionId, 'the relaunch reuses the lane session id');

  // ONE control op travelled, carrying the contract's deadline and the home's instance id.
  assert.equal(w.controlCalls.length, 1);
  assert.equal(w.controlCalls[0].op, 'program.lane_control');
  assert.equal(w.controlCalls[0].machineInstanceId, BOX_ID);
  assert.equal(w.controlCalls[0].args.action, 'resume');
  assert.equal(w.controlCalls[0].args.ticket_id, ticketId);
  assert.equal(w.controlCalls[0].args.home_instance_id, HOME_ID);
  assert.equal(w.controlCalls[0].deadlineMs, CONTROL_DEADLINE_MS);

  // The home row's `remote` block was refreshed with the box's answer.
  const remote = homePlacement(w).remote;
  assert.equal(remote.state, 'launched');
  assert.equal(remote.ctm_session_id, ctmSessionId);
  assert.equal(remote.last_contact_at, new Date(AT_MS).toISOString());
  assert.equal(remote.last_error, null);
});

test('lane_end on a launched remote lane closes the box session, clears its marker, releases the claim', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { ticketId, ctmSessionId } = await launchRemoteLane(w);
  const worktree = homePlacement(w).remote.worktree;
  assert.ok(String(worktree).length > 0, 'the launch recorded the box worktree');

  const result = await laneEnd(
    { ticketId, callerSessionId: EM, outcome: 'stopped', reason: 'lifecycle test' },
    opsDeps(w),
  );

  // The door answers with the remote close verdict, not a local one.
  assert.equal(result.ok, true);
  assert.equal(result.ended, true);
  assert.equal(result.session.state, 'remote');
  assert.equal(result.end_pending_remote, undefined, 'the box answered, so no reconciler row');

  // ON THE BOX: the session was closed, the lane marker cleared, the claim released.
  assert.deepEqual(w.box.lifecycle.closes, [ctmSessionId]);
  assert.deepEqual(w.box.lifecycle.markers, [worktree]);
  assert.equal(boxClaims(w, 'active').length, 0, 'the box holds no active claim after the end');
  assert.equal(w.box.lifecycle.resumes.length, 0, 'an end never resumes');

  // ON THE HOME: the lane ended, and its remote block reads ended.
  const row = homeRow(w);
  assert.ok(JSON.parse(row.ended_json).at, 'the home lane ended');
  assert.equal(JSON.parse(row.ended_json).outcome, 'stopped');
  assert.equal(homePlacement(w).remote.state, 'ended');
  assert.equal(homePlacement(w).remote.end_pending_remote, false);
});

// ---------------------------------------------------------------------------------------------
// An unreachable box: unknown, not gone
// ---------------------------------------------------------------------------------------------

test('a box that does not answer refuses lane_machine_unreachable with no wait, and the lane is never re-placed', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { ticketId } = await launchRemoteLane(w);
  const machineIdBefore = homeRow(w).machine_id;

  w.failNextControl();
  const before = w.now();
  await assert.rejects(
    laneResume({ ticketId, callerSessionId: EM }, opsDeps(w)),
    (error) => {
      assert.equal(error.code, 'lane_machine_unreachable');
      // The exact text, verbatim.
      assert.equal(error.message, 'Machine box is not reachable; the lane stays on it (state unknown).');
      // The payload: {machine, machine_name, cause, last_contact_at, outbox}. A resume is INLINE, so
      // it writes no outbox row — the reconciler never re-sends it.
      assert.deepEqual(
        { machine: error.machine, machine_name: error.machine_name, cause: error.cause, outbox: error.outbox },
        { machine: BOX_ID, machine_name: 'box', cause: 'transport', outbox: false },
      );
      assert.ok('last_contact_at' in error, 'names last_contact_at');
      return true;
    },
  );

  // The fake clock did NOT move: the home delegates the deadline to the transport instead of waiting.
  assert.equal(w.now(), before, 'no real (or faked) wait happened');
  assert.equal(controlOps(w, 'resume').length, 1);
  assert.ok(w.controlCalls[0].deadlineMs <= 15500, 'the deadline is the 15 s contract');

  // The lane is UNKNOWN, never re-placed and never ended.
  const row = homeRow(w);
  assert.equal(row.machine_id, machineIdBefore, 'the lane stays on its box');
  assert.equal(JSON.parse(row.ended_json || 'null'), null, 'silence never ends a lane');
  const remote = homePlacement(w).remote;
  assert.equal(remote.state, 'unknown');
  assert.equal(remote.last_error, 'lane_machine_unreachable');
});

test('an unreachable end still ends the home lane, leaves ONE outbox row, and one reconciler tick finishes it', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { ticketId, ctmSessionId } = await launchRemoteLane(w);

  w.failNextControl();
  const result = await laneEnd(
    { ticketId, callerSessionId: EM, outcome: 'stopped', reason: 'unreachable end' },
    opsDeps(w),
  );
  assert.equal(result.ended, true);
  assert.equal(result.end_pending_remote, true);

  // The home lane IS ended, and the pending flag + ONE outbox row are the durable record.
  assert.equal(JSON.parse(homeRow(w).ended_json).outcome, 'stopped');
  assert.equal(homePlacement(w).remote.end_pending_remote, true);
  assert.equal(homePlacement(w).remote.state, 'unknown');
  assert.deepEqual(w.box.lifecycle.closes, [], 'the box was never reached, so nothing closed');
  const outbox = w.home.db.prepare("SELECT * FROM program_events WHERE kind = 'program.lane_control'").all();
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].state, 'pending');
  const payload = JSON.parse(outbox[0].payload_json);
  assert.equal(payload.action, 'end');
  assert.equal(payload.ticket_id, ticketId);
  assert.equal(outbox[0].target_ctm_session_id, BOX_ID);

  // "Reconnect": one reconciler tick re-sends the SAME delivery and the box closes.
  const reconciler = createReconciler({
    db: w.home.db,
    mutate: w.home.mutate,
    sendToMachine: w.send,
    selfInstanceId: () => HOME_ID,
    now: () => w.now(),
  });
  const tick = await reconciler.reconcileControl();
  assert.equal(tick.lanes, 1);
  assert.equal(tick.resent, 1);
  assert.equal(tick.delivered, 1);
  assert.equal(tick.pending, 0);

  assert.deepEqual(w.box.lifecycle.closes, [ctmSessionId], 'the box closed the lane session');
  assert.equal(boxClaims(w, 'active').length, 0, 'the box released its claim');
  assert.equal(homePlacement(w).remote.end_pending_remote, false, 'the flag cleared on delivery');
  assert.equal(
    w.home.db.prepare("SELECT state FROM program_events WHERE kind = 'program.lane_control'").get().state,
    'delivered',
  );

  // A SECOND tick finds nothing: the row settled, so no second op goes out.
  const sendsBefore = w.controlCalls.length;
  const second = await reconciler.reconcileControl();
  assert.equal(second.lanes, 0);
  assert.equal(second.resent, 0);
  assert.equal(w.controlCalls.length, sendsBefore, 'a settled row is never re-sent');
});

// ---------------------------------------------------------------------------------------------
// The box restarts and its own watchdog resumes the launched lane, exactly once
// ---------------------------------------------------------------------------------------------

test('after the box restarts, its watchdog resumes the launched lane exactly once', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  await launchRemoteLane(w);
  assert.equal(w.box.lifecycle.sessions.size, 0, 'the restart lost the box runtime session');

  // The box's watchdog step, over the box's OWN db and the SAME resume core the handler runs. A fresh
  // instance is the restart: its counters and nudge memory are empty again.
  const step = createLaneResumeStep({
    listLiveLanes: async () => [],
    listRemoteClaims: async () => boxRemoteClaimStubs(w),
    livenessFor: (sessionId) => laneLiveness(w.box.lifecycle.sessions.get(String(sessionId)) || null),
    resumeLane: (lane, opts) => w.box.peerDeps.laneResumeCore(lane, opts),
    store: { latestReports: () => [] },
    now: () => w.now(),
    canonicalMachineId: () => BOX_ID,
    log: () => {},
  });

  const first = await step.run();
  assert.equal(first.ran, true);
  assert.equal(first.resumed.length, 1, 'the box resumed its launched lane');
  assert.equal(w.box.lifecycle.resumes.length, 1);
  assert.equal(w.box.lifecycle.resumes[0].opts.actor, 'system:lane-survival');
  assert.equal(w.launchSpies.create.length, 2, 'one launch + one watchdog resume');

  // A second tick sees a LIVE session and resumes nothing — "exactly once" is the liveness flip, not a cap.
  const second = await step.run();
  assert.equal(second.resumed.length, 0);
  assert.equal(w.launchSpies.create.length, 2, 'no second relaunch');
});

// ---------------------------------------------------------------------------------------------
// shapes the acceptance list does not name
// ---------------------------------------------------------------------------------------------

test('probe: a lane_control frame from a machine that is not the home is refused not_a_member_here', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { ticketId } = await launchRemoteLane(w);
  const run = w.box.registry.get('program.lane_control').run;
  const args = { delivery_id: 'd-1', ticket_id: ticketId, action: 'end' };

  // A DIFFERENT machine claims the lane: the box's guard reads the hub-attested id, not the args.
  const impostor = await run(args, { machineInstanceId: 'somebody-else', callerSessionId: EM });
  assert.equal(impostor.ok, false);
  assert.equal(impostor.error.code, 'not_a_member_here');
  assert.deepEqual(w.box.lifecycle.closes, [], 'a foreign caller closes nothing');

  // ... and an unknown ticket is the same refusal here (the box holds no claim for it).
  const unknown = await run({ ...args, ticket_id: 'ticket-nope' }, { machineInstanceId: HOME_ID });
  assert.equal(unknown.error.code, 'not_a_member_here');

  // A malformed frame is refused by the field guard before any claim read.
  const malformed = await run({ ticket_id: ticketId }, { machineInstanceId: HOME_ID });
  assert.equal(malformed.error.code, 'invalid_request');
});

test('probe: a re-sent end delivery is answered from the store and closes NOTHING twice', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { ticketId, ctmSessionId } = await launchRemoteLane(w);
  const sent = { delivery_id: 'delivery-end-1', ticket_id: ticketId, action: 'end' };
  const run = w.box.registry.get('program.lane_control').run;

  const first = await run(sent, { machineInstanceId: HOME_ID, callerSessionId: EM });
  assert.equal(first.ok, true);
  assert.equal(first.closed, true);
  assert.deepEqual(w.box.lifecycle.closes, [ctmSessionId]);

  // The SAME delivery id: the stored result comes back and no second close happens.
  const replay = await run(sent, { machineInstanceId: HOME_ID, callerSessionId: EM });
  assert.deepEqual(replay, first, 'the stored answer is returned verbatim');
  assert.deepEqual(w.box.lifecycle.closes, [ctmSessionId], 'the closer ran once');
  const inbox = w.box.db.prepare('SELECT * FROM program_inbox WHERE delivery_id = ?').all('delivery-end-1');
  assert.equal(inbox.length, 1);

  // A DIFFERENT delivery id is a new request, not a dedupe hit — and now the claim is released, so the
  // guard refuses it. That is the honest answer: the lane is no longer this box's.
  const other = await run({ ...sent, delivery_id: 'delivery-end-2' }, { machineInstanceId: HOME_ID, callerSessionId: EM });
  assert.equal(other.ok, false);
  assert.equal(other.error.code, 'not_a_member_here');
});

test('probe: liveness answers the box session verdict and is NEVER stored', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { ticketId, ctmSessionId } = await launchRemoteLane(w);
  const run = w.box.registry.get('program.lane_control').run;
  const last = w.controlCalls.length;

  // No session on the box yet -> `absent`.
  const absent = await run({ delivery_id: 'd-live-1', ticket_id: ticketId, action: 'liveness' }, { machineInstanceId: HOME_ID });
  assert.deepEqual(absent, { ok: true, liveness: 'absent', idle: true, dialog: null });

  // A live session parked at a blocking dialog is still `live` (`dialog: {kind}|null`) and idle.
  w.box.lifecycle.putSession(ctmSessionId, { _waitingForInput: true, _waitingForInputReason: 'dialog' });
  const live = await run({ delivery_id: 'd-live-2', ticket_id: ticketId, action: 'liveness' }, { machineInstanceId: HOME_ID });
  assert.equal(live.liveness, 'live', 'a session at a dialog is still live, never resumed as if stopped');
  assert.equal(live.idle, true);
  assert.deepEqual(live.dialog, { kind: 'dialog' });

  // Read-only: no inbox row was written, and no box work happened.
  assert.equal(w.controlCalls.length, last, 'a direct handler call is not a transport send');
  assert.equal(w.box.db.prepare("SELECT COUNT(*) AS n FROM program_inbox WHERE kind = 'program.lane_control'").get().n, 0);
  assert.deepEqual(w.box.lifecycle.closes, []);
  assert.deepEqual(w.box.lifecycle.resumes, []);
});

test('probe: the action vocabulary is CLOSED — an unknown action is refused, never answered as "not ready"', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { ticketId } = await launchRemoteLane(w);
  const run = w.box.registry.get('program.lane_control').run;
  // Now handles every name the op's vocabulary spells (`approval_answer`, `dialog_answer` — see
  // lib/program/peer-handlers-lane-control.js#CONTROL_ACTIONS), so `DEFERRED_ACTIONS` is empty and there is
  // no "known but not yet handled" answer left: a name CTM does not know is malformed, full stop.
  const bogus = await run({ delivery_id: 'd-x', ticket_id: ticketId, action: 'explode' }, { machineInstanceId: HOME_ID });
  assert.equal(bogus.ok, false);
  assert.equal(bogus.error.code, 'invalid_request');
  assert.match(String(bogus.error.message), /action must be one of/);
});

test('probe: the liveness tick asks at most once per lane per 60 s and flips an unreachable box to unknown', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { ticketId } = await launchRemoteLane(w);
  const lane = { ticketId, machineId: BOX_ID, placement: homePlacement(w) };
  const ctx = { db: w.home.db, mutate: w.home.mutate, now: () => w.now(), deps: w.homeSeams, programId: homeRow(w).program_id };

  // The row's `last_contact_at` is "now" from the launch, so the first tick is inside the window: skipped.
  const skipped = await remoteLaneLivenessTick([lane], ctx);
  assert.equal(skipped.checked, 0);
  assert.equal(skipped.skipped, 1);
  assert.equal(controlOps(w, 'liveness').length, 0);

  // Past the window the ask goes out; an answering box moves `last_contact_at`.
  w.advanceClock(61_000);
  const asked = await remoteLaneLivenessTick([lane], ctx);
  assert.equal(asked.checked, 1);
  assert.equal(asked.live, 1);
  assert.equal(controlOps(w, 'liveness').length, 1);
  const moved = homePlacement(w).remote.last_contact_at;
  assert.equal(moved, new Date(w.now()).toISOString());

  // An adopted lane in the list is not this function's business — no ask, no state write.
  const adopted = { ticketId: 'other', machineId: BOX_ID, placement: { remote: { origin: 'joined' } } };
  w.advanceClock(61_000);
  await remoteLaneLivenessTick([adopted], ctx);
  assert.equal(controlOps(w, 'liveness').length, 1, 'an adopted remote lane is never asked');

  // A box that stops answering reads `unknown` — never "gone".
  w.advanceClock(61_000);
  w.failNextControl();
  const flapped = await remoteLaneLivenessTick([lane], ctx);
  assert.equal(flapped.unknown, 1);
  assert.equal(homePlacement(w).remote.state, 'unknown');
});

test('probe: an ADOPTED remote lane keeps the old lane_remote path — no ask is sent', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { ticketId } = await launchRemoteLane(w);
  const placement = homePlacement(w);
  // The same row, but ADOPTED: no `origin:'launched'`, so the remote lifecycle does not own it.
  w.home.mutate('programLaneUpdate', {
    ticketId,
    placementJson: JSON.stringify({ ...placement, remote: { ...placement.remote, origin: 'joined' } }),
    updatedAt: AT,
  });

  await assert.rejects(
    laneResume({ ticketId, callerSessionId: EM }, opsDeps(w)),
    (error) => {
      assert.equal(error.code, 'lane_remote');
      return true;
    },
  );
  assert.equal(w.controlCalls.length, 0, 'an adopted lane is never asked over lane_control');
  assert.equal(w.box.lifecycle.resumes.length, 0);
});

test('probe: rebinding a LAUNCHED remote lane asks the box to resume, then still refuses lane_remote', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { ticketId } = await launchRemoteLane(w);

  await assert.rejects(
    rebindLane(
      { callerSessionId: EM, ticketId, ctmSessionId: 'sess-other', reason: 'the orphan did the work' },
      {
        db: w.home.db,
        mutate: w.home.mutate,
        now: () => new Date(w.now()),
        selfInstanceId: () => HOME_ID,
        sessionExists: () => true,
        enqueueLaneMessage: async () => {},
        getTitle: (id) => String(id),
        ...w.homeSeams,
      },
    ),
    (error) => {
      assert.equal(error.code, 'lane_remote', 'the binding cannot move across machines');
      assert.match(error.message, /asked to resume there/);
      return true;
    },
  );
  assert.equal(controlOps(w, 'resume').length, 1, 'the box was asked once');
  assert.equal(w.box.lifecycle.resumes.length, 1);
  // The binding did NOT move.
  assert.equal(homeRow(w).ctm_session_id.length > 0, true);
  assert.notEqual(homeRow(w).ctm_session_id, 'sess-other');
});

test('probe: a lost end ACK leaves the box closed and NEVER closes it twice', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { ticketId, ctmSessionId } = await launchRemoteLane(w);

  // The box ACTS but the home never hears: the home reads "unreachable" and writes the pending flag.
  w.dropNextControlAnswer();
  const result = await laneEnd(
    { ticketId, callerSessionId: EM, outcome: 'stopped', reason: 'lost ack' },
    opsDeps(w),
  );
  assert.equal(result.end_pending_remote, true);
  assert.deepEqual(w.box.lifecycle.closes, [ctmSessionId], 'the box DID close — only the ACK was lost');

  // The reconciler re-sends the SAME delivery id; the box answers from its stored result, so no second
  // close happens even though the session is already gone.
  const reconciler = createReconciler({
    db: w.home.db,
    mutate: w.home.mutate,
    sendToMachine: w.send,
    selfInstanceId: () => HOME_ID,
    now: () => w.now(),
  });
  const tick = await reconciler.reconcileControl();
  assert.equal(tick.delivered, 1);
  assert.deepEqual(w.box.lifecycle.closes, [ctmSessionId], 'one close, no matter how often the end is re-sent');
  assert.equal(homePlacement(w).remote.end_pending_remote, false);
});

test('probe: the box watchdog honours the cap (3 per window) for its own launched claims', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  await launchRemoteLane(w);

  // A box whose resume never makes the session live (the session keeps reading `absent`) — the shape
  // exists for: a lane that cannot come back must stop being retried past the cap.
  let resumes = 0;
  const step = createLaneResumeStep({
    listLiveLanes: async () => [],
    listRemoteClaims: async () => boxRemoteClaimStubs(w),
    livenessFor: () => ({ state: 'absent' }),
    resumeLane: async () => { resumes += 1; return { ok: true, state: 'relaunched' }; },
    store: { latestReports: () => [] },
    now: () => w.now(),
    canonicalMachineId: () => BOX_ID,
    log: () => {},
  });

  for (let i = 0; i < 4; i += 1) await step.run();
  assert.equal(resumes, 3, 'three resumes, then the cap');
  const capped = step.cappedLanes();
  assert.equal(capped.length, 1, 'the capped lane is named for the ledger');
});
