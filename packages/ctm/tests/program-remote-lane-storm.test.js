'use strict';

// @test-inputs: ../lib/program/lane-create.js ../lib/program/lane-create-remote.js ../lib/program/lane-remote-lifecycle.js ../lib/program/peer-handlers-lane.js ../lib/program/board.js ../lib/storage/program-launch-store.js ../lib/storage/program-peer-store.js

// The two failure MODES a remote lane must survive —
// a storm of duplicate `lane_launch` deliveries, and a box that stops answering for ten minutes.
//
// The idempotency rule under load: the SAME ticket delivered many times cuts ONE worktree,
// runs ONE session and leaves ONE receipt. Every remote op failing for ten simulated minutes
// leaves the lane ON its box (`unknown`, never re-placed), every EM call answered inside the 15 s control
// deadline, and the board telling the truth about it.
//
// Tier: unit (the runner's own classification: no spawn, no file-backed sqlite, no port) over the
// two-machine in-process harness — two in-memory program stores, one real temp git repo, and the transport
// stub. NO real `claude`/`codex`/`gh`/`gemini` spawn and no ssh anywhere: the box's session launcher is the
// harness's spy. Synthetic data only.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createLane } = require('../lib/program/lane-create');
const { laneResume } = require('../lib/program/program-ops');
const { remoteLaneLivenessTick, CONTROL_DEADLINE_MS } = require('../lib/program/lane-remote-lifecycle');
const { buildBoard } = require('../lib/program/board');
const { getLane } = require('../lib/program/store-read');
const {
  createTwoMachineLane, staffingRow, HOME_ID, BOX_ID, EM, AT,
} = require('../tests-integration/helpers/two-machine-lane');

/** A program on the home with an EM member and a charter naming `charterRepos`. */
function seedProgram(machine, { charterRepos = [] } = {}) {
  const programId = machine.mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: EM,
    charterJson: JSON.stringify({ goal_md: 'go', repos: charterRepos.map((root) => ({ root })) }),
    createdAt: AT,
  }).id;
  machine.mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: AT });
  return programId;
}

/** The lane door's own args, as the API hands them. `machine` is the NAME the EM typed (the box's `.name`). */
const laneArgs = (world, programId, machine = 'box') => ({
  program_id: programId, caller_session_id: EM, slug: 'lane-alpha', lane_class: 'implementation',
  why_session: 'multi_wp', scope_md: 'Land the alpha piece.', source_md: 'source bytes',
  repo_root: world.repo, machine,
});

/** The home's `createLane` deps — the store, the placement list, the model rule and the ONE transport. */
const laneDeps = (world, machines) => ({
  db: world.home.db,
  mutate: world.home.mutate,
  machines,
  staffingDeps: {
    getSetting: (key, def) => (key === 'staffing_defaults' ? staffingRow() : def),
    listModelOptions: async () => ([{ model: 'claude-opus-4-5', health: 'healthy' }]),
  },
  now: () => new Date(world.now()),
  selfInstanceId: () => HOME_ID,
  ...world.homeSeams,
});

/** The deps `program.lane_control` rides (the store, the clock, the ONE transport). */
const opsDeps = (world) => ({
  db: world.home.db,
  mutate: world.home.mutate,
  now: () => new Date(world.now()),
  selfInstanceId: () => HOME_ID,
  ...world.homeSeams,
});

/** The home's one lane row. */
const homeRow = (world) => world.home.db.prepare('SELECT * FROM program_lanes ORDER BY rowid DESC LIMIT 1').get();
const homePlacement = (world) => JSON.parse(homeRow(world).placement_json);

/** The box's launch receipts for one ticket — the durable half a resend is answered from. */
const boxReceipts = (world, ticketId) => world.box.db
  .prepare('SELECT * FROM program_launch_receipts WHERE ticket_id = ?').all(String(ticketId));
const boxActiveClaims = (world) => world.box.db
  .prepare("SELECT * FROM program_member_claims WHERE state = 'active'").all();

/** Create one lane LAUNCHED on the box, and return its keys. */
async function launchRemoteLane(world, machine = 'box') {
  const programId = seedProgram(world.home, { charterRepos: [world.repo] });
  const machines = await world.homeMachines({ requested: machine });
  const result = await createLane(laneArgs(world, programId, machine), laneDeps(world, machines));
  const row = homeRow(world);
  return { programId, ticketId: row.ticket_id, ctmSessionId: row.ctm_session_id, branch: homePlacement(world).remote.branch, result };
}

// =============================================================================================
// The storm: one ticket, many deliveries, ONE worktree
// =============================================================================================

test('20 deliveries of one ticket — a cold burst cuts ONE worktree, ONE session, ONE receipt', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const programId = seedProgram(w.home, { charterRepos: [w.repo] });
  const machines = await w.homeMachines({ requested: 'box' });

  // One delivery ran for real (so the args are the home's own bytes), and then the box is delivered the
  // SAME op 19 more times, all in flight at once — the storm a duplicate hub delivery would produce.
  await createLane(laneArgs(w, programId), laneDeps(w, machines));
  const sent = w.launchCalls[0];
  const branch = homePlacement(w).remote.branch;
  assert.equal(w.worktreesOn(branch), 1, 'the first delivery cut the one worktree');
  assert.equal(w.launchSpies.create.length, 1);

  const replies = await Promise.all(Array.from({ length: 19 }, () => w.send({ ...sent, machineInstanceId: BOX_ID })));
  for (const reply of replies) {
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.equal(reply.result.ok, true, 'a duplicate delivery is answered, never an error');
    assert.equal(reply.result.state, 'launched', 'the stored receipt is the answer');
    assert.equal(reply.result.ctm_session_id, homeRow(w).ctm_session_id);
  }

  assert.equal(w.worktreesOn(branch), 1, 'no second worktree');
  assert.equal(w.launchSpies.create.length, 1, 'no second session');
  assert.equal(boxReceipts(w, homeRow(w).ticket_id).length, 1, 'ONE receipt row');
  assert.equal(boxActiveClaims(w).length, 1, 'ONE active claim');
  assert.equal(w.home.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 1, 'ONE home lane');
});

test('a busy delivery storm of one ticket still leaves exactly one receipt row and one worktree', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const programId = seedProgram(w.home, { charterRepos: [w.repo] });
  const machines = await w.homeMachines({ requested: 'box' });
  await createLane(laneArgs(w, programId), laneDeps(w, machines));
  const template = w.launchCalls[0].args;
  const branch = homePlacement(w).remote.branch;

  // A SECOND ticket delivered 20 times concurrently with no receipt behind it: the box's own workspace
  // and launcher are the only writers, and the invariant is the DURABLE one — one receipt row, one
  // worktree, one session, one claim — whatever order the 20 interleave in.
  const args = { ...template, delivery_id: 'launch:tkt-storm-2', ticket_id: 'tkt-storm-2', branch: 'lane-alpha-storm', lane_slug: 'lane-storm' };
  const replies = await Promise.all(Array.from({ length: 20 }, () => w.send({
    op: 'program.lane_launch', machineInstanceId: BOX_ID, callerSessionId: EM, args,
  })));
  assert.equal(replies.length, 20);
  for (const reply of replies) assert.equal(reply.ok, true, JSON.stringify(reply));

  assert.equal(w.worktreesOn('lane-alpha-storm'), 1, 'ONE worktree under the storm');
  assert.equal(w.worktreesOn(branch), 1, 'and the first lane is untouched');
  assert.equal(boxReceipts(w, 'tkt-storm-2').length, 1, 'ONE receipt row for the storm ticket');
  assert.equal(boxActiveClaims(w).length, 2, 'one claim per lane, no more');
  // The two lanes launched exactly two sessions, not twenty.
  assert.equal(w.launchSpies.create.length, 2);
});

// =============================================================================================
// The partition: ten minutes of silence changes nothing
// =============================================================================================

test('every remote op failing for 10 simulated minutes never re-places the lane and the board says unknown', async (t) => {
  const w = createTwoMachineLane({ box: { name: 'other-box' } });
  t.after(() => w.cleanup());
  const { programId, ticketId } = await launchRemoteLane(w, 'other-box');
  const machineIdBefore = homeRow(w).machine_id;
  const launchesBefore = w.launchCalls.length;
  assert.equal(machineIdBefore, BOX_ID);
  assert.equal(launchesBefore, 1, 'one launch rode the transport');
  assert.equal(homePlacement(w).remote.state, 'launched', 'the lane starts life reachable');

  // The partition: the box stops answering, so EVERY program op to it fails at the transport. The seam is
  // wrapped only so this case can see the op it carried (the harness answers a DOWN machine before its own
  // recorder runs) — the request and the reply are the transport's own.
  w.setDown(BOX_ID, true);
  const laneCtmSessionId = homeRow(w).ctm_session_id;
  const sent = [];
  const seamDeps = {
    ...opsDeps(w),
    sendToMachine: async (request) => {
      const reply = await w.send(request);
      sent.push({ request, reply });
      return reply;
    },
  };
  const tickCtx = { db: w.home.db, mutate: w.home.mutate, now: () => w.now(), deps: seamDeps, programId };

  for (let minute = 1; minute <= 10; minute += 1) {
    w.advanceClock(60_000);
    const before = w.now();
    // The candidate the liveness watchdog hands the tick is the store's own lane row.
    const summary = await remoteLaneLivenessTick([getLane(w.home.db, ticketId)], tickCtx);
    // The home never waited on the box: the fake clock only moved where this case moved it.
    assert.equal(w.now(), before, `minute ${minute}: no wait happened`);
    assert.deepEqual(summary, { checked: 1, live: 0, unknown: 1, skipped: 0 }, `minute ${minute}`);

    // An EM call answered inside its deadline, every minute: the refusal is the answer, not a hang.
    await assert.rejects(
      () => laneResume({ ticketId, callerSessionId: EM }, seamDeps),
      (error) => {
        assert.equal(error.code, 'lane_machine_unreachable', `minute ${minute}`);
        assert.equal(error.machine_name, 'other-box', 'the refusal names the machine by NAME');
        assert.equal(error.outbox, false, 'a resume is inline — no outbox row for the reconciler');
        return true;
      },
    );
    assert.equal(w.now(), before, `minute ${minute}: the EM call did not wait either`);
  }

  // Ten liveness asks and ten EM resumes really crossed the transport, each inside the 15 s deadline, and
  // each answered `machine_unreachable` — the partition, observed at the seam itself.
  assert.equal(sent.length, 20, 'ten asks and ten resumes crossed the ONE seam');
  for (const { request, reply } of sent) {
    assert.equal(request.op, 'program.lane_control');
    assert.ok(request.deadlineMs <= CONTROL_DEADLINE_MS, 'the 15 s control deadline rides every ask');
    assert.deepEqual({ ok: reply.ok, code: reply.code }, { ok: false, code: 'machine_unreachable' });
  }

  // The silence never re-placed, never relaunched and never ended the lane.
  const row = homeRow(w);
  assert.equal(row.machine_id, machineIdBefore, 'the lane stays on its box');
  assert.equal(row.ctm_session_id, laneCtmSessionId, 'and keeps its box session');
  assert.equal(JSON.parse(row.ended_json || 'null'), null, 'silence never ends a lane');
  assert.equal(w.launchCalls.length, launchesBefore, 'no re-place and no relaunch ever travelled');

  // ... and the board tells the truth: the row carries the durable remote state, named by NAME.
  const board = buildBoard(w.home.db, programId, {});
  assert.equal(board.lanes.length, 1);
  const boardRow = board.lanes[0];
  assert.equal(boardRow.machine, BOX_ID);
  assert.equal(boardRow.remote.origin, 'launched');
  assert.equal(boardRow.remote.state, 'unknown', 'the board shows the partition');
  assert.equal(boardRow.remote.machine_name, 'other-box', 'the machine NAME, never an id');
  assert.equal(typeof boardRow.remote.last_contact_at, 'string');
  assert.notEqual(boardRow.remote.machine_name, BOX_ID);
});
