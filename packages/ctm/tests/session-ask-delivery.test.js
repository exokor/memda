'use strict';

// @test-inputs: ../lib/program/session-asks.js ../lib/program/ask-undeliverable.js ../lib/program/events.js helpers/session-asks-fixture.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/program/events/

// session-ask-reply-delivery. TWO subjects, one
// file — both are "does the asker's side of the ask learn the truth?":
//
//   the asker-visible DELIVERY verdict on the ask READ surface —
//   which machine the target runs on and WHY the ask ended, derived from the row itself (no store
//   join, no new column).
//   "A meta-test that no settle path is silent": every path that can settle
//   an ask produces exactly ONE notice, and the notice's hop is chosen by the machine its counterparty
//   runs on. It moved here from tests/session-ask-settle-paths.test.js so the branch adds no test file
//   (tools/test-file-count-lint.js ceiling); its cases, names and assertions are unchanged.
//
// Tier: unit. No port, no child process, no process.env write: the platform facts the core reads are
// injected and the clock is a counter the test advances. The world lives in
// tests/helpers/session-asks-fixture.js, shared with tests/session-asks.test.js — that file carried it
// inline and is at its 1500-line cap, and the mechanical splitter refuses it (`load-effect
// test.after`), so the two READ from one definition instead of keeping a copy each. The meta-test
// keeps its own, differently-injected world (`settleWorld`) below, because it needs the undeliverable
// collaborator wired, which the shared fixture does not carry.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const {
  createAsk, replyAsk, listAsks, waitAsk, sweepAsks, settleGraceMs, askDeliveryOf, ASK_PROGRAM_ID,
} = require('../lib/program/session-asks');
const { createAskUndeliverable } = require('../lib/program/ask-undeliverable');

// The ONE ask world both session-ask unit files use (this file's own copy of it is gone — see the
// helper's header). No behaviour change.
const { T0, OPEN_DBS, world, deliver, shadowAsk } = require('./helpers/session-asks-fixture');

// The meta-test's own platform facts: three sessions on THIS machine, and no socket anywhere.
const LOCAL_ASKER = 'sess-asker';   // lives HERE
const LOCAL_TARGET = 'sess-target'; // lives HERE
const LOCAL_REPLIER = 'sess-replier'; // lives HERE (the "replier is local too" case of (5))
const FAR = 'inst-far-1';           // the other machine's instance id
const FAR_ASKER = 'sess-far-asker'; // a session that runs on FAR
const FAR_TARGET = 'sess-far-target'; // a session that runs on FAR

test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// the asker-visible delivery verdict — WHICH machine the target is on and WHY the ask ended, derived
// from the row itself (no store join, no new column), on every read row and on the wait return.
// ---------------------------------------------------------------------------------------------

test('a LOCAL ask reads delivery.state=local, machine=null — and its row keys are unchanged', async () => {
  const w = world({ idleSince: { 'sess-b': T0 + 1 } });
  const created = await createAsk({ callerSessionId: 'sess-a', to: 'sess-b', question: 'local?' }, w.deps);

  const open = await listAsks({ callerSessionId: 'sess-a', direction: 'out' }, w.deps);
  assert.deepEqual(open.asks[0].delivery, { machine: null, state: 'local', reason: null });

  // The row's OWN keys are untouched: the store reader's keys and values are all present, and
  // `delivery` is the single addition.
  const raw = await w.store.mutate('sessionAskList', { sessionId: 'sess-a', direction: 'out' });
  const stored = raw.asks[0];
  const listed = open.asks[0];
  assert.deepEqual(
    Object.keys(listed).filter((key) => key !== 'delivery').sort(),
    Object.keys(stored).sort(),
    "the listed row carries exactly the store reader's keys, plus `delivery`",
  );
  for (const key of Object.keys(stored)) assert.deepEqual(listed[key], stored[key], `row key ${key} is unchanged`);
  // ...and the read hands back its own copy: the store's row object never gains a `delivery` key.
  assert.notEqual(listed, stored, 'listAsks spreads the row rather than mutating the store object');
  assert.equal(Object.prototype.hasOwnProperty.call(stored, 'delivery'), false, 'the read never writes into the store row');

  // An ANSWERED local ask: the verdict IS the answer, so there is no reason word.
  await replyAsk({ callerSessionId: 'sess-b', ask_id: created.ask_id, answer: 'yes' }, w.deps);
  const answered = await listAsks({ callerSessionId: 'sess-a', direction: 'out' }, w.deps);
  assert.deepEqual(answered.asks[0].delivery, { machine: null, state: 'local', reason: null });
});

test('an `unanswered` local ask (and an `expired` one) reads reason=no_reply; an open ask reads null', async () => {
  // A local ask the target never answered: delivered, then a turn of the target ENDED after the
  // delivery (the crossing rule) — the sweep settles it `unanswered`.
  const w = world({ idleSince: { 'sess-b': T0 + 60_000 } });
  const created = await createAsk({ callerSessionId: 'sess-a', to: 'sess-b', question: 'anyone there?' }, w.deps);
  await w.deps.sleep(1);
  deliver(w.store, created.ask_id, w.events()[0].id, T0);
  assert.deepEqual(await sweepAsks(w.deps), { unanswered: 1, expired: 0 });

  const swept = await listAsks({ callerSessionId: 'sess-a', direction: 'out' }, w.deps);
  assert.equal(swept.asks[0].state, 'unanswered');
  assert.deepEqual(swept.asks[0].delivery, { machine: null, state: 'local', reason: 'no_reply' });

  // An OPEN ask carries no reason: no verdict exists yet, so nothing is invented.
  const openWorld = world();
  await createAsk({ callerSessionId: 'sess-a', to: 'sess-b', question: 'still open?' }, openWorld.deps);
  const open = await listAsks({ callerSessionId: 'sess-a', direction: 'out' }, openWorld.deps);
  assert.equal(open.asks[0].state, 'queued');
  assert.deepEqual(open.asks[0].delivery, { machine: null, state: 'local', reason: null });
});

test('a CROSS-MACHINE ask reads open while it is open, settled once it ends — with the machine named', async () => {
  const w = world();
  shadowAsk(w, { id: 'ask_shadow_wp4', expiresInMs: 60_000 });

  const open = await listAsks({ callerSessionId: 'sess-a', direction: 'out' }, w.deps);
  assert.deepEqual(open.asks[0].delivery, { machine: 'inst-far-1', state: 'open', reason: null });

  // The target machine's own verdict lands: `answered` is terminal, and the answer is the reason.
  const answeredWorld = world();
  shadowAsk(answeredWorld, { id: 'ask_shadow_wp4', expiresInMs: 60_000 });
  await answeredWorld.store.mutate('sessionAskSettle', {
    id: 'ask_shadow_wp4', state: 'answered', answer: 'green', settledAtMs: answeredWorld.clock.ms,
  });
  const answered = await listAsks({ callerSessionId: 'sess-a', direction: 'out' }, answeredWorld.deps);
  assert.deepEqual(answered.asks[0].delivery, { machine: 'inst-far-1', state: 'settled', reason: null });

  // The origin's own deadline passes with no verdict from the far machine: settled, and the row can
  // only say `no_reply` — reached-and-silent and unreachable are indistinguishable on this row.
  const expiredWorld = world();
  shadowAsk(expiredWorld, { id: 'ask_shadow_wp4', expiresInMs: 60_000 });
  expiredWorld.clock.ms = T0 + 60_000 + settleGraceMs();
  assert.deepEqual(await sweepAsks(expiredWorld.deps), { unanswered: 0, expired: 1 });
  const expired = await listAsks({ callerSessionId: 'sess-a', direction: 'out' }, expiredWorld.deps);
  assert.equal(expired.asks[0].state, 'expired');
  assert.deepEqual(expired.asks[0].delivery, { machine: 'inst-far-1', state: 'settled', reason: 'no_reply' });
});

test('waitAsk returns the same delivery object beside its existing keys', async () => {
  const local = world();
  const created = await createAsk({ callerSessionId: 'sess-a', to: 'sess-b', question: 'wait?' }, local.deps);
  const waitedLocal = await waitAsk({ callerSessionId: 'sess-a', ask_id: created.ask_id, timeout_ms: 10 }, local.deps);
  assert.deepEqual(Object.keys(waitedLocal).sort(), ['answer', 'ask_id', 'delivery', 'state'], 'the existing keys are unchanged, `delivery` added');
  assert.deepEqual(waitedLocal.delivery, { machine: null, state: 'local', reason: null });
  assert.equal(waitedLocal.ask_id, created.ask_id);
  assert.equal(waitedLocal.state, 'queued');
  assert.equal(waitedLocal.answer, null);

  // The cross-machine waiter: it is told the target's machine while the ask is still open, so the wait
  // return alone answers "was this a lost reply or a silent target?".
  const remote = world();
  shadowAsk(remote, { id: 'ask_shadow_wp4', expiresInMs: 60_000 });
  const waitedRemote = await waitAsk({ callerSessionId: 'sess-a', ask_id: 'ask_shadow_wp4', timeout_ms: 10 }, remote.deps);
  assert.deepEqual(waitedRemote.delivery, { machine: 'inst-far-1', state: 'open', reason: null });
});

test('askDeliveryOf is a pure, frozen derivation of the row alone', async () => {
  const localRow = { id: 'ask_x', state: 'delivered', toMachineInstanceId: null };
  const localDelivery = askDeliveryOf(localRow);
  assert.deepEqual(localDelivery, { machine: null, state: 'local', reason: null });
  assert.ok(Object.isFrozen(localDelivery), 'the verdict is frozen — a reader cannot edit the verdict it was handed');
  assert.deepEqual(Object.keys(localRow), ['id', 'state', 'toMachineInstanceId'], 'deriving never writes into the row');

  for (const state of ['queued', 'delivered']) {
    assert.equal(askDeliveryOf({ state, toMachineInstanceId: 'inst-far-1' }).state, 'open', `${state} is open`);
  }
  for (const state of ['answered', 'declined', 'needs_owner']) {
    assert.deepEqual(
      askDeliveryOf({ state, toMachineInstanceId: 'inst-far-1' }),
      { machine: 'inst-far-1', state: 'settled', reason: null },
      `${state} is terminal and its verdict needs no reason word`,
    );
  }
  for (const state of ['expired', 'unanswered']) {
    // The row cannot tell "reached, silent" from "unreachable", so `no_reply` is the one honest word.
    assert.deepEqual(askDeliveryOf({ state, toMachineInstanceId: '' }), { machine: null, state: 'local', reason: 'no_reply' });
    assert.deepEqual(askDeliveryOf({ state, toMachineInstanceId: 'inst-far-1' }), { machine: 'inst-far-1', state: 'settled', reason: 'no_reply' });
  }
});

// ---------------------------------------------------------------------------------------------
// ("A meta-test that no settle path is silent"). MOVED VERBATIM from
// tests/session-ask-settle-paths.test.js (same cases, names and assertions) so the branch adds no test
// file; only the local world's name changed (`world` -> `settleWorld`) because the block above
// imports the shared fixture's `world`.
//
// EVERY path that can settle an ask produces exactly ONE notice, and the notice's HOP is chosen by the
// machine its counterparty runs on:
//
//   * the counterparty is on ANOTHER machine -> exactly one `ask.settle` OUTBOX row addressed to that
//     machine (the verdict travels home over the one op the peer transport carries), and ZERO
//     local `session.reply` rows (nothing is ever addressed to a session this machine does not
//     hold — the drain could only settle that `target_gone` and drop it, which is the incident);
//   * the counterparty is on THIS machine -> exactly one local `session.reply`, and nothing on the wire.
//
// The five settle sites, and the counterparty each one owes its notice to (all five named below):
//
//   1. lib/program/session-asks.js#replyAsk            the ASKER   (machine: from_machine_instance_id)
//   2. lib/program/session-asks.js#sweepAsks  `expired`  the ASKER   (machine: from_machine_instance_id)
//   3. lib/program/session-asks.js#sweepAsks  `unanswered` the ASKER  (machine: from_machine_instance_id)
//   4. lib/program/ask-undeliverable.js#failAskRow     the ASKER   (machine: from_machine_instance_id)
//   5. lib/program/ask-undeliverable.js#failReplyRow   the REPLIER (machine: to_machine_instance_id)
//
// (5) is the mirror case and the one repaired: the ORIGIN's own settle of a SHADOW row writes
// a local `session.reply` whose `from` is the TARGET session — a session that runs on the machine the
// shadow was bound to — so a local notice for it could never be delivered. The ask row is the
// authority for that machine, exactly as it is for `failAskRow`.
//
// A new settle site that forgets the rule fails this file by COUNT (the meta-test's whole point): a
// local `session.reply` for a counterparty this machine does not hold is the failure mode this file forbids.
// ---------------------------------------------------------------------------------------------

/**
 * ONE machine: its program store, its own sessions, its clock. `sessions` is the injected platform
 * fact (id -> facts), `idleSince` the status ledger's verdict, and `clock` the only clock the core
 * and the collaborator read. (`settleWorld` not `world`: the block above owns that name.)
 */
function settleWorld({ idleSince = {} } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const idleSinceMap = new Map(Object.entries(idleSince));
  const clock = { ms: T0 };
  const facts = { [LOCAL_ASKER]: {}, [LOCAL_TARGET]: {}, [LOCAL_REPLIER]: {} };
  const deps = {
    mutate: store.mutate,
    db,
    now: () => clock.ms,
    sessionExists: (id) => Object.prototype.hasOwnProperty.call(facts, String(id)),
    sessionTitle: (id) => `${id}-title`,
    sessionsByTitle: () => [],
    sessionIsRemote: () => false,
    sessionIsWorker: () => false,
    idleSince: (id) => {
      const value = idleSinceMap.get(String(id));
      return value === undefined || value === null ? null : Number(value);
    },
  };
  // The program_events queue, read back as the drain reads it.
  const events = () => db.prepare('SELECT * FROM program_events ORDER BY id ASC').all()
    .map((row) => ({ ...row, payload: JSON.parse(row.payload_json) }));
  const asks = () => db.prepare('SELECT * FROM session_asks ORDER BY rowid ASC').all();
  // The store op `enqueueAskEvent` falls back to — the same row the router's own `enqueue` writes.
  const enqueue = ({ programId, target, kind, payload }) => store.mutate('programEventEnqueue', {
    programId: programId || ASK_PROGRAM_ID,
    targetCtmSessionId: target,
    kind,
    payloadJson: JSON.stringify(payload),
    nextRetryAtMs: clock.ms,
    createdAtMs: clock.ms,
  });
  // The "tell the asker at once" collaborator, wired exactly as lib/program/events.js wires it: the
  // store, the enqueue path, the clock, the title reader and the ask-row reader the notice routes on.
  const askUndeliverable = createAskUndeliverable({
    store: (op, args) => store.mutate(op, args),
    enqueue,
    nowMs: () => clock.ms,
    sessionTitle: (id) => `${id}-title`,
    readAsk: async (id) => (await store.mutate('sessionAskGet', { id })).ask,
  });
  return { db, store, deps, clock, events, asks, enqueue, askUndeliverable, idleSinceMap };
}

/** ONE `program_events` row, as a producer writes it — the shape the drain hands the collaborators. */
function eventRow(w, { target, kind, payload }) {
  const row = w.store.mutate('programEventEnqueue', {
    programId: ASK_PROGRAM_ID,
    targetCtmSessionId: target,
    kind,
    payloadJson: JSON.stringify(payload),
    nextRetryAtMs: T0,
    createdAtMs: T0,
  });
  return w.events().find((entry) => entry.id === Number(row.id));
}

/**
 * The ask row a CROSS-MACHINE ask writes on the machine that owns it: the asker is on `fromMachine`
 * (`ask.deliver` writes this on the target machine), or the target is on `toMachine` (the
 * origin's own SHADOW row, written by `createRemoteAsk`).
 */
function remoteAsk(w, { id, fromMachine = '', toMachine = '', to = LOCAL_TARGET, expiresInMs = 600_000 } = {}) {
  return w.store.mutate('sessionAskCreate', {
    id,
    fromCtmSessionId: LOCAL_ASKER,
    toCtmSessionId: to,
    question: 'is the gate green?',
    createdAtMs: w.clock.ms,
    expiresAtMs: w.clock.ms + expiresInMs,
    ...(fromMachine ? { fromMachineInstanceId: fromMachine } : {}),
    ...(toMachine ? { toMachineInstanceId: toMachine } : {}),
  });
}

/**
 * THE CONTRACT. Exactly ONE notice exists, its hop matches the counterparty's machine, and the
 * counterparty is named on the row: a `ask.settle` outbox row addressed to `machine` for a party on
 * ANOTHER machine; one local `session.reply` for a party here.
 *
 * `settlingId` is the row UNDER TEST when that row is itself a `session.reply` (path 5: the reply
 * whose asker is gone) — it is never counted as its own notice.
 */
function assertExactlyOneNotice(w, { counterparty, machine = '', why, settlingId = null }) {
  const notices = w.events().filter((entry) => entry.id !== settlingId);
  const settles = notices.filter((entry) => entry.kind === 'ask.settle');
  const replies = notices.filter((entry) => entry.kind === 'session.reply');
  if (machine) {
    assert.equal(settles.length, 1, `${why}: exactly one ask.settle row (${JSON.stringify(settles.map((s) => s.payload))})`);
    assert.equal(replies.length, 0, `${why}: no local session.reply is addressed to a session this machine does not hold`);
    assert.equal(settles[0].payload.machine_instance_id, machine, `${why}: addressed to the counterparty's machine`);
    assert.equal(settles[0].target_ctm_session_id, counterparty, `${why}: and names the counterparty session`);
    assert.equal(settles[0].program_id, ASK_PROGRAM_ID, `${why}: on the ask program`);
  } else {
    assert.equal(replies.length, 1, `${why}: exactly one local session.reply (${JSON.stringify(replies.map((r) => r.payload))})`);
    assert.equal(settles.length, 0, `${why}: a local counterparty needs nothing on the wire`);
    assert.equal(replies[0].target_ctm_session_id, counterparty, `${why}: addressed to the counterparty`);
    assert.equal('machine_instance_id' in replies[0].payload, false, `${why}: a local notice never grows a machine field`);
  }
  return machine ? settles[0] : replies[0];
}

// ---------------------------------------------------------------------------------------------
// 1. replyAsk — the target answers
// ---------------------------------------------------------------------------------------------

test('path 1 (replyAsk): a REMOTE asker gets exactly one ask.settle row home; a LOCAL asker exactly one session.reply', async () => {
  // REMOTE: the ask arrived over `ask.deliver`, so its row names the asker's machine on THIS machine.
  const remote = settleWorld();
  remoteAsk(remote, { id: 'ask_reply_far', fromMachine: FAR });
  await replyAsk({ callerSessionId: LOCAL_TARGET, ask_id: 'ask_reply_far', answer: 'green' }, remote.deps);
  assertExactlyOneNotice(remote, { counterparty: LOCAL_ASKER, machine: FAR, why: 'replyAsk/remote' });
  assert.equal(remote.asks()[0].state, 'answered');

  // LOCAL: byte-for-byte today's path.
  const local = settleWorld();
  const created = await createAsk({ callerSessionId: LOCAL_ASKER, to: LOCAL_TARGET, question: 'green?' }, local.deps);
  await replyAsk({ callerSessionId: LOCAL_TARGET, ask_id: created.ask_id, answer: 'green' }, local.deps);
  assertExactlyOneNotice(local, { counterparty: LOCAL_ASKER, why: 'replyAsk/local' });
});

// ---------------------------------------------------------------------------------------------
// 2/3. sweepAsks — the origin's/target's own clock settles an ask nobody answered
// ---------------------------------------------------------------------------------------------

test('path 2 (sweep expiry): a REMOTE asker gets exactly one ask.settle row home; a LOCAL asker exactly one no_reply reply', async () => {
  const remote = settleWorld();
  remoteAsk(remote, { id: 'ask_expiry_far', fromMachine: FAR, expiresInMs: 60_000 });
  remote.clock.ms = T0 + 60_000;
  assert.deepEqual(await sweepAsks(remote.deps), { unanswered: 0, expired: 1 });
  const settle = assertExactlyOneNotice(remote, { counterparty: LOCAL_ASKER, machine: FAR, why: 'sweep/expiry/remote' });
  assert.equal(settle.payload.state, 'expired');
  assert.equal(settle.payload.reason, 'no_reply', 'the word for "reached and did not answer before the deadline"');

  const local = settleWorld();
  await createAsk({ callerSessionId: LOCAL_ASKER, to: LOCAL_TARGET, question: 'green?', expires_in_min: 1 }, local.deps);
  local.clock.ms = T0 + 60_000;
  assert.deepEqual(await sweepAsks(local.deps), { unanswered: 0, expired: 1 });
  const reply = assertExactlyOneNotice(local, { counterparty: LOCAL_ASKER, why: 'sweep/expiry/local' });
  assert.equal(reply.payload.state, 'expired');
  assert.equal(reply.payload.reason, 'no_reply');
});

test('path 3 (sweep unanswered): the idle-crossing verdict takes the same route, whichever machine the asker is on', async () => {
  // The REMOTE asker's ask is DELIVERED on this machine and a turn of the target ends after that.
  const remote = settleWorld({ idleSince: { [LOCAL_TARGET]: T0 + 30_000 } });
  remoteAsk(remote, { id: 'ask_unanswered_far', fromMachine: FAR, expiresInMs: 600_000 });
  remote.store.mutate('sessionAskMarkDelivered', { id: 'ask_unanswered_far', deliveredAtMs: T0 });
  remote.clock.ms = T0 + 30_000;
  assert.deepEqual(await sweepAsks(remote.deps), { unanswered: 1, expired: 0 });
  const settle = assertExactlyOneNotice(remote, { counterparty: LOCAL_ASKER, machine: FAR, why: 'sweep/unanswered/remote' });
  assert.equal(settle.payload.state, 'unanswered');
  assert.equal(settle.payload.reason, 'no_reply');

  const local = settleWorld({ idleSince: { [LOCAL_TARGET]: T0 + 30_000 } });
  const created = await createAsk({ callerSessionId: LOCAL_ASKER, to: LOCAL_TARGET, question: 'green?' }, local.deps);
  local.store.mutate('sessionAskMarkDelivered', { id: created.ask_id, deliveredAtMs: T0 });
  local.clock.ms = T0 + 30_000;
  assert.deepEqual(await sweepAsks(local.deps), { unanswered: 1, expired: 0 });
  assertExactlyOneNotice(local, { counterparty: LOCAL_ASKER, why: 'sweep/unanswered/local' });
  // A second sweep finds nothing open: ONE verdict, never one per tick.
  local.clock.ms += 60_000;
  await sweepAsks(local.deps);
  assertExactlyOneNotice(local, { counterparty: LOCAL_ASKER, why: 'sweep/unanswered/local, second tick' });
});

// ---------------------------------------------------------------------------------------------
// 4/5. the two undeliverable notices the drain raises
// ---------------------------------------------------------------------------------------------

test('path 4 (failAskRow): the asker is told once, on its OWN machine — local reply here, ask.settle home there', async () => {
  // REMOTE asker: the ask row names the machine the asker runs on.
  const remote = settleWorld();
  remoteAsk(remote, { id: 'ask_gone_far', fromMachine: FAR });
  const event = eventRow(remote, {
    target: LOCAL_TARGET,
    kind: 'session.ask',
    payload: { ask_id: 'ask_gone_far', from: LOCAL_ASKER, from_title: 'asker', question: 'green?' },
  });
  assert.equal(await remote.askUndeliverable.noteAskUnreachable([event], 'exited', LOCAL_TARGET), 1);
  const settle = assertExactlyOneNotice(remote, { counterparty: LOCAL_ASKER, machine: FAR, why: 'failAskRow/remote' });
  assert.equal(settle.payload.state, 'unanswered');
  assert.match(String(settle.payload.reason), /^target_unreachable:/, 'the word the notice carries');
  assert.equal(remote.asks()[0].state, 'unanswered', 'the ask row is settled FIRST, and only then noticed');
  // Re-running the notice on the same (now settled) row tells nobody a second time.
  assert.equal(await remote.askUndeliverable.noteAskUnreachable([event], 'exited', LOCAL_TARGET), 0);
  assertExactlyOneNotice(remote, { counterparty: LOCAL_ASKER, machine: FAR, why: 'failAskRow/remote, second tick' });

  // LOCAL asker: unchanged — one local reply, nothing on the wire.
  const local = settleWorld();
  const created = await createAsk({ callerSessionId: LOCAL_ASKER, to: LOCAL_TARGET, question: 'green?' }, local.deps);
  const localEvent = eventRow(local, {
    target: LOCAL_TARGET,
    kind: 'session.ask',
    payload: { ask_id: created.ask_id, from: LOCAL_ASKER, from_title: 'asker', question: 'green?' },
  });
  assert.equal(await local.askUndeliverable.noteAskUnreachable([localEvent], 'exited', LOCAL_TARGET), 1);
  const reply = assertExactlyOneNotice(local, { counterparty: LOCAL_ASKER, why: 'failAskRow/local' });
  assert.match(String(reply.payload.reason), /^target_unreachable:/);
  assert.equal(await local.askUndeliverable.noteAskUnreachable([localEvent], 'exited', LOCAL_TARGET), 0);
  assertExactlyOneNotice(local, { counterparty: LOCAL_ASKER, why: 'failAskRow/local, second tick' });
});

test('path 5 (failReplyRow): the REPLIER is told once — and it is told on the machine it runs on', async () => {
  // The ORIGIN's own settlement of a SHADOW row writes a local `session.reply` whose `from` is the
  // far machine's session (lib/program/session-ask-peer.js#askSettleHandler), so the reply row this
  // path settles names a machine in the ASK ROW: the one the replier runs on.
  const remote = settleWorld();
  remoteAsk(remote, { id: 'ask_shadow_far', toMachine: FAR, to: FAR_TARGET });
  const replyRow = eventRow(remote, {
    target: LOCAL_ASKER,
    kind: 'session.reply',
    payload: { ask_id: 'ask_shadow_far', from: FAR_TARGET, from_title: 'far target', state: 'answered', answer: 'green' },
  });
  assert.equal(await remote.askUndeliverable.noteAskUnreachable([replyRow], 'not_in_map', LOCAL_ASKER), 1);
  const settle = assertExactlyOneNotice(remote, { counterparty: FAR_TARGET, machine: FAR, why: 'failReplyRow/remote', settlingId: replyRow.id });
  assert.equal(String(settle.payload.ask_id), 'ask_shadow_far');
  assert.match(String(settle.payload.reason), /^asker_gone:/, 'the one line the replier is owed');
  // The reply row itself is terminal, with a reason — and a terminal row is never claimed again,
  // which is the guarantee the drain's ONE notice per row rests on (the store's settle is by id, so the
  // unsettled-row rule is what keeps this from being a per-tick line; the notice chain has its own
  // guard, asserted in the LOCAL case below).
  const settledRow = remote.events().find((entry) => entry.id === replyRow.id);
  assert.equal(settledRow.state, 'target_gone');
  assert.match(String(settledRow.last_error), /^asker_gone:/);
  assert.equal(
    remote.store.mutate('programEventClaim', { leaseOwner: 'other', leaseMs: 5_000, limit: 10, nowMs: T0 })
      .filter((row) => row.id === replyRow.id).length,
    0,
    'a terminal row is never claimed into a second notice',
  );

  // A LOCAL replier (an ordinary local ask/reply whose asker then went away): one local line. The row
  // settled here is the reply the LOCAL path really wrote (replyAsk's own notice to the asker).
  const local = settleWorld();
  const created = await createAsk({ callerSessionId: LOCAL_ASKER, to: LOCAL_REPLIER, question: 'green?' }, local.deps);
  await replyAsk({ callerSessionId: LOCAL_REPLIER, ask_id: created.ask_id, answer: 'green' }, local.deps);
  const localRow = local.events().find((entry) => entry.kind === 'session.reply' && entry.target_ctm_session_id === LOCAL_ASKER);
  assert.ok(localRow, 'the local reply row exists');
  assert.equal(await local.askUndeliverable.noteAskUnreachable([localRow], 'not_in_map', LOCAL_ASKER), 1);
  assertExactlyOneNotice(local, { counterparty: LOCAL_REPLIER, why: 'failReplyRow/local', settlingId: localRow.id });
  // ...and the notice is never noticed again, whoever is gone (the chain end).
  const notice = local.events().find((entry) => entry.kind === 'session.reply' && entry.id !== localRow.id);
  assert.equal(await local.askUndeliverable.noteAskUnreachable([notice], 'not_in_map', LOCAL_REPLIER), 0);
  assertExactlyOneNotice(local, { counterparty: LOCAL_REPLIER, why: 'failReplyRow/local, notice of the notice', settlingId: localRow.id });
});

// ---------------------------------------------------------------------------------------------
// the constant the two clocks share
// ---------------------------------------------------------------------------------------------

test('the origin grace is the registered 2-minute value, read at CALL time', () => {
  // The shadow branch of the sweep is the one place the grace is applied; this pins the value the
  // meta-test above moves past, so a future change to it cannot silently change these paths' timing.
  assert.equal(settleGraceMs(), 120_000);
});
