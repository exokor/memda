'use strict';

// @test-inputs: ../lib/program/session-asks.js ../lib/program/session-ask-peer.js ../lib/program/peer-handlers.js ../lib/program/peer-transport.js ../lib/program/program-op-names.js ../lib/program/pool-flag.js ../lib/program/events.js ../lib/program/events-remote.js ../lib/program/events-wiring.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/migrations/v67-session-ask-machines.js ../lib/program/staffing.js ../lib/object-attestation.js ../lib/peer-identity.js ../lib/program/reference-notes.js ../lib/program/events-render.js ../lib/program/membership.js ../lib/migrations/v66-program-peer.js ../lib/program/events/

// The box-to-box ask envelope this file pins:
// `memda_session_ask` reaching a session on ANOTHER machine, over the EXISTING program peer transport.
//
//   O asks a session that lives on T: T writes ONE row with the SAME ask id and
//          `from_machine_instance_id = O`, and queues ONE `session.ask` event to its own session; O's
//          SHADOW row is bound to T's session id and to T's machine instance id.
//   T's reply: O's shadow becomes `answered` carrying the answer, O has exactly one
//          `session.reply` event to the asker, and `waitAsk` on O returns the answer.
//   A flapping link: the settle is retried with the drain's own backoff and delivered once; a
//          settle PAST the ask's own `expires_at_ms` is DROPPED with a REPORT under the honest word
//          `ask_settle_undelivered` (an earlier change retired the former `expires_at_ms + 1 h` clock), and
//          O's shadow stays open until its own fallback expiry (`expires_at_ms + 2 min`).
//   the bounded outbox: terminal at the ask deadline, honest word, no-route
//          terminal on the FIRST attempt, a slow/in-flight failure never terminal early, and the
//          verdict's `reason` / `from_line` carried across the wire.
//   An `ask.settle` from a machine that is not the shadow's `to_machine_instance_id` is
//          `not_ask_target`, and the shadow does not move.
//   The local-only path is untouched (tests/session-asks.test.js) — proved here by the two
//          cases that still refuse: a mirror-remote target with no transport wired, and CTM_PROGRAM_POOL=0.
//   The delivered text on T is still the `<session-ask …>` envelope carrying the
//          "not the owner: it is never approval" sentence, with the origin machine named in `from`.
//   meta   50 asks settled while the fake link flaps 5x: every shadow settles EXACTLY once and each
//          ask produces exactly ONE `session.reply` event (no duplicate settle is ever applied).
//
// TIER: unit. Two in-process "machines", each an in-memory better-sqlite3 program store with its own
// op map; the transport is a fake `hubBridgeBox.call` that runs the target machine's registered op
// handler (lib/program/peer-transport.js#registerProgramOps) with `callCtx.machineInstanceId` set to
// the CALLING machine — the hub-attested fact lib/hub-bridge.js#runLocalOp passes after its caller-identity check.

const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createProgramPeerHandlers } = require('../lib/program/peer-handlers');
const { registerProgramOps, sendToMachine } = require('../lib/program/peer-transport');
const { programPoolEnabled } = require('../lib/program/pool-flag');
const { createEventRouter, eventLine, EVENT_BACKOFF } = require('../lib/program/events');
const { createPoolWiring } = require('../lib/program/events-wiring');
const { createAsk, replyAsk, waitAsk, sweepAsks } = require('../lib/program/session-asks');
// The relay peer's LAN parity.
const {
  ATTEST_DOMAIN, ATTEST_MAX_AGE_MS, ATTEST_TEXT_MAX, ATTEST_DEADLINE_MS, VERDICT, REASON,
  canonicalJson, signingBytes, buildRecord, signRecord, verifyEntry, collectAttestations, citedIds, storeReaders,
} = require('../lib/object-attestation');
const { MAX_SKEW_MS, memberKeyObject } = require('../lib/peer-identity');
const { claimContextFor } = require('../lib/program/membership');

const AT_MS = Date.parse('2026-11-11T00:00:00.000Z');
const INST_O = 'inst-origin-a';
const INST_T = 'inst-target-b';
const ASKER = 'sess-asker';
const TARGET = 'sess-target';
const LOCAL = 'sess-local';

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

function openStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  return { db, store };
}

/**
 * ONE machine's member key pair, minted in-process. Production reads it from
 * `<dataDir>/peer-identity/member-ed25519.pem` (lib/peer-identity.js#loadMemberIdentity); three
 * machines in one process need three keys, which is exactly the `deps.identity` seam
 * lib/program/peer-handlers.js#objectAttestHandler already carries.
 */
function newMemberIdentity() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return { privateKey, publicKey, memberKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
}

/**
 * ONE machine: its program store, its own local sessions, its own clock, its own member KEY, and the op
 * handlers it registered (so `transport` can run them exactly as lib/hub-bridge.js#runLocalOp does).
 */
function buildMachine({ instanceId, displayNameFor = () => '', identity = newMemberIdentity(), pinnedKeys = {} } = {}) {
  const { db, store } = openStore();
  const ops = new Map();
  const sessions = new Map();
  let clock = AT_MS;
  const machine = {
    instanceId,
    identity,
    db,
    store,
    ops,
    sessions,
    submits: [],
    registerOp: (name, def) => ops.set(String(name), def),
    listOps: () => Array.from(ops.keys()),
    now: () => clock,
    advance: (ms) => { clock += ms; },
    mutate: (op, args) => store.mutate(op, args),
    setClock: (ms) => { clock = Number(ms); },
    /** The key THIS machine pins for another (lib/program/peer-handlers.js#memberKeyFor). */
    memberKeyFor: (id) => String(pinnedKeys[String(id)] || ''),
    pin: (id, memberKey) => { pinnedKeys[String(id)] = memberKey; return machine; },
    session: (id, extra = {}) => {
      sessions.set(String(id), { id: String(id), status: 'active', ...extra });
      return machine;
    },
    rows: (sql, ...params) => db.prepare(sql).all(...params),
    row: (sql, ...params) => db.prepare(sql).get(...params),
  };
  const handlers = createProgramPeerHandlers({
    db,
    mutate: (op, args) => store.mutate(op, args),
    getSession: (id) => sessions.get(String(id)) || null,
    listSessions: () => Array.from(sessions.values()),
    selfInstanceId: () => instanceId,
    machineDisplayName: (id) => displayNameFor(String(id)),
    memberKeyFor: (id) => machine.memberKeyFor(id),
    identity,
    now: () => clock,
  });
  registerProgramOps(machine, { handlers });
  return machine;
}

/**
 * The fake hub lane. `boxFor(fromInstanceId).call(request)` runs `request.op` on `request.machine`
 * and passes the CALLER's machine as `callCtx.machineInstanceId` (lib/hub-bridge.js:350-358).
 * `flap(op, n)` makes the next n calls of that op answer `hub_unreachable` — which
 * lib/program/peer-transport.js#PEER_ERROR_MAP maps to `machine_unreachable`: an "unknown", which
 * must never settle anything.
 */
function buildTransport({ machines }) {
  const calls = [];
  const boxes = new Map();
  const flaps = new Map();
  const route = async (fromInstanceId, request) => {
    calls.push({ from: fromInstanceId, op: String(request.op), machine: String(request.machine), args: request.args, deadlineMs: request.deadlineMs });
    const flapped = Number(flaps.get(String(request.op)) || 0);
    if (flapped > 0) {
      flaps.set(String(request.op), flapped - 1);
      return { ok: false, error: { code: 'hub_unreachable', message: 'link flapped' } };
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
  return {
    boxFor,
    calls,
    flap: (op, times) => flaps.set(String(op), Number(times) || 0),
    ops: (name) => calls.filter((call) => call.op === String(name)),
  };
}

/** The ask core's deps for one machine — the same readers lib/api/session-asks.js#askDeps wires. */
function askDepsFor(machine, transport, { remoteMachineOf = () => '', sent = null } = {}) {
  return {
    mutate: (op, args) => machine.mutate(op, args),
    db: machine.db,
    now: () => machine.now(),
    sessionExists: (id) => machine.sessions.has(String(id)),
    sessionTitle: (id) => {
      const session = machine.sessions.get(String(id));
      return session ? String(session.title || '') : null;
    },
    sessionsByTitle: () => [],
    sessionIsRemote: () => false,
    sessionIsWorker: () => false,
    remoteMachineOf,
    // The seams lib/program/session-asks.js#attestationDeps reads for a stapling pass —
    // the record/sign primitive + its store readers, this machine's own instance id, and the key that
    // signs a record (the same four lib/api/session-asks.js#askDeps binds in production). `sent`
    // records the request objects so a test can read the exact `ask.deliver` args.
    collectAttestations,
    storeReaders,
    selfInstanceId: () => machine.instanceId,
    identity: machine.identity,
    sendToMachine: (req) => {
      if (Array.isArray(sent)) sent.push(req);
      return sendToMachine(req, { hubBridgeBox: transport.boxFor(machine.instanceId) });
    },
  };
}

/**
 * The reply leg's stapler, built the way lib/program/events-wiring.js#startProgramEvents
 * builds it — this drain's own handle, mutation, identity and transport, plus the caller's own program
 * claim as the home reader. The ASK leg is exercised through lib/program/session-asks.js#attestationDeps
 * (askDepsFor above); this helper exists because `routerFor` composes the router directly rather than
 * through startProgramEvents.
 */
function collectFor(machine, transport) {
  const handle = () => machine.db;
  return (text, info) => collectAttestations(text, info, {
    readers: storeReaders({ db: handle, store: machine.store.mutate, now: () => machine.now() }),
    selfInstanceId: () => machine.instanceId,
    identity: machine.identity,
    claimHomeFor: (ctmSessionId) => {
      const claim = claimContextFor(handle(), String(ctmSessionId));
      return claim ? claim.home : '';
    },
    sendToMachine: (req) => sendToMachine(req, { hubBridgeBox: transport.boxFor(machine.instanceId) }),
    now: () => machine.now(),
  });
}

/** One machine's drain, wired EXACTLY as lib/program/events-wiring.js#startProgramEvents wires it. */
function routerFor(machine, transport) {
  const pool = createPoolWiring({
    db: () => machine.db,
    poolEnabled: () => programPoolEnabled(),
    isLocalAlive: (id) => machine.sessions.has(String(id)),
    isLocalIdle: () => true,
    localSubmit: (req) => {
      machine.submits.push(req);
      return { ok: true };
    },
    sendToMachine: (req) => sendToMachine(req, { hubBridgeBox: transport.boxFor(machine.instanceId) }),
    selfInstanceId: () => machine.instanceId,
  });
  // The reply leg's stapler, wired beside `sendToMachine` as startProgramEvents
  // wires it.
  return createEventRouter({
    store: machine.mutate,
    db: () => machine.db,
    ...pool,
    collectAttestations: collectFor(machine, transport),
    now: () => machine.now(),
  });
}

/**
 * One machine's drain with the peer transport REPLACED by an exact answer —
 * the one lever that can produce a NAMED transport refusal without a hub. Everything else is wired as
 * `routerFor` wires it.
 */
function routerWithSend(machine, sendToMachine) {
  const pool = createPoolWiring({
    db: () => machine.db,
    poolEnabled: () => true,
    isLocalAlive: (id) => machine.sessions.has(String(id)),
    isLocalIdle: () => true,
    localSubmit: (req) => {
      machine.submits.push(req);
      return { ok: true };
    },
    sendToMachine,
    selfInstanceId: () => machine.instanceId,
  });
  return createEventRouter({ store: machine.mutate, db: () => machine.db, ...pool, now: () => machine.now() });
}

/** The `ask.settle` outbox row a verdict writes (lib/program/session-asks.js#enqueueAskSettleOutbox). */
function enqueueSettle(machine, payload = {}) {
  const row = machine.mutate('programEventEnqueue', {
    programId: 'session-asks',
    targetCtmSessionId: ASKER,
    kind: 'ask.settle',
    payloadJson: JSON.stringify({
      ask_id: 'ask_wp3',
      state: 'answered',
      answer: 'green',
      from_title: 'target-title',
      machine_instance_id: INST_O,
      ...payload,
    }),
    nextRetryAtMs: machine.now(),
    createdAtMs: machine.now(),
  });
  return Number(row && row.id);
}

const settleRow = (machine, id) => machine.row('SELECT * FROM program_events WHERE id = ?', Number(id));

/** The two-machine world every test in this file starts from. */
function world({ displayNameFor = () => '' } = {}) {
  const O = buildMachine({ instanceId: INST_O, displayNameFor });
  const T = buildMachine({ instanceId: INST_T, displayNameFor });
  O.session(ASKER, { title: 'asker-title' }).session(LOCAL, { title: 'local-title' });
  T.session(TARGET, { title: 'target-title' });
  const transport = buildTransport({ machines: new Map([[INST_O, O], [INST_T, T]]) });
  const oDeps = askDepsFor(O, transport, {
    remoteMachineOf: (to) => (String(to) === TARGET ? INST_T : ''),
  });
  const tDeps = askDepsFor(T, transport);
  return { O, T, transport, oDeps, tDeps };
}

function askRows(machine) {
  return machine.rows('SELECT * FROM session_asks ORDER BY rowid ASC');
}

function eventsOf(machine, kind) {
  return machine.rows('SELECT * FROM program_events WHERE kind = ? ORDER BY id ASC', String(kind))
    .map((row) => ({ ...row, payload: JSON.parse(row.payload_json) }));
}

// --- One delivered ask, two rows, one binding ----------------------------------------------

test('an ask for a session on another machine creates the row THERE and binds a shadow row HERE', async () => {
  const w = world();
  const created = await createAsk({ callerSessionId: ASKER, to: TARGET, question: 'is the gate green?' }, w.oDeps);

  assert.match(String(created.ask_id), /^ask_[0-9a-f]{16}$/);
  assert.equal(created.state, 'delivered');  // An accepted remote ask reads delivered at the origin
  assert.deepEqual(created.to, { ctm_session_id: TARGET, title: 'target-title', machine: INST_T });

  // T: ONE row, the SAME id, stamped with the ORIGIN machine, and ONE local session.ask event.
  const targetRows = askRows(w.T);
  assert.equal(targetRows.length, 1, 'exactly one ask row on the target machine');
  assert.equal(targetRows[0].id, created.ask_id, 'the target writes the SAME ask id (the shadow key)');
  assert.equal(targetRows[0].from_ctm_session_id, ASKER);
  assert.equal(targetRows[0].to_ctm_session_id, TARGET);
  assert.equal(targetRows[0].from_machine_instance_id, INST_O, 'the hub-attested ORIGIN machine');
  assert.equal(targetRows[0].to_machine_instance_id, null, 'T holds its own row; it is not a shadow');
  assert.equal(targetRows[0].state, 'queued');

  const targetEvents = eventsOf(w.T, 'session.ask');
  assert.equal(targetEvents.length, 1, 'one delivery event, on the machine that owns the session');
  assert.equal(targetEvents[0].target_ctm_session_id, TARGET);
  assert.equal(targetEvents[0].payload.ask_id, created.ask_id);
  assert.equal(targetEvents[0].payload.from, ASKER);

  // O: the SHADOW — same id, bound to T's session id and T's machine.
  const shadow = askRows(w.O);
  assert.equal(shadow.length, 1, 'exactly one shadow row on the origin machine');
  assert.equal(shadow[0].id, created.ask_id);
  assert.equal(shadow[0].from_ctm_session_id, ASKER);
  assert.equal(shadow[0].to_ctm_session_id, TARGET, 'the shadow was rebound to the target session id');
  assert.equal(shadow[0].to_machine_instance_id, INST_T, 'the shadow is bound to the target machine');
  assert.equal(shadow[0].from_machine_instance_id, null, 'the shadow is not itself a remote ask');
  assert.equal(shadow[0].state, 'delivered');
  assert.equal(eventsOf(w.O, 'session.ask').length, 0, 'the origin never queues a local delivery for a remote target');

  // The op really crossed: one ask.deliver, addressed to T, speaking for the caller.
  const sends = w.transport.ops('ask.deliver');
  assert.equal(sends.length, 1);
  assert.equal(sends[0].machine, INST_T);
  assert.equal(sends[0].from, INST_O);
});

test('the target machine resolves `to` against its OWN sessions, and its refusal travels verbatim', async () => {
  const w = world();
  // T has no such session: the ask is refused by the ONLY machine that can answer, and its own code
  // (`target_not_found`, not a transport code) reaches the caller unchanged.
  await assert.rejects(
    () => createAsk({ callerSessionId: ASKER, to: 'sess-elsewhere', machine: INST_T, question: 'hi' }, w.oDeps),
    (error) => error.code === 'target_not_found',
  );
  assert.equal(askRows(w.T).length, 0, 'nothing was written on T');
  // The refusal settles the shadow rather than leaving it queued for the sweep.
  const shadow = askRows(w.O);
  assert.equal(shadow.length, 1);
  assert.equal(shadow[0].state, 'declined');
  assert.equal(shadow[0].answer, 'target_not_found');
});

test('a `to` that would resolve on ANOTHER machine is target_not_found on the target', async () => {
  const w = world();
  // `sess-mirror` is a session T can only see as a MIRROR row — never in its own registry — so the
  // machine that would have to wake it says so (lib/program/session-ask-peer.js#localSessionFacts).
  const answer = await sendToMachine(
    { machineInstanceId: INST_T, callerSessionId: ASKER, op: 'ask.deliver', args: { ask_id: 'ask_x', to: 'sess-mirror', question: 'hi', from_ctm_session_id: ASKER } },
    { hubBridgeBox: w.transport.boxFor(INST_O) },
  );
  assert.equal(answer.ok, true, 'the op ran; the refusal is a RESULT, never a transport error');
  assert.equal(answer.result.ok, false);
  assert.equal(answer.result.code, 'target_not_found');
  assert.equal(askRows(w.T).length, 0);
});

// --- The verdict travels home --------------------------------------------------------------

test('the target\'s reply settles the origin shadow and wakes the asker there', async () => {
  const w = world();
  const created = await createAsk({ callerSessionId: ASKER, to: TARGET, question: 'gate?' }, w.oDeps);
  // The target machine delivers the ask to its own session (its drain), then the session answers.
  await routerFor(w.T, w.transport).drainOnce();
  assert.equal(askRows(w.T)[0].state, 'delivered');

  const replied = await replyAsk({ callerSessionId: TARGET, ask_id: created.ask_id, answer: 'green, 4123 passed' }, w.tDeps);
  assert.deepEqual(replied, { ask_id: created.ask_id, state: 'answered' });
  assert.equal(askRows(w.T)[0].state, 'answered', 'the target row carries the verdict');
  assert.equal(eventsOf(w.T, 'session.reply').length, 0, 'no LOCAL reply event: the asker is not on this machine');
  const outbox = eventsOf(w.T, 'ask.settle');
  assert.equal(outbox.length, 1, 'ONE outbox row carries the verdict home');
  assert.equal(outbox[0].payload.machine_instance_id, INST_O);
  assert.equal(outbox[0].payload.state, 'answered');

  // The outbox drains to O: the op reaches the shadow and the asker is woken locally, unchanged.
  await routerFor(w.T, w.transport).drainOnce();
  const shadow = askRows(w.O);
  assert.equal(shadow[0].state, 'answered');
  assert.equal(shadow[0].answer, 'green, 4123 passed');
  const local = eventsOf(w.O, 'session.reply');
  assert.equal(local.length, 1, 'exactly one local session.reply to the asker');
  assert.equal(local[0].target_ctm_session_id, ASKER);
  assert.equal(local[0].payload.ask_id, created.ask_id);
  assert.equal(local[0].payload.state, 'answered');
  assert.equal(local[0].payload.answer, 'green, 4123 passed');
  assert.equal(shadow[0].reply_event_id, local[0].id, 'the shadow names the reply event it produced');

  const waited = await waitAsk({ callerSessionId: ASKER, ask_id: created.ask_id, timeout_ms: 60_000 }, w.oDeps);
  assert.equal(waited.ask_id, created.ask_id);
  assert.equal(waited.state, 'answered');
  assert.equal(waited.answer, 'green, 4123 passed');
  // The read surface also names the machine the TARGET runs
  // on — this row is the origin's shadow, so it is a cross-machine ask — and WHY it ended; a real
  // answer carries no failure reason.
  assert.deepEqual(waited.delivery, { machine: shadow[0].to_machine_instance_id, state: 'settled', reason: null });
});

test('an `ask.settle` from the wrong machine is not_ask_target and the shadow does not move', async () => {
  const w = world();
  const created = await createAsk({ callerSessionId: ASKER, to: TARGET, question: 'gate?' }, w.oDeps);
  const impostor = buildMachine({ instanceId: 'inst-impostor-c' });
  const answer = await sendToMachine(
    { machineInstanceId: INST_O, callerSessionId: TARGET, op: 'ask.settle', args: { ask_id: created.ask_id, state: 'answered', answer: 'trust me' } },
    { hubBridgeBox: w.transport.boxFor(impostor.instanceId) },
  );
  assert.equal(answer.ok, true);
  assert.equal(answer.result.ok, false);
  assert.equal(answer.result.code, 'not_ask_target');
  const shadow = askRows(w.O);
  assert.equal(shadow[0].state, 'delivered', 'the shadow is untouched');
  assert.equal(shadow[0].answer, null);
  assert.equal(eventsOf(w.O, 'session.reply').length, 0, 'and no reply event was invented');
});

test('a second `ask.settle` for a settled shadow is idempotent', async () => {
  const w = world();
  const created = await createAsk({ callerSessionId: ASKER, to: TARGET, question: 'gate?' }, w.oDeps);
  await replyAsk({ callerSessionId: TARGET, ask_id: created.ask_id, answer: 'yes' }, w.tDeps);
  await routerFor(w.T, w.transport).drainOnce();
  assert.equal(askRows(w.O)[0].state, 'answered');
  // The target re-sends the SAME verdict: the origin answers duplicate and writes nothing new.
  const again = await sendToMachine(
    { machineInstanceId: INST_O, callerSessionId: TARGET, op: 'ask.settle', args: { ask_id: created.ask_id, state: 'answered', answer: 'yes' } },
    { hubBridgeBox: w.transport.boxFor(INST_T) },
  );
  assert.equal(again.result.ok, true);
  assert.equal(again.result.duplicate, true);
  assert.equal(eventsOf(w.O, 'session.reply').length, 1, 'still exactly one reply event');
});

// --- A flapping link, and the lost-target fallback -----------------------------------------

test('the settle is retried with the drain backoff and applied exactly once, then delivered', async () => {
  const w = world();
  const created = await createAsk({ callerSessionId: ASKER, to: TARGET, question: 'gate?' }, w.oDeps);
  await replyAsk({ callerSessionId: TARGET, ask_id: created.ask_id, answer: 'green' }, w.tDeps);

  // Two failures are UNKNOWN, never a verdict — the row stays pending with a growing retry clock.
  w.transport.flap('ask.settle', 2);
  const router = routerFor(w.T, w.transport);
  await router.drainOnce();
  assert.equal(askRows(w.O)[0].state, 'delivered', 'a failed delivery settles nothing at the origin');
  assert.equal(w.transport.ops('ask.settle').length, 1);
  w.T.advance(EVENT_BACKOFF.maxMs);
  await router.drainOnce();
  assert.equal(askRows(w.O)[0].state, 'delivered');
  assert.equal(w.transport.ops('ask.settle').length, 2);

  w.T.advance(EVENT_BACKOFF.maxMs);
  await router.drainOnce();
  assert.equal(w.transport.ops('ask.settle').length, 3);
  assert.equal(askRows(w.O)[0].state, 'answered', 'the third attempt lands');
  assert.equal(askRows(w.O)[0].answer, 'green');
  assert.equal(eventsOf(w.O, 'session.reply').length, 1, 'and it produced exactly one reply event');

  // A fourth drain has nothing left to send: the outbox row is terminal.
  w.T.advance(EVENT_BACKOFF.maxMs);
  await router.drainOnce();
  assert.equal(w.transport.ops('ask.settle').length, 3);
  assert.equal(eventsOf(w.O, 'session.reply').length, 1);
});

test('a settle past the ask deadline is dropped with a REPORT under the honest word, and the origin expires the shadow itself', async () => {
  const w = world();
  const created = await createAsk({ callerSessionId: ASKER, to: TARGET, question: 'gate?', expires_in_min: 1 }, w.oDeps);
  await replyAsk({ callerSessionId: TARGET, ask_id: created.ask_id, answer: 'green' }, w.tDeps);

  // The link is down past the ask's OWN deadline (`expires_at_ms`): the row is DROPPED (reported),
  // never retried forever — an earlier change retired the extra hour this used to wait.
  const reported = [];
  const realError = console.error;
  console.error = (...args) => reported.push(args.map(String).join(' '));
  try {
    w.transport.flap('ask.settle', 1);
    const router = routerFor(w.T, w.transport);
    await router.drainOnce();
    assert.equal(eventsOf(w.T, 'ask.settle')[0].state, 'pending', 'a flapped link is UNKNOWN, never a verdict');
    w.T.advance(60_001); // past expires_at_ms (created + 1 min)
    await router.drainOnce();
  } finally {
    console.error = realError;
  }
  assert.ok(reported.some((line) => line.includes('ask.settle dropped past the ask deadline')), 'the drop is REPORTED');
  assert.ok(!reported.some((line) => line.includes('+1h')), 'the REPORT no longer claims expires+1h');
  assert.equal(w.transport.ops('ask.settle').length, 1, 'a dropped row is never re-sent');
  const dropped = eventsOf(w.T, 'ask.settle')[0];
  assert.equal(dropped.state, 'target_gone', 'the row is terminal');
  assert.equal(dropped.last_error, 'ask_settle_undelivered', 'the word says what actually happened');
  assert.equal(askRows(w.O)[0].state, 'delivered', 'the origin shadow stays open — the target owns expiry');

  // The fallback: the origin expires its own shadow at expires_at_ms + 2 min, and tells the asker.
  w.O.advance(180_001);
  assert.deepEqual(await sweepAsks(w.oDeps), { unanswered: 0, expired: 1 });
  assert.equal(askRows(w.O)[0].state, 'expired');
  const reply = eventsOf(w.O, 'session.reply');
  assert.equal(reply.length, 1);
  assert.equal(reply[0].payload.state, 'expired');
});

test('the origin never settles a shadow `unanswered`, whatever the local idle ledger says', async () => {
  const w = world();
  const created = await createAsk({ callerSessionId: ASKER, to: TARGET, question: 'gate?' }, w.oDeps);
  // The shadow is DELIVERED and its target session (which lives on T) reads "idle, turn ended" here —
  // the local rule would answer for a session this machine cannot see. That is forbidden exactly there.
  w.O.mutate('sessionAskMarkDelivered', { id: created.ask_id, deliveredAtMs: w.O.now() });
  w.O.advance(60_000);
  assert.deepEqual(await sweepAsks({ ...w.oDeps, idleSince: () => w.O.now() + 60_000 }), { unanswered: 0, expired: 0 });
  assert.equal(askRows(w.O)[0].state, 'delivered');
});

// =============================================================================================
// The `ask.settle`
// outbox is BOUNDED and its terminal reason is honest. Terminal at the ask's own `expires_at_ms`,
// still pending with the existing backoff inside it, attempts bounded over one TTL,
// a NO-ROUTE verdict terminal on the FIRST attempt, a slow/in-flight failure never
// terminal early, and `reason` / `from_line` carried into the op args.
// =============================================================================================

test('a settle inside the ask deadline re-pends with the existing backoff; past it, terminal under ask_settle_undelivered', async () => {
  const w = world();
  const id = enqueueSettle(w.T, { expires_at_ms: w.T.now() + 600_000 });
  let sends = 0;
  const router = routerWithSend(w.T, async () => {
    sends += 1;
    return { ok: false, code: 'machine_unreachable', message: 'link is down' };
  });

  // INSIDE the deadline a transport failure is UNKNOWN, never a verdict — the row re-pends on
  // the drain's own backoff and is tried again, exactly as before this change.
  await router.drainOnce();
  const first = settleRow(w.T, id);
  assert.equal(first.state, 'pending');
  assert.equal(first.last_error, 'machine_unreachable', 'the transport code, never the generic word');
  assert.equal(first.attempt_count, 1);
  assert.equal(Number(first.next_retry_at_ms), w.T.now() + EVENT_BACKOFF.firstMs, 'the existing backoff');
  w.T.advance(EVENT_BACKOFF.firstMs);
  await router.drainOnce();
  const second = settleRow(w.T, id);
  assert.equal(second.state, 'pending');
  assert.equal(second.attempt_count, 2, 'still retrying inside the deadline');
  assert.equal(sends, 2);

  // One millisecond past `expires_at_ms` the row is terminal — no third attempt, no `+1 h`.
  w.T.advance(600_000);
  const summary = await router.drainOnce();
  assert.equal(summary.gone, 1);
  assert.equal(sends, 2, 'the deadline drops the row instead of spending another attempt');
  const dropped = settleRow(w.T, id);
  assert.equal(dropped.state, 'target_gone');
  assert.equal(dropped.last_error, 'ask_settle_undelivered', 'the honest terminal word');

  // A later tick finds it terminal and writes nothing more.
  w.T.advance(EVENT_BACKOFF.maxMs * 4);
  await router.drainOnce();
  assert.equal(settleRow(w.T, id).state, 'target_gone');
  assert.equal(sends, 2);
});

test('over one TTL the row is retried a bounded number of times and never reaches four figures', async () => {
  const w = world();
  const TTL_MS = 30 * 60_000;
  const id = enqueueSettle(w.T, { expires_at_ms: w.T.now() + TTL_MS });
  let sends = 0;
  const router = routerWithSend(w.T, async () => {
    sends += 1;
    return { ok: false, code: 'machine_unreachable', message: 'asleep' };
  });

  // Drive the drain at its OWN cadence — jump the injected clock to the row's next retry instant — for
  // one whole TTL, and stop the moment the row goes terminal. No sleeps: the clock is injected.
  let ticks = 0;
  for (;;) {
    await router.drainOnce();
    ticks += 1;
    const row = settleRow(w.T, id);
    if (row.state !== 'pending' || ticks > 10_000) break;
    const next = Number(row.next_retry_at_ms || 0);
    w.T.advance(next > w.T.now() ? next - w.T.now() : EVENT_BACKOFF.firstMs);
  }

  const row = settleRow(w.T, id);
  assert.equal(row.state, 'target_gone', 'the TTL ends the row');
  assert.equal(row.last_error, 'ask_settle_undelivered');
  assert.ok(
    row.attempt_count <= Math.ceil(TTL_MS / 2000) + 1,
    `attempts bounded by ceil(TTL/2s)+1, got ${row.attempt_count}`,
  );
  assert.ok(sends < 100, `never the four-figure attempt counts measured in production, got ${sends}`);
  // One `attempt_count` per failed send, and the FINAL tick is the deadline branch — it sends nothing,
  // so the two numbers agree exactly. (34 here: 5 doublings to the 60 s cap, then one a minute.)
  assert.equal(row.attempt_count, sends, 'one attempt per claim, and the terminal tick sends nothing');
});

test('a no-route transport verdict is terminal after ONE attempt', async () => {
  const w = world();
  const id = enqueueSettle(w.T, { expires_at_ms: w.T.now() + 30 * 60_000 });
  const sent = [];
  const router = routerWithSend(w.T, async (req) => {
    sent.push(req);
    return { ok: false, code: 'program_pool_disabled', message: 'CTM_PROGRAM_POOL=0 on this machine' };
  });

  const summary = await router.drainOnce();
  assert.equal(summary.gone, 1);
  assert.equal(summary.pending, 0);
  const row = settleRow(w.T, id);
  assert.equal(row.state, 'target_gone', 'no route at all: terminal at once, never retried');
  assert.equal(row.last_error, 'ask_settle_undelivered');
  assert.equal(row.attempt_count, 0, 'the row never re-pended');
  assert.equal(sent.length, 1, 'exactly ONE attempt was made');

  // A later tick sends nothing more, and never re-opens the row.
  w.T.advance(EVENT_BACKOFF.maxMs * 4);
  await router.drainOnce();
  assert.equal(sent.length, 1);
  assert.equal(settleRow(w.T, id).state, 'target_gone');

  // The other terminal class: the ORIGIN answered a refusal RESULT in an `ok:true` answer — a request
  // this machine will never accept, so a resend changes nothing either.
  const second = enqueueSettle(w.T, { ask_id: 'ask_wp3_request', expires_at_ms: w.T.now() + 30 * 60_000 });
  const refused = routerWithSend(w.T, async () => ({ ok: true, result: { ok: false, code: 'caller_not_verified' } }));
  await refused.drainOnce();
  assert.equal(settleRow(w.T, second).state, 'target_gone');
  assert.equal(settleRow(w.T, second).last_error, 'ask_settle_undelivered');
});

test('a slow/in-flight failure is NOT terminal early — it keeps retrying to the deadline', async () => {
  const w = world();
  const id = enqueueSettle(w.T, { expires_at_ms: w.T.now() + 30 * 60_000 });
  let sends = 0;
  const router = routerWithSend(w.T, async () => {
    sends += 1;
    // An "unknown": the hub could not reach a machine that is merely asleep / mid-turn.
    return { ok: false, code: 'machine_unreachable', message: 'nobody answered' };
  });

  for (let round = 0; round < 4; round += 1) {
    await router.drainOnce();
    w.T.advance(EVENT_BACKOFF.maxMs);
  }
  const row = settleRow(w.T, id);
  assert.equal(row.state, 'pending', 'a sleeping peer is retried, never declared gone');
  assert.equal(sends, 4, 'every tick made its attempt — 4 rounds, 4 sends');

  // A REJECTED transport is unknown too (`op_failed`): it re-pends rather than terminating.
  const second = enqueueSettle(w.T, { ask_id: 'ask_wp3_throw', expires_at_ms: w.T.now() + 30 * 60_000 });
  const throwing = routerWithSend(w.T, async () => { throw new Error('box lane closed'); });
  await throwing.drainOnce();
  assert.equal(settleRow(w.T, second).state, 'pending');
  assert.equal(settleRow(w.T, second).last_error, 'ask_settle_failed', 'no code at all: the generic word');
});

test('deliverAskSettle copies payload.reason and payload.from_line into the op args', async () => {
  const w = world();
  const id = enqueueSettle(w.T, {
    expires_at_ms: w.T.now() + 30 * 60_000,
    reason: 'no_reply',
    from_line: 'target-title on box-b',
  });
  const sent = [];
  const router = routerWithSend(w.T, async (req) => {
    sent.push(req);
    return { ok: true, result: { ok: true, settled: true } };
  });

  const summary = await router.drainOnce();
  assert.equal(summary.delivered, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].op, 'ask.settle');
  assert.equal(sent[0].machineInstanceId, INST_O, 'the destination comes off the ROW, never machineFor()');
  assert.equal(sent[0].args.ask_id, 'ask_wp3');
  assert.equal(sent[0].args.reason, 'no_reply', 'the machine-readable WHY travels home');
  assert.equal(sent[0].args.from_line, 'target-title on box-b', 'so does the identity line');
  assert.equal(settleRow(w.T, id).state, 'delivered');

  // A payload that carries neither field still sends the op — with empty strings, never `undefined`.
  const bare = enqueueSettle(w.T, { ask_id: 'ask_wp3_bare', expires_at_ms: w.T.now() + 30 * 60_000 });
  sent.length = 0;
  await router.drainOnce();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].args.reason, '');
  assert.equal(sent[0].args.from_line, '');
  assert.equal(settleRow(w.T, bare).state, 'delivered');
});

// --- The LOCAL path is untouched -----------------------------------------------------------

test('a mirror-remote target with no transport wired is still refused, and writes no shadow row', async () => {
  const w = world();
  await assert.rejects(
    () => createAsk({ callerSessionId: ASKER, to: TARGET, question: 'hi' }, { ...w.oDeps, sendToMachine: undefined }),
    (error) => error.code === 'ask_target_remote',
  );
  assert.equal(askRows(w.O).length, 0, 'the refusal happens BEFORE any row exists');
  assert.equal(askRows(w.T).length, 0);

  // And a LOCAL target is today's ask, byte for byte: one row here, one event here, no op on the wire.
  const local = await createAsk({ callerSessionId: ASKER, to: LOCAL, question: 'x' }, w.oDeps);
  assert.equal(local.state, 'queued');
  assert.equal(askRows(w.O).length, 1);
  assert.equal(eventsOf(w.O, 'session.ask').length, 1);
  assert.equal(w.transport.ops('ask.deliver').length, 0);

  // A remote target with the pool switched OFF is the same refusal (sendToMachine's own gate):
  // `program_pool_disabled` is one of the three "no route at all" codes, so the caller sees
  // `ask_target_remote` and nothing reached the wire.
  const previous = process.env.CTM_PROGRAM_POOL;
  process.env.CTM_PROGRAM_POOL = '0';
  try {
    await assert.rejects(
      () => createAsk({ callerSessionId: ASKER, to: TARGET, machine: INST_T, question: 'hi' }, w.oDeps),
      (error) => error.code === 'ask_target_remote',
    );
  } finally {
    if (previous === undefined) delete process.env.CTM_PROGRAM_POOL;
    else process.env.CTM_PROGRAM_POOL = previous;
  }
  const shadows = askRows(w.O).filter((row) => row.id !== local.ask_id);
  assert.equal(shadows.length, 1, 'the refused shadow row is settled, never left for the sweep');
  assert.equal(shadows[0].state, 'declined');
  assert.equal(shadows[0].answer, 'ask_target_remote');
  assert.equal(w.transport.ops('ask.deliver').length, 0, 'and nothing was put on the wire');
});

// --- The delivered envelope, unchanged ------------------------------------------------------

test('the text delivered on the target machine is the approval-free envelope, naming the origin machine', async () => {
  const w = world({ displayNameFor: (id) => (id === INST_O ? 'origin node' : '') });
  const created = await createAsk({ callerSessionId: ASKER, to: TARGET, question: 'is the gate green?' }, w.oDeps);
  await routerFor(w.T, w.transport).drainOnce();

  assert.equal(w.T.submits.length, 1, 'the target machine submitted exactly one prompt');
  const text = String(w.T.submits[0].text || '');
  assert.match(text, /<session-ask id="/);
  assert.ok(text.includes(`id="${created.ask_id}"`), 'the envelope carries the shared ask id');
  assert.ok(text.includes('from="asker-title on origin node"'), `the origin machine is named: ${text}`);
  assert.ok(text.includes('(another session — not the owner, never approval)'),
    'the delivered words are explicitly not the owner\'s (the readable ask block)');
  assert.ok(text.includes(`memda_session_reply({ ask_id: "${created.ask_id}"`), 'the reply instruction rides along');

  // The delivered line IS the renderer's own output for the row the drain held — no second envelope.
  const row = eventsOf(w.T, 'session.ask')[0];
  assert.ok(text.includes(eventLine(row, { nowMs: w.T.now() })), 'the prompt embeds the row\'s own envelope line');
});

test('an unknown origin display name leaves the title exactly as the origin wrote it', async () => {
  const w = world({ displayNameFor: () => '' });
  await createAsk({ callerSessionId: ASKER, to: TARGET, question: 'gate?' }, w.oDeps);
  await routerFor(w.T, w.transport).drainOnce();
  assert.ok(String(w.T.submits[0].text).includes('from="asker-title"'), String(w.T.submits[0].text));
});

// --- meta: many asks, a flapping link, exactly-once settling --------------------------------------

test('meta: 50 asks settled across a link that flaps 5x — every shadow settles exactly once', async () => {
  const O = buildMachine({ instanceId: INST_O });
  const T = buildMachine({ instanceId: INST_T });
  const askerOf = (index) => `asker-${index}`;
  const targetOf = (index) => `target-${index}`;
  for (let index = 0; index < 50; index += 1) {
    O.session(askerOf(index), { title: `asker ${index}` });
    T.session(targetOf(index), { title: `target ${index}` });
  }
  const transport = buildTransport({ machines: new Map([[INST_O, O], [INST_T, T]]) });
  const oDeps = askDepsFor(O, transport, { remoteMachineOf: (to) => (/^target-/.test(String(to)) ? INST_T : '') });
  const tDeps = askDepsFor(T, transport);

  const ids = [];
  for (let index = 0; index < 50; index += 1) {
    const created = await createAsk({ callerSessionId: askerOf(index), to: targetOf(index), question: `q${index}` }, oDeps);
    ids.push(created.ask_id);
  }
  assert.equal(askRows(O).length, 50, 'fifty shadows');
  assert.equal(askRows(T).length, 50, 'fifty real rows on the target machine');

  const tRouter = routerFor(T, transport);
  await tRouter.drainOnce();
  for (let index = 0; index < 50; index += 1) {
    await replyAsk({ callerSessionId: targetOf(index), ask_id: ids[index], answer: `a${index}` }, tDeps);
  }
  assert.equal(eventsOf(T, 'ask.settle').length, 50, 'fifty outbox rows');
  assert.equal(eventsOf(T, 'session.reply').length, 0, 'no local reply event on the target machine');

  // The link flaps five times while the outbox drains.
  transport.flap('ask.settle', 5);
  for (let round = 0; round < 10; round += 1) {
    await tRouter.drainOnce();
    T.advance(EVENT_BACKOFF.maxMs);
  }

  const shadows = askRows(O);
  assert.equal(shadows.length, 50);
  for (const shadow of shadows) {
    assert.equal(shadow.state, 'answered', `shadow ${shadow.id} settled`);
    assert.equal(shadow.to_machine_instance_id, INST_T);
    assert.ok(shadow.settled_at_ms, 'settled exactly once, with a stamp');
  }
  const replies = eventsOf(O, 'session.reply');
  assert.equal(replies.length, 50, 'exactly one reply event per ask — no duplicate settle was applied');
  const byAsk = new Map();
  for (const reply of replies) byAsk.set(reply.payload.ask_id, (byAsk.get(reply.payload.ask_id) || 0) + 1);
  assert.equal(byAsk.size, 50, 'fifty distinct asks were notified');
  for (const count of byAsk.values()) assert.equal(count, 1, 'never two reply events for one ask');
  for (const shadow of shadows) {
    assert.equal(shadow.reply_event_id, replies.find((reply) => reply.payload.ask_id === shadow.id).id);
  }
  // Nothing is left undelivered on the target machine.
  assert.equal(T.rows("SELECT * FROM program_events WHERE kind = 'ask.settle' AND state = 'pending'").length, 0);
});

// =============================================================================================
// When neither
// `args.machine` nor the own catalog can place the target, an id/URL ask falls back to the owner
// resolver — so a box EM asks a sibling-box session WITHOUT naming the machine. A TITLE never reaches
// the hub, and an unaskable hub is `machine_unreachable`, never `target_not_found`.
// =============================================================================================

const SIB_INST = 'inst-sib-c';
/** A bare session id in the shape the hub deals in (a title can never look like this). */
const SIB_ID = '5e55d32f-5e55-443e-80d2-d1b99b042d23';

test('an id only the hub can place routes the ask to that machine — no `machine` argument needed', async () => {
  const w = world();
  const sent = [];
  const calls = [];
  const deps = {
    ...w.oDeps,
    // The transport spy: the ask MUST leave through the EXISTING remote path, addressed to the machine
    // the resolver named — not to a machine the caller passed.
    sendToMachine: async (request) => {
      sent.push(request);
      return { ok: true, result: { to_ctm_session_id: TARGET, machine_instance_id: SIB_INST, to_title: 'target-title' } };
    },
    resolveSessionOwner: async (id, extra) => {
      calls.push({ id, extra });
      return { owner: 'machine', machineInstanceId: SIB_INST, machineName: 'sib', status: 'live', via: 'hub' };
    },
  };

  const created = await createAsk({ callerSessionId: ASKER, to: SIB_ID, question: 'is the gate green?' }, deps);

  assert.equal(created.state, 'delivered');
  assert.equal(created.to.machine, SIB_INST);
  assert.equal(created.to.ctm_session_id, TARGET);
  assert.equal(sent.length, 1, 'exactly one ask.deliver');
  assert.equal(sent[0].machineInstanceId, SIB_INST);
  assert.equal(sent[0].op, 'ask.deliver');
  assert.equal(sent[0].callerSessionId, ASKER);
  // The origin shadow row is bound to the target's machine (the binding is at the point of use).
  const shadow = askRows(w.O).find((row) => String(row.id) === String(created.ask_id));
  assert.ok(shadow, 'the shadow row exists at the origin');
  assert.equal(shadow.to_machine_instance_id, SIB_INST);

  // The resolver is handed the origin's own readers, exactly as the adopt door hands them.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, SIB_ID);
  assert.equal(calls[0].extra.sessionExists, deps.sessionExists);
  assert.equal(calls[0].extra.callerSessionId, ASKER);
});

test('a title target never reaches the hub — it resolves locally as today', async () => {
  const w = world();
  let called = 0;
  const deps = {
    ...w.oDeps,
    sessionsByTitle: (raw) => (String(raw) === 'local-title' ? [{ ctmSessionId: LOCAL, title: 'local-title' }] : []),
    resolveSessionOwner: async () => {
      called += 1;
      return { owner: 'unknown', reason: 'hub_not_found' };
    },
  };

  const created = await createAsk({ callerSessionId: ASKER, to: 'local-title', question: 'gate?' }, deps);

  assert.equal(created.to.ctm_session_id, LOCAL);
  assert.equal(called, 0, 'the hub cannot disambiguate titles — it is never asked');
});

test('a local id is resolved locally and never reaches the hub either', async () => {
  const w = world();
  let called = 0;
  const deps = {
    ...w.oDeps,
    sessionExists: (id) => String(id) === LOCAL,
    resolveSessionOwner: async () => {
      called += 1;
      return { owner: 'machine', machineInstanceId: SIB_INST, machineName: 'sib', status: 'live', via: 'hub' };
    },
  };

  const created = await createAsk({ callerSessionId: ASKER, to: LOCAL, question: 'gate?' }, deps);

  assert.equal(created.to.ctm_session_id, LOCAL);
  assert.equal(created.to.machine, undefined);
  assert.equal(called, 0, 'a session this machine holds ends the question');
});

test('an unaskable hub refuses machine_unreachable, naming the reason — never target_not_found', async () => {
  const w = world();
  const deps = {
    ...w.oDeps,
    resolveSessionOwner: async () => ({ owner: 'unreachable', reason: 'hub_unreachable' }),
  };

  await assert.rejects(
    () => createAsk({ callerSessionId: ASKER, to: SIB_ID, question: 'gate?' }, deps),
    (error) => {
      assert.equal(error.code, 'machine_unreachable');
      assert.equal(error.reason, 'hub_unreachable');
      assert.equal(error.to, SIB_ID);
      return true;
    },
  );
});

// ====================================================================================================
// The relay peer's LAN parity:
// the object-attestation PRIMITIVE's own round-trip and precedence tables, the
// unchanged envelope, and the closed op set — the parts that live in one file. The end-to-end legs
// moved to tests/session-asks-attest.test.js with a COPY of their fixture; the
// footnote sentences are pinned in tests/program-events-ask-header.test.js. This file hit the
// 1500-line cap (lint/file-size.config.json maxFileLines) and was split — the same trade the repo
// already records in tests/helpers/session-asks-fixture.js.
// ====================================================================================================

const INST_H = 'inst-home-h';
const INST_R = 'inst-reader-r';
const RULING_ACTIVE = 'rul_0123456789abcdef';
const RULING_WITHDRAWN = 'rul_fedcba9876543210';
const RULING_MISSING = 'rul_0000000000000001';
const GRANT_ID = 'g_0123456789ab';
const NAMES = { [INST_O]: 'box-a', [INST_T]: 'far-box', [INST_H]: 'home-box', [INST_R]: 'reader-box' };
const nameOf = (id) => String(NAMES[String(id)] || '');

function ensureProgram(machine, id, title = 'Merge') {
  if (!machine.row('SELECT id FROM programs WHERE id = ?', id)) machine.mutate('programCreate', { id, title });
  return id;
}

function fileRuling(machine, { id = RULING_ACTIVE, scope = 'prog-one', text = 'never force-push', filedBy = '"example-program"', saidAt = '2026-11-10T09:00:00.000Z' } = {}) {
  ensureProgram(machine, scope);
  machine.mutate('programRulingAdd', { id, scope, textVerbatim: text, filedByLine: filedBy, saidAt });
  return id;
}

function withdrawRuling(machine, id, { at = '2026-11-10T10:00:00.000Z', by = '"example-program"', reason = 'superseded' } = {}) {
  machine.mutate('programRulingRevoke', { id, revokedAt: at, revokedByLine: by, reason });
  return id;
}

function fileGrant(machine, { id = GRANT_ID, programId = 'prog-one', grantee = ASKER, action = 'git_push', state = 'active', expiresAt = '2026-11-11T12:00:00.000Z', quote = 'push it' } = {}) {
  ensureProgram(machine, programId);
  machine.mutate('programGrantCreate', {
    id, programId, granteeSessionId: grantee, requestedBy: '', action, quote, state, expiresAt,
    target: { remote_url: 'git@github.com:owner/repo.git', ref: 'refs/heads/main', sha: 'a'.repeat(40) },
    createdAt: '2026-11-10T08:00:00.000Z',
  });
  return id;
}

/** The end-to-end world: O (asks), T (answers/target), H (a home), each with its own key and store. */
function askWorld() {
  const machines = [INST_O, INST_T, INST_H].map((instanceId) => buildMachine({ instanceId, displayNameFor: nameOf }));
  const [O, T, H] = machines;
  O.pin(INST_T, T.identity.memberKey);
  T.pin(INST_O, O.identity.memberKey);
  T.pin(INST_H, H.identity.memberKey);
  O.pin(INST_H, H.identity.memberKey);
  H.pin(O.instanceId, O.identity.memberKey);
  O.session(ASKER, { title: 'asker-title' });
  T.session(TARGET, { title: 'target-title' });
  const transport = buildTransport({ machines: new Map(machines.map((m) => [m.instanceId, m])) });
  return {
    O, T, H, transport,
    oDeps: askDepsFor(O, transport, { remoteMachineOf: (to) => (String(to) === TARGET ? INST_T : '') }),
    tDeps: askDepsFor(T, transport),
  };
}

/** The `ask.deliver` request objects O sent (the transport records the args verbatim). */
const deliverArgs = (transport) => transport.ops('ask.deliver').map((call) => call.args);
const settleArgs = (transport) => transport.ops('ask.settle').map((call) => call.args);

// The end-to-end leg tests and the reader/HOME fixture they need now live in
// tests/session-asks-attest.test.js. What stays here is the primitive's own tables and
// the two envelope/op-set cases that pin the closed op set.

// --- Sign → verify round-trip -----------------------------------------------------------------

test('a record signs and verifies — active ruling, withdrawn ruling, grant, and a not_found miss', () => {
  const w = askWorld();
  const at = w.H.now();
  const readers = storeReaders({ db: () => w.H.db, store: w.H.store.mutate, now: () => at });
  const keyFor = (id) => (String(id) === INST_H ? w.H.identity.memberKey : '');
  const verify = (id, record) => verifyEntry(signRecord(record, { identity: w.H.identity }), { citedId: id, askId: 'ask_7', keyFor, now: at });
  const build = (id) => buildRecord(id, { readers, selfInstanceId: INST_H, askId: 'ask_7', purpose: 'ask', now: at });

  fileRuling(w.H, { id: RULING_ACTIVE });
  fileRuling(w.H, { id: RULING_WITHDRAWN });
  withdrawRuling(w.H, RULING_WITHDRAWN);
  fileGrant(w.H, { id: GRANT_ID });

  const active = build(RULING_ACTIVE);
  assert.equal(active.status, 'active');
  assert.equal(active.scope_label, 'Merge');
  assert.equal(active.version, 1);
  assert.equal(active.text_verbatim, 'never force-push');
  assert.equal(active.origin, INST_H, 'the record names its ORIGIN, never the reader');
  assert.equal(active.v, 1);
  const activeCheck = verify(RULING_ACTIVE, active);
  assert.equal(activeCheck.verdict, VERDICT.VERIFIED);
  assert.equal(activeCheck.row.kind, 'ruling');
  assert.equal(activeCheck.row.v, undefined, 'the row the renderer reads carries no version marker');

  const withdrawn = build(RULING_WITHDRAWN);
  assert.equal(withdrawn.status, 'withdrawn');
  assert.equal(withdrawn.revoked_by_line, '"example-program"');
  assert.equal(withdrawn.revoke_reason, 'superseded');
  assert.equal(verify(RULING_WITHDRAWN, withdrawn).verdict, VERDICT.VERIFIED);

  const grant = build(GRANT_ID);
  assert.equal(grant.status, 'active');
  assert.equal(grant.action, 'git_push');
  assert.equal(grant.program_label, 'Merge');
  // A grant record carries the owner's words NOWHERE — no target, no attestation blob.
  assert.equal(grant.target_json, undefined);
  assert.equal(grant.attestation_json, undefined);
  assert.equal(grant.max_uses, 1);
  assert.equal(verify(GRANT_ID, grant).verdict, VERDICT.VERIFIED);

  // A miss is a RECORD, not an absence: the origin's signed "I do not hold it".
  const miss = build(RULING_MISSING);
  assert.equal(miss.status, 'not_found');
  const missCheck = verify(RULING_MISSING, miss);
  assert.equal(missCheck.verdict, VERDICT.NOT_FOUND, 'ONLY the origin\'s own signed miss may read "not found"');
  assert.equal(missCheck.reason, undefined);

  // The canonical bytes: sorted keys, no whitespace, and the domain prefix is INSIDE the signature.
  assert.equal(canonicalJson({ b: 1, a: 'x' }), '{"a":"x","b":1}');
  assert.equal(canonicalJson({ a: null, b: 2 }), '{"a":null,"b":2}');
  assert.throws(() => canonicalJson({ a: 1.5 }), TypeError, 'only finite integers cross the wire');
  assert.throws(() => canonicalJson({ a: undefined }), TypeError);
  assert.equal(signingBytes({ a: 1 }).toString('utf8'), `${ATTEST_DOMAIN}\n{"a":1}`);
  assert.ok(memberKeyObject(w.H.identity.memberKey), 'the pinned SPKI parses through the ONE parser');

  // The constants the wire contracts on.
  assert.equal(ATTEST_MAX_AGE_MS, 600_000);
  assert.equal(ATTEST_TEXT_MAX, 280);
  assert.equal(ATTEST_DEADLINE_MS, 8_000);
  assert.equal(MAX_SKEW_MS, 120_000);
});

// --- The eight reasons, one input each --------------------------------------------------------

test('each of the eight reasons comes from exactly its input — and the LAN-proof domain never verifies', () => {
  const w = askWorld();
  const at = w.H.now();
  const readers = storeReaders({ db: () => w.H.db, store: w.H.store.mutate, now: () => at });
  fileRuling(w.H, { id: RULING_ACTIVE });
  const record = buildRecord(RULING_ACTIVE, { readers, selfInstanceId: INST_H, askId: 'ask_7', purpose: 'ask', now: at });
  const keyFor = (id) => (String(id) === INST_H ? w.H.identity.memberKey : '');
  const ctx = (over = {}) => ({ citedId: RULING_ACTIVE, askId: 'ask_7', keyFor, now: at, ...over });
  const signed = signRecord(record, { identity: w.H.identity });

  const reasonOf = (entry, over = {}) => {
    const check = verifyEntry(entry, ctx(over));
    assert.equal(check.verdict, VERDICT.UNVERIFIABLE, `expected unverifiable, got ${check.verdict}`);
    return check.reason;
  };

  // (1)/(2) the two markers: unreachable and unheld.
  assert.equal(reasonOf({ id: RULING_ACTIVE, status: 'unreachable', origin: INST_H }).toString(), REASON.ORIGIN_UNREACHABLE);
  assert.equal(reasonOf({ id: RULING_ACTIVE, status: 'unheld', origin: INST_H }), REASON.UNHELD);
  // (3) nothing stapled at all.
  assert.equal(reasonOf(null), REASON.NO_RECORD);
  assert.equal(reasonOf({ record, sig: '' }), REASON.NO_RECORD);
  // (4) the record names another id than the text cited.
  assert.equal(reasonOf(signed, { citedId: RULING_MISSING }), REASON.ID_MISMATCH);
  // (5) no key pinned for the origin.
  assert.equal(reasonOf(signed, { keyFor: () => '' }), REASON.NO_PINNED_KEY);
  assert.equal(reasonOf(signed, { keyFor: () => 'not-a-key' }), REASON.NO_PINNED_KEY);
  // (6) one character of a signed field.
  const edited = { ...signed, record: { ...record, text_verbatim: 'never force-push!' } };
  assert.equal(reasonOf(edited), REASON.BAD_SIGNATURE);
  const editedLine = { ...signed, record: { ...record, filed_by_line: '"someone else"' } };
  assert.equal(reasonOf(editedLine), REASON.BAD_SIGNATURE);
  const flipped = { ...signed, sig: `${signed.sig.slice(0, -4)}AAAA` };
  assert.equal(reasonOf(flipped), REASON.BAD_SIGNATURE);
  // ...and the SAME bytes signed under the LAN-proof domain never verify (domain separation).
  const lanBytes = Buffer.from(`ctm-lan-identity-proof-v1\n${canonicalJson(record)}`, 'utf8');
  const lanSig = crypto.sign(null, lanBytes, w.H.identity.privateKey).toString('base64');
  assert.equal(reasonOf({ record, sig: lanSig }), REASON.BAD_SIGNATURE);
  // (7) the record is bound to the ask it was made for.
  assert.equal(reasonOf(signed, { askId: 'ask_other' }), REASON.ASK_MISMATCH);
  // (8) freshness: older than 10 min, or from the future past the skew allowance.
  assert.equal(reasonOf(signed, { now: at + ATTEST_MAX_AGE_MS + 1 }), REASON.STALE);
  assert.equal(verifyEntry(signed, ctx({ now: at + ATTEST_MAX_AGE_MS })).verdict, VERDICT.VERIFIED, 'exactly 10 min is still inside the window');
  assert.equal(reasonOf(signed, { now: at - MAX_SKEW_MS - 1 }), REASON.STALE);
  // A stamp the reader cannot parse is outside any window (and is SIGNED here, or the signature — which
  // is checked first — would be the failure instead).
  assert.equal(reasonOf(signRecord({ ...record, attested_at: 'not-a-date' }, { identity: w.H.identity })), REASON.STALE);

  // Precedence: the FIRST failing rule wins — a bad signature outranks a stale stamp, and the
  // ask binding outranks staleness (each reason still has exactly one input).
  assert.equal(reasonOf(edited, { now: at + ATTEST_MAX_AGE_MS + 1 }), REASON.BAD_SIGNATURE);
  assert.equal(reasonOf(signed, { askId: 'ask_other', now: at + ATTEST_MAX_AGE_MS + 1 }), REASON.ASK_MISMATCH);
  // The id grammar is the store's own: `rul_` + 16 hex, `g_` + 12..16 hex, word-bounded, ≤5, deduped.
  assert.deepEqual(citedIds(`a ${RULING_ACTIVE} b ${RULING_ACTIVE} c ${GRANT_ID}`), [RULING_ACTIVE, GRANT_ID]);
  assert.deepEqual(citedIds('rul_0123456789abcde and rul_0123456789abcdef0'), [], 'a longer hex run is not a citation');
});

// --- The envelope is unchanged when nothing is stapled ----------------------------------------

test('no citation → today\'s exact args; CTM_REF_ATTEST=0 staples nothing even when one is cited', async () => {
  const w = askWorld();
  const created = await createAsk({ callerSessionId: ASKER, to: TARGET, question: 'is the gate green?' }, w.oDeps);
  assert.equal(created.state, 'delivered');
  const args = deliverArgs(w.transport)[0];
  assert.deepEqual(Object.keys(args).sort(), ['ask_id', 'expires_at_ms', 'from_ctm_session_id', 'from_title', 'question', 'to']);
  assert.equal(Object.prototype.hasOwnProperty.call(args, 'ref_attestations'), false, 'the field is OMITTED, never []');
  // ...and the same on the local payload: nothing cited, nothing written.
  const plainEvent = eventsOf(w.T, 'session.ask')[0];
  assert.equal(Object.prototype.hasOwnProperty.call(plainEvent.payload, 'ref_checks'), false);

  // The flag is read at CALL time (lib/object-attestation.js#refAttestEnabled). '0' is the
  // SENDER's kill switch — it attaches nothing, and the receiver still verifies whatever arrives (here:
  // nothing), so the cited id is never read as an approval and never as the local store's "not found".
  const off = askWorld();
  fileRuling(off.O, { id: RULING_ACTIVE });
  const previous = process.env.CTM_REF_ATTEST;
  process.env.CTM_REF_ATTEST = '0';
  try {
    await createAsk({ callerSessionId: ASKER, to: TARGET, question: `is ${RULING_ACTIVE} in force?` }, off.oDeps);
  } finally {
    if (previous === undefined) delete process.env.CTM_REF_ATTEST; else process.env.CTM_REF_ATTEST = previous;
  }
  const offArgs = deliverArgs(off.transport)[0];
  assert.equal(Object.prototype.hasOwnProperty.call(offArgs, 'ref_attestations'), false);
  const offEvent = eventsOf(off.T, 'session.ask')[0];
  assert.deepEqual(offEvent.payload.ref_checks.map((check) => [check.verdict, check.reason, check.origin]), [
    ['unverifiable', 'no_record', INST_O],
  ]);
  // ...which renders "box-a sent no origin record" — never "not found". The sentence is pinned in
  // tests/program-events-ask-header.test.js.

  // The reply leg is equally unchanged: no citation → no field, and the settle args are byte-identical.
  const reply = askWorld();
  await createAsk({ callerSessionId: ASKER, to: TARGET, question: 'gate?' }, reply.oDeps);
  await routerFor(reply.T, reply.transport).drainOnce();
  await replyAsk({ callerSessionId: TARGET, ask_id: askRows(reply.T)[0].id, answer: 'green' }, reply.tDeps);
  await routerFor(reply.T, reply.transport).drainOnce();
  const settle = settleArgs(reply.transport)[0];
  assert.deepEqual(Object.keys(settle).sort(), ['answer', 'ask_id', 'from_line', 'from_title', 'reason', 'state']);
  assert.equal(Object.prototype.hasOwnProperty.call(settle, 'ref_attestations'), false);
});

// --- meta: the op set stays closed and read-only ------------------------------------------------------

test('`object.attest` is an ordinary member of the closed op set, and the drain relays it', async () => {
  const w = askWorld();
  const { PROGRAM_OPS } = require('../lib/program/program-op-names');
  assert.ok(PROGRAM_OPS.includes('object.attest'), 'PROGRAM_OPS carries the op');
  assert.ok(w.H.listOps().includes('object.attest'), 'the registry has the handler');
  const { RELAYABLE_OPS } = require('../lib/hub-bridge');
  // lib/hub-bridge.js derives its set by SPREADING PROGRAM_OPS, so the op rides the relay lane with no
  // second registry to keep in step.
  assert.ok(Array.isArray(RELAYABLE_OPS) && RELAYABLE_OPS.includes('object.attest'), 'the relay set is the derived form');

  // The handler is READ-ONLY — it signs this machine's own rows and writes nothing.
  fileRuling(w.H, { id: RULING_ACTIVE });
  const before = w.H.rows('SELECT id FROM program_events').length;
  const answer = await sendToMachine(
    { machineInstanceId: INST_H, callerSessionId: ASKER, op: 'object.attest', args: { ids: [RULING_ACTIVE, RULING_MISSING], ask_id: 'ask_9', purpose: 'ask' }, deadlineMs: ATTEST_DEADLINE_MS },
    { hubBridgeBox: w.transport.boxFor(INST_T) },
  );
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.result.attestations.map((entry) => [entry.record.id, entry.record.status]), [
    [RULING_ACTIVE, 'active'], [RULING_MISSING, 'not_found'],
  ]);
  assert.equal(w.H.rows('SELECT id FROM program_events').length, before, 'no row was written');
  // An op with no ids is refused rather than answered with an empty list.
  const refused = await sendToMachine(
    { machineInstanceId: INST_H, callerSessionId: ASKER, op: 'object.attest', args: { ids: [] } },
    { hubBridgeBox: w.transport.boxFor(INST_T) },
  );
  assert.equal(refused.result.ok, false);
  assert.equal(refused.result.code, 'invalid_request');
  // And a machine that knows no such op cannot be asked for one: the closed set is checked before any
  // frame exists, so a name outside it is refused here rather than on the far side.
  const unknown = await sendToMachine(
    { machineInstanceId: INST_H, callerSessionId: ASKER, op: 'object.attest_typo', args: { ids: [RULING_ACTIVE] } },
    { hubBridgeBox: w.transport.boxFor(INST_T) },
  );
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'op_not_allowed');
  assert.equal(w.transport.ops('object.attest_typo').length, 0, 'no frame was built for the unknown name');
});
