'use strict';

// @test-inputs: ../lib/program/lane-approvals.js ../lib/program/tl-forward.js ../lib/program/peer-handlers-lane-control.js ../lib/program/lane-decision-doors.js ../lib/program/lane-remote-lifecycle.js ../lib/program/peer-handlers.js ../lib/program/peer-transport.js ../lib/program/events.js ../lib/program/events-wiring.js ../lib/program/pool-flag.js ../lib/program/reconcile.js ../lib/storage/program-forward-outbox-store.js ../lib/api/programs.js

// The CHANNELS of a lane that was LAUNCHED on another pool
// machine —
//   A `POST /api/programs/lanes/report` the remote lead makes ON THE BOX goes through
//          tl-forward's forward path and runs the REAL home route: one row in the HOME's
//          `program_reports` and exactly one `lane.stage` event to the EM; a `lane_message` from that
//          EM produces exactly one `program.deliver` to the box, whose inbox holds the text.
//   With the HOME unreachable the report answers `{ok:true, queued:true}` and one outbox row is
//          written; one `reconcileForwardOutbox` pass after reconnect lands it ONCE.
//   An EM-tier approval raised on the BOX is forwarded to the HOME (which owns the EM), the
//          EM's answer comes back over `program.lane_control approval_answer`, and the BOX runs the
//          pending entry's own `deliver`.
//
// The shape under test: the HOME holds the `program_lanes` row and the EM; the BOX holds the session and
// the active `program_member_claims` row. So an approval is a conversation — the box forwards ONE
// `program.call` on an INTERNAL path (never a route table), the home raises the SAME `lane.approval` a
// local lane raises, and the EM settles it through the SAME door (`laneApproval`) it uses for a local
// lane. A session that is not that lane's lead can never raise one.
//
// Tier: integration. Two in-memory databases, one real temp git repo, no port, no socket, and NO real
// `claude`/`codex`/`gh`/`gemini` spawn — the box's session launcher is the harness's spy.

const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const test = require('node:test');

const programsApi = require('../lib/api/programs');
const { createLane } = require('../lib/program/lane-create');
const { laneApproval, laneMessage } = require('../lib/program/program-ops');
const {
  routeLaneApproval, laneOfSession, pendingLaneApprovalIn, LANE_APPROVAL_RAISED_PATH,
  routeRemoteLaneDialogRaise, answerRemoteLaneDialog, pendingLaneDialogIn, LANE_DIALOG_RAISED_PATH,
} = require('../lib/program/lane-approvals');
const tlForward = require('../lib/program/tl-forward');
// The HOME's own report machinery — the real event producer (so the `lane.stage` row under
// test is the one production writes) and the real cross-machine pool wiring (so the `program.deliver`
// is produced by the same function the live drain runs).
const { createEventRouter } = require('../lib/program/events');
const { createPoolWiring } = require('../lib/program/events-wiring');
const { programPoolEnabled } = require('../lib/program/pool-flag');
const { createReconciler } = require('../lib/program/reconcile');
const { listForwardOutbox } = require('../lib/storage/program-forward-outbox-store');
const {
  createTwoMachineLane, staffingRow, HOME_ID, BOX_ID, EM, AT,
} = require('./helpers/two-machine-lane');

// The program route table is registered ONCE per process (a second register() is a duplicate-route
// error), exactly as tests/program-tl-forward.test.js does it.
test.before(() => {
  programsApi.register();
});

/**
 * Point lib/api/programs.js at ONE world's home — its store, its EM event producer, its clock — and
 * hand back the router the report route enqueues through, so a case can DRAIN it (the
 * `program.deliver`). The router is also left on `world.homeEventRouter`.
 */
function configureHomeApi(world) {
  const eventRouter = homeEventRouter(world);
  world.homeEventRouter = eventRouter;
  programsApi.configure({
    dbModule: {
      dbFor: () => world.home.db,
      getDomainDb: () => world.home.db,
      programStoreMutate: (op, args) => world.home.mutate(op, args),
      getSetting: (_key, fallback) => fallback,
      setSetting: () => {},
      flushWal: () => {},
    },
    eventRouter,
  });
  return eventRouter;
}

/** The home's event router, wired EXACTLY as lib/program/events-wiring.js#startProgramEvents wires it. */
function homeEventRouter(world) {
  const pool = createPoolWiring({
    db: () => world.home.db,
    poolEnabled: () => programPoolEnabled(),
    isLocalAlive: () => false, // every session under test here lives on the box
    isLocalIdle: () => true,
    localSubmit: () => ({ ok: true }),
    sendToMachine: (req) => world.send(req),
    selfInstanceId: () => HOME_ID,
  });
  return createEventRouter({ store: world.home.mutate, db: () => world.home.db, ...pool, now: () => world.now() });
}

/** The box's reconciler — the production reconciler over the box's own store and the SAME transport. */
function boxReconciler(world) {
  return createReconciler({
    db: () => world.box.db,
    mutate: world.box.mutate,
    sendToMachine: (req) => world.send(req),
    selfInstanceId: () => BOX_ID,
  });
}

/** A minimal JSON response recorder (the `respond` seam of `wrapRoutes`). */
function responseRecorder() {
  return {
    status: 0,
    headersSent: false,
    payload: null,
    writeHead(status) { this.status = Number(status); this.headersSent = true; },
    end(body) {
      this.headersSent = true;
      if (body === undefined || body === null) return;
      try {
        this.payload = JSON.parse(String(body));
      } catch {
        this.payload = { raw: String(body) };
      }
    },
  };
}

/** The `readBody` seam: the request body as JSON (the route's own 400 path is not under test here). */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

/** One synthetic request, as a routed caller's own machine hands it (the forward path's input). */
function jsonRequest(body, sessionId, method = 'POST', path = '/api/programs/lanes/report') {
  const req = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')]);
  req.method = method;
  req.url = path;
  req.headers = { 'content-type': 'application/json', 'x-ctm-session-id': sessionId };
  return req;
}

/**
 * The BOX's own route door: `lib/program/tl-forward.js#wrapRoutes` over the real report route with the
 * box's db and the ONE transport — the same wrapper lib/api/programs.js#register installs, so the
 * forward decision under test is production's.
 */
function boxRouteDoor(world, { localHandler = () => ({ local: true }) } = {}) {
  let localCalls = 0;
  const route = tlForward.wrapRoutes(
    [{ method: 'POST', path: '/api/programs/lanes/report', handler: (req, res) => { localCalls += 1; return localHandler(req, res); } }],
    {
      enabled: () => true,
      db: () => world.box.db,
      readBody: readJsonBody,
      respond: (res, status, payload) => { res.writeHead(status); res.end(JSON.stringify(payload)); return payload; },
      sendToMachine: (req) => world.send(req),
      selfInstanceId: () => BOX_ID,
    },
  )[0];
  return { route, localCalls: () => localCalls };
}

/** One `program_reports` row count on the home (the home is the only writer of reports). */
function homeReports(world) {
  return world.home.db.prepare('SELECT * FROM program_reports ORDER BY id').all();
}

/** Every `program_events` row of one kind on the home (the EM's own inbox). */
function homeEvents(world, kind) {
  return world.home.db.prepare('SELECT * FROM program_events WHERE kind = ? ORDER BY id').all(String(kind));
}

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

/** The deps the home's EM door takes — its store, its clock, and ITS OWN pending-approval registry. */
function homeDoorDeps(world, overrides = {}) {
  return {
    db: world.home.db,
    mutate: world.home.mutate,
    approvals: world.home.approvals,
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

/** The `program.lane_control` ops the transport carried, by action. */
function controlOps(world, action) {
  return world.controlCalls.filter((call) => String(call.args && call.args.action) === action);
}

/** The home's `lane.approval` event rows (the line the EM reads on its board). */
function approvalEvents(world) {
  return world.home.db.prepare("SELECT * FROM program_events WHERE kind = 'lane.approval' ORDER BY id").all();
}

/** Create a lane that ends up LAUNCHED on the box (the harness's own shape), return its keys. */
async function launchRemoteLane(world, overrides = {}) {
  const programId = seedProgram(world.home, { charterRepos: [world.repo] });
  const machines = await world.homeMachines({ requested: 'box' });
  const result = await createLane(laneArgs(world, programId, { machine: 'box', ...overrides }), laneDeps(world, { machines }));
  const row = homeRow(world);
  return { programId, ticketId: row.ticket_id, ctmSessionId: row.ctm_session_id, result };
}

/**
 * The box's `callHome` — what `S._laneEventRouter.callHome` does in production (ONE `program.call` on the
 * shared transport, with a delivery id minted HERE so a re-raise is deduped by the home's inbox).
 * Mirrors lib/program/lane-approvals.js#installLaneEventRouter#callHome without needing a server state.
 */
function boxRouter(world, { calls = [] } = {}) {
  let seq = 0;
  return {
    enqueue: () => null,
    callHome: ({ machineInstanceId, callerSessionId, path, body, deliveryId } = {}) => {
      const id = String(deliveryId || `test-call-${seq += 1}`);
      calls.push({ machineInstanceId, callerSessionId, path, body });
      return world.send({
        machineInstanceId, callerSessionId, op: 'program.call',
        args: { delivery_id: id, method: 'POST', path: String(path || ''), query: {}, body: body || {} },
      });
    },
  };
}

/** Every `program.relay` row on the box — what a home-rendered `program.deliver` lands as. */
function boxRelayEvents(world) {
  return world.box.db.prepare("SELECT * FROM program_events WHERE kind = 'program.relay' ORDER BY id").all();
}

/** Let the fire-and-forget forward (and its awaits) settle before asserting. */
async function settled(turns = 4) {
  for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

// ---------------------------------------------------------------------------------------------
// The remote lead's report lands on the HOME, wakes the EM, and the EM's reply comes back
// ---------------------------------------------------------------------------------------------

test('a report the remote lead files ON THE BOX lands once on the HOME, wakes the EM, and the EM\'s lane_message crosses as ONE program.deliver', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { ticketId, ctmSessionId } = await launchRemoteLane(w);

  // The HOME runs the REAL report route: its `program.call` runner is the api module's own binding,
  // exactly as server/init/13.js wires it (the same binding tests/program-tl-forward.test.js uses).
  configureHomeApi(w);
  w.home.dispatchRef.fn = (args) => programsApi.dispatchInternal(args);

  // THE BOX: the report route AS lib/api/programs.js#register wraps it — the production forward hook.
  const door = boxRouteDoor(w);
  const res = responseRecorder();
  await door.route.handler(
    // `blocked` (not `waiting`): the producer pushes only a `person/*` stage — a `waiting` report is
    // readable from the board and is deliberately DROPPED by the wake budget (delivery-class.js).
    jsonRequest({ state: 'blocked', summary: 'alpha is blocked on CI' }, ctmSessionId),
    res,
    new URL('http://box/api/programs/lanes/report'),
  );

  assert.equal(door.localCalls(), 0, 'the box never served the report locally — the program is not on it');
  assert.equal(res.status, 200, JSON.stringify(res.payload));
  assert.equal(res.payload.ok, true);

  // ONE `program.call` crossed to the HOME, addressed to the claim's home and naming the lead.
  assert.equal(w.callCalls.length, 1, 'exactly one forwarded call');
  assert.equal(w.callCalls[0].machineInstanceId, HOME_ID);
  assert.equal(w.callCalls[0].callerSessionId, ctmSessionId);

  // ... and the HOME holds exactly ONE report row (the home is the only writer of reports).
  const reports = homeReports(w);
  assert.equal(reports.length, 1, 'one report row on the home');
  assert.equal(reports[0].ticket_id, ticketId);
  assert.equal(reports[0].ctm_session_id, ctmSessionId);
  assert.equal(reports[0].state, 'blocked');
  assert.equal(w.box.db.prepare('SELECT COUNT(*) AS n FROM program_reports').get().n, 0, 'and none on the box');

  // ... and exactly ONE `lane.stage` line for the EM (the report moved the stage to `person/blocked`).
  const stages = homeEvents(w, 'lane.stage');
  assert.equal(stages.length, 1, 'exactly one lane.stage event for the EM');
  assert.equal(stages[0].target_ctm_session_id, EM);
  assert.match(String(stages[0].payload_json), /person\/blocked/);

  // THE EM'S REPLY: a lane_message on the home ...
  const sent = await laneMessage({ callerSessionId: EM, ticketId, text: 'please rebase on main' }, homeDoorDeps(w));
  assert.ok(sent.event_id != null, `the EM's lane_message wrote one lane.message row: ${JSON.stringify(sent)}`);

  // ... drained by the home's OWN event router, crosses as exactly ONE `program.deliver` to the box.
  const drained = await w.homeEventRouter.drainOnce();
  assert.equal(drained.delivered, 1, JSON.stringify(drained));
  assert.equal(w.deliverCalls.length, 1, 'exactly one program.deliver to the box');
  assert.equal(w.deliverCalls[0].machineInstanceId, BOX_ID);
  assert.equal(w.deliverCalls[0].args.target, ctmSessionId);
  assert.match(String(w.deliverCalls[0].args.text), /rebase on main/);

  // ... and the box's inbox holds the text for the lead session (a `program.relay` row).
  const relays = boxRelayEvents(w);
  assert.equal(relays.length, 1, 'one relay row on the box');
  assert.equal(relays[0].target_ctm_session_id, ctmSessionId);
  assert.match(String(relays[0].payload_json), /rebase on main/);
});

// ---------------------------------------------------------------------------------------------
// The home unreachable: the report is BUFFERED, never lost, and replayed exactly once
// ---------------------------------------------------------------------------------------------

test('an unreachable HOME buffers the box\'s report and one reconcile pass lands it EXACTLY once', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { ticketId, ctmSessionId } = await launchRemoteLane(w);

  configureHomeApi(w);
  w.home.dispatchRef.fn = (args) => programsApi.dispatchInternal(args);

  // THE HOME IS DOWN: the transport answers `machine_unreachable`.
  w.setDown(HOME_ID);

  const door = boxRouteDoor(w);
  const body = { state: 'blocked', summary: 'buffered while the home slept' };
  const res = responseRecorder();
  await door.route.handler(jsonRequest(body, ctmSessionId), res, new URL('http://box/api/programs/lanes/report'));

  // The report is NOT lost — the box answers the TL `{ok:true, queued:true}` and writes ONE row.
  assert.equal(res.status, 200, JSON.stringify(res.payload));
  assert.deepEqual(res.payload, { ok: true, queued: true });
  assert.equal(door.localCalls(), 0, 'the box still never handled the report itself');
  // `nowMs` is the REAL clock (the outbox stamp is `Date.now()`, not the harness's fake clock).
  const queued = listForwardOutbox(w.box.db, { limit: 50 });
  assert.equal(queued.length, 1, 'exactly one outbox row');
  assert.equal(queued[0].home_instance_id, HOME_ID);
  assert.equal(queued[0].caller_session_id, ctmSessionId);
  assert.equal(queued[0].path, '/api/programs/lanes/report');
  assert.equal(queued[0].attempt_count, 0);
  assert.equal(homeReports(w).length, 0, 'nothing landed on the home while it was unreachable');

  // THE HOME IS BACK: one reconcile pass replays the row with its STORED delivery_id.
  w.setDown(HOME_ID, false);
  const reconciler = boxReconciler(w);
  const first = await reconciler.reconcileForwardOutbox();
  assert.deepEqual(first, { pending: 1, replayed: 1, delivered: 1 });

  const reports = homeReports(w);
  assert.equal(reports.length, 1, 'the buffered report landed on the home exactly once');
  assert.equal(reports[0].ticket_id, ticketId);
  assert.equal(reports[0].ctm_session_id, ctmSessionId);
  assert.equal(reports[0].summary, 'buffered while the home slept');
  assert.equal(homeEvents(w, 'lane.stage').length, 1, 'the replay woke the EM exactly once');
  assert.equal(listForwardOutbox(w.box.db, { limit: 50 }).length, 0, 'the outbox row is gone');

  // A SECOND pass has nothing left to replay...
  const second = await reconciler.reconcileForwardOutbox();
  assert.deepEqual(second, { pending: 0, replayed: 0, delivered: 0 });
  assert.equal(homeReports(w).length, 1);

  // ... and a REPLAY of the same delivery_id (a lost ack of the first pass) is deduped by the home's
  // own `program_inbox`: still exactly one report row, and the stored answer comes back verbatim.
  const replay = await w.send({
    machineInstanceId: HOME_ID,
    callerSessionId: ctmSessionId,
    op: 'program.call',
    args: {
      delivery_id: queued[0].delivery_id,
      method: 'POST',
      path: '/api/programs/lanes/report',
      query: {},
      body: queued[0].body,
    },
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.result.status, 200);
  assert.equal(replay.result.payload.ok, true);
  assert.equal(homeReports(w).length, 1, 'a same-id replay adds no second report row');
  assert.equal(homeEvents(w, 'lane.stage').length, 1, 'and no second lane.stage');
});

// ---------------------------------------------------------------------------------------------
// An EM-tier ask on a launched remote lane reaches the home's EM and its answer reaches the box
// ---------------------------------------------------------------------------------------------

test('an EM-tier ask on a LAUNCHED remote lane is forwarded home, raised, and the EM\'s allow runs the box deliver once', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { ticketId, ctmSessionId } = await launchRemoteLane(w);

  // THE BOX ASK SITE: a lane session with no local member row — it reads through its ACTIVE launched
  // claim, and the returned lane carries `remote.homeInstanceId`.
  const boxLane = laneOfSession(ctmSessionId, { db: w.box.db });
  assert.ok(boxLane, 'the box reads its own launched claim as the lane');
  assert.equal(boxLane.ticketId, ticketId);
  assert.equal(boxLane.remote.homeInstanceId, HOME_ID);

  const boxCalls = [];
  const boxDeliver = async (decision, opts) => { boxCalls.push({ decision, opts }); return true; };
  const routed = routeLaneApproval({
    session: { id: ctmSessionId },
    approvalId: 'ap-1',
    verdict: { decision: 'ask', reason: 'off-goal write', command: 'rm -rf build' },
    deliver: boxDeliver,
    deps: { db: w.box.db, approvals: w.box.approvals, router: boxRouter(w) },
  });
  assert.equal(routed.tier, 'em');
  assert.equal(routed.routed, true);
  assert.equal(routed.remote, true, 'the ask was routed REMOTE, not decided on the box');
  await settled();

  // ONE `program.call` crossed, on the INTERNAL path, naming ids only.
  assert.equal(w.callCalls.length, 1, 'exactly one forwarded call');
  const call = w.callCalls[0];
  assert.equal(call.op, 'program.call');
  assert.equal(call.machineInstanceId, HOME_ID);
  assert.equal(call.args.path, LANE_APPROVAL_RAISED_PATH);
  assert.equal(call.args.body.ticket_id, ticketId);
  assert.equal(call.args.body.approval_id, 'ap-1');
  assert.equal(call.args.body.tier, 'em');

  // ON THE HOME: the SAME pending row a local lane's park would register, and ONE `lane.approval` row.
  const homePending = pendingLaneApprovalIn({ approvals: w.home.approvals }, 'ap-1');
  assert.ok(homePending, 'the home raised the pending approval');
  assert.equal(homePending.ticketId, ticketId);
  assert.equal(homePending.tier, 'em');
  assert.equal(homePending.remote, true);
  const events = approvalEvents(w);
  assert.equal(events.length, 1, 'one lane.approval line for the EM');
  assert.equal(events[0].target_ctm_session_id, EM);
  assert.equal(JSON.parse(events[0].payload_json).approval_id, 'ap-1');

  // THE EM ANSWERS through the SAME door a local lane's approval uses.
  const answer = await laneApproval(
    { callerSessionId: EM, ticketId, approvalId: 'ap-1', decision: 'allow', note: 'proceed' },
    homeDoorDeps(w),
  );
  assert.equal(answer.ok, true);
  assert.equal(answer.delivered, true);

  // BACK ON THE BOX: ONE `program.lane_control approval_answer`, and the ask site's OWN deliver ran.
  const controls = controlOps(w, 'approval_answer');
  assert.equal(controls.length, 1, 'one answer op crossed');
  assert.equal(controls[0].machineInstanceId, BOX_ID);
  assert.equal(controls[0].args.ticket_id, ticketId);
  assert.equal(controls[0].args.approval_id, 'ap-1');
  assert.equal(controls[0].args.decision, 'allow');
  assert.equal(controls[0].args.home_instance_id, HOME_ID);
  assert.equal(boxCalls.length, 1, 'the box delivered exactly once');
  assert.equal(boxCalls[0].decision, 'allow');
  assert.equal(boxCalls[0].opts.source, 'em');
  assert.equal(boxCalls[0].opts.decidedBy, 'em');
  assert.equal(boxCalls[0].opts.note, 'proceed');
  // Both sides forgot the approval — a second answer can never re-run it.
  assert.equal(pendingLaneApprovalIn({ approvals: w.home.approvals }, 'ap-1'), null);
  assert.equal(pendingLaneApprovalIn({ approvals: w.box.approvals }, 'ap-1'), null);
});

test('a DENY reaches the box deliver as deny, with the EM note, and one lane.message to the lane', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { ticketId, ctmSessionId } = await launchRemoteLane(w);

  const boxCalls = [];
  routeLaneApproval({
    session: { id: ctmSessionId },
    approvalId: 'ap-deny',
    verdict: { decision: 'ask', reason: 'sandbox escalation' },
    deliver: async (decision, opts) => { boxCalls.push({ decision, opts }); return true; },
    deps: { db: w.box.db, approvals: w.box.approvals, router: boxRouter(w) },
  });
  await settled();

  const answer = await laneApproval(
    { callerSessionId: EM, ticketId, approvalId: 'ap-deny', decision: 'deny', note: 'not this way' },
    homeDoorDeps(w),
  );
  assert.equal(answer.delivered, true);
  assert.equal(boxCalls.length, 1);
  assert.equal(boxCalls[0].decision, 'deny');
  assert.equal(boxCalls[0].opts.note, 'not this way');
  // A deny with a note also sends ONE `lane.message` to the lane (the existing EM→TL channel).
  const messages = w.home.db.prepare("SELECT * FROM program_events WHERE kind = 'lane.message'").all();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].target_ctm_session_id, ctmSessionId);
  assert.match(String(messages[0].payload_json), /not this way/);
});

// ---------------------------------------------------------------------------------------------
// The extra shapes: non-launched lanes unchanged, non-lead refused, dedupe, and fail-closed
// ---------------------------------------------------------------------------------------------

test('a LOCAL lane is decided locally — the ask never goes on the wire', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  await launchRemoteLane(w); // so a launched lane + its claim exist as a decoy

  const enqueued = [];
  let forwarded = 0;
  const routed = routeLaneApproval({
    session: { id: 'sess-local-tl' },
    approvalId: 'ap-local',
    verdict: { decision: 'ask', reason: 'off-goal' },
    deliver: async () => true,
    deps: {
      db: w.home.db,
      approvals: w.home.approvals,
      lane: { ticketId: 'tkt-local', programId: 'prog-local', slug: 'lane-local', emSessionId: EM },
      router: { enqueue: (args) => { enqueued.push(args); return null; }, callHome: () => { forwarded += 1; return null; } },
      setTimer: () => null,
      clearTimer: () => {},
      now: () => w.now(),
    },
  });
  assert.equal(routed.tier, 'em');
  assert.equal(routed.routed, true);
  assert.equal(routed.remote, undefined, 'a local lane is not remote');
  assert.equal(forwarded, 0, 'nothing is forwarded for a local lane');
  assert.equal(enqueued.length, 1, 'the local lane enqueues its own lane.approval');
  assert.equal(enqueued[0].kind, 'lane.approval');
  assert.equal(w.callCalls.length, 0);
});

test('an ADOPTED (origin=joined) claim is NOT a remote lane — the box raises no forward', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { ticketId } = await launchRemoteLane(w);
  // The SAME session, but its claim is an ADOPTED one: the box owns the lane, so nothing is forwarded.
  w.box.db.prepare("UPDATE program_member_claims SET origin = 'joined' WHERE ticket_id = ?").run(ticketId);
  const session = String(w.box.db.prepare('SELECT ctm_session_id FROM program_member_claims WHERE ticket_id = ?').get(ticketId).ctm_session_id);

  assert.equal(laneOfSession(session, { db: w.box.db }), null, 'an adopted claim is not a remote lane');
  let forwarded = 0;
  const routed = routeLaneApproval({
    session: { id: session },
    approvalId: 'ap-adopted',
    verdict: { decision: 'ask' },
    deliver: async () => true,
    deps: { db: w.box.db, approvals: w.box.approvals, router: { enqueue: () => null, callHome: () => { forwarded += 1; return null; } } },
  });
  assert.equal(routed.tier, 'auto', 'unchanged: no lane row here means nothing parks');
  assert.equal(forwarded, 0);
  assert.equal(w.callCalls.length, 0);
});

test('an internal raise from a session that is NOT that lane\'s lead is refused, and raises nothing', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { ticketId, ctmSessionId } = await launchRemoteLane(w);

  const call = (overrides = {}) => tlForward.dispatchInternal({
    method: 'POST',
    path: LANE_APPROVAL_RAISED_PATH,
    body: { ticket_id: ticketId, approval_id: 'ap-forged', tier: 'em', summary: 'x', tool: 'rm' },
    callerSessionId: ctmSessionId,
    viaMachine: BOX_ID,
    ...overrides,
  }, () => ({ dispatchApi: async () => false, db: () => w.home.db, readBody: async () => ({}), respond: () => {}, seams: w.home.seams }));

  // A different session — even one on the right box — is not the lane's lead.
  assert.deepEqual(await call({ callerSessionId: 'sess-not-the-lead' }), { status: 403, payload: { ok: false, code: 'not_lane_lead' } });
  // The right session, but a machine that is not the lane's box.
  assert.deepEqual(await call({ viaMachine: 'ctm-somewhere-else' }), { status: 403, payload: { ok: false, code: 'not_lane_lead' } });
  // An unknown ticket (the body may name anything; it is never trusted).
  assert.deepEqual(await call({ body: { ticket_id: 'tkt-nope', approval_id: 'ap-forged' } }), { status: 404, payload: { ok: false, code: 'lane_unknown' } });
  // A missing caller frame never reaches a lane at all.
  assert.deepEqual(await call({ callerSessionId: '' }), { status: 400, payload: { ok: false, code: 'caller_required' } });

  assert.equal(approvalEvents(w).length, 0, 'no refusal raised a lane.approval');
  assert.equal(pendingLaneApprovalIn({ approvals: w.home.approvals }, 'ap-forged'), null);
});

test('a duplicate approval_answer (same delivery_id) delivers ONCE and replays its stored answer', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { programId, ticketId, ctmSessionId } = await launchRemoteLane(w);

  const boxCalls = [];
  routeLaneApproval({
    session: { id: ctmSessionId },
    approvalId: 'ap-dup',
    verdict: { decision: 'ask' },
    deliver: async (decision, opts) => { boxCalls.push({ decision, opts }); return true; },
    deps: { db: w.box.db, approvals: w.box.approvals, router: boxRouter(w) },
  });
  await settled();

  const args = {
    delivery_id: 'delivery-dup-1', program_id: programId, ticket_id: ticketId, action: 'approval_answer',
    home_instance_id: HOME_ID, approval_id: 'ap-dup', decision: 'allow',
  };
  const first = await w.send({ machineInstanceId: BOX_ID, callerSessionId: EM, op: 'program.lane_control', args });
  const second = await w.send({ machineInstanceId: BOX_ID, callerSessionId: EM, op: 'program.lane_control', args });
  assert.equal(first.ok, true);
  assert.equal(first.result.ok, true);
  assert.equal(first.result.delivered, true);
  assert.deepEqual(second.result, first.result, 'the re-sent delivery is answered from the store verbatim');
  assert.equal(boxCalls.length, 1, 'the pending entry delivered exactly once');
});

test('an approval_answer for an approval this box never parked is refused — never a silent allow', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { programId, ticketId } = await launchRemoteLane(w);

  const answer = await w.send({
    machineInstanceId: BOX_ID,
    callerSessionId: EM,
    op: 'program.lane_control',
    args: {
      delivery_id: 'delivery-unknown-1', program_id: programId, ticket_id: ticketId, action: 'approval_answer',
      home_instance_id: HOME_ID, approval_id: 'ap-never-parked', decision: 'allow',
    },
  });
  assert.equal(answer.ok, true);
  assert.equal(answer.result.ok, false);
  assert.equal(answer.result.error.code, 'approval_not_pending');
});

// ---------------------------------------------------------------------------------------------
// Dialog half — a blocking dialog on a LAUNCHED remote lane: the box forwards it home, the HOME
// opens the ONE owner question, and the owner's answer comes back over `program.lane_control`
// dialog_answer to run the box's own `resolve`
// ---------------------------------------------------------------------------------------------

test('dialog: a dialog on a LAUNCHED remote lane is forwarded home, opens ONE owner question, and the owner\'s answer resolves the box dialog once', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { programId, ticketId, ctmSessionId } = await launchRemoteLane(w);

  // THE BOX ASK SITE: a lane session with no local member row — it reads through its ACTIVE launched
  // claim, and the returned lane carries `remote.homeInstanceId`.
  const boxLane = laneOfSession(ctmSessionId, { db: w.box.db });
  assert.ok(boxLane, 'the box reads its own launched claim as the lane');
  assert.equal(boxLane.remote.homeInstanceId, HOME_ID);

  const resolved = [];
  const route = routeRemoteLaneDialogRaise({
    deps: { dialogs: w.box.dialogs, router: boxRouter(w) },
    sessionId: ctmSessionId,
    lane: boxLane,
    dialog: {
      dialog_id: 'dlg-1', excerpt: 'Do you trust the settings in this folder?',
      screen_kind: 'folder_trust_foreign', screen_reason: 'path_not_trusted',
    },
    // The box composes the owner text (the home has no program label source for a remote lane's own
    // screen) and forwards it verbatim.
    ownerArgs: {
      question: 'Lane lane-alpha (program prog-one) could not be answered by CTM\'s folder-trust policy (path_not_trusted):\n\nDo you trust the settings in this folder?\n\nIts EM can send: enter / esc / up / down / tab / space / y / n / 1-9. Which key should it send?',
      ask: 'Can you clear the folder-trust prompt blocking lane lane-alpha?',
      howToAnswer: 'Answer here; the EM sends the key.',
    },
    resolve: async (answer, opts) => { resolved.push({ answer, opts }); return true; },
  });
  assert.equal(route.routed, true);
  assert.equal(route.remote, true);
  assert.equal(route.dialogId, 'dlg-1');
  await settled();

  // ONE `program.call` crossed to the HOME, on the INTERNAL dialog path.
  assert.equal(w.callCalls.length, 1, 'exactly one forwarded call');
  const call = w.callCalls[0];
  assert.equal(call.op, 'program.call');
  assert.equal(call.machineInstanceId, HOME_ID);
  assert.equal(call.args.path, LANE_DIALOG_RAISED_PATH);
  assert.equal(call.args.body.ticket_id, ticketId);
  assert.equal(call.args.body.dialog_id, 'dlg-1');
  assert.equal(call.args.body.screen_kind, 'folder_trust_foreign');

  // ON THE HOME: exactly ONE owner question opened (in the HOME's store), naming the EM as asker.
  assert.equal(w.ownerQuestions.home.opened.length, 1, 'one owner question on the home');
  const opened = w.ownerQuestions.home.opened[0];
  assert.equal(opened.programId, programId);
  assert.equal(opened.askerSessionId, EM, 'the EM owned the window, so the row points at the EM');
  assert.equal(opened.ask, 'Can you clear the folder-trust prompt blocking lane lane-alpha?');
  assert.match(String(opened.question), /Lane lane-alpha/);
  // ... and NOTHING was opened on the BOX: the owner surface lives on the home.
  assert.equal(w.ownerQuestions.box.opened.length, 0);

  // The box holds the pending dialog, so the home's answer can run the ask site's own `resolve`.
  const pending = pendingLaneDialogIn({ dialogs: w.box.dialogs }, 'dlg-1');
  assert.ok(pending, 'the box holds the pending dialog');
  assert.equal(pending.ticketId, ticketId);

  // THE OWNER ANSWERS: the home sends `program.lane_control dialog_answer` to the box.
  const answer = await answerRemoteLaneDialog({
    deps: { sendToMachine: (req) => w.send(req), selfInstanceId: () => HOME_ID },
    machineId: BOX_ID, programId, ticketId, dialogId: 'dlg-1', answer: 'y', callerSessionId: EM,
  });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.result.ok, true);
  assert.equal(answer.result.resolved, true);

  const controls = controlOps(w, 'dialog_answer');
  assert.equal(controls.length, 1, 'one answer op crossed');
  assert.equal(controls[0].machineInstanceId, BOX_ID);
  assert.equal(controls[0].args.ticket_id, ticketId);
  assert.equal(controls[0].args.dialog_id, 'dlg-1');
  assert.equal(controls[0].args.answer, 'y');
  assert.equal(controls[0].args.home_instance_id, HOME_ID);

  assert.equal(resolved.length, 1, 'the box resolved the dialog exactly once');
  assert.equal(resolved[0].answer, 'y');
  assert.equal(resolved[0].opts.source, 'owner');
  assert.equal(resolved[0].opts.decidedBy, 'owner');
  // The box forgot the dialog — a second answer can never re-run it.
  assert.equal(pendingLaneDialogIn({ dialogs: w.box.dialogs }, 'dlg-1'), null);
});

test('dialog: a re-raise of the SAME dialog forwards no second time and refreshes only the `resolve`', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { ticketId, ctmSessionId } = await launchRemoteLane(w);
  const boxLane = laneOfSession(ctmSessionId, { db: w.box.db });

  const deps = { dialogs: w.box.dialogs, router: boxRouter(w) };
  const args = {
    deps, sessionId: ctmSessionId, lane: boxLane,
    dialog: { dialog_id: 'dlg-again', excerpt: 'x', screen_kind: 'dialog' },
    ownerArgs: { question: 'Lane lane-alpha (program prog-one) has been blocked on this dialog for 20 min:\n\nx\n\nIts EM can send: enter / esc / up / down / tab / space / y / n / 1-9. Which key should it send?', ask: 'Can you clear the screen blocking lane lane-alpha?', howToAnswer: 'Answer here.' },
    resolve: async () => true,
  };
  const first = routeRemoteLaneDialogRaise(args);
  const second = routeRemoteLaneDialogRaise(args);
  assert.equal(first.duplicate, undefined);
  assert.equal(second.duplicate, true, 'the second raise is a duplicate, not a new forward');
  await settled();
  assert.equal(w.callCalls.length, 1, 'exactly one forwarded call — the re-raise sends nothing');
  assert.equal(w.ownerQuestions.home.opened.length, 1, 'and the home opened exactly one question');
  assert.equal(ticketId, pendingLaneDialogIn({ dialogs: w.box.dialogs }, 'dlg-again').ticketId);
});

test('dialog: a duplicate dialog_answer (same delivery_id) resolves the box dialog ONCE and replays its stored answer', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { programId, ticketId, ctmSessionId } = await launchRemoteLane(w);
  const boxLane = laneOfSession(ctmSessionId, { db: w.box.db });

  const resolved = [];
  routeRemoteLaneDialogRaise({
    deps: { dialogs: w.box.dialogs, router: boxRouter(w) },
    sessionId: ctmSessionId, lane: boxLane,
    dialog: { dialog_id: 'dlg-dup', excerpt: 'x', screen_kind: 'dialog' },
    ownerArgs: { question: 'q', ask: 'Can you clear the screen blocking lane lane-alpha?', howToAnswer: 'Answer here.' },
    resolve: async (answer, opts) => { resolved.push({ answer, opts }); return true; },
  });
  await settled();

  // The SAME production call twice: `answerRemoteLaneDialog` mints a STABLE delivery id
  // (`dialog_answer:<ticket>`), so the second is the box's `program_inbox` dedupe hit.
  const send = () => answerRemoteLaneDialog({
    deps: { sendToMachine: (req) => w.send(req), selfInstanceId: () => HOME_ID },
    machineId: BOX_ID, programId, ticketId, dialogId: 'dlg-dup', answer: 'enter', callerSessionId: EM,
  });
  const first = await send();
  const second = await send();
  assert.equal(first.ok, true);
  assert.equal(first.result.ok, true);
  assert.equal(first.result.resolved, true);
  assert.deepEqual(second.result, first.result, 'the re-sent delivery is answered from the store verbatim');
  assert.equal(resolved.length, 1, 'the pending dialog resolved exactly once');
});

test('dialog: an internal dialog raise from a session that is NOT that lane\'s lead is refused, and asks nobody', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { ticketId, ctmSessionId } = await launchRemoteLane(w);

  const call = (overrides = {}) => tlForward.dispatchInternal({
    method: 'POST',
    path: LANE_DIALOG_RAISED_PATH,
    body: { ticket_id: ticketId, dialog_id: 'dlg-forged', question: 'q', ask: 'a?' },
    callerSessionId: ctmSessionId,
    viaMachine: BOX_ID,
    ...overrides,
  }, () => ({ dispatchApi: async () => false, db: () => w.home.db, readBody: async () => ({}), respond: () => {}, seams: w.home.seams }));

  // A different session — even one on the right box — is not the lane's lead.
  assert.deepEqual(await call({ callerSessionId: 'sess-not-the-lead' }), { status: 403, payload: { ok: false, code: 'not_lane_lead' } });
  // The right session, but a machine that is not the lane's box.
  assert.deepEqual(await call({ viaMachine: 'ctm-somewhere-else' }), { status: 403, payload: { ok: false, code: 'not_lane_lead' } });
  // An unknown ticket (the body may name anything; it is never trusted).
  assert.deepEqual(await call({ body: { ticket_id: 'tkt-nope', dialog_id: 'dlg-forged' } }), { status: 404, payload: { ok: false, code: 'lane_unknown' } });
  // A missing caller frame never reaches a lane at all.
  assert.deepEqual(await call({ callerSessionId: '' }), { status: 400, payload: { ok: false, code: 'caller_required' } });
  // A dialog raise with no dialog id is malformed before any lane is read.
  assert.deepEqual(await call({ body: { ticket_id: ticketId, dialog_id: '' } }), { status: 400, payload: { ok: false, code: 'invalid_request' } });

  assert.equal(w.ownerQuestions.home.opened.length, 0, 'no refusal opened an owner question');
});

test('a malformed approval_answer and dialog_answer are refused invalid_request, and an unknown action is refused the same way', async (t) => {
  const w = createTwoMachineLane();
  t.after(() => w.cleanup());
  const { programId, ticketId } = await launchRemoteLane(w);
  const send = (args) => w.send({ machineInstanceId: BOX_ID, callerSessionId: EM, op: 'program.lane_control', args });

  const badDecision = await send({
    delivery_id: 'd-bad-1', program_id: programId, ticket_id: ticketId, action: 'approval_answer',
    home_instance_id: HOME_ID, approval_id: 'ap-1', decision: 'maybe',
  });
  assert.equal(badDecision.result.error.code, 'invalid_request');

  // Dialog half: a dialog_answer with no dialog_id/answer is malformed the same way.
  const badDialog = await send({
    delivery_id: 'd-bad-2', program_id: programId, ticket_id: ticketId, action: 'dialog_answer',
    home_instance_id: HOME_ID, dialog_id: '', answer: '',
  });
  assert.equal(badDialog.result.error.code, 'invalid_request');

  // The vocabulary is CLOSED: an unknown action is malformed, and `op_not_ready` is no longer reachable.
  const unknown = await send({
    delivery_id: 'd-unknown-1', program_id: programId, ticket_id: ticketId, action: 'levitate',
    home_instance_id: HOME_ID,
  });
  assert.equal(unknown.result.error.code, 'invalid_request');
  assert.match(String(unknown.result.error.message), /action must be one of/);
});
