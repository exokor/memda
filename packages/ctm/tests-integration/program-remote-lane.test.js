'use strict';

// @test-inputs: ../lib/program/lane-create.js ../lib/program/lane-create-remote.js ../lib/program/peer-handlers-lane.js ../lib/program/peer-handlers.js ../lib/program/lane-placement-pool.js ../lib/program/lane-placement-wiring.js ../lib/program/placement.js ../lib/program/reconcile.js ../lib/storage/program-launch-store.js ../lib/storage/program-peer-store.js ../lib/program/lane-workspace.js ../lib/program/lane-launch.js

// Remote-lane placement: "create a program lane on ANOTHER pool machine", end to end over two
// in-process machines and the REAL program store, workspace module and launcher.
//
// Tier: integration. Two per-machine databases, one real temp git repo, real `git worktree add`, and a
// transport stub that dispatches program ops into the other machine's `registerProgramOps` registry. No
// port, no socket, and NO real `claude`/`codex`/`gh`/`gemini` spawn: `createSession` and the fact probe
// are fakes (see tests-integration/helpers/two-machine-lane.js).

const assert = require('node:assert/strict');
const test = require('node:test');

const { createLane } = require('../lib/program/lane-create');
const { createReconciler } = require('../lib/program/reconcile');
const { LAUNCH_RESEND_AFTER_MS } = require('../lib/program/lane-create-remote');
const { choosePlacement } = require('../lib/program/placement');
const {
  createTwoMachineLane, machineRow, boxRow, staffingRow, HOME_ID, BOX_ID, EM, AT,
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
    now: () => new Date(AT),
    selfInstanceId: () => HOME_ID,
    // The three SERVER-scope seams the remote create takes from `ctx.deps` — the same values
    // `lib/program/lane-placement-wiring.js#buildRemoteLaneDeps(S)` is spread with in `server/init/14.js`.
    ...world.homeSeams,
    ...overrides,
  };
}

/** The one `program_lanes` row the home wrote (the door writes exactly one per accepted create). */
function homeRow(world) {
  return world.home.db.prepare('SELECT * FROM program_lanes ORDER BY rowid DESC LIMIT 1').get();
}

function boxClaims(world) {
  return world.box.db.prepare('SELECT * FROM program_member_claims ORDER BY rowid').all();
}

function launchEvents(world, state = null) {
  const sql = state
    ? 'SELECT * FROM program_events WHERE kind = ? AND state = ?'
    : 'SELECT * FROM program_events WHERE kind = ?';
  const args = state ? ['program.lane_launch', state] : ['program.lane_launch'];
  return world.home.db.prepare(sql).all(...args);
}

// ---------------------------------------------------------------------------------------------
// create a lane on a named box
// ---------------------------------------------------------------------------------------------

test('lane_create({machine:box}) cuts a worktree and launches the lane ON the box', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const programId = seedProgram(w.home, { charterRepos: [w.repo] });

  const machines = await w.homeMachines({ requested: 'box' });
  const result = await createLane(laneArgs(w, programId, { machine: 'box' }), laneDeps(w, { machines }));

  // The door's own answer names the box.
  assert.equal(result.machine_id, BOX_ID);
  assert.equal(result.machine, 'box');
  assert.equal(typeof result.ctm_session_id, 'string');
  assert.ok(result.ctm_session_id.length > 0);

  // The home row: machine_id = box, remote.state = launched, the box's session id, the v2 record.
  const row = homeRow(w);
  assert.equal(row.machine_id, BOX_ID);
  assert.equal(row.ctm_session_id, result.ctm_session_id);
  const placement = JSON.parse(row.placement_json);
  assert.equal(placement.remote.state, 'launched');
  assert.equal(placement.remote.origin, 'launched');
  assert.equal(placement.remote.ctm_session_id, result.ctm_session_id);
  assert.equal(placement.remote.request_id, row.ticket_id);
  assert.equal(placement.remote.machine_name, 'box');
  assert.equal(placement.weights_version, 2, 'the v2 record says WHY the lane went where it went');

  // The box: a NEW worktree on the `<slug>-<last 6 of the ticket>` branch.
  const branch = `lane-alpha-${row.ticket_id.slice(-6)}`;
  assert.equal(placement.remote.branch, branch);
  assert.equal(w.worktreesOn(branch), 1, `expected exactly one worktree on ${branch}`);

  // The box's fake createSession got the lane argv, which carries the brief naming the BOX.
  assert.equal(w.launchSpies.create.length, 1);
  const msg = w.launchSpies.create[0];
  const argv = (Array.isArray(msg.args) ? msg.args : []).join('\n');
  assert.ok(argv.includes('Machine: box'), `the brief must name the box; argv was:\n${argv}`);
  assert.equal(msg.cwd.includes(branch), true, 'the session cwd is the box worktree');
  assert.equal(msg.title, 'lane-alpha');

  // The box holds an ACTIVE claim with origin 'launched', and a launched receipt.
  const claims = boxClaims(w).filter((claim) => claim.state === 'active');
  assert.equal(claims.length, 1);
  assert.equal(claims[0].ctm_session_id, result.ctm_session_id);
  assert.equal(claims[0].origin, 'launched');
  assert.equal(claims[0].home_instance_id, HOME_ID);
  const receipt = w.box.db.prepare('SELECT * FROM program_launch_receipts WHERE ticket_id = ?').get(row.ticket_id);
  assert.equal(receipt.state, 'launched');

  // And the outbox row settled.
  assert.equal(launchEvents(w, 'pending').length, 0);
});

// ---------------------------------------------------------------------------------------------
// idempotency — a redelivered launch answers from the stored receipt
// ---------------------------------------------------------------------------------------------

test('the same program.lane_launch delivered twice is ONE worktree, ONE session, the same receipt', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const programId = seedProgram(w.home, { charterRepos: [w.repo] });
  const machines = await w.homeMachines({ requested: 'box' });

  await createLane(laneArgs(w, programId, { machine: 'box' }), laneDeps(w, { machines }));
  const row = homeRow(w);
  const branch = `lane-alpha-${row.ticket_id.slice(-6)}`;
  const firstSession = w.launchSpies.create.length;
  assert.equal(w.worktreesOn(branch), 1);

  // Replay the EXACT same op the home sent — the box must answer from its stored receipt.
  const sent = w.launchCalls[0];
  const replay = await w.send({ ...sent, machineInstanceId: BOX_ID });
  assert.equal(replay.ok, true);
  assert.equal(replay.result.ok, true);
  assert.equal(replay.result.state, 'launched');
  assert.equal(replay.result.ctm_session_id, row.ctm_session_id);

  assert.equal(w.launchSpies.create.length, firstSession, 'no second session');
  assert.equal(w.worktreesOn(branch), 1, 'no second worktree');
  assert.equal(boxClaims(w).filter((claim) => claim.state === 'active').length, 1);
});

// ---------------------------------------------------------------------------------------------
// A lost answer is `launch_pending`, and one reconciler tick settles it
// ---------------------------------------------------------------------------------------------

test('a dropped answer is launch_pending, then one reconciler tick turns it into launched', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const programId = seedProgram(w.home, { charterRepos: [w.repo] });
  const machines = await w.homeMachines({ requested: 'box' });

  w.dropNextLaunchAnswer();
  const result = await createLane(laneArgs(w, programId, { machine: 'box' }), laneDeps(w, { machines }));

  // Silence is "unknown", not a failure — the lane is dispatched and the outbox row is pending.
  assert.equal(result.launch_pending, true);
  assert.equal(result.state, 'dispatched');
  assert.equal(result.machine_id, BOX_ID);
  const row = homeRow(w);
  assert.equal(JSON.parse(row.placement_json).remote.state, 'dispatched');
  assert.equal(row.ctm_session_id, null, 'not bound while the answer is unknown');
  assert.equal(launchEvents(w, 'pending').length, 1, 'the outbox row keeps the request for the reconciler');
  assert.equal(w.launchSpies.create.length, 1, 'the box launched exactly once');

  // The reconciler re-sends the SAME delivery id (the box answers from its receipt) and applies it —
  // one tick, with the clock past the resend window the inline path set.
  const reconciler = createReconciler({
    db: w.home.db,
    mutate: w.home.mutate,
    sendToMachine: w.send,
    selfInstanceId: () => HOME_ID,
    now: () => w.AT_MS + LAUNCH_RESEND_AFTER_MS + 1000,
  });
  const summary = await reconciler.reconcileLaunch();
  assert.equal(summary.lanes, 1);
  assert.equal(summary.launched, 1);

  const after = homeRow(w);
  assert.equal(JSON.parse(after.placement_json).remote.state, 'launched');
  assert.ok(after.ctm_session_id, 'the reconciler bound the box session');
  assert.equal(w.launchSpies.create.length, 1, 'still exactly one session');
  assert.equal(launchEvents(w, 'pending').length, 0, 'the row settled delivered');
});

// ---------------------------------------------------------------------------------------------
// The box refuses `repo_missing`: the home lane ends, and NOTHING is cut on the box
// ---------------------------------------------------------------------------------------------

test('a box that cannot hold the repo ends the home lane with repo_missing and cuts nothing', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const programId = seedProgram(w.home, { charterRepos: [w.repo] });

  // The box HOLDS the repo when the home probes it (so placement chooses it) and has lost the checkout
  // by the time the launch arrives — the drift the box-side re-check exists for. The first fact build
  // on the box is the probe's; the second is the launch's own.
  const probedRow = w.boxFacts.value;
  let factBuilds = 0;
  w.boxFacts.value = () => {
    factBuilds += 1;
    return factBuilds === 1 ? { ...probedRow } : boxRow({ overrides: { repos: [] } });
  };

  const machines = await w.homeMachines({ requested: 'box' });
  await assert.rejects(
    createLane(laneArgs(w, programId, { machine: 'box' }), laneDeps(w, { machines })),
    (error) => {
      assert.equal(error.code, 'repo_missing');
      return true;
    },
  );

  // The home lane ended with the BOX's code, and the box cut nothing.
  const row = homeRow(w);
  assert.equal(row.machine_id, BOX_ID);
  assert.equal(JSON.parse(row.ended_json).reason, 'repo_missing');
  assert.equal(row.ctm_session_id, null);
  assert.equal(w.launchSpies.create.length, 0, 'no session was created on the box');
  assert.equal(w.worktreeBranches().length, 0, 'no worktree was cut on the box');
  // The refusal is STORED, so a resend answers the same rather than retrying the work.
  const receipt = w.box.db.prepare('SELECT state, result_json FROM program_launch_receipts').get();
  assert.equal(receipt.state, 'refused');
  assert.equal(JSON.parse(receipt.result_json).error.code, 'repo_missing');
});

// ---------------------------------------------------------------------------------------------
// The kill switch (CTM_PROGRAM_REMOTE_LANES=0)
// ---------------------------------------------------------------------------------------------

test('CTM_PROGRAM_REMOTE_LANES=0 refuses a named box with remote_lanes_disabled and sends no op', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const programId = seedProgram(w.home, { charterRepos: [w.repo] });

  await assert.rejects(
    createLane(
      laneArgs(w, programId, { machine: 'box' }),
      laneDeps(w, {
        machines: [{ ...w.homeFacts.value }],
        overrides: { remoteLanesEnabled: () => false },
      }),
    ),
    (error) => {
      assert.equal(error.code, 'remote_lanes_disabled');
      // today's refusal text, verbatim.
      assert.equal(error.message, 'Machine box is not reachable from this hub yet.');
      return true;
    },
  );

  assert.equal(w.probeCalls.length, 0, 'the kill switch is read before any probe');
  assert.equal(w.launchCalls.length, 0, 'no launch op was ever sent');
  assert.equal(w.home.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 0, 'no row was written');
});

// ---------------------------------------------------------------------------------------------
// Auto placement (the reason this suite exists)
// ---------------------------------------------------------------------------------------------

test('an overloaded local box hands the lane to a feasible idle box, reason local_overloaded', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const programId = seedProgram(w.home, { charterRepos: [w.repo] });
  // The hub itself is hot: load1/cores = 9.5 and every test slot held.
  w.homeFacts.value = machineRow({
    id: '', instanceId: HOME_ID, name: 'home', repos: [w.repo],
    sample: { cores: 10, load1: 95, memTotalBytes: 100, memUsedBytes: 30, tasks: { running: 20 } },
    testSlots: { capacity: 15, free: 0 },
  });

  const machines = await w.homeMachines({ requested: '' });
  assert.equal(w.probeCalls.length, 1, 'the overloaded hub spent exactly one probe');
  const result = await createLane(laneArgs(w, programId), laneDeps(w, { machines }));

  assert.equal(result.machine_id, BOX_ID);
  const row = homeRow(w);
  const placement = JSON.parse(row.placement_json);
  assert.equal(placement.reason, 'local_overloaded');
  assert.equal(placement.chosen, BOX_ID);
  assert.equal(placement.weights_version, 2);
  assert.equal(placement.remote.state, 'launched');
  assert.equal(w.launchSpies.create.length, 1, 'the lane session ran on the box, not the hub');
});

test('a healthy local box keeps the lane and spends ZERO probes', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  seedProgram(w.home, { charterRepos: [w.repo] });

  const machines = await w.homeMachines({ requested: '' });
  assert.equal(w.probeCalls.length, 0, 'a healthy, un-named hub probes nothing');
  assert.equal(machines.length, 1);
  assert.equal(machines[0].id, '', 'the local candidate is the hub');
  // And the v2 rule then keeps the lane local rather than spending a remote slot.
  const placement = choosePlacement({ machines, localId: '', harness: 'claude-code', repoRoot: w.repo });
  assert.equal(placement.chosen, '');
  assert.equal(placement.reason, 'local');
});

// ---------------------------------------------------------------------------------------------
// probed shapes the cases above do not name
// ---------------------------------------------------------------------------------------------

test('probe: a NAMED box whose probe never answers is refused no_feasible_machine (reason unreachable)', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const programId = seedProgram(w.home, { charterRepos: [w.repo] });

  w.failNextProbe();
  const machines = await w.homeMachines({ requested: 'box' });
  await assert.rejects(
    createLane(laneArgs(w, programId, { machine: 'box' }), laneDeps(w, { machines })),
    (error) => {
      assert.equal(error.code, 'no_feasible_machine');
      assert.equal(error.filtered.length, 1);
      assert.equal(error.filtered[0].machine, BOX_ID);
      assert.equal(error.filtered[0].reason, 'unreachable', 'a probe that did not answer is named, not dropped');
      return true;
    },
  );
  assert.equal(w.launchCalls.length, 0, 'a filtered candidate is never sent a launch');
});

test('probe: a box whose checkout lives at ANOTHER path is filtered repo_missing at placement', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const programId = seedProgram(w.home, { charterRepos: [w.repo] });
  w.boxFacts.value = boxRow({ overrides: { repos: ['/somewhere/else/prog-one'] } });

  const machines = await w.homeMachines({ requested: 'box' });
  await assert.rejects(
    createLane(laneArgs(w, programId, { machine: 'box' }), laneDeps(w, { machines })),
    (error) => {
      assert.equal(error.code, 'no_feasible_machine');
      assert.equal(error.filtered[0].reason, 'repo_missing');
      return true;
    },
  );
  assert.equal(w.launchCalls.length, 0);
  assert.equal(w.worktreeBranches().length, 0);
});

test('probe: a folder lane is never placed remotely — the hub keeps it with zero probes', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  seedProgram(w.home, { charterRepos: [] });

  // A lane with no `repo_root` has no remote key to match, so `machinesFor` never probes.
  const machines = await w.homeMachines({ requested: '' });
  assert.equal(w.probeCalls.length, 0);
  assert.equal(machines.length, 1);
  assert.equal(machines[0].id, '');
});

test('probe: the box leaves ONE launched receipt per ticket, and the outbox settled', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const programId = seedProgram(w.home, { charterRepos: [w.repo] });
  const machines = await w.homeMachines({ requested: 'box' });
  await createLane(laneArgs(w, programId, { machine: 'box' }), laneDeps(w, { machines }));
  const rowTicket = homeRow(w).ticket_id;

  const rows = w.box.db.prepare('SELECT * FROM program_launch_receipts').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ticket_id, rowTicket);
  assert.equal(rows[0].state, 'launched');
  assert.equal(rows[0].home_instance_id, HOME_ID);
  const receipt = JSON.parse(rows[0].result_json);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.state, 'launched');
  assert.equal(receipt.branch, `lane-alpha-${rowTicket.slice(-6)}`);
});

test('probe: an in_progress receipt already on the box answers a duplicate WITHOUT a second worktree', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const programId = seedProgram(w.home, { charterRepos: [w.repo] });
  const machines = await w.homeMachines({ requested: 'box' });
  await createLane(laneArgs(w, programId, { machine: 'box' }), laneDeps(w, { machines }));
  const sent = w.launchCalls[0];
  const sessions = w.launchSpies.create.length;

  // Rewrite the stored receipt to `in_progress` (a launch still running on the box) and replay the SAME
  // request: the idempotency check answers from the stored receipt, so no second worktree is cut.
  const { writeLaunchReceipt } = require('../lib/storage/program-launch-store');
  writeLaunchReceipt(w.box.db, {
    ticketId: sent.args.ticket_id, homeInstanceId: HOME_ID, state: 'in_progress',
    result: { ok: true, state: 'in_progress' }, nowMs: w.AT_MS,
  });
  const replay = await w.send(sent);
  assert.equal(replay.ok, true);
  assert.deepEqual(replay.result, { ok: true, state: 'in_progress' });
  assert.equal(w.launchSpies.create.length, sessions, 'no second session');
});

test('probe: a frame whose caller is not the named home is refused not_a_member_here', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const programId = seedProgram(w.home, { charterRepos: [w.repo] });
  const machines = await w.homeMachines({ requested: 'box' });
  await createLane(laneArgs(w, programId, { machine: 'box' }), laneDeps(w, { machines }));
  const sent = w.launchCalls[0];
  const run = w.box.registry.get('program.lane_launch').run;

  // A DIFFERENT machine claims to be the home: the box's guard reads the hub-attested id, not the args.
  const impostor = await run(sent.args, { machineInstanceId: 'somebody-else', callerSessionId: EM });
  assert.equal(impostor.ok, false);
  assert.equal(impostor.error.code, 'not_a_member_here');

  // And a malformed frame is refused by the field guard before any work.
  const malformed = await run({}, { machineInstanceId: HOME_ID });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.error.code, 'invalid_request');
});

test('probe: the box worktree is cut from the home HEAD the receipt records', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const programId = seedProgram(w.home, { charterRepos: [w.repo] });
  const homeHead = w.headSha();
  const machines = await w.homeMachines({ requested: 'box' });
  await createLane(laneArgs(w, programId, { machine: 'box' }), laneDeps(w, { machines }));

  const receipt = JSON.parse(w.box.db.prepare('SELECT result_json FROM program_launch_receipts').get().result_json);
  assert.equal(receipt.base_sha_used, homeHead);
  assert.equal(receipt.worktree.includes('.claude/worktrees/'), true);
  const row = homeRow(w);
  assert.equal(JSON.parse(row.placement_json).remote.base_sha_requested, homeHead);
});

test('probe: a box that can cut a worktree but has no launch deps refuses launch_failed and removes it', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const programId = seedProgram(w.home, { charterRepos: [w.repo] });
  const machines = await w.homeMachines({ requested: 'box' });

  // A box whose `laneLaunchDeps` seam offers a worktree creator but NO session launcher — the shape a
  // half-wired process has, and the case the (deleted) fallback `require` used to paper over with the
  // program API's own deps. There is no fallback require because it would close a dependency-lint cycle
  // (peer-handlers-lane -> api/programs/parts/02-handle-post -> api/session-asks -> peer-handlers back).
  // `createProgramPeerHandlers` COPIES its deps, so the variant is built on a copy and registered over
  // the box's real handler. The launch steps run in order: the worktree IS cut, then the launch refuses.
  const { createProgramPeerHandlers } = require('../lib/program/peer-handlers');
  const bareDeps = {
    ...w.box.peerDeps,
    laneLaunchDeps: () => ({ createWorktree: w.box.peerDeps.laneLaunchDeps().createWorktree }),
  };
  w.box.registry.set('program.lane_launch', { run: createProgramPeerHandlers(bareDeps)['program.lane_launch'] });

  await assert.rejects(
    createLane(laneArgs(w, programId, { machine: 'box' }), laneDeps(w, { machines })),
    (error) => {
      assert.equal(error.code, 'launch_failed');
      return true;
    },
  );

  // Nothing is invented and nothing is left behind: no session, no lane worktree (the failure is cleaned
  // up), and the refusal is STORED so a resend answers the same instead of re-cutting.
  assert.equal(w.launchSpies.create.length, 0);
  assert.equal(w.worktreeBranches().length, 0, 'the failed launch removed the worktree it had cut');
  const receipt = w.box.db.prepare('SELECT state, result_json FROM program_launch_receipts').get();
  assert.equal(receipt.state, 'refused');
  assert.equal(JSON.parse(receipt.result_json).error.code, 'launch_failed');
  assert.equal(JSON.parse(homeRow(w).ended_json).reason, 'launch_failed');
});

test('probe: a box refusal that reaches the home only on the reconciler tick still ends the lane', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const programId = seedProgram(w.home, { charterRepos: [w.repo] });

  // The box loses the checkout between the probe and the launch (the same drift) AND the answer to the
  // inline send is dropped — so the ONLY way the home ever learns the refusal is the reconciler's resend.
  const probedRow = w.boxFacts.value;
  let factBuilds = 0;
  w.boxFacts.value = () => {
    factBuilds += 1;
    return factBuilds === 1 ? { ...probedRow } : boxRow({ overrides: { repos: [] } });
  };
  const machines = await w.homeMachines({ requested: 'box' });
  w.dropNextLaunchAnswer();
  const result = await createLane(laneArgs(w, programId, { machine: 'box' }), laneDeps(w, { machines }));
  assert.equal(result.launch_pending, true);

  const reconciler = createReconciler({
    db: w.home.db,
    mutate: w.home.mutate,
    sendToMachine: w.send,
    selfInstanceId: () => HOME_ID,
    now: () => w.AT_MS + LAUNCH_RESEND_AFTER_MS + 1000,
  });
  const summary = await reconciler.reconcileLaunch();
  assert.equal(summary.lanes, 1);
  assert.equal(summary.refused, 1, 'the resend got the STORED refusal, not a second attempt');
  assert.equal(summary.launched, 0);

  assert.equal(JSON.parse(homeRow(w).ended_json).reason, 'repo_missing');
  assert.equal(w.launchSpies.create.length, 0);
  assert.equal(w.worktreeBranches().length, 0);

  // A second tick finds nothing: the outbox row was settled delivered by the first one.
  const second = await reconciler.reconcileLaunch();
  assert.equal(second.lanes, 0);
});

// ---------------------------------------------------------------------------------------------
// probe: the three injected seams. A hub that never wired one must refuse by NAME, before the
// first write — never fall back to a `require` (which is what pulled `db.js` into the program suite).
// ---------------------------------------------------------------------------------------------

for (const seam of ['sendToMachine', 'homeHeadSha', 'repoRemoteKeyOf']) {
  test(`probe: a home with no ${seam} seam refuses launch_failed naming it and writes nothing`, async (t) => {
    const w = createTwoMachineLane();
    t.after(() => w.cleanup());
    const programId = seedProgram(w.home, { charterRepos: [w.repo] });
    const machines = await w.homeMachines({ requested: 'box' });

    await assert.rejects(
      createLane(laneArgs(w, programId, { machine: 'box' }), laneDeps(w, { machines, overrides: { [seam]: undefined } })),
      (error) => {
        assert.equal(error.code, 'launch_failed');
        assert.match(error.message, new RegExp(seam), 'the refusal names the missing seam');
        assert.equal(error.detail, undefined);
        assert.equal(error.seam, seam, 'the extra carries the seam name');
        return true;
      },
    );

    // Nothing was created and nothing was sent: the seam check runs BEFORE the lane row.
    assert.equal(w.home.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 0, 'no lane row');
    assert.equal(w.home.db.prepare("SELECT COUNT(*) AS n FROM program_events WHERE kind = 'program.lane_launch'").get().n, 0, 'no outbox row');
    assert.equal(w.launchCalls.length, 0, 'no launch op reached the transport');
  });
}

test('probe: a home whose homeHeadSha seam answers "" still launches, with base_sha_requested ""', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const programId = seedProgram(w.home, { charterRepos: [w.repo] });
  const machines = await w.homeMachines({ requested: 'box' });

  // An unwired/empty reader is "no base sha", NOT a refusal — the box falls back to its own rule.
  const result = await createLane(
    laneArgs(w, programId, { machine: 'box' }),
    laneDeps(w, { machines, overrides: { homeHeadSha: async () => '' } }),
  );
  assert.equal(result.ticket_id.length > 0, true);
  assert.equal(JSON.parse(homeRow(w).placement_json).remote.base_sha_requested, '');
});
