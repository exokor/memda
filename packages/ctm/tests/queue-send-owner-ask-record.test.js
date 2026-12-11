'use strict';
// The ROUTE-level pin for the delivered
// answer. `POST /api/sessions/:id/queue-send` must hand the owner-question store BOTH the ask row id and
// the session the text was actually DELIVERED to; the store refuses a row belonging to another asker
// (`wrong_session`), and that refusal never fails a send whose bytes already reached the terminal.
//
// The route now reads the question row BEFORE the PTY write — a
// settled row is refused 409 `question_settled` (nothing written), a repeat of the same answer is 200
// `duplicate:true` (nothing written), and two racing sends for one question id can never both write
// (409 `in_flight`). A delivery whose text is one of the question's options settles the row, so the
// 200 body carries `settled:true`.
//
// Split out of tests/queue-autosend-truth.test.js (which sat at 1496 of its 1500-line ceiling) rather than
// growing it past the cap: the delivery is stubbed here, so this file is about the record call alone and
// needs no PTY, no terminal tail and no image store.
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const queueSend = require('../lib/api/session-queue-send');
const programsState = require('../lib/api/programs/state');
const { createProgramStore } = require('../lib/storage/program-store');
const { createOwnerQuestions } = require('../lib/program/owner-questions');

const SID = '11111111-2222-4333-8444-555555555555';
const OTHER_SID = '99999999-8888-4777-8666-555555555555';
const SESSION_ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const T0 = 1_700_000_000_000;

// The seam: every configure() call installs a fresh collector, so a test sees exactly what the route
// handed the store and can drive the store's own refusal without a real program store in this process.
function mount({ record = () => ({ changed: true }), verdict = () => ({ verdict: 'deliver' }) } = {}) {
  const calls = [];
  const verdicts = [];
  const writes = [];
  queueSend._resetForTests();
  queueSend.configure({
    readRawBody: async (req) => Buffer.from(JSON.stringify(req.body)),
    hasLocalSession: (id) => id === SID,
    getSession: (id) => (id === SID ? { id, ptyProcess: {} } : null),
    sessionIdRe: SESSION_ID_RE,
    imagesDir: '',
    sendQueueItemToTerminal: async () => { writes.push(1); return { posted: true }; },
    now: () => T0,
    log: () => {},
    deliveryVerdict: (args) => { verdicts.push(args); return verdict(args); },
    recordDelivery: (args) => { calls.push(args); return record(args); },
  });
  return { calls, verdicts, writes };
}

function call(body, sessionId = SID) {
  return new Promise((resolve) => {
    const res = {
      headersSent: false,
      writableEnded: false,
      writeHead(status) { this.status = status; this.headersSent = true; },
      end(text) { this.writableEnded = true; resolve({ status: this.status, body: JSON.parse(text) }); },
    };
    queueSend.handleQueueSend({ body, headers: {}, resume() {} }, res, null, encodeURIComponent(sessionId));
  });
}

test('Correction: the recorder is handed the session the text was DELIVERED to', async () => {
  const { calls } = mount();
  const sent = await call({ txnId: 'qs:ask-1:1', text: 'go ahead', ownerAskId: 'oq_1111111111111111', ownerAskVia: 'desktop' });

  assert.equal(sent.status, 200);
  assert.equal(sent.body.delivered, true);
  assert.equal(calls.length, 1, 'exactly one record attempt');
  assert.equal(calls[0].id, 'oq_1111111111111111', 'the ask the body named');
  assert.equal(calls[0].sessionId, SID, 'and the session the text actually reached — the store guards on it');
  assert.equal(calls[0].answerText, 'go ahead');
  assert.equal(calls[0].answeredVia, 'desktop');
  assert.equal(calls[0].answeredAtMs, T0, 'the route stamps the store with its own clock');
});

test('Correction: a wrong-session refusal records nothing and the send still stands', async () => {
  const { calls } = mount({ record: () => ({ ok: false, changed: false, code: 'wrong_session' }) });
  const savedError = console.error;
  console.error = () => {};
  let sent;
  try {
    // The body names an ask that belongs to another asker: the text still goes to THIS session.
    sent = await call({ txnId: 'qs:ask-2:1', text: 'not yours', ownerAskId: 'oq_2222222222222222', ownerAskVia: 'desktop' });
  } finally { console.error = savedError; }

  assert.equal(sent.status, 200, 'the answer reached the session it was sent to');
  assert.equal(sent.body.delivered, true, 'a refused ask write never fails the delivery');
  assert.equal(calls.length, 1, 'the refusal was the store’s, not a skipped call');
  assert.equal(calls[0].sessionId, SID);
});

test('A send that answers no ask never touches the ask store', async () => {
  const { calls, verdicts } = mount();
  const plain = await call({ txnId: 'qs:ask-3:1', text: 'no ask here' });
  assert.equal(plain.status, 200);
  assert.equal(calls.length, 0);
  assert.equal(verdicts.length, 0, 'no ownerAskId means no pre-write verdict read');
});

test('A malformed ownerAskId is the caller’s 400 naming the field, never a silent no-record', async () => {
  mount();
  const long = await call({ txnId: 'qs:ask-4:1', text: 'hi', ownerAskId: 'o'.repeat(81) });
  assert.equal(long.status, 400);
  assert.equal(long.body.code, 'bad_request');
  assert.equal(long.body.field, 'ownerAskId');

  const wrongType = await call({ txnId: 'qs:ask-5:1', text: 'hi', ownerAskVia: 7 });
  assert.equal(wrongType.status, 400);
  assert.equal(wrongType.body.field, 'ownerAskVia');
});

test('A store fault is reported and the delivered answer still answers 200', async () => {
  const { calls } = mount({ record: () => { throw new Error('store unavailable'); } });
  const savedError = console.error;
  console.error = () => {};
  let sent;
  try {
    sent = await call({ txnId: 'qs:ask-6:1', text: 'delivered anyway', ownerAskId: 'oq_3333333333333333' });
  } finally { console.error = savedError; }
  assert.equal(calls.length, 1);
  assert.equal(sent.status, 200, 'the bytes reached the PTY, so the send stands');
  assert.equal(sent.body.delivered, true);
});

test('A send to a session this host does not run is a 404 and records nothing', async () => {
  const { calls } = mount();
  const sent = await call({ txnId: 'qs:ask-7:1', text: 'elsewhere', ownerAskId: 'oq_4444444444444444' }, OTHER_SID);
  assert.equal(sent.status, 404);
  assert.equal(sent.body.code, 'session_not_found');
  assert.equal(calls.length, 0, 'a session this host does not hold never reaches the ask store');
});

// -------------------------------------------------------------------------------------------
// The per-question delivery guard
// -------------------------------------------------------------------------------------------

test('a second send of the SAME answer with a different txnId is 200 duplicate and writes nothing again', async () => {
  let reads = 0;
  const { calls, writes } = mount({
    // Model the row: the first read sees an open, unanswered row; the answer is recorded by the first
    // send, so the second read sees it already there.
    verdict: () => { reads += 1; return reads === 1 ? { verdict: 'deliver' } : { verdict: 'duplicate' }; },
    record: () => ({ ok: true, changed: true, settled: false }),
  });
  const first = await call({ txnId: 'qs:q:1', text: 'Approve landings', ownerAskId: 'oq_aaa', ownerAskVia: 'desktop' });
  const second = await call({ txnId: 'qs:q:2', text: 'Approve landings', ownerAskId: 'oq_aaa', ownerAskVia: 'desktop' });

  assert.equal(first.status, 200);
  assert.equal(first.body.duplicate, false);
  assert.equal(second.status, 200);
  assert.equal(second.body.duplicate, true, 'the repeat replays as a duplicate');
  assert.equal(second.body.delivered, true);
  assert.equal(writes.length, 1, 'the PTY was written exactly once in total');
  assert.equal(calls.length, 1, 'and the answer was recorded exactly once');
  assert.equal(reads, 2, 'both sends read the row before deciding');
});

test('the duplicate response is byte-shaped like the successful one plus duplicate:true', async () => {
  mount({ verdict: () => ({ verdict: 'duplicate', row: { state: 'open', answer_text: 'Approve landings' } }) });
  const sent = await call({ txnId: 'qs:q:3', text: 'Approve landings', ownerAskId: 'oq_aaa' });
  assert.equal(sent.status, 200);
  assert.deepEqual(Object.keys(sent.body).sort(), ['delivered', 'duplicate', 'ok', 'txnId']);
  assert.equal(sent.body.txnId, 'qs:q:3');
});

test('a send for a SETTLED question is 409 question_settled naming state/closeKind/answerText, and nothing is written', async () => {
  const { writes, calls, verdicts } = mount({
    verdict: () => ({ verdict: 'settled', row: { state: 'answered', close_kind: 'answered', answer_text: 'Approve tools-verification landings' } }),
  });
  const sent = await call({ txnId: 'qs:q:4', text: 'Approve tools-verification landings', ownerAskId: 'oq_bbb' });
  assert.equal(sent.status, 409);
  assert.equal(sent.body.ok, false);
  assert.equal(sent.body.code, 'question_settled');
  assert.equal(sent.body.state, 'answered');
  assert.equal(sent.body.closeKind, 'answered');
  assert.equal(sent.body.answerText, 'Approve tools-verification landings');
  assert.equal(writes.length, 0, 'a settled question is never pasted again');
  assert.equal(calls.length, 0);
  assert.equal(verdicts.length, 1);
});

test('an owner-dismissed row reports closeKind owner_dismissed', async () => {
  mount({ verdict: () => ({ verdict: 'settled', row: { state: 'withdrawn', close_kind: 'owner_dismissed', answer_text: '' } }) });
  const sent = await call({ txnId: 'qs:q:5', text: 'yes', ownerAskId: 'oq_ccc' });
  assert.equal(sent.status, 409);
  assert.equal(sent.body.state, 'withdrawn');
  assert.equal(sent.body.closeKind, 'owner_dismissed');
});

test('two concurrent sends for one question id write exactly once; the other is 409 in_flight', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { writes, verdicts } = mount({
    verdict: async () => { await gate; return { verdict: 'deliver' }; },
    record: () => ({ ok: true, changed: true, settled: false }),
  });
  const first = call({ txnId: 'qs:race:1', text: 'go', ownerAskId: 'oq_race' });
  const second = call({ txnId: 'qs:race:2', text: 'go', ownerAskId: 'oq_race' });
  release();
  const [a, b] = await Promise.all([first, second]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 409], 'one delivery, one refusal');
  const refused = a.status === 409 ? a : b;
  assert.equal(refused.body.code, 'in_flight');
  assert.equal(refused.body.txnId, a.status === 409 ? 'qs:race:1' : 'qs:race:2');
  assert.equal(writes.length, 1, 'exactly one PTY write');
  assert.equal(verdicts.length, 1, 'the loser never even read the row');
});

test('the in-flight reservation is released, so a later send for the same question is not stuck', async () => {
  const { writes } = mount({ record: () => ({ ok: true, changed: true, settled: false }) });
  const a = await call({ txnId: 'qs:rel:1', text: 'one', ownerAskId: 'oq_rel' });
  const b = await call({ txnId: 'qs:rel:2', text: 'two', ownerAskId: 'oq_rel' });
  assert.equal(a.status, 200);
  assert.equal(b.status, 200, 'the first send released the question key');
  assert.equal(writes.length, 2, 'a different free-text answer is delivered again');
});

test('a DIFFERENT answer on an open row is delivered and replaces the stored answer', async () => {
  const seen = [];
  const { writes, calls } = mount({ record: (args) => { seen.push(args.answerText); return { ok: true, changed: true, settled: false }; } });
  await call({ txnId: 'qs:d:1', text: 'the first arm, please', ownerAskId: 'oq_d' });
  await call({ txnId: 'qs:d:2', text: 'changed my mind', ownerAskId: 'oq_d' });
  assert.equal(writes.length, 2, 'both deliveries reached the PTY');
  assert.deepEqual(seen, ['the first arm, please', 'changed my mind'], 'the newest text is the one recorded');
});

test('a store fault in the pre-write verdict falls back to today’s behaviour (delivered) and is logged once', async () => {
  const { writes, calls } = mount({ verdict: () => { throw new Error('verdict store down'); } });
  const lines = [];
  const savedError = console.error;
  console.error = (...args) => { lines.push(args.join(' ')); };
  let sent;
  try {
    sent = await call({ txnId: 'qs:f:1', text: 'go ahead', ownerAskId: 'oq_f' });
  } finally { console.error = savedError; }
  assert.equal(sent.status, 200, 'an unreadable verdict never refuses a send');
  assert.equal(sent.body.delivered, true);
  assert.equal(writes.length, 1, 'the send still went through');
  assert.equal(calls.length, 1);
  assert.equal(lines.filter((line) => line.includes('owner-ask delivery verdict failed')).length, 1, 'reported exactly once');
});

// -------------------------------------------------------------------------------------------
// The 200 body reflects whether the delivery settled the row
// -------------------------------------------------------------------------------------------

test('a delivery whose text is an option of the question returns settled:true', async () => {
  const { calls } = mount({ record: () => ({ ok: true, changed: true, settled: true, question: { id: 'oq_opt', state: 'answered' } }) });
  const sent = await call({ txnId: 'qs:opt:1', text: 'Approve landings', ownerAskId: 'oq_opt', ownerAskVia: 'desktop' });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.settled, true);
  assert.equal(sent.body.delivered, true);
  assert.equal(calls.length, 1);
});

test('a free-text delivery that does not match an option omits settled (the row stays open)', async () => {
  mount({ record: () => ({ ok: true, changed: true, settled: false }) });
  const sent = await call({ txnId: 'qs:free:1', text: 'what does the check cover?', ownerAskId: 'oq_free' });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.delivered, true);
  assert.equal('settled' in sent.body, false, 'no settled key at all, byte-identical to the pre-change body');
});

// -------------------------------------------------------------------------------------------
// meta-test — 20 concurrent sends for one question id, through the REAL store, write once
// -------------------------------------------------------------------------------------------

test('meta-test: 20 concurrent sends, 20 distinct txnIds, one terminal write and one closeRow', async () => {
  const db = new Database(':memory:');
  try {
    const ops = [];
    const store = createProgramStore({ getCoreDb: () => db });
    store.ensureOnce(db);
    const questions = createOwnerQuestions({
      store: (op, args) => { ops.push(op); return store.mutate(op, args); },
      db: () => db,
      nowMs: () => T0,
      ownerEvidence: async () => ({ transcriptRows: [], programmaticSubmissions: [] }),
    });
    const opened = await questions.open({
      askerSessionId: SID, question: 'Approve the tools-verification landings for this lane?',
      ask: 'Approve the tools-verification landings?', howToAnswer: 'Tap an option.', options: ['Approve landings', 'Hold'],
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));

    // The route reads its store off the shared programs leaf — the SAME instance the row was opened on.
    programsState._deps = { ownerQuestions: questions };
    const writes = [];
    queueSend._resetForTests();
    queueSend.configure({
      readRawBody: async (req) => Buffer.from(JSON.stringify(req.body)),
      hasLocalSession: (id) => id === SID,
      getSession: (id) => (id === SID ? { id, ptyProcess: {} } : null),
      sessionIdRe: SESSION_ID_RE,
      imagesDir: '',
      sendQueueItemToTerminal: async () => { writes.push(1); return { posted: true }; },
      now: () => T0,
      log: () => {},
    });
    const sends = [];
    for (let i = 0; i < 20; i++) {
      sends.push(call({ txnId: `qs:meta:${i}`, text: 'Approve landings', ownerAskId: opened.question.id, ownerAskVia: 'desktop' }));
    }
    const results = await Promise.all(sends);
    const delivered = results.filter((r) => r.status === 200 && r.body.delivered === true);
    const refused = results.filter((r) => r.status === 409);
    assert.equal(delivered.length, 1, 'exactly one delivery wins');
    assert.ok(refused.every((r) => r.body.code === 'in_flight'), 'every loser is in_flight (they raced the winner)');
    assert.equal(writes.length, 1, 'exactly one terminal write');
    assert.equal(ops.filter((op) => op === 'ownerQuestionClose').length, 1, 'exactly one closeRow write');
    const row = db.prepare('SELECT state, close_kind, answer_text FROM owner_questions WHERE id = ?').get(opened.question.id);
    assert.equal(row.state, 'answered');
    assert.equal(row.close_kind, 'answered');
    assert.equal(row.answer_text, 'Approve landings');
  } finally {
    delete programsState._deps;
    db.close();
  }
});
