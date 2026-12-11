'use strict';

// @test-inputs: ../lib/program/events.js ../lib/program/events-wiring.js ../lib/program/lane-liveness.js ../lib/program/lane-wake.js ../lib/program/ask-undeliverable.js ../lib/program/peer-handlers.js ../lib/program/peer-family-note.js ../lib/program/peer-transport.js ../lib/program/program-op-names.js ../lib/program/pool-flag.js ../lib/program/store-read.js ../lib/program/board.js ../lib/program/watchdog.js ../lib/program/watchdog-wiring.js ../lib/program/stage.js ../lib/program/report.js ../lib/remote-machine-catalog.js ../lib/storage/program-store.js ../lib/storage/program-peer-store.js ../lib/migrations/v64-program-store.js ../lib/migrations/v66-program-peer.js ../lib/env-flags.js ../../shared/brand-family.js ../../shared/product-identity.js ../../installer/lib/brand.js ../lib/remote-machine-catalog/ ../lib/program/events/

// The cross-machine DELIVERY — the home's drain for a lane that lives on another machine.
//
//   - a `lane.message` for a lane whose `program_lanes.machine_id` is machine B: A's drain sends
//          ONE `program.deliver` op, B writes exactly ONE `program.relay` row, and B's own drain
//          delivers that row VERBATIM (no buildPrompt, no ruling delta) once its session is idle. A's
//          event is `delivered`.
//   - B unreachable for N drains: A's event stays `pending` with a growing `next_retry_at_ms`,
//          NEVER `target_gone` (unreachable is unknown), and it delivers once B is reachable.
//   - a `program.join` outbox row is never delivered as a prompt and never counts an attempt.
//   - `program.release` is a distinct op (`<self>:release:<event id>`) that releases the member's
//          claim; a `{terminal:'target_gone'}` answer from the member is what settles a row terminal.
//   - flag OFF -> the drain is byte-identical to today (no remote machinery at all).
//   - a duplicate `delivery_id` on `program.deliver` writes ONE row.
//   - the home's READ of a remote lane: the board badges a machine that is not answering, and
//          the watchdog takes the lane's activity from the box's live catalog row — with an
//          unreachable machine advancing nothing.
//
// TIER: unit. Two in-process "machines", each an in-memory better-sqlite3 program store with its own
// op map; the transport is a fake `hubBridgeBox.call` that runs the target machine's registered op
// handler (lib/program/peer-transport.js#registerProgramOps) and asserts the CALLING machine as
// `callCtx.machineInstanceId`, exactly as lib/hub-bridge.js does after its caller check.

require('./helpers/legacy-brand-fixture'); // the legacy-brand fixture must be loaded before any product require (it sets MEMDA_LEGACY_BRAND_FILE)
const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createProgramPeerHandlers, notePeerPayload } = require('../lib/program/peer-handlers');
// Neither brand is spelt in this file — the prefixes come from the same helpers the module
// reads (packages/shared/product-identity.js + packages/shared/brand-family.js over the brand table's keep block).
const { familySpellings } = require('@memda/shared/brand-family');
const { PRODUCT_TOOL_PREFIX } = require('@memda/shared/product-identity');
const brand = require('create-memda/lib/brand');
const { registerProgramOps, sendToMachine } = require('../lib/program/peer-transport');
const { programPoolEnabled } = require('../lib/program/pool-flag');
const { createEventRouter, EVENT_BACKOFF, eventLine } = require('../lib/program/events');
const { createPoolWiring, createLaneOf } = require('../lib/program/events-wiring');
const { laneLiveness } = require('../lib/program/lane-liveness');
const catalog = require('../lib/remote-machine-catalog');
const { recordReport } = require('../lib/program/report');
const { buildBoard, machineEvidenceFor, laneMachineOf } = require('../lib/program/board');
const { createWatchdog } = require('../lib/program/watchdog');
const { createLastActivityAt } = require('../lib/program/watchdog-wiring');

const AT_MS = Date.parse('2026-11-10T00:00:00.000Z');
const INST_A = 'inst-home-a';
const INST_B = 'inst-box-b';
const EM = 'sess-em';
const TL = 'sess-tl';
const PROGRAM = 'prg-1';
const TICKET = 'lane_x1';

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
  // The remote-lane readers use the process-global machine registry through lib/remote-machine-catalog.js; leave the
  // module the way this file found it.
  catalog._resetForTests();
});

function openStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  return { db, store };
}

/**
 * ONE machine: its program store, its own local sessions, its own clock, and the op handlers it
 * registered (so `transport` can run them the way lib/hub-bridge.js#runLocalOp does).
 */
function buildMachine({ instanceId }) {
  const { db, store } = openStore();
  const ops = new Map();
  const sessions = new Map();
  let clock = AT_MS;
  const machine = {
    instanceId,
    db,
    ops,
    sessions,
    localSubmits: [],
    dispatchRef: { fn: async () => ({ status: 200, payload: { ok: true } }) },
    registerOp: (name, def) => ops.set(String(name), def),
    listOps: () => Array.from(ops.keys()),
    now: () => clock,
    advance: (ms) => { clock += ms; },
    session: (id, extra = {}) => {
      sessions.set(String(id), { id: String(id), status: 'active', ...extra });
      return machine;
    },
    mutate: (op, args) => store.mutate(op, args),
    rows: (sql, ...params) => db.prepare(sql).all(...params),
    row: (sql, ...params) => db.prepare(sql).get(...params),
    sql: (sql, ...params) => db.prepare(sql).run(...params),
  };
  const handlers = createProgramPeerHandlers({
    db,
    mutate: (op, args) => store.mutate(op, args),
    getSession: (id) => sessions.get(String(id)) || null,
    dispatchInternal: (args) => machine.dispatchRef.fn(args),
    now: () => clock,
  });
  registerProgramOps(machine, { handlers });
  return machine;
}

/**
 * The fake hub lane. `boxFor(fromInstanceId).call(request)` runs `request.op` on `request.machine`
 * and passes the CALLER's machine as `callCtx.machineInstanceId` — the hub-attested fact every
 * handler's authority check reads. A machine in `down` answers `hub_unreachable`, which
 * lib/program/peer-transport.js maps to `machine_unreachable`.
 */
function buildTransport({ machines, down = new Set() }) {
  const calls = [];
  const boxes = new Map();
  const route = async (fromInstanceId, request) => {
    calls.push({ from: fromInstanceId, ...request });
    if (down.has(String(request.machine))) {
      return { ok: false, error: { code: 'hub_unreachable', message: `${request.machine} is asleep` } };
    }
    const target = machines.get(String(request.machine));
    if (!target) return { ok: false, error: { code: 'hub_unreachable', message: `unknown machine ${request.machine}` } };
    const def = target.ops.get(String(request.op));
    if (!def) return { ok: false, error: { code: 'op_unknown', message: String(request.op) } };
    try {
      const result = await def.run(request.args || {}, {
        machineInstanceId: String(fromInstanceId),
        callerSessionId: String(request.callerSessionId || ''),
        op: String(request.op),
        tier: def.tier || 'none',
        now: target.now(),
      });
      return { ok: true, result };
    } catch (error) {
      return { ok: false, error: { code: 'op_failed', message: String((error && error.message) || error) } };
    }
  };
  const boxFor = (fromInstanceId) => {
    const key = String(fromInstanceId);
    if (!boxes.has(key)) boxes.set(key, { call: (request) => route(key, request) });
    return boxes.get(key);
  };
  return { calls, boxFor, ops: (name) => calls.filter((call) => call.op === name) };
}

/** The home machine's drain, wired EXACTLY as lib/program/events-wiring.js#startProgramEvents wires it. */
function homeRouter(machine, transport, { idle = () => true, ownerHold = null, draftOpen = null } = {}) {
  const pool = createPoolWiring({
    db: () => machine.db,
    poolEnabled: () => programPoolEnabled(),
    isLocalAlive: (id) => {
      const session = machine.sessions.get(String(id));
      return Boolean(session) && session.status !== 'exited' && session.status !== 'closed';
    },
    isLocalIdle: (id) => idle(id),
    localSubmit: (req) => {
      machine.localSubmits.push(req);
      return { ok: true };
    },
    sendToMachine: (req) => sendToMachine(req, { hubBridgeBox: transport.boxFor(machine.instanceId) }),
    selfInstanceId: () => machine.instanceId,
  });
  return createEventRouter({
    store: machine.mutate, db: () => machine.db, ...pool, now: () => machine.now(),
    // The home's own owner-hold readers (lib/program/events-wiring.js), absent unless a test asks for
    // them — every other test drives the router without an owner hold, unchanged.
    ...(ownerHold ? { ownerHoldOf: ownerHold, draftOpen: draftOpen || (() => false) } : {}),
  });
}

/** The member machine's drain: it has no program_members row, so every target is local to it. */
function memberRouter(machine, transport, { ownerHold = null, draftOpen = null } = {}) {
  const pool = createPoolWiring({
    db: () => machine.db,
    poolEnabled: () => programPoolEnabled(),
    isLocalAlive: (id) => machine.sessions.has(String(id)),
    isLocalIdle: () => true,
    localSubmit: (req) => {
      machine.localSubmits.push(req);
      return { ok: true };
    },
    sendToMachine: (req) => sendToMachine(req, { hubBridgeBox: transport.boxFor(machine.instanceId) }),
    selfInstanceId: () => machine.instanceId,
  });
  return createEventRouter({
    store: machine.mutate, db: () => machine.db, ...pool, now: () => machine.now(),
    ...(ownerHold ? { ownerHoldOf: ownerHold, draftOpen: draftOpen || (() => false) } : {}),
  });
}

/** A home with one program, one remote lane (machine_id = B) and the home-side membership row. */
function seedHome(machine, { machineId = INST_B, laneSession = TL } = {}) {
  machine.mutate('programCreate', { id: PROGRAM, title: 'prog-pool', emCtmSessionId: EM, createdAt: new Date(AT_MS).toISOString() });
  machine.mutate('programLaneCreate', {
    ticketId: TICKET,
    programId: PROGRAM,
    slug: 'lane-x',
    title: 'lane-x',
    laneClass: 'implementation',
    whySession: 'repo_home',
    repoRoot: '/repo/a',
    ctmSessionId: laneSession,
    machineId,
    createdAt: new Date(AT_MS).toISOString(),
  });
  machine.mutate('programMemberUpsert', {
    ctmSessionId: laneSession, programId: PROGRAM, role: 'tl', ticketId: TICKET, joinedAt: new Date(AT_MS).toISOString(),
  });
}

function enqueue(machine, { kind, text, programId = PROGRAM, target = TL }) {
  return machine.mutate('programEventEnqueue', {
    programId,
    targetCtmSessionId: target,
    kind,
    payloadJson: JSON.stringify({ text }),
    nextRetryAtMs: machine.now(),
    createdAtMs: machine.now(),
  }).id;
}

function eventRow(machine, id) {
  return machine.row('SELECT * FROM program_events WHERE id = ?', id);
}

function relayRows(machine) {
  return machine.rows("SELECT * FROM program_events WHERE kind = 'program.relay' ORDER BY id");
}

/** The real `program.join` op, run on B — the join path that writes B's claim. */
async function joinOnB(machineB, transport, { deliveryId = `${INST_A}:join:1` } = {}) {
  const answer = await sendToMachine({
    machineInstanceId: INST_B,
    callerSessionId: EM,
    op: 'program.join',
    args: {
      delivery_id: deliveryId,
      program_id: PROGRAM,
      ticket_id: TICKET,
      target: TL,
      lane_slug: 'lane-x',
      label: 'prog-pool',
      charter_repos: ['/repo/a'],
      brief_text: '# Lane brief\n\nlane-x\n',
      home_instance_id: INST_A,
      member_revision: 1,
    },
  }, { hubBridgeBox: transport.boxFor(INST_A) });
  return answer;
}

// --- deliver across the pool ---------------------------------------------------------------------

test('a remote lane is delivered by the member as ONE program.deliver, and B delivers it verbatim', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const machineB = buildMachine({ instanceId: INST_B }).session(TL);
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  seedHome(machineA);
  const joined = await joinOnB(machineB, transport);
  assert.equal(joined.ok, true, 'the join op reached B');
  assert.equal(joined.result.joined, true);
  assert.equal(relayRows(machineB).length, 1, 'the join brief queued one relay row on B');
  // Isolate the DELIVERY under test from the join's own brief.
  machineB.sql('DELETE FROM program_events');

  const eventId = enqueue(machineA, { kind: 'lane.message', text: 'the owner said ship it' });
  const summary = await homeRouter(machineA, transport).drainOnce();
  assert.deepEqual(summary, { claimed: 1, delivered: 1, pending: 0, gone: 0, skipped: null });

  const delivers = transport.ops('program.deliver');
  assert.equal(delivers.length, 1, 'exactly one program.deliver op');
  assert.equal(delivers[0].machine, INST_B, 'addressed to the member machine');
  assert.equal(delivers[0].callerSessionId, EM, 'the caller is the program EM session');
  assert.equal(delivers[0].args.target, TL);
  assert.equal(delivers[0].args.program_id, PROGRAM);
  assert.match(String(delivers[0].args.text), /the owner said ship it/, 'the home rendered the text');
  assert.equal(delivers[0].args.delivery_id, `${INST_A}:deliver:pe-${eventId}`, 'a stable delivery id');

  const sent = eventRow(machineA, eventId);
  assert.equal(sent.state, 'delivered');
  assert.ok(Number(sent.delivered_at_ms) > 0, 'delivered_at_ms is stamped');

  // B: ONE row, the member's own carry.
  const relays = relayRows(machineB);
  assert.equal(relays.length, 1, 'exactly one program.relay row on B');
  const payload = JSON.parse(relays[0].payload_json);
  assert.equal(payload.text, delivers[0].args.text, 'B stores the home text verbatim');
  assert.equal(payload.clientMessageId, delivers[0].args.delivery_id);
  assert.equal(relays[0].program_id, PROGRAM);

  // B delivers its own row through its own drain — VERBATIM (no buildPrompt, no ruling delta).
  const memberSummary = await memberRouter(machineB, transport).drainOnce();
  assert.deepEqual(memberSummary, { claimed: 1, delivered: 1, pending: 0, gone: 0, skipped: null });
  assert.equal(machineB.localSubmits.length, 1, 'delivered once');
  assert.equal(machineB.localSubmits[0].sessionId, TL);
  assert.equal(machineB.localSubmits[0].text, delivers[0].args.text, 'the home text reaches the TL unchanged');
  assert.equal(machineB.localSubmits[0].clientMessageId, delivers[0].args.delivery_id);
  assert.equal(eventRow(machineB, relays[0].id).state, 'delivered');
});

test('a re-sent program.deliver id writes NO second relay row and is answered from the inbox', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const machineB = buildMachine({ instanceId: INST_B }).session(TL);
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  await joinOnB(machineB, transport);
  machineB.sql('DELETE FROM program_events');

  const args = { delivery_id: `${INST_A}:deliver:pe-77`, target: TL, text: 'once', program_id: PROGRAM };
  const send = () => sendToMachine({ machineInstanceId: INST_B, callerSessionId: EM, op: 'program.deliver', args },
    { hubBridgeBox: transport.boxFor(INST_A) });
  const first = await send();
  const second = await send();
  assert.deepEqual(first.result, { accepted: true });
  assert.deepEqual(second.result, { accepted: true }, 'the stored answer, not a second decision');
  assert.equal(relayRows(machineB).length, 1, 'ONE row for one delivery id');
  assert.equal(machineB.row("SELECT COUNT(*) AS n FROM program_inbox WHERE kind = 'program.deliver'").n, 1);
});

test('a delivery for a session that is not a member HERE settles A terminal, never pending', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const machineB = buildMachine({ instanceId: INST_B }).session(TL);
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  seedHome(machineA); // no claim on B: B has never heard of this lane

  const eventId = enqueue(machineA, { kind: 'lane.message', text: 'nobody home' });
  const summary = await homeRouter(machineA, transport).drainOnce();
  assert.equal(summary.gone, 1);
  assert.equal(summary.pending, 0);
  assert.equal(eventRow(machineA, eventId).state, 'target_gone');
  assert.equal(relayRows(machineB).length, 0, 'nothing was queued on B');
});

// --- unreachable is unknown, never gone ----------------------------------------------------------

test('an unreachable member leaves the row pending with growing backoff, never target_gone', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const machineB = buildMachine({ instanceId: INST_B }).session(TL);
  const down = new Set();
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]), down });
  seedHome(machineA);
  await joinOnB(machineB, transport); // B holds the claim; the transport, not the claim, is what fails
  machineB.sql('DELETE FROM program_events');
  down.add(INST_B); // ... and only now does the machine go to sleep
  // A has no LOCAL session for the lane: were the remote branch not taken, sessionAlive() would be
  // false and the row would settle target_gone on the first tick.

  const eventId = enqueue(machineA, { kind: 'lane.message', text: 'still there?' });
  const router = homeRouter(machineA, transport);
  const retries = [];
  for (let i = 0; i < 4; i += 1) {
    const summary = await router.drainOnce();
    assert.equal(summary.gone, 0, 'a machine that is asleep is never "gone"');
    assert.equal(summary.pending, 1);
    const row = eventRow(machineA, eventId);
    assert.equal(row.state, 'pending');
    assert.equal(row.attempt_count, i + 1);
    retries.push(Number(row.next_retry_at_ms) - machineA.now());
    machineA.advance(retries[retries.length - 1] + 1); // make the row due again
  }
  assert.deepEqual(retries, [2_000, 4_000, 8_000, 16_000], 'the existing 2 s-doubling backoff');
  assert.ok(retries[3] <= EVENT_BACKOFF.maxMs);

  // Reachable again: the same row delivers, and A still has no local session for it.
  down.delete(INST_B);
  const summary = await router.drainOnce();
  assert.equal(summary.delivered, 1);
  assert.equal(eventRow(machineA, eventId).state, 'delivered');
  assert.equal(transport.ops('program.deliver').length, 5, '4 refused attempts + the one that landed');
});

// --- the join outbox is never this drain's business ------------------------------------------------

test('a program.join row is never delivered by the home drain and never counts an attempt', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const machineB = buildMachine({ instanceId: INST_B }).session(TL);
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  seedHome(machineA);
  await joinOnB(machineB, transport);
  machineB.sql('DELETE FROM program_events');

  const joinId = enqueue(machineA, { kind: 'program.join', text: '# Lane brief\n\nJOIN-MARKER\n' });
  const before = eventRow(machineA, joinId);
  const messageId = enqueue(machineA, { kind: 'lane.message', text: 'and a real message' });
  const summary = await homeRouter(machineA, transport).drainOnce();

  assert.equal(summary.delivered, 1, 'only the message delivered');
  // The drain never even CLAIMS a join row (programEventClaim excludes kind program.join), so its
  // retry clock has exactly one writer — the reconciler.
  const join = eventRow(machineA, joinId);
  assert.equal(join.state, 'pending');
  assert.equal(join.attempt_count, 0, 'this drain made no delivery attempt for it');
  assert.equal(Number(join.next_retry_at_ms), Number(before.next_retry_at_ms), 'its retry clock is untouched');
  assert.ok(join.lease_owner == null || join.lease_owner === '', 'and it was never leased');
  const sent = transport.ops('program.deliver');
  assert.equal(sent.length, 1);
  assert.ok(!String(sent[0].args.text).includes('JOIN-MARKER'), 'the join brief is never coalesced into a prompt');
  assert.equal(eventRow(machineA, messageId).state, 'delivered');
});

// --- program.release -------------------------------------------------------------------------------

test('program.release is one op with the row id, and it releases the member claim', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const machineB = buildMachine({ instanceId: INST_B }).session(TL);
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  seedHome(machineA);
  await joinOnB(machineB, transport);
  machineB.sql('DELETE FROM program_events');
  assert.equal(machineB.row('SELECT state FROM program_member_claims WHERE ctm_session_id = ?', TL).state, 'active');

  const eventId = enqueue(machineA, { kind: 'program.release', text: 'the owner ended this lane' });
  const summary = await homeRouter(machineA, transport).drainOnce();
  assert.equal(summary.delivered, 1);

  const releases = transport.ops('program.release');
  assert.equal(releases.length, 1);
  assert.equal(releases[0].args.delivery_id, `${INST_A}:release:${eventId}`);
  assert.equal(releases[0].args.text, 'the owner ended this lane');
  assert.equal(eventRow(machineA, eventId).state, 'delivered');
  assert.equal(machineB.row('SELECT state FROM program_member_claims WHERE ctm_session_id = ?', TL).state, 'released');
});

// --- the flag off path ------------------------------------------------------------------------------

test('with CTM_PROGRAM_POOL=0 the drain sends nothing and behaves exactly as before', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const machineB = buildMachine({ instanceId: INST_B }).session(TL);
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  seedHome(machineA);

  const previous = process.env.CTM_PROGRAM_POOL;
  process.env.CTM_PROGRAM_POOL = '0';
  try {
    assert.equal(programPoolEnabled(), false);
    const eventId = enqueue(machineA, { kind: 'lane.message', text: 'no pool here' });
    const summary = await homeRouter(machineA, transport).drainOnce();
    // No remote branch: the lane is not a local session on A either, so today's verdict applies.
    assert.equal(summary.gone, 1);
    assert.equal(summary.delivered, 0);
    assert.equal(transport.calls.length, 0, 'the flag is the first read: nothing is put on the wire');
    assert.equal(eventRow(machineA, eventId).state, 'target_gone');
  } finally {
    if (previous === undefined) delete process.env.CTM_PROGRAM_POOL;
    else process.env.CTM_PROGRAM_POOL = previous;
  }
});

// --- the member's own notice door ------------------------------------------------------------------

test('program.notice: any local session here, queued as one relay row, deduped by delivery id', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const machineB = buildMachine({ instanceId: INST_B }).session('sess-other');
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });

  const args = { delivery_id: `${INST_A}:notice:1`, target: 'sess-other', text: 'heads up', program_id: PROGRAM };
  const answer = await sendToMachine({ machineInstanceId: INST_B, callerSessionId: EM, op: 'program.notice', args },
    { hubBridgeBox: transport.boxFor(INST_A) });
  assert.deepEqual(answer.result, { queued: true }, 'a notice needs no claim');
  assert.equal(relayRows(machineB).length, 1);
  assert.equal(JSON.parse(relayRows(machineB)[0].payload_json).text, 'heads up');

  const again = await sendToMachine({ machineInstanceId: INST_B, callerSessionId: EM, op: 'program.notice', args },
    { hubBridgeBox: transport.boxFor(INST_A) });
  assert.deepEqual(again.result, { queued: true });
  assert.equal(relayRows(machineB).length, 1, 'one row for one delivery id');

  const missing = await sendToMachine({
    machineInstanceId: INST_B,
    callerSessionId: EM,
    op: 'program.notice',
    args: { ...args, delivery_id: `${INST_A}:notice:2`, target: 'nobody' },
  }, { hubBridgeBox: transport.boxFor(INST_A) });
  assert.deepEqual(missing.result, { queued: false, code: 'session_not_found' });
});

// =============================================================================================
// The board and the watchdog for a lane that lives on ANOTHER machine
// =============================================================================================

// The lane `seedHome` writes has `machine_id = INST_B`, and INST_B is a REGISTERED machine here, so
// the home's two readers of a remote lane are exercised for real: lib/program/board.js#machineEvidenceFor
// (the badge) and lib/program/watchdog-wiring.js#createLastActivityAt (the activity the counter reads).
// The catalog is injected exactly as lib/remote-machine-catalog.js#configure documents (a registry
// view + the box's own session list), so no socket, no port and no real machine is involved.

/** The remote machine under test: INST_B, answering or not, with the lane's live catalog row. */
function remoteRegistry({ health, rows = null } = {}) {
  catalog._resetForTests();
  catalog.configure({
    registry: {
      listMachines: () => ({
        machines: [{ instanceId: INST_B, displayName: 'box-a', url: 'http://127.0.0.1:9/x', enabled: true, health }],
        hubNetworkSuspect: false,
      }),
    },
    localSession: () => false,
    localInstanceId: 'inst-this-machine',
    ownerLineage: () => false,
    ledgerOwner: () => ({ exists: false, currentOwner: '' }),
    onChange: () => {},
    now: () => Date.now(),
    log: { warn() {}, error() {}, log() {} },
  });
  if (rows) catalog.recordSessionList(INST_B, rows);
}

/** One machine whose clock is anchored to REAL time (the "unknown" answer is `Date.now()`). */
function remoteLaneMachine() {
  const machine = buildMachine({ instanceId: INST_A });
  machine.advance(Date.now() - machine.now());
  seedHome(machine);
  return machine;
}

function remoteReport(machine, atMs) {
  recordReport(
    { ctmSessionId: TL, state: 'progress', summary: 'working', waiting_on: null, question: null },
    { db: machine.db, mutate: machine.mutate, now: () => new Date(atMs) },
  );
}

function remoteWatchdog(machine) {
  return createWatchdog({
    db: machine.db,
    store: machine.mutate,
    router: { onWatchdogAlert: () => true },
    now: () => machine.now(),
    lastActivityAt: createLastActivityAt({ db: () => machine.db, getSession: () => null, statusLedgerVerdict: null }),
    readLandingJob: null, mainDivergence: null, hostLoad: null, closeDue: null, runBatchLoop: null,
  });
}

test('the lane machine is read from program_lanes.machine_id, and a local lane is never asked', () => {
  remoteRegistry({ health: 'reachable' });
  const machine = remoteLaneMachine();
  assert.equal(laneMachineOf(machine.db, TL), INST_B, 'the member row resolves its lane machine');
  assert.equal(laneMachineOf(machine.db, 'sess-nobody'), '', 'an unknown session has no machine');
  const local = buildMachine({ instanceId: INST_A });
  seedHome(local, { machineId: '' });
  assert.equal(laneMachineOf(local.db, TL), '', "'' = this machine");
});

test('an unreachable machine yields no freshness reading at all (unknown, never gone)', () => {
  remoteRegistry({ health: 'unreachable', rows: [{ id: TL, type: 'pty', updatedAt: new Date(Date.now() - 25 * 60_000).toISOString() }] });
  assert.deepEqual(machineEvidenceFor(INST_B, TL), { known: true, reachable: false, updatedAtMs: null });
});

test('a reachable machine yields the box\'s LIVE catalog row updatedAt as the lane\'s activity', () => {
  const stamp = new Date(Date.now() - 3 * 60_000).toISOString();
  remoteRegistry({ health: 'reachable', rows: [{ id: TL, type: 'pty', updatedAt: stamp }] });
  assert.deepEqual(machineEvidenceFor(INST_B, TL), { known: true, reachable: true, updatedAtMs: Date.parse(stamp) });
  const machine = remoteLaneMachine();
  const read = createLastActivityAt({ db: () => machine.db, getSession: () => null, statusLedgerVerdict: null });
  assert.equal(read(TL), Date.parse(stamp), 'the watchdog reads the catalog row, not the last report');
});

test('a machine this process does not know and a local lane both stay on today\'s reading', () => {
  remoteRegistry({ health: 'unreachable' });
  // no machines registered at all
  catalog.configure({
    registry: { listMachines: () => ({ machines: [], hubNetworkSuspect: false }) },
    localSession: () => false, localInstanceId: 'inst-this-machine', ownerLineage: () => false,
    ledgerOwner: () => ({ exists: false, currentOwner: '' }), onChange: () => {}, now: () => Date.now(),
    log: { warn() {}, error() {}, log() {} },
  });
  assert.deepEqual(machineEvidenceFor(INST_B, TL), { known: false, reachable: false, updatedAtMs: null });
  assert.deepEqual(machineEvidenceFor('', TL), { known: false, reachable: false, updatedAtMs: null });
  const machine = remoteLaneMachine();
  const read = createLastActivityAt({ db: () => machine.db, getSession: () => null, statusLedgerVerdict: null });
  assert.equal(read(TL), null, 'local reading, unchanged: no session here');
});

test('board: an unreachable machine badges the lane stage machine_unreachable', () => {
  remoteRegistry({ health: 'unreachable' });
  const machine = remoteLaneMachine();
  remoteReport(machine, machine.now() - 10 * 60_000);
  const lane = buildBoard(machine.db, PROGRAM, {}).lanes[0];
  assert.equal(lane.machine, INST_B);
  assert.equal(lane.stage.stage, 'working', 'the stage is the last thing the box told us');
  assert.equal(lane.stage.badge, 'machine_unreachable');
});

test('board: a reachable machine leaves stage.js\'s own shape exactly as it was', () => {
  remoteRegistry({ health: 'reachable', rows: [{ id: TL, type: 'pty', updatedAt: new Date().toISOString() }] });
  const machine = remoteLaneMachine();
  recordReport(
    { ctmSessionId: TL, state: 'ready', summary: 'shipped', waiting_on: null, question: null },
    { db: machine.db, mutate: machine.mutate, now: () => new Date(machine.now() - 10 * 60_000) },
  );
  assert.deepEqual(buildBoard(machine.db, PROGRAM, {}).lanes[0].stage, { stage: 'person', action: 'review' });
});

test('watchdog: a REACHABLE box keeps its lane out of the counter via the catalog row', async () => {
  remoteRegistry({ health: 'reachable', rows: [{ id: TL, type: 'pty', updatedAt: new Date(Date.now() - 60_000).toISOString() }] });
  const machine = remoteLaneMachine();
  remoteReport(machine, machine.now() - 60 * 60_000); // silent by report alone
  await remoteWatchdog(machine).tickOnce();
  assert.equal(Number(machine.row('SELECT stall_count FROM program_lanes WHERE ticket_id = ?', TICKET).stall_count), 0,
    'the box said it moved a minute ago: not a stall');
});

test('watchdog: an UNREACHABLE machine never advances the stall counter, however stale its row', async () => {
  remoteRegistry({ health: 'unreachable', rows: [{ id: TL, type: 'pty', updatedAt: new Date(Date.now() - 60 * 60_000).toISOString() }] });
  const machine = remoteLaneMachine();
  remoteReport(machine, machine.now() - 60 * 60_000);
  const watchdog = remoteWatchdog(machine);
  await watchdog.tickOnce();
  await watchdog.tickOnce();
  await watchdog.tickOnce();
  assert.equal(Number(machine.row('SELECT stall_count FROM program_lanes WHERE ticket_id = ?', TICKET).stall_count), 0,
    'a machine we cannot see is not evidence of stalling');
});

// --- the owner hold is per CTM process, never spoken across the pool ---------------------------
//
// The hold lives on the CTM process that OWNS the PTY input path. A hub/home that views a box
// session has no hold of its own for it, and must NEVER invent one — the member's own drain applies
// the member's own hold to the row the home sent. This is the cross-machine half of the incident: the
// interrupt happened on the box, so the box is the only machine that can refuse the delivery.
test('a remote lane is delivered by the member even when the HOME holds that id, and the member refuses with owner_hold', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const machineB = buildMachine({ instanceId: INST_B }).session(TL);
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  seedHome(machineA);
  const joined = await joinOnB(machineB, transport);
  assert.equal(joined.ok, true);
  machineB.sql('DELETE FROM program_events'); // isolate the delivery under test from the join brief

  const eventId = enqueue(machineA, { kind: 'lane.message', text: 'the owner said ship it' });
  // (a) The home has a hold for that id in its OWN map (a stale/mistaken row on the wrong machine).
  const summary = await homeRouter(machineA, transport, {
    ownerHold: (id) => (String(id) === TL ? { at: machineA.now(), client: 'browser', kind: 'interrupt', heldCount: 0 } : null),
  }).drainOnce();
  assert.deepEqual(summary, { claimed: 1, delivered: 1, pending: 0, gone: 0, skipped: null },
    'the home never holds a REMOTE target — the member owns its own input path');
  assert.equal(eventRow(machineA, eventId).state, 'delivered');

  // (b) The MEMBER's own drain holds it, on the member's own hold — 0 local submits, pending/owner_hold.
  const relayId = relayRows(machineB)[0].id;
  const memberSummary = await memberRouter(machineB, transport, {
    ownerHold: (id) => (String(id) === TL ? { at: machineB.now(), client: 'browser', kind: 'interrupt', heldCount: 0 } : null),
  }).drainOnce();
  assert.equal(machineB.localSubmits.length, 0, 'the box never types into a session its owner stopped');
  assert.equal(memberSummary.pending, 1);
  const row = eventRow(machineB, relayId);
  assert.equal(row.state, 'pending');
  assert.equal(row.last_error, 'owner_hold');
});

test('watchdog: the local reading is untouched — a silent LOCAL lane still stalls', async () => {
  remoteRegistry({ health: 'unreachable' });
  const machine = buildMachine({ instanceId: INST_A });
  machine.advance(Date.now() - machine.now());
  seedHome(machine, { machineId: '' });
  remoteReport(machine, machine.now() - 60 * 60_000);
  await remoteWatchdog(machine).tickOnce();
  assert.equal(Number(machine.row('SELECT stall_count FROM program_lanes WHERE ticket_id = ?', TICKET).stall_count), 1,
    'the local path still counts a silent local lane');
});

test('CTM_PROGRAM_POOL=0 makes both readers ignore the catalog entirely', () => {
  remoteRegistry({ health: 'unreachable' });
  const machine = remoteLaneMachine();
  const previous = process.env.CTM_PROGRAM_POOL;
  process.env.CTM_PROGRAM_POOL = '0';
  try {
    assert.deepEqual(machineEvidenceFor(INST_B, TL), { known: false, reachable: false, updatedAtMs: null });
    remoteReport(machine, machine.now() - 10 * 60_000);
    assert.equal(buildBoard(machine.db, PROGRAM, {}).lanes[0].stage.badge, undefined, 'no badge with the flag off');
  } finally {
    if (previous === undefined) delete process.env.CTM_PROGRAM_POOL;
    else process.env.CTM_PROGRAM_POOL = previous;
  }
});

// --- gone-reason and lane-wake fixtures --------------------------------------------------------------------------
//
// The block that follows was moved here verbatim from tests/program-events.test.js (the 1500-line
// file cap): the seven gone-reason and lane-wake tests plus the helpers only they use (GONE_REASONS,
// parkedSession, liveSession, laneRouter, enqueueLaneMessage). The world/fakeClock/makeRouter/
// eventRows fixtures below are COPIES — program-events.test.js keeps its own for the tests that
// stayed there — and `EM` is this file's own.

const T0 = 1_000_000;

// --- fixtures (copied from tests/program-events.test.js) -----------------------------------------

// One program, one lane (optionally waiting on a landing job) and the membership row the drain's
// approval note resolves through — all written with the real store, so the tests exercise the same
// rows production writes.
function world({ laneSessionId = 'sess-tl-1', waitingOn = null, programOverrides = {} } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-05T00:00:00.000Z', ...programOverrides,
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane-one', title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: laneSessionId,
    waitingOnJson: waitingOn ? JSON.stringify(waitingOn) : null, createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  mutate('programMemberUpsert', {
    ctmSessionId: laneSessionId, programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  return { db, store, mutate, programId, ticketId, laneSessionId };
}

function fakeClock(t = T0) {
  const clock = { t };
  clock.now = () => clock.t;
  clock.advance = (ms) => { clock.t += ms; return clock.t; };
  return clock;
}

// A router whose platform facts are all fake and recorded: `submit` records every call (so
// clientMessageId reuse and coalescing are directly assertable), liveness/idleness are plain maps.
// Four optional readers (lane rule, lane liveness, the status a gone verdict saw, the wake primitive)
// plus `laneWakeEnabled` are passed through only when the test supplies one, so every test written
// before them builds the byte-identical router it always did.
function makeRouter({
  db, mutate, clock, sessionAlive = () => true, isIdle = () => true, readLandingJob = null,
  noteLaneApproval = null, readGrant = null, submit, laneOf = null, laneLiveness = null,
  wakeSession = null, sessionStatus = null, laneWakeEnabled, machineOf = null,
} = {}) {
  const calls = [];
  const router = createEventRouter({
    store: mutate,
    db,
    now: clock.now,
    sessionAlive,
    isIdle,
    readLandingJob,
    noteLaneApproval,
    readGrant,
    ...(laneOf ? { laneOf } : {}),
    ...(laneLiveness ? { laneLiveness } : {}),
    ...(wakeSession ? { wakeSession } : {}),
    ...(sessionStatus ? { sessionStatus } : {}),
    ...(machineOf ? { machineOf } : {}),
    ...(laneWakeEnabled === undefined ? {} : { laneWakeEnabled }),
    submit: submit
      ? async (args) => { calls.push(args); return submit(args, calls.length); }
      : async (args) => { calls.push(args); return { ok: true }; },
  });
  return { router, calls };
}

function eventRows(db, where = '', params = []) {
  return db.prepare(`SELECT * FROM program_events ${where} ORDER BY id ASC`).all(...params);
}

// --- gone reasons and lane wake -------------
//
// The failure this guards: the session parker parked TL lanes (reason `rss-budget`) while their EM's
// `memda_program_lane_message` calls returned ok, and the drain settled the rows `target_gone` with an
// EMPTY last_error, so nobody was told and the EM believed the lanes were still running gates.
//
// First, every `target_gone` says why, and a program lane that goes gone is reported to the
// program's EM as one `lane.unreachable`. Second, a parked/deferred LANE is ASLEEP, not gone: the
// drain wakes it (once per target per tick, bounded at 3 wakes/60 min) and delivers when it is idle.

// The closed set of gone reasons, spelled out here on purpose — the test is the contract, not a
// mirror of the module. A program-scoped row whose target is no longer the addressee settles
// not_current_addressee before any wake.
const GONE_REASONS = ['not_in_map', 'exited', 'closed', 'wake_exhausted:3/60m', 'member_says_gone', 'program_ended', 'not_current_addressee'];

/** The parker's / restore placeholder's record (lib/session-park.js:663-666, server/parts/53-restore-task.js:167-200). */
function parkedSession(id, { at = T0 - 60_000, reason = 'rss-budget', lifecycle = 'parked' } = {}) {
  return {
    id, status: 'active', ptyProcess: null, _restoreDeferred: true, _lifecycleState: lifecycle,
    _parkedAt: at, _parkReason: reason,
  };
}

/** The live half of the same record: a woken lane has a pty and no deferral. */
function liveSession(id) {
  return { id, status: 'active', ptyProcess: {}, _restoreDeferred: false, _lifecycleState: 'active' };
}

/**
 * A router wired the way lib/program/events-wiring.js#startProgramEvents wires it, over a `sessions`
 * object the test mutates to move a lane between parked and live. `laneOf` is the REAL rule
 * (createLaneOf) over the real store; `sessionAlive`/`isIdle` model the wiring's own readers
 * (`isLocalAlive`: status not exited/closed; `isLocalIdle`: the status-ledger verdict, which a
 * placeholder with no pty never earns).
 */
function laneRouter({
  db, mutate, clock, sessions, submit = null, wakeSession = null, sessionAlive = null, laneWakeEnabled,
  machineOf = null,
}) {
  const wakeCalls = [];
  const { router, calls } = makeRouter({
    db, mutate, clock,
    laneOf: createLaneOf(() => db),
    laneLiveness: (id) => laneLiveness(sessions[id]),
    sessionStatus: (id) => (sessions[id] ? String(sessions[id].status || '') : null),
    sessionAlive: sessionAlive || ((id) => {
      const session = sessions[id];
      return Boolean(session) && session.status !== 'exited' && session.status !== 'closed';
    }),
    isIdle: (id) => Boolean(sessions[id] && sessions[id].ptyProcess),
    wakeSession: wakeSession || (async (id, opts) => { wakeCalls.push({ id, opts }); return true; }),
    ...(machineOf ? { machineOf } : {}),
    ...(laneWakeEnabled === undefined ? {} : { laneWakeEnabled }),
    ...(submit ? { submit } : {}),
  });
  return { router, calls, wakeCalls };
}

function enqueueLaneMessage(w, text, extra = {}) {
  return w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message',
    payloadJson: JSON.stringify({ text }), nextRetryAtMs: 0, createdAtMs: 0, ...extra,
  });
}

test('laneLiveness classifies live / parked / deferred / absent and carries the park stamps', () => {
  assert.deepEqual(laneLiveness(undefined), { state: 'absent', parked_at: null, park_reason: null });
  assert.deepEqual(laneLiveness(null), { state: 'absent', parked_at: null, park_reason: null });
  assert.deepEqual(laneLiveness({ id: 's', ptyProcess: {} }), { state: 'live', parked_at: null, park_reason: null });
  assert.deepEqual(
    laneLiveness(parkedSession('s', { at: 1234, reason: 'rss-budget' })),
    { state: 'parked', parked_at: 1234, park_reason: 'rss-budget' },
  );
  // The parker's own in-flight flag is a park too, before the placeholder exists.
  assert.equal(laneLiveness({ id: 's', _parking: true }).state, 'parked');
  // A boot/restore deferral that is NOT the parker's parked lifecycle state is `deferred`.
  assert.equal(laneLiveness({ id: 's', _restoreDeferred: true, _lifecycleState: 'deferred' }).state, 'deferred');
  assert.equal(laneLiveness({ id: 's', _restoreDeferred: true }).state, 'deferred');
  assert.equal(laneLiveness({ id: 's', _restoreDeferred: 1, _lifecycleState: 'parked' }).state, 'parked');
});

test('every router path that settles target_gone writes a reason from the closed set', async () => {
  const reasons = new Set();

  // (1)-(3) the LOCAL alive check (events.js:917-925), told apart by the status the wiring saw.
  const localGone = async (label, session, expected) => {
    const w = world();
    const clock = fakeClock();
    const sessions = session === null ? {} : { [w.laneSessionId]: session };
    const { router } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions, sessionAlive: () => false });
    enqueueLaneMessage(w, 'go');
    const summary = await router.drainOnce({ owner: 'a' });
    const rows = eventRows(w.db).filter((row) => row.state === 'target_gone' && row.kind !== 'lane.unreachable');
    assert.equal(rows.length, 1, `${label}: the row settled gone`);
    assert.equal(summary.gone, 1, label);
    assert.equal(rows[0].last_error, expected, label);
    reasons.add(rows[0].last_error);
  };
  await localGone('absent from the map', null, 'not_in_map');
  await localGone('status exited', { id: 'x', status: 'exited' }, 'exited');
  await localGone('status closed', { id: 'x', status: 'closed' }, 'closed');

  // (4) the MEMBER/peer verdict — events-remote.js:130-132, plus the overflow site events.js:996-997:
  // a submit that answers terminal target_gone settles both the rows it carried and the rows the
  // renderer held back.
  const w = world();
  const clock = fakeClock();
  const sessions = { [w.laneSessionId]: liveSession(w.laneSessionId) };
  const { router } = laneRouter({
    db: w.db, mutate: w.mutate, clock, sessions, submit: () => ({ ok: false, terminal: 'target_gone' }),
  });
  for (let i = 0; i < 4; i += 1) enqueueLaneMessage(w, 'x'.repeat(3900));
  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(summary.gone, 4, 'the rows it carried AND the rows it never rendered are both gone');
  for (const row of eventRows(w.db).filter((row) => row.state === 'target_gone')) reasons.add(row.last_error);

  assert.deepEqual([...reasons].sort(), ['closed', 'exited', 'member_says_gone', 'not_in_map']);
  for (const reason of reasons) assert.ok(GONE_REASONS.includes(reason), `unexplained target_gone: ${reason}`);
});

test('a LANE settled gone enqueues exactly ONE lane.unreachable to the EM, listing the ids', async () => {
  const w = world();
  const clock = fakeClock();
  const sessions = {}; // an absent lane (the "resume it" case) — still a lane by the store rows
  const { router } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions });
  const ids = [enqueueLaneMessage(w, 'm0').id, enqueueLaneMessage(w, 'm1').id];

  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(summary.gone, 2);
  const notices = eventRows(w.db).filter((row) => row.kind === 'lane.unreachable');
  assert.equal(notices.length, 1, 'ONE notice per lane per tick, never one per row');
  assert.equal(notices[0].target_ctm_session_id, EM);
  const payload = JSON.parse(notices[0].payload_json);
  assert.deepEqual(payload, { ticket_id: w.ticketId, slug: 'lane-one', reason: 'not_in_map', event_ids: ids });

  // The notice renders as an instruction a session can act on, never a JSON dump.
  assert.equal(
    eventLine({ kind: 'lane.unreachable', payload }),
    'Lane lane-one did not get 2 message(s): not_in_map. Call memda_program_lane_resume({ticket_id}) — never ask the owner.',
  );

  // A second tick adds none: the rows are terminal, so nothing settles gone again.
  await router.drainOnce({ owner: 'a' });
  assert.equal(eventRows(w.db).filter((row) => row.kind === 'lane.unreachable').length, 1);
});

test('incident replay: a message to a PARKED lane wakes it, holds the row "waking", and delivers next tick', async () => {
  const w = world();
  const clock = fakeClock();
  const sessions = { [w.laneSessionId]: parkedSession(w.laneSessionId) };
  // The incident's own reading of the placeholder: the alive check answered false, so the row
  // settled target_gone with an empty last_error.
  const { router, calls, wakeCalls } = laneRouter({
    db: w.db, mutate: w.mutate, clock, sessions,
    sessionAlive: (id) => Boolean(sessions[id]) && Boolean(sessions[id].ptyProcess),
  });
  enqueueLaneMessage(w, 'GO: run the gate');

  const first = await router.drainOnce({ owner: 'a' });
  assert.equal(wakeCalls.length, 1, 'the parked lane is woken exactly once');
  assert.deepEqual(wakeCalls[0], { id: w.laneSessionId, opts: { source: 'program-event' } });
  assert.equal(calls.length, 0, 'nothing is typed into a lane that is not running yet');
  assert.equal(first.gone, 0, 'a parked lane is asleep, never target_gone');
  assert.equal(first.pending, 1);
  let row = eventRows(w.db)[0];
  assert.equal(row.state, 'pending');
  assert.equal(row.last_error, 'waking');

  // The wake finished: the lane is live and idle.
  sessions[w.laneSessionId] = liveSession(w.laneSessionId);
  clock.t = row.next_retry_at_ms;
  const second = await router.drainOnce({ owner: 'a' });
  assert.equal(second.delivered, 1);
  assert.equal(calls.length, 1, 'the message goes out on the tick after the wake');
  assert.match(calls[0].text, /GO: run the gate/);
  row = eventRows(w.db)[0];
  assert.equal(row.state, 'delivered');
  assert.equal(wakeCalls.length, 1, 'a live lane is not woken again');
});

// --- a LANDING attention never wakes a target that is not live --------------
//
// The landing sweep gates on liveness at raise time, but liveness moves between that 2 s tick
// and the drain — and the wake branch would otherwise spend a wake on a parked lane for a notice nobody
// can act on. lib/program/lane-wake.js#settleLandingNotLive runs immediately BEFORE wakeIfParked and
// settles exactly the `kind='attention' && payload.source='landing'` rows, leaving every other row alone.

/** One landing attention for the world's lane, exactly as lib/program/attention.js#buildAttention shapes it. */
function enqueueLandingAttention(w, overrides = {}) {
  return w.mutate('programEventEnqueue', {
    programId: w.programId,
    targetCtmSessionId: w.laneSessionId,
    kind: 'attention',
    payloadJson: JSON.stringify({
      id: 'att_landing_1',
      session: w.laneSessionId,
      source: 'landing',
      item: '01mjob',
      reason: 'outcome:landed',
      detail: 'Landing job 01mjob (design/x) landed.',
      next_step: 'continue your plan for the landed work.',
      continues_when: null,
      raised_at: '2026-11-15T12:00:00.000Z',
      ...overrides,
    }),
    nextRetryAtMs: 0,
    createdAtMs: 0,
  });
}

test('a landing attention to a parked/deferred/absent lane settles target_gone/landing_not_live and wakes nobody', async () => {
  const shapes = [
    ['parked', (w) => parkedSession(w.laneSessionId)],
    ['deferred', (w) => parkedSession(w.laneSessionId, { lifecycle: 'deferred' })],
    ['absent from the map', () => undefined],
  ];
  for (const [label, shape] of shapes) {
    const w = world();
    const clock = fakeClock();
    const session = shape(w);
    const sessions = session ? { [w.laneSessionId]: session } : {};
    const { router, calls, wakeCalls } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions });
    const enqueued = enqueueLandingAttention(w);

    const summary = await router.drainOnce({ owner: 'a' });
    assert.equal(wakeCalls.length, 0, `${label}: a landing notice is never a reason to wake a lane`);
    assert.equal(calls.length, 0, `${label}: nothing is typed in`);
    assert.equal(summary.gone, 1, `${label}: the row is terminal`);
    const row = eventRows(w.db).find((r) => r.id === enqueued.id);
    assert.equal(row.state, 'target_gone', label);
    assert.equal(row.last_error, 'landing_not_live', label);
    assert.equal(row.delivered_at_ms, null, label);
  }
});

test('the same parked lane still wakes for a NON-landing row (a lane.message), landing row or not', async () => {
  const w = world();
  const clock = fakeClock();
  const sessions = { [w.laneSessionId]: parkedSession(w.laneSessionId) };
  const { router, calls, wakeCalls } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions });
  const landing = enqueueLandingAttention(w);
  const message = enqueueLaneMessage(w, 'GO: run the gate');

  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(wakeCalls.length, 1, 'exactly one wake, for the row that is not a landing notice');
  assert.deepEqual(wakeCalls[0], { id: w.laneSessionId, opts: { source: 'program-event' } });
  assert.equal(calls.length, 0, 'the message is held until the wake finishes, exactly as before');
  assert.equal(summary.gone, 1, 'only the landing row is terminal');
  assert.equal(summary.pending, 1);
  const landingRow = eventRows(w.db).find((r) => r.id === landing.id);
  assert.equal(landingRow.state, 'target_gone');
  assert.equal(landingRow.last_error, 'landing_not_live');
  const messageRow = eventRows(w.db).find((r) => r.id === message.id);
  assert.equal(messageRow.state, 'pending');
  assert.equal(messageRow.last_error, 'waking', 'the message row keeps today\'s hold');
});

test('a REMOTE target is not touched by the landing gate — its own machine drains its rows', async () => {
  const w = world();
  const clock = fakeClock();
  // A lane on another machine: the member's own drain owns its rows (the same reason wakeIfParked never
  // wakes one), so the landing gate must not settle anything here. `machineOf` is what marks the target
  // remote, and `sessionAlive` answers the wiring's own value for a remote target: null, not false.
  w.mutate('programLaneUpdate', { ticketId: w.ticketId, machineId: 'machine-x' });
  const sessions = { [w.laneSessionId]: parkedSession(w.laneSessionId) };
  const { router, wakeCalls } = laneRouter({
    db: w.db, mutate: w.mutate, clock, sessions, sessionAlive: () => null, machineOf: () => 'machine-x',
  });
  const enqueued = enqueueLandingAttention(w);

  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(wakeCalls.length, 0, 'a remote target is never woken here');
  assert.equal(summary.gone, 0, 'nothing is settled terminally on the home for a remote target');
  const row = eventRows(w.db).find((r) => r.id === enqueued.id);
  assert.equal(row.state, 'pending', 'the row is left for the member machine\'s own drain');
  assert.notEqual(row.last_error, 'landing_not_live');
});

test('a landing attention to a LIVE lane is delivered, never settled', async () => {
  const w = world();
  const clock = fakeClock();
  const sessions = { [w.laneSessionId]: liveSession(w.laneSessionId) };
  const { router, calls, wakeCalls } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions });
  const enqueued = enqueueLandingAttention(w);

  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(summary.delivered, 1);
  assert.equal(summary.gone, 0);
  assert.equal(wakeCalls.length, 0, 'a live lane needs no wake');
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /Landing job 01mjob \(design\/x\) landed\./);
  assert.equal(eventRows(w.db).find((r) => r.id === enqueued.id).state, 'delivered');
});

test('the 4th wake need inside 60 min settles target_gone "wake_exhausted:3/60m" and tells the EM once', async () => {
  const w = world();
  const clock = fakeClock();
  const sessions = { [w.laneSessionId]: parkedSession(w.laneSessionId) };
  const wakeCalls = [];
  // A wake that NEVER works: the bound, not the waker, has to terminate this.
  const { router } = laneRouter({
    db: w.db, mutate: w.mutate, clock, sessions,
    wakeSession: async (id, opts) => { wakeCalls.push({ id, opts }); return false; },
  });
  enqueueLaneMessage(w, 'm0');
  enqueueLaneMessage(w, 'm1');

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const summary = await router.drainOnce({ owner: 'a' });
    assert.equal(summary.pending, 2, `attempt ${attempt} holds both rows while the budget lasts`);
    assert.equal(summary.gone, 0, `attempt ${attempt} never settles gone inside the budget`);
    assert.equal(eventRows(w.db)[0].last_error, 'wake_failed', 'a wake that answered false is recorded');
    clock.t = eventRows(w.db)[0].next_retry_at_ms;
  }
  assert.equal(wakeCalls.length, 3, 'three wakes were spent');

  const fourth = await router.drainOnce({ owner: 'a' });
  assert.equal(wakeCalls.length, 3, 'the 4th need makes no call at all — the loop terminates');
  assert.equal(fourth.gone, 2);
  const gone = eventRows(w.db).filter((row) => row.state === 'target_gone');
  assert.equal(gone.length, 2);
  assert.ok(gone.every((row) => row.last_error === 'wake_exhausted:3/60m'), gone.map((row) => row.last_error).join(','));
  const notices = eventRows(w.db).filter((row) => row.kind === 'lane.unreachable');
  assert.equal(notices.length, 1, 'exactly ONE notice for the tick');
  const payload = JSON.parse(notices[0].payload_json);
  assert.equal(payload.reason, 'wake_exhausted:3/60m');
  assert.deepEqual(payload.event_ids, gone.map((row) => row.id));
});

test('an ended lane, an ended program, a non-lane session and a REMOTE lane are never woken', async () => {
  const cases = [
    {
      name: 'ended lane',
      target: (w) => w.laneSessionId,
      shape: (w) => w.mutate('programLaneUpdate', {
        ticketId: w.ticketId, endedJson: JSON.stringify({ at: '2026-11-11T18:00:00.000Z', outcome: 'done' }),
      }),
    },
    { name: 'ended program', target: (w) => w.laneSessionId, shape: (w) => w.mutate('programUpdate', { id: w.programId, state: 'ended' }) },
    { name: 'remote lane', target: (w) => w.laneSessionId, shape: (w) => w.mutate('programLaneUpdate', { ticketId: w.ticketId, machineId: 'machine-x' }) },
    { name: 'non-lane session', target: () => EM, shape: () => {} },
  ];
  for (const { name, target, shape } of cases) {
    const w = world();
    const clock = fakeClock();
    shape(w);
    const id = target(w);
    // A PARKED session at that id: if the lane rule were wrong, this is exactly the case that would
    // spend a wake. The rule (not the liveness) is what has to stop it.
    const sessions = { [id]: parkedSession(id) };
    const { router, wakeCalls } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions, sessionAlive: () => false });
    w.mutate('programEventEnqueue', {
      programId: w.programId, targetCtmSessionId: id, kind: 'lane.message',
      payloadJson: '{"text":"go"}', nextRetryAtMs: 0, createdAtMs: 0,
    });
    const summary = await router.drainOnce({ owner: 'a' });
    assert.equal(wakeCalls.length, 0, `${name}: no wake call`);
    assert.equal(summary.gone, 1, `${name}: today's behaviour — the row settles gone`);
    const row = eventRows(w.db).find((r) => r.kind === 'lane.message');
    assert.ok(GONE_REASONS.includes(row.last_error), `${name}: reason ${row.last_error}`);
    assert.equal(
      eventRows(w.db).filter((r) => r.kind === 'lane.unreachable').length, 0,
      `${name}: not a program LANE, so no lane.unreachable notice`,
    );
  }
});

test('CTM_PROGRAM_LANE_WAKE=0 makes no wake call and leaves today\'s behaviour alone', async () => {
  const w = world();
  const clock = fakeClock();
  const sessions = { [w.laneSessionId]: parkedSession(w.laneSessionId) };
  const previous = process.env.CTM_PROGRAM_LANE_WAKE;
  process.env.CTM_PROGRAM_LANE_WAKE = '0';
  try {
    const { router, wakeCalls } = laneRouter({
      db: w.db, mutate: w.mutate, clock, sessions, sessionAlive: () => false,
    });
    enqueueLaneMessage(w, 'go');
    const summary = await router.drainOnce({ owner: 'a' });
    assert.equal(wakeCalls.length, 0, 'the kill switch makes no wake call');
    assert.equal(summary.gone, 1, 'the rows settle exactly as they did before lane wake');
    assert.equal(eventRows(w.db)[0].last_error, 'not_in_map', 'the gone reasons still apply');
  } finally {
    if (previous === undefined) delete process.env.CTM_PROGRAM_LANE_WAKE;
    else process.env.CTM_PROGRAM_LANE_WAKE = previous;
  }
});

// --- flood control: one lane.unreachable per lane per EPISODE -------------
//
// The incident figure: 5 `lane.unreachable` rows in 23 h — but the same rule as the 99 `host_overloaded`
// ones (per TICK dedup only). The rule: a lane is told once per episode; the episode ends on a successful
// delivery to that lane, or on `memda_program_lane_resume`.

/** One tick's worth of "this lane is gone": a message it cannot receive. */
function goneTick(w, router, text) {
  enqueueLaneMessage(w, text);
  return router.drainOnce({ owner: 'a' });
}

const laneNotices = (db) => eventRows(db).filter((row) => row.kind === 'lane.unreachable');

test('a lane gone across 10 ticks is ONE lane.unreachable, and a delivery re-arms it', async () => {
  const w = world();
  // The lane's own `created_at` (2026-11-05T00:00:00Z), so the delivery below lands INSIDE the window
  // isReplyReport reads — the same window production has.
  const clock = fakeClock(Date.parse('2026-11-05T00:00:00.000Z'));
  const sessions = {}; // no session under the lane id: gone on every tick (the "resume it" case)
  const { router } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions });

  for (let tick = 0; tick < 10; tick += 1) await goneTick(w, router, `gone ${tick}`);
  assert.equal(laneNotices(w.db).length, 1, '10 ticks of the same gone lane is ONE notice');
  assert.equal(JSON.parse(laneNotices(w.db)[0].payload_json).reason, 'not_in_map');

  // The lane is reachable again: a live, idle lane takes the message. That DELIVERED `lane.message` is
  // the signal the lane's next report answers (isReplyReport), so the episode is over.
  clock.advance(60_000);
  sessions[w.laneSessionId] = liveSession(w.laneSessionId);
  enqueueLaneMessage(w, 'back');
  const delivered = await router.drainOnce({ owner: 'a' });
  assert.equal(delivered.delivered, 1, 'the message reached the lane');
  clock.advance(60_000);
  recordReport(
    { ctmSessionId: w.laneSessionId, state: 'progress', summary: 'back', waiting_on: null, question: null },
    { db: w.db, mutate: w.mutate, now: () => new Date(clock.t) },
  );
  await router.onReport({ programId: w.programId, ticketId: w.ticketId });
  assert.equal(laneNotices(w.db).length, 1, 'the delivery itself never notices');

  // Gone again: a SECOND episode, exactly one more notice.
  delete sessions[w.laneSessionId];
  for (let tick = 0; tick < 10; tick += 1) await goneTick(w, router, `gone again ${tick}`);
  assert.equal(laneNotices(w.db).length, 2, 'the new episode is reported once');
});

test('CTM_WATCHDOG_LOAD_HYSTERESIS=0 leaves the per-tick notices exactly as they were', async () => {
  const previous = process.env.CTM_WATCHDOG_LOAD_HYSTERESIS;
  process.env.CTM_WATCHDOG_LOAD_HYSTERESIS = '0';
  try {
    const w = world();
    const clock = fakeClock();
    const { router } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions: {} });
    for (let tick = 0; tick < 10; tick += 1) await goneTick(w, router, `gone ${tick}`);
    assert.equal(laneNotices(w.db).length, 10, 'with the flag off, one notice per tick — today\'s behaviour');
  } finally {
    if (previous === undefined) delete process.env.CTM_WATCHDOG_LOAD_HYSTERESIS;
    else process.env.CTM_WATCHDOG_LOAD_HYSTERESIS = previous;
  }
});

// --- parked-ask (A/B/C) ---------------------------------------------------------------------------
//
// The incident this block covers: a session ask to a session the idle parker had PARKED 53 min earlier.
// The ask's `session.ask` row was refused 134 times as `target_busy` (the idle gate), so nothing
// delivered it and it expired with `delivered_at_ms` still NULL — and the row stayed `pending`,
// re-delivering a STALE question if the target was ever resumed. The ask path is the same parked
// target the LANE path wakes; A generalizes the wake subject so a non-lane ask/reply
// target is woken too, B cancels the pending delivery when the ask settles, C tells the asker at once
// when the target is unreachable.

const ASK_PROGRAM_ID = 'session-asks';

function enqueueAskEvent(w, askId, target, kind = 'session.ask', extra = {}) {
  return w.mutate('programEventEnqueue', {
    programId: ASK_PROGRAM_ID, targetCtmSessionId: target, kind,
    payloadJson: JSON.stringify({
      ask_id: askId, from: 'sess-asker', from_title: 'Asker', question: 'ok?', ...extra,
    }),
    nextRetryAtMs: 0, createdAtMs: 0,
  });
}

function makeAsk(w, to, overrides = {}) {
  return w.mutate('sessionAskCreate', {
    fromCtmSessionId: 'sess-asker', toCtmSessionId: to, question: 'ok?', createdAtMs: 0,
    expiresAtMs: 10 ** 12, ...overrides,
  }).id;
}

test('A: a session.ask to a PARKED non-lane target wakes it, holds the row "waking", then delivers', async () => {
  const w = world();
  const clock = fakeClock();
  const target = 'sess-plain';
  const askId = makeAsk(w, target);
  const sessions = { [target]: parkedSession(target) };
  const { router, calls, wakeCalls } = laneRouter({
    db: w.db, mutate: w.mutate, clock, sessions,
    sessionAlive: (id) => Boolean(sessions[id]) && Boolean(sessions[id].ptyProcess),
  });
  enqueueAskEvent(w, askId, target);

  const first = await router.drainOnce({ owner: 'a' });
  assert.equal(wakeCalls.length, 1, 'the parked non-lane target is woken exactly once');
  assert.deepEqual(wakeCalls[0], { id: target, opts: { source: 'program-event' } });
  assert.equal(calls.length, 0, 'nothing is typed before the wake finishes');
  assert.equal(first.gone, 0, 'a parked target is asleep, never target_gone');
  assert.equal(first.pending, 1);
  let row = eventRows(w.db).find((r) => r.kind === 'session.ask');
  assert.equal(row.state, 'pending');
  assert.equal(row.last_error, 'waking');
  assert.equal(eventRows(w.db).filter((r) => r.kind === 'lane.unreachable').length, 0, 'a non-lane target sends no lane notice');

  // The wake finished: the target is live and idle.
  sessions[target] = liveSession(target);
  clock.t = row.next_retry_at_ms;
  const second = await router.drainOnce({ owner: 'a' });
  assert.equal(second.delivered, 1, 'the held ask is delivered on the tick after the wake');
  assert.equal(calls.length, 1);
  row = eventRows(w.db).find((r) => r.kind === 'session.ask');
  assert.equal(row.state, 'delivered');
  const ask = w.db.prepare('SELECT * FROM session_asks WHERE id = ?').get(askId);
  assert.equal(ask.state, 'delivered', 'sessionAskMarkDelivered moved the ask row');
  assert.equal(ask.ask_event_id, row.id);
});

test('A: a session.reply to a PARKED non-lane asker is woken and held "waking" too', async () => {
  const w = world();
  const clock = fakeClock();
  const asker = 'sess-asker';
  const sessions = { [asker]: parkedSession(asker) };
  const { router, wakeCalls } = laneRouter({
    db: w.db, mutate: w.mutate, clock, sessions,
    sessionAlive: (id) => Boolean(sessions[id]) && Boolean(sessions[id].ptyProcess),
  });
  enqueueAskEvent(w, 'ask_reply_1', asker, 'session.reply', { state: 'answered', answer: 'yes' });

  const first = await router.drainOnce({ owner: 'a' });
  assert.equal(wakeCalls.length, 1, 'the parked asker is woken');
  assert.equal(first.pending, 1);
  const row = eventRows(w.db).find((r) => r.kind === 'session.reply');
  assert.equal(row.state, 'pending');
  assert.equal(row.last_error, 'waking');
});

test('A: a parked non-lane target with only NON-ask rows is not woken (unchanged)', async () => {
  const w = world();
  const clock = fakeClock();
  const target = 'sess-plain';
  const sessions = { [target]: parkedSession(target) };
  const { router, wakeCalls } = laneRouter({
    db: w.db, mutate: w.mutate, clock, sessions,
    sessionAlive: (id) => Boolean(sessions[id]) && Boolean(sessions[id].ptyProcess),
  });
  w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: target, kind: 'lane.message',
    payloadJson: '{"text":"go"}', nextRetryAtMs: 0, createdAtMs: 0,
  });
  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(wakeCalls.length, 0, 'a non-ask row never spends a wake');
  // Unchanged: the parked placeholder is not "alive", so the row settles gone with a closed-set reason — exactly
  // what this target did before the ask branch existed.
  assert.equal(summary.gone, 1);
  assert.equal(eventRows(w.db)[0].last_error, 'not_current_addressee'); // A lane.message to a non-lane session is no longer addressed
});

test('A+C: after LANE_WAKE_MAX wakes the ask settles, and the asker gets ONE session.reply "target_unreachable:wake_exhausted:3/60m"', async () => {
  const w = world();
  const clock = fakeClock();
  const target = 'sess-plain';
  const askId = makeAsk(w, target);
  const sessions = { [target]: parkedSession(target) };
  const wakeCalls = [];
  const { router } = laneRouter({
    db: w.db, mutate: w.mutate, clock, sessions,
    wakeSession: async (id, opts) => { wakeCalls.push({ id, opts }); return false; },
  });
  enqueueAskEvent(w, askId, target);
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const summary = await router.drainOnce({ owner: 'a' });
    assert.equal(summary.pending, 1, `attempt ${attempt} holds the row while the budget lasts`);
    assert.equal(summary.gone, 0, `attempt ${attempt} never settles gone inside the budget`);
    clock.t = eventRows(w.db).find((r) => r.kind === 'session.ask').next_retry_at_ms;
  }
  assert.equal(wakeCalls.length, 3, 'three wakes were spent');
  const fourth = await router.drainOnce({ owner: 'a' });
  assert.equal(wakeCalls.length, 3, 'the 4th need makes no call');
  assert.equal(fourth.gone, 1);
  const askRow = eventRows(w.db).find((r) => r.kind === 'session.ask');
  assert.equal(askRow.state, 'target_gone');
  assert.equal(askRow.last_error, 'wake_exhausted:3/60m');

  const ask = w.db.prepare('SELECT * FROM session_asks WHERE id = ?').get(askId);
  assert.equal(ask.state, 'unanswered', 'the ask settles when its delivery is given up on');
  assert.equal(ask.answer, null, 'no answer is invented');
  const replies = eventRows(w.db).filter((r) => r.kind === 'session.reply');
  assert.equal(replies.length, 1, 'exactly one notice to the asker');
  assert.equal(replies[0].target_ctm_session_id, 'sess-asker');
  assert.deepEqual(JSON.parse(replies[0].payload_json), {
    ask_id: askId, from: target, from_title: target, state: 'unanswered', answer: null,
    reason: 'target_unreachable:wake_exhausted:3/60m',
  });
});

test('C: a session.ask to a GONE target settles unanswered with reason "target_unreachable:exited"', async () => {
  const w = world();
  const clock = fakeClock();
  const target = 'sess-plain';
  const askId = makeAsk(w, target);
  const sessions = { [target]: { id: target, status: 'exited' } };
  const { router, wakeCalls } = laneRouter({
    db: w.db, mutate: w.mutate, clock, sessions, sessionAlive: () => false,
  });
  enqueueAskEvent(w, askId, target);

  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(summary.gone, 1);
  assert.equal(wakeCalls.length, 0, 'an exited session is not a wake candidate');
  const askRow = eventRows(w.db).find((r) => r.kind === 'session.ask');
  assert.equal(askRow.last_error, 'exited');
  assert.equal(w.db.prepare('SELECT * FROM session_asks WHERE id = ?').get(askId).state, 'unanswered');
  const reply = eventRows(w.db).find((r) => r.kind === 'session.reply');
  assert.deepEqual(JSON.parse(reply.payload_json), {
    ask_id: askId, from: target, from_title: target, state: 'unanswered', answer: null,
    reason: 'target_unreachable:exited',
  });
});

test('C: a session.reply line carries reason="…" when present and is byte-identical when absent', () => {
  assert.equal(
    eventLine({ kind: 'session.reply', payload: { ask_id: 'ask_x', from: 'sess-b', from_title: 'B', state: 'unanswered', answer: null, reason: 'target_unreachable:exited' } }),
    // A reply is the readable multi-line block, header first.
    '── 1/1 · reply from "B" to your ask ask_x (unanswered) ──\n<session-reply id="ask_x" from="B" state="unanswered" reason="target_unreachable:exited">\n\n</session-reply>',
  );
  assert.equal(
    eventLine({ kind: 'session.reply', payload: { ask_id: 'ask_x', from: 'sess-b', from_title: 'B', state: 'answered', answer: 'yes' } }),
    '── 1/1 · reply from "B" to your ask ask_x (answered) ──\n<session-reply id="ask_x" from="B" state="answered">\nyes\n</session-reply>',
  );
});

// --- the receive-side family note -----------------------------------------------------------------

/** This build's own tool prefix, the other family's, and one registered tool name in both spellings —
 *  all READ FROM THE BRAND HELPERS, never spelt here (see the file header note). */
const OWN_PREFIX = String(PRODUCT_TOOL_PREFIX);
const OTHER_PREFIX = familySpellings(OWN_PREFIX).find((spelling) => spelling !== OWN_PREFIX);
const TOOL_PAIRS = (brand.LEGACY && Array.isArray(brand.LEGACY.mcpToolNames) ? brand.LEGACY.mcpToolNames : [])
  .map((name) => {
    const variants = familySpellings(name);
    if (variants.length < 2) return null;
    const own = variants.find((variant) => variant.startsWith(OWN_PREFIX));
    const other = variants.find((variant) => variant !== own);
    return own && other ? { own, other } : null;
  })
  .filter(Boolean);
const NOTE_LEAD = 'Note added by this machine: the sender runs a different build family.';

test('a peer delivery naming the other family\'s tool arrives with the note; a local row does not', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const machineB = buildMachine({ instanceId: INST_B }).session(TL);
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  seedHome(machineA);
  await joinOnB(machineB, transport);
  machineB.sql('DELETE FROM program_events');

  const pair = TOOL_PAIRS[0];
  assert.ok(pair && pair.other, 'this test needs a registered tool name with two family spellings');
  const text = `Run ${pair.other} to pick the lane up.`;
  const delivered = await sendToMachine({
    machineInstanceId: INST_B,
    callerSessionId: EM,
    op: 'program.deliver',
    args: { delivery_id: `${INST_A}:deliver:note-1`, target: TL, program_id: PROGRAM, text },
  }, { hubBridgeBox: transport.boxFor(INST_A) });
  assert.deepEqual(delivered.result, { accepted: true });

  // B — the receiving machine — appended ONE line to the text it was handed, and changed nothing else.
  const noted = `${text}\n${NOTE_LEAD} A tool it calls ${pair.other} is ${pair.own} here.`;
  const relays = relayRows(machineB);
  assert.equal(relays.length, 1, 'one program.relay row on B');
  const payload = JSON.parse(relays[0].payload_json);
  assert.equal(payload.text, noted, 'the home\'s text plus the one note line');
  assert.equal(payload.clientMessageId, `${INST_A}:deliver:note-1`);

  // …and B's own drain hands that text to the TL, verbatim (the note is part of what arrived).
  const memberSummary = await memberRouter(machineB, transport).drainOnce();
  assert.equal(memberSummary.delivered, 1);
  assert.equal(machineB.localSubmits[0].text, noted);

  // A LOCAL producer's `program.relay` row (lib/ctm-plugin-session-reload.js:374 writes this shape —
  // no op is involved) is byte-identical even when it names the other family's tool: the note is an
  // OP-boundary rule, never a rule about the row kind.
  const localPayload = JSON.stringify({ text: `${pair.other} is all over this local text`, clientMessageId: 'local-1' });
  const localId = machineB.mutate('programEventEnqueue', {
    programId: PROGRAM, targetCtmSessionId: TL, kind: 'program.relay', payloadJson: localPayload,
    nextRetryAtMs: machineB.now(), createdAtMs: machineB.now(),
  }).id;
  assert.equal(eventRow(machineB, localId).payload_json, localPayload, 'the local row is byte-identical');
});

test('a lane brief crosses with the note too; an own-family brief crosses untouched', async () => {
  const machineA = buildMachine({ instanceId: INST_A });
  const TL2 = 'sess-tl2';
  const machineB = buildMachine({ instanceId: INST_B }).session(TL).session(TL2);
  const transport = buildTransport({ machines: new Map([[INST_A, machineA], [INST_B, machineB]]) });
  seedHome(machineA);
  const pair = TOOL_PAIRS[0];
  const join = (deliveryId, briefText, target = TL) => sendToMachine({
    machineInstanceId: INST_B,
    callerSessionId: EM,
    op: 'program.join',
    args: {
      delivery_id: deliveryId,
      program_id: PROGRAM,
      ticket_id: TICKET,
      target,
      lane_slug: 'lane-x',
      label: 'prog-pool',
      charter_repos: ['/repo/a'],
      brief_text: briefText,
      home_instance_id: INST_A,
      member_revision: 1,
    },
  }, { hubBridgeBox: transport.boxFor(INST_A) });

  const notedBrief = `# Lane brief\n\nRun ${pair.other} first.\n`;
  assert.equal((await join(`${INST_A}:join:note-a`, notedBrief)).result.joined, true);
  assert.equal(
    JSON.parse(relayRows(machineB)[0].payload_json).text,
    `${notedBrief}${NOTE_LEAD} A tool it calls ${pair.other} is ${pair.own} here.`,
    'the trailing newline is kept and the note follows it',
  );

  // The OWN spelling names a tool this machine HAS: nothing is appended, byte for byte. A second
  // session is joined, because one session is one lane on ONE machine (the first join claimed TL).
  machineB.sql('DELETE FROM program_events');
  const ownBrief = `# Lane brief\n\nRun ${pair.own} first.\n`;
  assert.equal((await join(`${INST_A}:join:note-b`, ownBrief, TL2)).result.joined, true);
  assert.equal(JSON.parse(relayRows(machineB)[0].payload_json).text, ownBrief, 'an own-family brief is untouched');

  // The boundary itself: a payload with nothing to note is returned as the SAME object (never copied,
  // never mutated), and the sender's machine rides only a payload that got a note.
  const untouched = { delivery_id: 'd-3', target: TL, entries: [1, 2], text: `call ${pair.own} please` };
  assert.equal(notePeerPayload(untouched, { machineInstanceId: INST_A }), untouched, 'the same object, uncopied');
  assert.equal(untouched.from_machine_instance_id, undefined, 'the caller\'s payload is never mutated');
  const noted = notePeerPayload({ delivery_id: 'd-4', target: TL, text: `call ${pair.other} please` }, { machineInstanceId: INST_A });
  assert.equal(noted.from_machine_instance_id, INST_A, 'the machine that rendered the text travels with it');
});
