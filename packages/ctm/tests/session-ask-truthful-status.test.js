'use strict';

// @test-inputs: ../lib/program/session-asks.js ../lib/program/ask-undeliverable.js ../lib/program/events.js ../lib/program/events-render.js ../lib/program/store-read.js ../lib/program/stage.js ../lib/storage/program-store.js ../lib/program/events/

// "Status tells the truth": three
// statuses that used to lie, pinned here:
//
//   A cross-machine ask whose `ask.deliver` op the member ACCEPTED leaves the ORIGIN's shadow row
//          `queued` with `delivered_at_ms` NULL forever (the census: 3 of 3 asks read `queued` for 10+
//          minutes after the other machine had taken them). The row must read `delivered`, stamped.
//   An `ask.settle` row with an EMPTY `machine_instance_id` can never be delivered anywhere, and
//          the drain put it back `pending` under `ask_settle_no_machine` on every tick — forever. It is
//          terminal once it is older than one retry window, and the producer refuses the row at all.
//   A `session.reply` whose ASKER is gone was dropped in silence (ask-undeliverable handled
//          `session.ask` rows only): the replier was never told its answer went nowhere.
//
// TIER: unit. One in-memory better-sqlite3 program store, every platform fact faked, no port, no
// process, no wall clock. The transport is a stub that answers exactly what
// lib/program/session-ask-peer.js#askDeliverHandler answers when the member takes the ask.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createEventRouter, EVENT_BACKOFF } = require('../lib/program/events');
const { createAsk, sweepAsks, enqueueAskSettleOutbox, ASK_PROGRAM_ID } = require('../lib/program/session-asks');

const AT_MS = Date.parse('2026-11-15T00:00:00.000Z');
const INST_T = 'inst-target-b';
const ASKER = 'sess-asker';
const REPLIER = 'sess-replier';
// The two targets: one this machine holds, one the mirror catalog says lives on INST_T.
const LOCAL = 'sess-local';
const REMOTE = 'sess-remote';
const GONE = 'sess-gone';
// A second session this machine does not hold: the "both ends are gone" case the notice chain must end on.
const GONE_TOO = 'sess-gone-too';

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

/** One origin machine: its program store, its own sessions, its own clock and its stub transport. */
function world({ accepted = true } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const sessions = new Map([
    [ASKER, { id: ASKER, title: 'asker-title' }],
    [REPLIER, { id: REPLIER, title: 'replier-title' }],
    [LOCAL, { id: LOCAL, title: 'local-title' }],
  ]);
  const sends = [];
  let clock = AT_MS;
  const deps = {
    mutate: (op, args) => store.mutate(op, args),
    db,
    now: () => clock,
    sessionExists: (id) => sessions.has(String(id)),
    sessionTitle: (id) => {
      const session = sessions.get(String(id));
      return session ? String(session.title) : null;
    },
    sessionsByTitle: () => [],
    sessionIsRemote: () => false,
    sessionIsWorker: () => false,
    remoteMachineOf: (to) => (String(to) === REMOTE ? INST_T : ''),
    // The member's own answer (lib/program/session-ask-peer.js#askDeliverHandler): it took the ask and
    // names the binding the origin's shadow row is pinned to. `accepted:false` is its refusal shape.
    sendToMachine: async (request) => {
      sends.push(request);
      if (!accepted) return { ok: true, result: { ok: false, code: 'target_not_found' } };
      return {
        ok: true,
        result: { ok: true, to_ctm_session_id: REMOTE, to_title: 'remote-title', machine_instance_id: INST_T },
      };
    },
  };
  return {
    db,
    store,
    deps,
    sends,
    advance: (ms) => { clock += ms; },
    rows: (sql, ...params) => db.prepare(sql).all(...params),
    row: (sql, ...params) => db.prepare(sql).get(...params),
  };
}

/** One origin machine's drain, wired the way lib/program/events-wiring.js#startProgramEvents wires it. */
function routerFor(w, extra = {}) {
  const calls = [];
  const router = createEventRouter({
    store: (op, args) => w.store.mutate(op, args),
    db: w.db,
    now: () => w.deps.now(),
    sessionAlive: () => true,
    isIdle: () => true,
    submit: async (args) => { calls.push(args); return { ok: true }; },
    ...extra,
  });
  return { router, calls };
}

/** The row `lib/program/session-asks.js#enqueueAskEvent` writes — the program_events queue. */
function enqueueRow(w, { target, kind, payload, createdAtMs = AT_MS, nextRetryAtMs = AT_MS }) {
  const row = w.store.mutate('programEventEnqueue', {
    programId: ASK_PROGRAM_ID,
    targetCtmSessionId: target,
    kind,
    payloadJson: JSON.stringify(payload),
    nextRetryAtMs,
    createdAtMs,
  });
  return Number(row && row.id);
}

const eventRow = (w, id) => w.row('SELECT * FROM program_events WHERE id = ?', id);
const askRow = (w, id) => w.row('SELECT * FROM session_asks WHERE id = ?', id);

// --- The origin row tells the truth once the member accepted ---------------------------------

test('a cross-machine ask the member ACCEPTED reads delivered (stamped) at the origin', async () => {
  const w = world();
  const created = await createAsk({ callerSessionId: ASKER, to: REMOTE, question: 'is the gate green?' }, w.deps);

  // The op really crossed, addressed to the machine the mirror catalog named.
  assert.equal(w.sends.length, 1);
  assert.equal(w.sends[0].op, 'ask.deliver');
  assert.equal(w.sends[0].machineInstanceId, INST_T);

  const row = askRow(w, created.ask_id);
  assert.equal(row.to_machine_instance_id, INST_T, 'the shadow is bound to the machine that accepted');
  assert.equal(row.to_ctm_session_id, REMOTE, 'and to the session id that machine resolved');
  assert.equal(row.state, 'delivered', 'the origin row reads delivered once the member accepted it');
  assert.equal(row.delivered_at_ms, AT_MS, 'deliveredAtMs is set — the instant the member answered');
  // The surface the asker reads first needs no second read of the store to be truthful.
  assert.equal(created.state, 'delivered');
});

test('the member\'s REFUSAL still settles the shadow declined, never delivered', async () => {
  const w = world({ accepted: false });
  await assert.rejects(
    () => createAsk({ callerSessionId: ASKER, to: REMOTE, question: 'gate?' }, w.deps),
    (error) => error.code === 'target_not_found',
  );
  const row = w.rows('SELECT * FROM session_asks');
  assert.equal(row.length, 1);
  assert.equal(row[0].state, 'declined');
  assert.equal(row[0].delivered_at_ms, null);
});

test('the existing sweep still settles a DELIVERED ask unanswered, on the machine that owns the row', async () => {
  const w = world();
  const created = await createAsk({ callerSessionId: ASKER, to: LOCAL, question: 'still there?' }, w.deps);
  assert.equal(askRow(w, created.ask_id).state, 'queued', 'the LOCAL row starts queued — unchanged');
  w.store.mutate('sessionAskMarkDelivered', { id: created.ask_id, deliveredAtMs: AT_MS });
  // One turn ended after the ask arrived, and no reply came: idle-crossing rule.
  const summary = await sweepAsks({ ...w.deps, idleSince: () => AT_MS + 1 });
  assert.deepEqual(summary, { unanswered: 1, expired: 0 });
  assert.equal(askRow(w, created.ask_id).state, 'unanswered');
});

// --- A settle that names no machine is terminal after one retry window -----------------------

test('an ask.settle with no machine id settles target_gone once it is older than one retry window', async () => {
  const w = world();
  const id = enqueueRow(w, {
    target: ASKER,
    kind: 'ask.settle',
    payload: { ask_id: 'ask_x', state: 'answered', answer: 'yes', machine_instance_id: '' },
  });

  // First attempt: nothing has failed for that reason yet, so it is re-queued under the code.
  const first = await routerFor(w).router.drainOnce();
  assert.equal(first.gone, 0);
  assert.equal(first.pending, 1);
  assert.equal(eventRow(w, id).state, 'pending');
  assert.equal(eventRow(w, id).last_error, 'ask_settle_no_machine');

  // Still INSIDE the window (t + 30 s): it keeps its backoff — it has not failed for long enough.
  w.advance(30_000);
  await routerFor(w).router.drainOnce();
  assert.equal(eventRow(w, id).state, 'pending');

  // Past one retry window (t + 70 s) the row is terminal: never retried forever.
  w.advance(40_000);
  const third = await routerFor(w).router.drainOnce();
  assert.equal(third.gone, 1);
  assert.equal(eventRow(w, id).state, 'target_gone');
  assert.equal(eventRow(w, id).last_error, 'ask_settle_no_machine', 'the reason is the code it kept failing with');

  // A later tick finds it terminal and writes nothing more.
  w.advance(EVENT_BACKOFF.maxMs * 4);
  await routerFor(w).router.drainOnce();
  assert.equal(eventRow(w, id).state, 'target_gone');
});

test('the producer refuses to enqueue an ask.settle with an empty machine id (one REPORT line)', async () => {
  const w = world();
  const reported = [];
  const realError = console.error;
  console.error = (...args) => reported.push(args.map(String).join(' '));
  let out;
  try {
    out = await enqueueAskSettleOutbox(
      w.deps,
      { id: 'ask_x', fromCtmSessionId: ASKER, toCtmSessionId: LOCAL, fromMachineInstanceId: '' },
      'answered',
      'yes',
    );
  } finally {
    console.error = realError;
  }
  assert.equal(out, null, 'no outbox row is written for a settle that names no machine');
  assert.equal(reported.length, 1, 'exactly one console.error (REPORT disposition)');
  assert.match(reported[0], /ask\.settle/);
  assert.equal(w.row('SELECT COUNT(*) AS n FROM program_events').n, 0, 'and nothing was queued');
});

// --- A reply whose asker is gone tells the replier once --------------------------------------

test('a session.reply whose asker is gone settles target_gone and tells the replier once', async () => {
  const w = world();
  const replyId = enqueueRow(w, {
    target: GONE,
    kind: 'session.reply',
    payload: { ask_id: 'ask_r', from: REPLIER, from_title: 'replier-title', state: 'answered', answer: 'green, 4123 passed' },
  });
  const alive = (id) => String(id) !== GONE;

  const first = await routerFor(w, { sessionAlive: alive }).router.drainOnce();
  assert.equal(first.gone, 1);
  const settled = eventRow(w, replyId);
  assert.equal(settled.state, 'target_gone', 'the undeliverable reply is terminal, with a reason');
  assert.ok(String(settled.last_error || '').length > 0, 'a target_gone settle always names a reason');

  const notices = w.rows("SELECT * FROM program_events WHERE kind = 'session.reply' AND id <> ?", replyId);
  assert.equal(notices.length, 1, 'exactly ONE line back to the replier');
  assert.equal(notices[0].target_ctm_session_id, REPLIER);
  const payload = JSON.parse(notices[0].payload_json);
  assert.equal(payload.ask_id, 'ask_r');
  assert.match(String(payload.reason), /^asker_gone:/, 'the line says WHY it was not delivered');

  // No further retry: the next tick finds the reply terminal and produces no second notice.
  w.advance(EVENT_BACKOFF.maxMs);
  await routerFor(w, { sessionAlive: alive }).router.drainOnce();
  assert.equal(
    w.row("SELECT COUNT(*) AS n FROM program_events WHERE kind = 'session.reply'").n,
    2,
    'one notice and no more — the reply row is never re-queued',
  );
});

test('a notice is never noticed again — two gone sessions cannot ping-pong forever', async () => {
  const w = world();
  const replyId = enqueueRow(w, {
    target: GONE,
    kind: 'session.reply',
    payload: { ask_id: 'ask_r', from: GONE_TOO, from_title: 'gone-too', state: 'answered', answer: 'green' },
  });
  const nobodyThere = () => false;

  await routerFor(w, { sessionAlive: nobodyThere }).router.drainOnce();
  // The one notice is addressed to the replier, which is gone as well.
  const notices = w.rows("SELECT * FROM program_events WHERE kind = 'session.reply' AND id <> ?", replyId);
  assert.equal(notices.length, 1, 'exactly one line is written, whoever reads it');
  assert.equal(notices[0].target_ctm_session_id, GONE_TOO);

  // The next tick settles THAT row target_gone and stops: a notice never starts another notice.
  await routerFor(w, { sessionAlive: nobodyThere }).router.drainOnce();
  assert.equal(eventRow(w, notices[0].id).state, 'target_gone');
  assert.equal(
    w.row("SELECT COUNT(*) AS n FROM program_events WHERE kind = 'session.reply'").n,
    2,
    'the chain ends at the notice — no third row, however many ticks run',
  );
  w.advance(EVENT_BACKOFF.maxMs * 4);
  await routerFor(w, { sessionAlive: nobodyThere }).router.drainOnce();
  assert.equal(w.row("SELECT COUNT(*) AS n FROM program_events WHERE kind = 'session.reply'").n, 2);
});

// --- A CROSS-MACHINE asker's verdict leaves as an ask.settle row ---------------
//
// An ask whose ASKER runs on
// another machine must have its failure verdict travel home — never as a local `session.reply`
// addressed to a session this machine does not hold, which the drain's own local-liveness gate would
// settle `target_gone` and drop (the incident lib/program/ask-undeliverable.js#failAskRow fixes).

/** The ask row a cross-machine ask writes on the TARGET machine: asker on INST_T, target local here. */
function crossMachineAsk(w, { id, to, expiresAtMs = AT_MS + 60_000 }) {
  return w.store.mutate('sessionAskCreate', {
    id,
    fromCtmSessionId: ASKER,
    toCtmSessionId: to,
    question: 'is the gate green?',
    createdAtMs: AT_MS,
    expiresAtMs,
    fromMachineInstanceId: INST_T,
  });
}

test('a cross-machine ask whose LOCAL target is gone leaves ONE ask.settle row for the asker machine and ZERO local session.reply rows', async () => {
  const w = world();
  crossMachineAsk(w, { id: 'ask_cross_1', to: GONE });
  enqueueRow(w, {
    target: GONE,
    kind: 'session.ask',
    payload: { ask_id: 'ask_cross_1', from: ASKER, from_title: 'asker-title', question: 'is the gate green?' },
  });

  const summary = await routerFor(w, { sessionAlive: (id) => String(id) !== GONE }).router.drainOnce();
  assert.equal(summary.gone, 1, 'the local target is gone: the ask row is settled');

  // The ask row is terminal, exactly once (the guarded settle ran).
  assert.equal(askRow(w, 'ask_cross_1').state, 'unanswered');
  assert.equal(askRow(w, 'ask_cross_1').answer, null, 'the verdict never invents an answer');

  // Nothing was addressed to the foreign asker — the dropped-notice bug this file pins.
  assert.equal(
    w.row("SELECT COUNT(*) AS n FROM program_events WHERE kind = 'session.reply'").n,
    0,
    'no local session.reply targets a session this machine does not hold',
  );

  // Exactly ONE ask.settle row, addressed to the asker's machine, naming why.
  const settles = w.rows("SELECT * FROM program_events WHERE kind = 'ask.settle'");
  assert.equal(settles.length, 1, 'exactly one outbox row carries the verdict home');
  assert.equal(settles[0].program_id, ASK_PROGRAM_ID);
  assert.equal(settles[0].target_ctm_session_id, ASKER, 'it is addressed to the ASKER session');
  assert.equal(settles[0].state, 'pending');
  const payload = JSON.parse(settles[0].payload_json);
  assert.equal(payload.ask_id, 'ask_cross_1');
  assert.equal(payload.state, 'unanswered');
  assert.equal(payload.answer, null);
  assert.equal(payload.machine_instance_id, INST_T, 'the destination the origin must settle its shadow on');
  assert.equal(payload.expires_at_ms, AT_MS + 60_000, 'the origin\'s own deadline travels with the verdict');
  assert.match(String(payload.reason), /^target_unreachable:/, 'the verdict says WHY');
  assert.equal(payload.from_title, GONE, 'no title reader is wired here, so the id names the target — unchanged');

  // A second tick changes nothing: no further settle row (the guarded settle is the only writer), and
  // still no local reply for the foreign asker.
  w.advance(EVENT_BACKOFF.maxMs);
  await routerFor(w, { sessionAlive: (id) => String(id) !== GONE }).router.drainOnce();
  assert.equal(w.row("SELECT COUNT(*) AS n FROM program_events WHERE kind = 'ask.settle'").n, 1);
  assert.equal(w.row("SELECT COUNT(*) AS n FROM program_events WHERE kind = 'session.reply'").n, 0);
});

test('(regression): a LOCAL ask failure is unchanged — one local session.reply to the LOCAL asker, no ask.settle row', async () => {
  const w = world();
  // The LOCAL shape: the ask row carries no `from_machine_instance_id`, so the asker runs HERE.
  w.store.mutate('sessionAskCreate', {
    id: 'ask_local_1',
    fromCtmSessionId: LOCAL,
    toCtmSessionId: GONE,
    question: 'still there?',
    createdAtMs: AT_MS,
    expiresAtMs: AT_MS + 60_000,
  });
  enqueueRow(w, {
    target: GONE,
    kind: 'session.ask',
    payload: { ask_id: 'ask_local_1', from: LOCAL, from_title: 'local-title', question: 'still there?' },
  });

  await routerFor(w, { sessionAlive: (id) => String(id) !== GONE }).router.drainOnce();
  assert.equal(askRow(w, 'ask_local_1').state, 'unanswered');
  assert.equal(w.row("SELECT COUNT(*) AS n FROM program_events WHERE kind = 'ask.settle'").n, 0, 'nothing travels home');

  const notices = w.rows("SELECT * FROM program_events WHERE kind = 'session.reply'");
  assert.equal(notices.length, 1, 'exactly one local notice');
  assert.equal(notices[0].target_ctm_session_id, LOCAL);
  const payload = JSON.parse(notices[0].payload_json);
  assert.equal(payload.ask_id, 'ask_local_1');
  assert.equal(payload.from, GONE, 'the notice names the target that went away');
  assert.equal(payload.from_title, GONE, 'no title reader was wired, so the id is the name — unchanged');
  assert.equal(payload.state, 'unanswered');
  assert.match(String(payload.reason), /^target_unreachable:/);
  assert.equal('machine_instance_id' in payload, false, 'the local notice never grew a machine field');
});
