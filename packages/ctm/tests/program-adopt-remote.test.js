'use strict';

// @test-inputs: ../lib/program/program-ops.js ../lib/program/peer-handlers.js ../lib/program/peer-transport.js ../lib/program/lane-create.js ../lib/program/session-owner.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/migrations/v66-program-peer.js ../lib/api/programs.js ../lib/program/pool-flag.js ../lib/api/programs/

// The adopt SAGA — an EM on machine A adopting a session that lives on machine B.
//
// Tier: unit. Two in-memory SQLite program stores (v64's tables + v66's ensure on each), an in-process
// transport that drives the REAL op registry (`registerProgramOps`) into the REAL member handler
// (`createProgramPeerHandlers`) of machine B, and the REAL `sendToMachine` in between — so the frame,
// its wrapping (`{ok:true, result}`), the error mapping and both machines' rows are all exercised
// without a port, a hub or a child process. The HTTP statuses come from the REAL door
// (`programsApi._handlers().handlePostAdopt`), whose peer bundle is injected through
// `configure({ peerDeps })`.

const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const test = require('node:test');
const Database = require('better-sqlite3');

const programsApi = require('../lib/api/programs');
const { createProgramStore } = require('../lib/storage/program-store');
const { startProgram, adoptSession, sessionExistsIn } = require('../lib/program/program-ops');
const { createProgramPeerHandlers } = require('../lib/program/peer-handlers');
// The owner resolver the three id-taking doors share.
const { resolveSessionOwner, SESSION_OWNER_HUB_DEADLINE_MS } = require('../lib/program/session-owner');
const { registerProgramOps, sendToMachine } = require('../lib/program/peer-transport');
const { getMember } = require('../lib/program/store-read');
// A nameless peer reads the policy's generic
// word, never its id — the assertion below proves it.
const { looksLikeMachineId } = require('@memda/shared/machine-owner-label');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const AT = '2026-11-10T00:00:00.000Z';
const AT_MS = Date.parse(AT);
const INST_A = 'inst-a';
const INST_B = 'inst-box-b';
const MACHINE_B = 'box-b';
const TL = 'sess-tl';

// --- harness ---------------------------------------------------------------------------------------

/** One machine's program store: v64's DDL and v66's ensure, exactly as boot leaves it. */
function openStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db); // v64 (program tables) then v66 (claims, inbox, the two lane columns)
  db.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, title TEXT)');
  return { db, store };
}

/** A machine: its store, its own sessions (the liveness verdict the member handler reads), and the op
 *  registry server/init/13.js installs for it. */
function machine(instanceId, sessions = {}) {
  const { db, store } = openStore();
  const registry = new Map();
  const hubBridge = { registerOp: (op, spec) => { registry.set(op, spec); } };
  registerProgramOps(hubBridge, {
    handlers: createProgramPeerHandlers({
      db,
      mutate: store.mutate,
      getSession: (id) => sessions[String(id)] || null,
      now: () => AT_MS,
    }),
  });
  return { instanceId, db, store, registry, sessions };
}

/** The `hubBridgeBox.call` seam: a frame addressed to `machine` runs that machine's registered op
 *  in-process, answered the way lib/hub-bridge.js#runLocalOp answers (`{ok:true, result}`). A target
 *  with no entry is a machine with no link — the same shape lib/hub-bridge-box.js `_send` settles with
 *  when it cannot reach one (`hub_unreachable`). `error` overrides every refusal (the deadline case). */
function boxLane(targets, { error = null } = {}) {
  const frames = [];
  const box = {
    call: async ({ machine: target, callerSessionId, op, args, deadlineMs }) => {
      frames.push({ machine: target, callerSessionId, op, args, deadlineMs });
      if (error) return { ok: false, error };
      const peer = targets.get(String(target || ''));
      if (!peer) return { ok: false, error: { code: 'hub_unreachable', message: 'no link to that machine' } };
      const spec = peer.registry.get(op);
      if (!spec) return { ok: false, error: { code: 'op_unknown', message: `unknown op ${op}` } };
      try {
        return { ok: true, result: await spec.run(args, { machineInstanceId: INST_A, callerSessionId, op, tier: spec.tier }) };
      } catch (thrown) {
        return { ok: false, error: { code: (thrown && thrown.code) || 'op_failed', message: String((thrown && thrown.message) || thrown) } };
      }
    },
  };
  return { frames, box };
}

/** Machine A: its store, plus the deps bundle the adopt saga needs (the peer readers on top). */
function machineA({ transport, mirror = new Map(), catalog = new Map(), direct = false, inPool = true } = {}) {
  const a = machine(INST_A, {});
  const deps = {
    db: a.db,
    mutate: a.store.mutate,
    staffingDeps: { getSetting: () => null, listModelOptions: () => [] },
    now: () => new Date(AT),
    sessionExists: (id) => sessionExistsIn(a.db, id),
    selfInstanceId: INST_A,
    getMirrorSessionMachine: (id) => mirror.get(String(id)) || null,
    mirrorRowFor: (machineId, id) => catalog.get(`${machineId}:${id}`) || null,
    directLinkFor: () => direct === true,
    machineInPool: () => inPool,
    sendToMachine: transport,
    // The bundle is COMPLETE, exactly like lib/program/peer-handlers.js#productionPeerDeps
    // — including the owner resolver, bound to THIS machine's mirror readers. The door spreads an
    // injected `peerDeps` over the production bundle (lib/api/programs/parts/02-handle-post.js), so a
    // bundle that omitted the resolver would silently read the REAL catalog instead of this double.
    resolveSessionOwner: (id, extra = {}) => resolveSessionOwner(id, {
      sessionExists: (value) => sessionExistsIn(a.db, value),
      selfInstanceId: INST_A,
      getMirrorSessionMachine: (value) => mirror.get(String(value)) || null,
      mirrorRowFor: (machineId, value) => catalog.get(`${machineId}:${value}`) || null,
      ...extra,
    }),
  };
  return { ...a, deps };
}

/** The program every test adopts INTO: A's own session is the EM. */
async function startProgramOnA(a, title = 'prog-pool') {
  const started = await startProgram({ callerSessionId: 'sess-em', title }, a.deps);
  return started.program_id;
}

function adoptOnA(a, programId, extra = {}) {
  return adoptSession({
    callerSessionId: 'sess-em',
    program_id: programId,
    ctm_session_id: TL,
    lane_slug: 'lane-x',
    lane_class: 'implementation',
    scope_md: 'the scope',
    ...extra,
  }, a.deps);
}

/** A live session on B, as the catalog lists it and as the machine holds it (one object each). */
const MIRROR_LIVE = new Map([[TL, { machineInstanceId: INST_B, machineName: MACHINE_B, source: 'hello' }]]);
const CATALOG_LIVE = new Map([[`${INST_B}:${TL}`, { status: 'live' }]]);

function laneRow(db, ticketId) {
  return db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(ticketId);
}

function claims(db) {
  return db.prepare("SELECT * FROM program_member_claims WHERE state = 'active'").all();
}

function eventsOf(db, kind) {
  return db.prepare('SELECT * FROM program_events WHERE kind = ? ORDER BY id ASC').all(kind);
}

/** The pool flag, read at CALL time (lib/program/pool-flag.js), set for one test and restored after —
 *  awaited, because the flag must still be set while the async body runs. */
async function withPoolFlag(value, fn) {
  const previous = process.env.CTM_PROGRAM_POOL;
  process.env.CTM_PROGRAM_POOL = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.CTM_PROGRAM_POOL;
    else process.env.CTM_PROGRAM_POOL = previous;
  }
}

// --- The happy saga --------------------------------------------------------------------------

test('A adopts a live session on B — {ticket_id}, A\'s lane active/machine B, B holds one claim', async () => {
  const b = machine(INST_B, { [TL]: { id: TL, _lifecycleState: 'live' } });
  const { frames, box } = boxLane(new Map([[INST_B, b]]));
  const a = machineA({
    transport: (req) => sendToMachine(req, { hubBridgeBox: box }),
    mirror: MIRROR_LIVE,
    catalog: CATALOG_LIVE,
  });
  const programId = await startProgramOnA(a);

  const adopted = await adoptOnA(a, programId);

  // The answer: a lane ticket for the caller, and the machine whose session it now names.
  assert.match(adopted.ticket_id, /^lane_[0-9a-f]{16}$/);
  assert.equal(adopted.join_state, 'active');
  assert.equal(adopted.machine, MACHINE_B);

  // A's lane: machine_id = B, join_state 'active'.
  const lane = laneRow(a.db, adopted.ticket_id);
  assert.equal(lane.machine_id, INST_B);
  assert.equal(lane.join_state, 'active');
  assert.equal(lane.member_revision, 1);
  assert.equal(lane.ctm_session_id, TL);

  // A keeps the home-side membership row (the home is the writer of program_members).
  const homeMember = getMember(a.db, TL);
  assert.equal(homeMember.role, 'tl');
  assert.equal(homeMember.ticketId, adopted.ticket_id);

  // The wire: one `program.join` to B, carrying the EM as the caller and the fixed delivery id.
  assert.equal(frames.length, 1);
  assert.equal(frames[0].machine, INST_B);
  assert.equal(frames[0].op, 'program.join');
  assert.equal(frames[0].callerSessionId, 'sess-em');
  assert.equal(frames[0].args.target, TL);
  assert.equal(frames[0].args.ticket_id, adopted.ticket_id);
  assert.equal(frames[0].args.home_instance_id, INST_A);

  // B holds exactly ONE active claim, and it names A as the home.
  const held = claims(b.db);
  assert.equal(held.length, 1);
  assert.equal(held[0].ctm_session_id, TL);
  assert.equal(held[0].home_instance_id, INST_A);
  assert.equal(held[0].program_id, programId);
  assert.equal(held[0].ticket_id, adopted.ticket_id);
  assert.equal(held[0].lane_slug, 'lane-x');
  assert.equal(held[0].member_revision, 1);
  // B never writes a program_members row: the home owns membership, the member owns the claim.
  assert.equal(getMember(b.db, TL), null);

  // The home outbox holds the `program.join` row (the payload is fixed when the source row is
  // written), and B holds the `program.relay` brief it will deliver verbatim (the drain delivers it).
  const joinEvents = eventsOf(a.db, 'program.join');
  assert.equal(joinEvents.length, 1);
  assert.equal(joinEvents[0].state, 'pending');
  const payload = JSON.parse(joinEvents[0].payload_json);
  assert.equal(payload.lane_slug, 'lane-x');
  assert.equal(payload.label, 'prog-pool');
  assert.ok(payload.brief_text.includes(`Lane: lane-x (${adopted.ticket_id})`));
  const relayEvents = eventsOf(b.db, 'program.relay');
  assert.equal(relayEvents.length, 1);
  assert.equal(JSON.parse(relayEvents[0].payload_json).text, payload.brief_text);
});

// --- The adopted lane records a model -----------------------------

test('a REMOTE adopt records a choice — never a guess: model_unknown when this box cannot read the session', async () => {
  const b = machine(INST_B, { [TL]: { id: TL, _lifecycleState: 'live' } });
  const { box } = boxLane(new Map([[INST_B, b]]));
  const a = machineA({
    transport: (req) => sendToMachine(req, { hubBridgeBox: box }),
    mirror: MIRROR_LIVE,
    catalog: CATALOG_LIVE,
  });
  const programId = await startProgramOnA(a);

  const adopted = await adoptOnA(a, programId);

  // The home row is NON-EMPTY (a past regression was `{}`), and its verdict is typed rather than
  // borrowed: the session lives on B, so this machine's rows cannot answer for its model.
  const stored = JSON.parse(laneRow(a.db, adopted.ticket_id).model_choice_json);
  assert.equal(stored.source, 'adopted');
  assert.equal(stored.reason, 'adopted_session');
  assert.equal(stored.model, null, 'never a vendor and never the TL default — null is "not read here"');
  assert.equal(stored.route, null);
  assert.equal(stored.tier, 'default');
  assert.deepEqual(stored.refusals, ['model_unknown']);
  assert.deepEqual(stored.signal, { q1: true, q2: true, q3: true, q4: false, q5: false }, 'the rule ran and recorded its signals');
  // The brief the member delivers says the same thing, on its ONE `Model:` line.
  const payload = JSON.parse(eventsOf(a.db, 'program.join')[0].payload_json);
  assert.equal((payload.brief_text.match(/^Model: /gm) || []).length, 1);
  assert.match(payload.brief_text, /^Model: unknown \(native\) · tier=TL default · why=adopted_session · refusals=model_unknown$/m);
});

test('a caller that NAMES the model on a remote adopt has it recorded verbatim', async () => {
  const b = machine(INST_B, { [TL]: { id: TL, _lifecycleState: 'live' } });
  const { box } = boxLane(new Map([[INST_B, b]]));
  const a = machineA({
    transport: (req) => sendToMachine(req, { hubBridgeBox: box }),
    mirror: MIRROR_LIVE,
    catalog: CATALOG_LIVE,
  });
  const programId = await startProgramOnA(a);

  const adopted = await adoptOnA(a, programId, { model: 'model-gamma' });

  const stored = JSON.parse(laneRow(a.db, adopted.ticket_id).model_choice_json);
  assert.equal(stored.model, 'model-gamma', 'the caller\'s own statement about the session, recorded as such');
  assert.equal(stored.source, 'adopted');
  assert.deepEqual(stored.refusals, ['economy_default_unset'], 'the rule ran and refused on Q4 — its own typed reason, on the row');
  assert.equal(stored.tier, 'default');
});

// --- Adopting a CODEX session on B ---
//
// The census rows "Adopt a Codex session" are UNTESTED for both paths. On the REMOTE path this box
// holds no `agent_sessions` row for a session on B, so the harness is whatever the EM names — `codex-cli`
// here, the harness it read on B — or the honest `inherited` when it names none. Either way the lane row,
// the home membership and the brief the member delivers must carry it.

test('adopting a Codex session on B records the CODEX harness and delivers the brief to B', async () => {
  const b = machine(INST_B, { [TL]: { id: TL, _lifecycleState: 'live' } });
  const { frames, box } = boxLane(new Map([[INST_B, b]]));
  const a = machineA({
    transport: (req) => sendToMachine(req, { hubBridgeBox: box }),
    mirror: MIRROR_LIVE,
    catalog: CATALOG_LIVE,
  });
  const programId = await startProgramOnA(a);

  const adopted = await adoptOnA(a, programId, { harness: 'codex-cli' });

  assert.match(adopted.ticket_id, /^lane_[0-9a-f]{16}$/);
  assert.equal(adopted.join_state, 'active');
  assert.equal(adopted.machine, MACHINE_B);

  // A's lane row: machine B, active, and the CODEX harness the EM named for the remote session.
  const lane = laneRow(a.db, adopted.ticket_id);
  assert.equal(lane.harness, 'codex-cli', 'the Codex harness is recorded on the lane row');
  assert.equal(lane.machine_id, INST_B);
  assert.equal(lane.join_state, 'active');
  assert.equal(lane.ctm_session_id, TL);
  assert.equal(getMember(a.db, TL).role, 'tl', 'the home keeps its membership row');

  // The brief the home renders (and the member delivers verbatim) names the Codex harness on ONE line.
  const payload = JSON.parse(eventsOf(a.db, 'program.join')[0].payload_json);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].op, 'program.join');
  assert.equal((payload.brief_text.match(/^Machine: /gm) || []).length, 1, 'EXACTLY one Machine: line');
  assert.ok(payload.brief_text.includes(`Machine: ${MACHINE_B} · harness: codex-cli`));
  const relay = eventsOf(b.db, 'program.relay');
  assert.equal(relay.length, 1);
  assert.equal(JSON.parse(relay[0].payload_json).text, payload.brief_text);
  assert.equal(claims(b.db).length, 1);
});

test('a Codex session adopted on B with NO harness named says `inherited` — never a guess', async () => {
  const b = machine(INST_B, { [TL]: { id: TL, _lifecycleState: 'live' } });
  const { box } = boxLane(new Map([[INST_B, b]]));
  const a = machineA({
    transport: (req) => sendToMachine(req, { hubBridgeBox: box }),
    mirror: MIRROR_LIVE,
    catalog: CATALOG_LIVE,
  });
  const programId = await startProgramOnA(a);

  // Nothing is refused for a Codex session; the harness merely reads `inherited` (this box cannot see B's
  // rows), which is what `program_lanes.harness` NULL + an `inherited` brief line mean.
  const adopted = await adoptOnA(a, programId);

  assert.equal(laneRow(a.db, adopted.ticket_id).harness, null);
  const payload = JSON.parse(eventsOf(a.db, 'program.join')[0].payload_json);
  assert.ok(payload.brief_text.includes(`Machine: ${MACHINE_B} · harness: inherited`));
  assert.equal(getMember(a.db, TL).role, 'tl');
});

// --- The member refuses -----------------------------------------------------------------------

test('B refuses a session that exited — the lane is compensated, no members row, no claim', async () => {
  const b = machine(INST_B, { [TL]: { id: TL, _lifecycleState: 'exited' } });
  const { box } = boxLane(new Map([[INST_B, b]]));
  const a = machineA({
    transport: (req) => sendToMachine(req, { hubBridgeBox: box }),
    mirror: MIRROR_LIVE,
    catalog: CATALOG_LIVE,
  });
  const programId = await startProgramOnA(a);

  await assert.rejects(
    () => adoptOnA(a, programId),
    (error) => {
      assert.equal(error.code, 'session_not_live');
      assert.equal(error.machine, INST_B);
      assert.equal(error.machineName, MACHINE_B);
      return true;
    },
  );

  // The compensation: the lane ended 'dropped' with the refusal code, the home-side
  // members row is gone, and B holds no claim.
  const lane = a.db.prepare('SELECT * FROM program_lanes WHERE ctm_session_id = ?').get(TL);
  assert.equal(lane.join_state, 'join_failed');
  assert.deepEqual(JSON.parse(lane.ended_json), { at: AT, by: 'em', outcome: 'dropped', reason: 'session_not_live' });
  assert.equal(getMember(a.db, TL), null);
  assert.equal(claims(b.db).length, 0);
  // Nothing on B was told anything: no brief survives a refused join.
  assert.equal(eventsOf(b.db, 'program.relay').length, 0);
});

test('the EM\'s HTTP door answers 409 session_not_live', async () => {
  const b = machine(INST_B, { [TL]: { id: TL, _lifecycleState: 'exited' } });
  const { box } = boxLane(new Map([[INST_B, b]]));
  const a = machineA({ transport: (req) => sendToMachine(req, { hubBridgeBox: box }), mirror: MIRROR_LIVE, catalog: CATALOG_LIVE });
  const programId = await startProgramOnA(a);

  const res = responseRecorder();
  await withRuntimeToken('tok-adopt', () => programsApi
    .configure({
      dbModule: dbModuleFor(a),
      peerDeps: a.deps,
    })
    ._handlers()
    .handlePostAdopt(jsonReq({ ctm_session_id: TL, lane_slug: 'lane-x', lane_class: 'implementation' }, { bearer: 'tok-adopt', sessionId: 'sess-em' }), res, programId));

  assert.equal(res.status, 409);
  const body = JSON.parse(res.body);
  assert.equal(body.code, 'session_not_live');
  assert.equal(body.machine, INST_B);
  assert.equal(body.machineName, MACHINE_B);
});

// --- The machine is unreachable ---------------------------------------------------------------

test('B unreachable — 503 machine_unreachable, compensated, no rows left for that ticket', async () => {
  const { frames, box } = boxLane(new Map()); // no target: the link is down (hub_unreachable)
  const a = machineA({
    transport: (req) => sendToMachine(req, { hubBridgeBox: box }),
    mirror: MIRROR_LIVE,
    catalog: CATALOG_LIVE,
  });
  const programId = await startProgramOnA(a);

  await assert.rejects(
    () => adoptOnA(a, programId),
    (error) => {
      assert.equal(error.code, 'machine_unreachable');
      assert.equal(error.machine, INST_B);
      assert.equal(error.continue_locally_available, false, 'the local fallback is not built');
      return true;
    },
  );
  assert.equal(frames.length, 1, 'the op WAS sent — an unreachable machine is unknown, not never-tried');

  // "No rows left" = no USABLE row: the lane is compensated (join_failed + ended) and deleted
  // from the member's view (the members row is gone), so no board reads it as a live lane.
  const lanes = a.db.prepare('SELECT * FROM program_lanes').all();
  assert.equal(lanes.length, 1);
  assert.equal(lanes[0].join_state, 'join_failed');
  assert.equal(lanes[0].ended_json.includes('machine_unreachable'), true);
  assert.equal(getMember(a.db, TL), null, 'the lane member is gone; only the EM remains');
});

test('the EM\'s HTTP door answers 503 machine_unreachable with continue_locally_available:false', async () => {
  const { box } = boxLane(new Map());
  const a = machineA({ transport: (req) => sendToMachine(req, { hubBridgeBox: box }), mirror: MIRROR_LIVE, catalog: CATALOG_LIVE });
  const programId = await startProgramOnA(a);

  const res = responseRecorder();
  await withRuntimeToken('tok-adopt', () => programsApi
    .configure({ dbModule: dbModuleFor(a), peerDeps: a.deps })
    ._handlers()
    .handlePostAdopt(jsonReq({ ctm_session_id: TL, lane_slug: 'lane-x', lane_class: 'implementation' }, { bearer: 'tok-adopt', sessionId: 'sess-em' }), res, programId));

  assert.equal(res.status, 503);
  const body = JSON.parse(res.body);
  assert.equal(body.code, 'machine_unreachable');
  assert.equal(body.continue_locally_available, false);
  assert.equal(body.machine, INST_B);
});

// --- "answer lost": the lane stays joining, the caller gets 202 ---------------------------------

test('answer lost: a deadline after the send leaves the lane joining and answers 202', async () => {
  // The exact frame lib/hub-bridge-box.js `_send` settles with when its deadline fires.
  const { box } = boxLane(new Map(), { error: { code: 'hub_unreachable', message: 'deadline' } });
  const a = machineA({ transport: (req) => sendToMachine(req, { hubBridgeBox: box }), mirror: MIRROR_LIVE, catalog: CATALOG_LIVE });
  const programId = await startProgramOnA(a);

  const adopted = await adoptOnA(a, programId);
  assert.equal(adopted.join_state, 'joining');
  const lane = laneRow(a.db, adopted.ticket_id);
  assert.equal(lane.join_state, 'joining');
  assert.equal(lane.ended_json, null);
  assert.equal(getMember(a.db, TL).ticketId, adopted.ticket_id, 'the membership stands — the adopt settles it');

  // …and through the door: 202, not 200 (nobody has confirmed the join yet).
  const res = responseRecorder();
  await withRuntimeToken('tok-adopt', () => programsApi
    .configure({ dbModule: dbModuleFor(a), peerDeps: a.deps })
    ._handlers()
    .handlePostAdopt(jsonReq({ ctm_session_id: TL, lane_slug: 'lane-y', lane_class: 'implementation' }, { bearer: 'tok-adopt', sessionId: 'sess-em' }), res, programId));
  assert.equal(res.status, 202);
  assert.equal(JSON.parse(res.body).join_state, 'joining');
});

// --- The pool membership rule -------------------------------------------------------------------

test('a machine that would be dialled DIRECTLY must be a pool member — machine_not_in_pool', async () => {
  const b = machine(INST_B, { [TL]: { id: TL, _lifecycleState: 'live' } });
  const { frames, box } = boxLane(new Map([[INST_B, b]]));
  const a = machineA({
    transport: (req) => sendToMachine(req, { hubBridgeBox: box }),
    mirror: MIRROR_LIVE,
    catalog: CATALOG_LIVE,
    direct: true,
    inPool: false,
  });
  const programId = await startProgramOnA(a);

  await assert.rejects(
    () => adoptOnA(a, programId),
    (error) => {
      assert.equal(error.code, 'machine_not_in_pool');
      assert.equal(error.machine, INST_B);
      return true;
    },
  );
  assert.equal(frames.length, 0, 'the refusal happens BEFORE anything is written or sent');
  assert.equal(a.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 0);
  assert.equal(a.db.prepare('SELECT COUNT(*) AS n FROM program_members').get().n, 1, 'only the EM');

  // The same machine reached over the RELAY (not a direct link) is not this machine's membership call
  // to make: the relaying hub owns that check, so the adopt proceeds.
  const relayed = machineA({
    transport: (req) => sendToMachine(req, { hubBridgeBox: boxLane(new Map([[INST_B, b]])).box }),
    mirror: MIRROR_LIVE,
    catalog: CATALOG_LIVE,
    direct: false,
    inPool: false,
  });
  const relayProgramId = await startProgramOnA(relayed);
  const adopted = await adoptOnA(relayed, relayProgramId);
  assert.equal(adopted.join_state, 'active');
});

// --- The two mirror-shaped refusals ------------------------------------------------------

test('step 2: a parked sync-mirror row and an exited catalog row are both session_not_live', async () => {
  const { frames, box } = boxLane(new Map());
  const parked = machineA({
    transport: (req) => sendToMachine(req, { hubBridgeBox: box }),
    mirror: new Map([[TL, { machineInstanceId: INST_B, machineName: MACHINE_B, source: 'sync-mirror' }]]),
    catalog: CATALOG_LIVE,
  });
  const parkedProgram = await startProgramOnA(parked);
  await assert.rejects(() => adoptOnA(parked, parkedProgram), (error) => error.code === 'session_not_live');

  const exited = machineA({
    transport: (req) => sendToMachine(req, { hubBridgeBox: box }),
    mirror: MIRROR_LIVE,
    catalog: new Map([[`${INST_B}:${TL}`, { status: 'exited' }]]),
  });
  const exitedProgram = await startProgramOnA(exited);
  await assert.rejects(() => adoptOnA(exited, exitedProgram), (error) => error.code === 'session_not_live');

  assert.equal(frames.length, 0, 'neither refusal reaches the wire');
});

// --- The flag off is today's behaviour ----------------------------------------------------------

test('flag off: an adopt of a non-local id is exactly today\'s session_not_found, with nothing written', async () => {
  await withPoolFlag('0', async () => {
    const { frames, box } = boxLane(new Map());
    const a = machineA({
      transport: (req) => sendToMachine(req, { hubBridgeBox: box }),
      mirror: MIRROR_LIVE,
      catalog: CATALOG_LIVE,
    });
    const programId = await startProgramOnA(a);

    await assert.rejects(
      () => adoptOnA(a, programId),
      (error) => {
        assert.equal(error.code, 'session_not_found');
        assert.equal(error.ctm_session_id, TL);
        return true;
      },
    );
    assert.equal(frames.length, 0, 'flag off: no mirror lookup, no row, no op');
    assert.equal(a.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 0);
    assert.equal(getMember(a.db, TL), null);
  });

  // …and a LOCAL adopt is untouched by the flag: the same call, with a session of A's own, works.
  const a = machineA({ transport: () => ({ ok: false, code: 'machine_unreachable' }) });
  a.db.prepare('INSERT INTO ctm_sessions (id, title) VALUES (?, ?)').run('sess-local', 'local');
  await withPoolFlag('0', async () => {
    const programId = await startProgramOnA(a);
    const adopted = await adoptOnA(a, programId, { ctm_session_id: 'sess-local' });
    assert.equal(adopted.ticket_id, laneRow(a.db, adopted.ticket_id).ticket_id);
    assert.equal(laneRow(a.db, adopted.ticket_id).machine_id, null, 'a local lane never names a machine');
  });
});

// --- the two shared shapes the doors above need -------------------------------------------------------

/** The program tables behind a db-module double, exactly as db.js binds them (one owner mutation). */
function dbModuleFor(a) {
  return {
    dbFor: () => a.db,
    getDomainDb: () => a.db,
    programStoreMutate: (op, args) => a.store.mutate(op, args),
    getSetting: (_key, def) => def,
    flushWal: () => {},
  };
}

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

function jsonReq(payload, { bearer = null, sessionId = null } = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  if (bearer) req.headers.authorization = `Bearer ${bearer}`;
  if (sessionId) req.headers['x-ctm-session-id'] = sessionId;
  return req;
}

/** The runtime bearer (lib/runtime-goal-api.js resolves CTM_TOKEN): set for one test, restored after. */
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

// =============================================================================================
// The
// owner resolver. Local first, then the own-catalog union, then ONE `session.owner` question to
// the hub — and "unknown is not gone": a hub that could not be ASKED is `unreachable` (carrying
// the hub's own code), never "no such session".
// =============================================================================================

/** A hub stub: records every frame it is asked, and answers `reply` (a value, or a function of it). */
function hubLane(reply) {
  const frames = [];
  return {
    frames,
    box: {
      call: async (frame) => {
        frames.push(frame);
        return typeof reply === 'function' ? reply(frame) : reply;
      },
    },
  };
}

/** The resolver's deps, defaulting to the MISS path: no local session and no catalog entry. */
function ownerDeps(extra = {}) {
  return {
    sessionExists: () => false,
    getMirrorSessionMachine: () => null,
    mirrorRowFor: () => null,
    selfInstanceId: () => INST_A,
    poolEnabled: () => true,
    callerSessionId: 'sess-em',
    ...extra,
  };
}

const HUB_LIVE = { ok: true, result: { found: true, machine_id: INST_B, machine_name: MACHINE_B, status: 'live' } };

test('a session this CTM holds resolves self, and the hub is never asked', async () => {
  const { frames, box } = hubLane(HUB_LIVE);
  const answer = await resolveSessionOwner(TL, ownerDeps({
    sessionExists: (id) => String(id) === TL,
    getMirrorSessionMachine: () => { throw new Error('a local hit reads no directory'); },
    hubBridgeBox: box,
  }));

  assert.deepEqual(answer, { owner: 'self' });
  assert.equal(frames.length, 0, 'the local answer ends the question');
});

test('an own-catalog hit answers via catalog — machine, name and row status — with no hub call', async () => {
  const { frames, box } = hubLane(HUB_LIVE);
  const deps = {
    getMirrorSessionMachine: () => ({ machineInstanceId: INST_B, machineName: MACHINE_B, source: 'catalog' }),
    hubBridgeBox: box,
  };

  const live = await resolveSessionOwner(TL, ownerDeps({
    ...deps,
    mirrorRowFor: (machineId, id) => (machineId === INST_B && id === TL ? { status: 'live' } : null),
  }));
  assert.deepEqual(live, {
    owner: 'machine', machineInstanceId: INST_B, machineName: MACHINE_B, status: 'live', via: 'catalog',
  });

  // The row decides liveness — an exited/closed row is exited, a missing row is not proof of life.
  const exited = await resolveSessionOwner(TL, ownerDeps({
    ...deps,
    mirrorRowFor: () => ({ status: 'exited' }),
  }));
  assert.equal(exited.status, 'exited');
  assert.equal((await resolveSessionOwner(TL, ownerDeps({ ...deps, mirrorRowFor: () => null }))).status, 'exited');

  // …and an at-rest sync-mirror hit is parked whatever its row says.
  const parked = await resolveSessionOwner(TL, ownerDeps({
    ...deps,
    getMirrorSessionMachine: () => ({ machineInstanceId: INST_B, machineName: MACHINE_B, source: 'sync-mirror' }),
  }));
  assert.equal(parked.status, 'parked');
  assert.equal(parked.via, 'catalog');

  assert.equal(frames.length, 0, 'the hub is asked only when both local answers missed');
});

test('a miss asks the hub once — op/args/deadline, no machine hint — and carries its answer', async () => {
  const { frames, box } = hubLane(HUB_LIVE);
  const answer = await resolveSessionOwner(TL, ownerDeps({ hubBridgeBox: box }));

  assert.deepEqual(answer, {
    owner: 'machine', machineInstanceId: INST_B, machineName: MACHINE_B, status: 'live', via: 'hub',
  });
  assert.equal(frames.length, 1, 'ONE question, no retry');
  assert.deepEqual(Object.keys(frames[0]).sort(), ['args', 'callerSessionId', 'deadlineMs', 'op']);
  assert.equal(frames[0].op, 'session.owner');
  assert.deepEqual(frames[0].args, { session_id: TL });
  assert.equal(frames[0].deadlineMs, SESSION_OWNER_HUB_DEADLINE_MS);
  assert.equal(frames[0].deadlineMs, 5000);
  assert.equal(frames[0].callerSessionId, 'sess-em');
  assert.equal('machine' in frames[0], false, 'the hub answers from its own directory — no target hint');

  // A hub that answers without a name reads the label policy's generic word — never an id, never empty.
  const unnamed = await resolveSessionOwner(TL, ownerDeps({
    hubBridgeBox: hubLane({ ok: true, result: { found: true, machine_id: INST_B } }).box,
  }));
  assert.equal(unnamed.machineName, 'another machine');
  assert.equal(looksLikeMachineId(unnamed.machineName), false, 'a nameless peer never reads as its id');
});

test('a hub that ANSWERED "not found" is unknown/hub_not_found — never unreachable', async () => {
  const answer = await resolveSessionOwner(TL, ownerDeps({
    hubBridgeBox: hubLane({ ok: true, result: { found: false } }).box,
  }));
  assert.deepEqual(answer, { owner: 'unknown', reason: 'hub_not_found' });
});

test('a hub refusal keeps the hub\'s own code — hub_unreachable', async () => {
  const answer = await resolveSessionOwner(TL, ownerDeps({
    hubBridgeBox: hubLane({ ok: false, error: { code: 'hub_unreachable', message: 'deadline' } }).box,
  }));
  assert.deepEqual(answer, { owner: 'unreachable', reason: 'hub_unreachable' });
});

test('the pool flag off — and no box lane at all — skips the hub with no_hub', async () => {
  const off = hubLane(HUB_LIVE);
  const flagged = await resolveSessionOwner(TL, ownerDeps({ hubBridgeBox: off.box, poolEnabled: () => false }));
  assert.deepEqual(flagged, { owner: 'unknown', reason: 'no_hub' });
  assert.equal(off.frames.length, 0, 'flag off never dials');

  const unwired = await resolveSessionOwner(TL, ownerDeps());
  assert.deepEqual(unwired, { owner: 'unknown', reason: 'no_hub' });
});

test('a hub call that THROWS resolves unreachable — the resolver never rejects', async () => {
  const box = { call: async () => { throw new Error('bridge exploded'); } };
  const answer = await resolveSessionOwner(TL, ownerDeps({ hubBridgeBox: box }));
  assert.deepEqual(answer, { owner: 'unreachable', reason: 'hub_error' });

  // A reader that throws is a miss, not a rejection either.
  const faulty = await resolveSessionOwner(TL, ownerDeps({
    sessionExists: () => { throw new Error('no session table'); },
    getMirrorSessionMachine: () => { throw new Error('no catalog'); },
    hubBridgeBox: hubLane({ ok: true, result: { found: false } }).box,
  }));
  assert.deepEqual(faulty, { owner: 'unknown', reason: 'hub_not_found' });
});

test('a hub that names THIS machine is unknown/hub_names_self', async () => {
  const answer = await resolveSessionOwner(TL, ownerDeps({
    hubBridgeBox: hubLane({ ok: true, result: { found: true, machine_id: INST_A, machine_name: 'A', status: 'live' } }).box,
  }));
  assert.deepEqual(answer, { owner: 'unknown', reason: 'hub_names_self' });
});

// =============================================================================================
// The adopt
// door asks the owner resolver FIRST. A target whose machine only the HUB can name is adopted on that
// machine; parked / exited / unknowable / unreachable owners refuse in TODAY'S codes and texts, and
// write nothing ("unknown is not gone" — an unaskable hub is machine_unreachable, never
// session_not_found).
// =============================================================================================

/** Machine A with an EMPTY own catalog: only the injected resolver can place the target (the box case
 *  case: no forwarded create, no fetched catalog, no sync-mirror row). */
function resolverMachineA(ownerAnswer) {
  const a = machineA({ transport: (req) => sendToMachine(req, { hubBridgeBox: boxLane(new Map()).box }) });
  const calls = [];
  a.deps.resolveSessionOwner = async (id, extra) => {
    calls.push({ id, extra });
    return typeof ownerAnswer === 'function' ? ownerAnswer(id, extra) : ownerAnswer;
  };
  return { ...a, ownerCalls: calls };
}

/** A counting helper: how many rows of `sql` the db holds. */
function countOf(db, sql) {
  return db.prepare(sql).get().n;
}

test('a session only the hub can place is adopted on that machine — the resolver is asked FIRST', async () => {
  const b = machine(INST_B, { [TL]: { id: TL, _lifecycleState: 'live' } });
  const { frames, box } = boxLane(new Map([[INST_B, b]]));
  const a = resolverMachineA({ owner: 'machine', machineInstanceId: INST_B, machineName: MACHINE_B, status: 'live', via: 'hub' });
  a.deps.sendToMachine = (req) => sendToMachine(req, { hubBridgeBox: box });
  const programId = await startProgramOnA(a);

  const adopted = await adoptOnA(a, programId);

  // The whole saga runs as if the machine had been named locally: one lane row on B, one program.join.
  assert.match(adopted.ticket_id, /^lane_[0-9a-f]{16}$/);
  assert.equal(adopted.join_state, 'active');
  assert.equal(adopted.machine, MACHINE_B);
  const lane = laneRow(a.db, adopted.ticket_id);
  assert.equal(lane.machine_id, INST_B);
  assert.equal(lane.join_state, 'active');
  assert.equal(frames.length, 1);
  assert.equal(frames[0].machine, INST_B);
  assert.equal(frames[0].op, 'program.join');
  assert.equal(claims(b.db).length, 1);

  // The resolver is handed THIS machine's own local-session reader and the EM's session id —
  // the two facts only the door holds.
  assert.equal(a.ownerCalls.length, 1);
  assert.equal(a.ownerCalls[0].id, TL);
  assert.equal(a.ownerCalls[0].extra.sessionExists, a.deps.sessionExists);
  assert.equal(a.ownerCalls[0].extra.callerSessionId, 'sess-em');
});

test('parked / exited / unknown / unreachable owners refuse in today\'s codes — nothing written, no op', async () => {
  const cases = [
    {
      label: 'parked',
      answer: { owner: 'machine', machineInstanceId: INST_B, machineName: MACHINE_B, status: 'parked', via: 'hub' },
      code: 'session_not_live',
      message: `Session ${TL} is parked on ${MACHINE_B}.`,
    },
    {
      label: 'exited',
      answer: { owner: 'machine', machineInstanceId: INST_B, machineName: MACHINE_B, status: 'exited', via: 'hub' },
      code: 'session_not_live',
      message: `Session ${TL} is not running on ${MACHINE_B}.`,
    },
    {
      label: 'unknown',
      answer: { owner: 'unknown', reason: 'hub_not_found' },
      code: 'session_not_found',
      message: `No live session ${TL}.`,
    },
    {
      label: 'unreachable',
      answer: { owner: 'unreachable', reason: 'hub_unreachable' },
      code: 'machine_unreachable',
      message: `Could not ask the hub which machine runs ${TL} (hub_unreachable).`,
      reason: 'hub_unreachable',
    },
  ];

  for (const item of cases) {
    const a = resolverMachineA(item.answer);
    const programId = await startProgramOnA(a);
    const lanesBefore = countOf(a.db, 'SELECT COUNT(*) AS n FROM program_lanes');
    const eventsBefore = countOf(a.db, 'SELECT COUNT(*) AS n FROM program_events');

    await assert.rejects(
      () => adoptOnA(a, programId),
      (error) => {
        assert.equal(error.code, item.code, item.label);
        assert.equal(error.message, item.message, item.label);
        assert.equal(error.ctm_session_id, TL, item.label);
        if (item.reason) assert.equal(error.reason, item.reason, item.label);
        return true;
      },
    );

    assert.equal(countOf(a.db, 'SELECT COUNT(*) AS n FROM program_lanes'), lanesBefore, `${item.label}: no lane row`);
    assert.equal(countOf(a.db, 'SELECT COUNT(*) AS n FROM program_events'), eventsBefore, `${item.label}: no outbox row`);
    assert.equal(getMember(a.db, TL), null, `${item.label}: no membership row`);
    assert.equal(a.db.prepare('SELECT COUNT(*) AS n FROM program_members').get().n, 1, `${item.label}: only the EM`);
  }
});
