// @test-inputs: ../lib/program/owner-questions.js ../lib/program/owner-question-delivery.js ../lib/api/programs.js ../lib/api/programs/parts/02-handle-post.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/migrations/v70-owner-questions.js ../lib/owner-asks-decide.js
'use strict';

// CTM's own
// DELIVERY record settles the question, a repeat delivery is a duplicate, and the
// owner's Dismiss retires the row everywhere. Split out of tests/owner-questions.test.js (which
// sat at the 1,500-line cap) and beside tests/owner-asks-decide.test.js (also at its cap); the fixtures
// below are copied verbatim from tests/owner-questions.test.js, so this file stands alone.
//
// Tier: unit. The store is driven through its real ops on a temp db; the owner-evidence reader is
// injected so a test can prove a path does NOT read the transcript. No port, no timer, no real
// transcript.

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const { Readable } = require('node:stream');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createOwnerQuestions } = require('../lib/program/owner-questions');
const programsApi = require('../lib/api/programs');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const T0 = 1_700_000_000_000;
const DOOR_TOKEN = 'session-ask-door-token';
const OQ_TEXT = 'Say "go" and I will run the read-only check of 55 worktrees?';
const OQ_HOW = 'say "go"';
const OQ_ASK = 'Run the read-only check now?';
const OQ_SESSION = 'ctm-owner-question-em';
const OQ_TOKEN = DOOR_TOKEN;

// The route tests need the CTM runtime bearer (lib/api/programs/parts/02-handle-post.js
// `requireRuntimeBearer` reads `CTM_TOKEN` first). Set it for the whole file and restore in `after`
// (hygiene rule H-3: only this file's own env writes, restored in `finally`-style hooks).
const savedDoorEnv = {};
before(() => {
  for (const key of ['CTM_TOKEN', 'MEMDA_CTM_TOKEN', 'CTM_API_TOKEN']) savedDoorEnv[key] = process.env[key];
  process.env.CTM_TOKEN = OQ_TOKEN;
  delete process.env.MEMDA_CTM_TOKEN;
  delete process.env.CTM_API_TOKEN;
});
after(() => {
  for (const [key, value] of Object.entries(savedDoorEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function doorRecorder() {
  return {
    status: 0,
    body: '',
    writeHead(status) { this.status = status; return this; },
    end(body) { this.body = String(body || ''); return this; },
  };
}

/** A store over a fresh in-memory handle, with an injected clock, evidence reader and change hook. */
function oqWorld({ evidence = null, store: storeOverride = null, onChange = null } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const clock = { ms: T0 };
  const calls = [];
  const reader = async (...args) => {
    calls.push(args);
    return typeof evidence === 'function' ? evidence(...args) : (evidence || { transcriptRows: [], programmaticSubmissions: [] });
  };
  const questions = createOwnerQuestions({
    store: storeOverride || ((op, args) => store.mutate(op, args)),
    db: () => db,
    nowMs: () => clock.ms,
    ownerEvidence: reader,
    onChange,
  });
  return {
    db, store, clock, calls, questions,
    rows: () => db.prepare('SELECT * FROM owner_questions ORDER BY rowid ASC').all(),
  };
}

function oqReq(method, payload, { sessionId = OQ_SESSION, headers = {} } = {}) {
  const req = method === 'POST'
    ? Readable.from([Buffer.from(JSON.stringify(payload || {}))])
    : Readable.from([]);
  req.method = method;
  req.headers = { authorization: `Bearer ${OQ_TOKEN}`, ...headers };
  if (sessionId) req.headers['x-ctm-session-id'] = sessionId;
  return req;
}

// A `close()` refusal carries its `code` PLUS the `field` to fix and a
// non-empty `rule` naming why. Assert the trio without pinning the rule's prose.
function assertRefusal(result, { code, reason, field } = {}) {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, code);
  assert.equal(typeof result.rule, 'string', `a refusal names a rule (${code})`);
  assert.ok(result.rule.length > 0, `the rule is non-empty (${code})`);
  if (field !== undefined) assert.equal(result.field, field, `${code} names the field to fix`);
  if (reason !== undefined) assert.equal(result.reason, reason);
}

/** The four doors over one in-memory handle, through the real handler seam. */
function oqRouteWorld({ evidence = null } = {}) {
  const w = oqWorld({ evidence });
  const evidenceRows = [];
  programsApi.configure({
    dbModule: {
      dbFor: () => w.db,
      getDomainDb: () => w.db,
      programStoreMutate: (op, args) => w.store.mutate(op, args),
      getSetting: () => null,
      setSetting: () => {},
    },
    ownerEvidence: async () => (typeof evidence === 'function'
      ? evidence()
      : { transcriptRows: evidenceRows.slice(), programmaticSubmissions: [] }),
  });
  return { ...w, handlers: programsApi._handlers(), evidenceRows };
}

// ── CTM's own delivery record settles the question ─────────────────────────────────────

test('a delivery whose text is an option label closes the row answered and drops the summary', async () => {
  const changes = [];
  const w = oqWorld({ onChange: (reason) => changes.push(reason) });
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW, options: ['Approve landings', 'Hold'] });
  const id = opened.question.id;
  changes.length = 0; // the open itself notified once
  const delivery = await w.questions.recordDelivery({ id, sessionId: OQ_SESSION, answerText: 'Approve landings', answeredVia: 'desktop', answeredAtMs: T0 + 1000 });
  assert.equal(delivery.ok, true, JSON.stringify(delivery));
  assert.equal(delivery.changed, true);
  assert.equal(delivery.settled, true, 'an option answer settles at delivery');
  const row = w.rows()[0];
  assert.equal(row.state, 'answered');
  assert.equal(row.close_kind, 'answered');
  assert.equal(row.close_note, 'Answered from the card (desktop): Approve landings');
  assert.equal(row.answer_text, 'Approve landings');
  assert.equal(w.questions.openSummary(OQ_SESSION).length, 0, 'the row left open, so the card is gone');
  assert.ok(changes.includes('question'), 'the owner-ask change hook fired for the republish');
});

test('a free-text delivery is recorded and the row stays open', async () => {
  const w = oqWorld();
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW, options: ['Approve landings', 'Hold'] });
  const id = opened.question.id;
  const delivery = await w.questions.recordDelivery({ id, sessionId: OQ_SESSION, answerText: 'what does it cover?', answeredVia: 'phone', answeredAtMs: T0 + 1000 });
  assert.equal(delivery.ok, true);
  assert.equal(delivery.settled, false);
  const row = w.rows()[0];
  assert.equal(row.state, 'open');
  assert.equal(row.answer_text, 'what does it cover?');
  assert.equal(row.answered_via, 'phone');
  assert.equal(w.questions.openSummary(OQ_SESSION)[0].answerText, 'what does it cover?', 'the card still carries the delivered answer');
});

test('a delivery that is not exactly an option label does not settle; the stored answer is replaced', async () => {
  const w = oqWorld();
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW, options: ['Approve landings', 'Hold'] });
  const id = opened.question.id;
  // Trims the delivered text before matching, so surrounding whitespace still settles...
  const padded = await w.questions.recordDelivery({ id, sessionId: OQ_SESSION, answerText: '  Approve landings  ', answeredVia: 'desktop', answeredAtMs: T0 + 1000 });
  assert.equal(padded.settled, true, 'the trimmed text is the option label');
  assert.equal(w.rows()[0].state, 'answered');

  // ...but a DIFFERENT text is recorded and the row stays open; a later delivery replaces the answer.
  const w2 = oqWorld();
  const opened2 = await w2.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW, options: ['Approve landings', 'Hold'] });
  const id2 = opened2.question.id;
  await w2.questions.recordDelivery({ id: id2, sessionId: OQ_SESSION, answerText: 'Approved', answeredVia: 'desktop', answeredAtMs: T0 + 1000 });
  assert.equal(w2.rows()[0].state, 'open');
  await w2.questions.recordDelivery({ id: id2, sessionId: OQ_SESSION, answerText: 'Hold', answeredVia: 'phone', answeredAtMs: T0 + 2000 });
  assert.equal(w2.rows()[0].answer_text, 'Hold', 'the newest delivery replaces the stored answer');
  assert.equal(w2.rows()[0].state, 'answered', 'and this one matches an option, so it settles');
});

// ── The close path, re-close and CTM-delivery evidence ─────────────────────────────

test('the asker re-closes an already-answered row — ok, alreadyClosed, no second write', async () => {
  const w = oqWorld();
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW, options: ['Approve landings'] });
  const id = opened.question.id;
  await w.questions.recordDelivery({ id, sessionId: OQ_SESSION, answerText: 'Approve landings', answeredVia: 'desktop', answeredAtMs: T0 + 1000 });
  const before = JSON.stringify(w.rows()[0]);
  const again = await w.questions.close({ callerSessionId: OQ_SESSION, id, state: 'answered', ownerWords: 'Approve landings' });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.alreadyClosed, true);
  assert.equal(again.question.state, 'answered');
  assert.equal(JSON.stringify(w.rows()[0]), before, 'an idempotent re-close writes nothing');
});

test('close(answered) from the delivery record skips the transcript reader entirely', async () => {
  const w = oqWorld({ evidence: () => { throw new Error('evidence reader must not run'); } });
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const id = opened.question.id;
  // A free-text delivery CTM made from the phone (so the row stays open and the asker closes it).
  await w.questions.recordDelivery({ id, sessionId: OQ_SESSION, answerText: 'go ahead and run the read-only check', answeredVia: 'phone', answeredAtMs: T0 + 1000 });
  assert.equal(w.rows()[0].state, 'open');
  const closed = await w.questions.close({ callerSessionId: OQ_SESSION, id, state: 'answered', ownerWords: 'go ahead and run the read-only check' });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(closed.evidence, 'ctm_delivery');
  assert.equal(closed.question.state, 'answered');
  assert.equal(w.calls.length, 0, 'the throwing evidence reader was never called');
});

test('a SUBSTRING of the delivered answer also closes without the reader', async () => {
  const w = oqWorld({ evidence: () => { throw new Error('evidence reader must not run'); } });
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const id = opened.question.id;
  await w.questions.recordDelivery({ id, sessionId: OQ_SESSION, answerText: 'go ahead and run the read-only check', answeredVia: 'desktop', answeredAtMs: T0 + 1000 });
  const closed = await w.questions.close({ callerSessionId: OQ_SESSION, id, state: 'answered', ownerWords: 'go ahead' });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(closed.evidence, 'ctm_delivery');
  assert.equal(w.calls.length, 0);
});

test('words NOT matching the delivery record still go through verifyOwnerWords', async () => {
  const w = oqWorld({ evidence: () => ({ transcriptRows: [], programmaticSubmissions: [] }) });
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const id = opened.question.id;
  await w.questions.recordDelivery({ id, sessionId: OQ_SESSION, answerText: 'Approve landings', answeredVia: 'desktop', answeredAtMs: T0 + 1000 });
  const refused = await w.questions.close({ callerSessionId: OQ_SESSION, id, state: 'answered', ownerWords: 'a totally different answer' });
  assertRefusal(refused, { code: 'owner_words_unverified', reason: 'quote_not_in_transcript', field: 'owner_words' });
  assert.equal(w.calls.length, 1, 'the transcript reader ran for words CTM did not deliver');
  assert.equal(w.rows()[0].state, 'open');
});

test('a delivery via an unknown surface does not count as CTM-delivered words', async () => {
  const w = oqWorld({ evidence: () => ({ transcriptRows: [], programmaticSubmissions: [] }) });
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const id = opened.question.id;
  await w.questions.recordDelivery({ id, sessionId: OQ_SESSION, answerText: 'go ahead', answeredVia: 'telegram', answeredAtMs: T0 + 1000 });
  const refused = await w.questions.close({ callerSessionId: OQ_SESSION, id, state: 'answered', ownerWords: 'go ahead' });
  assertRefusal(refused, { code: 'owner_words_unverified', reason: 'quote_not_in_transcript', field: 'owner_words' });
});

test('a not_open refusal carries state and closeKind', async () => {
  const w = oqWorld();
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const id = opened.question.id;
  await w.questions.close({ callerSessionId: OQ_SESSION, id, state: 'withdrawn', reason: 'no longer relevant at all' });
  const refused = await w.questions.close({ callerSessionId: OQ_SESSION, id, state: 'withdrawn', reason: 'no longer relevant at all' });
  assertRefusal(refused, { code: 'not_open', field: 'state' });
  assert.equal(refused.state, 'withdrawn');
  assert.equal(refused.closeKind, 'withdrawn');
});

test('an asker close after an owner Dismiss names closeKind owner_dismissed', async () => {
  const w = oqWorld();
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const id = opened.question.id;
  const dismissed = await w.questions.ownerDismiss({ id });
  assert.equal(dismissed.ok, true, JSON.stringify(dismissed));
  assert.equal(dismissed.changed, true);
  const refused = await w.questions.close({ callerSessionId: OQ_SESSION, id, state: 'answered', ownerWords: 'go ahead' });
  assertRefusal(refused, { code: 'not_open', field: 'state' });
  assert.equal(refused.state, 'withdrawn');
  assert.equal(refused.closeKind, 'owner_dismissed');
});

// ── deliveryVerdict + ownerDismiss unit behaviour ──────────────────────────────────

test('deliveryVerdict answers settled/duplicate/deliver and never throws', async () => {
  const w = oqWorld();
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW, options: ['Approve landings'] });
  const id = opened.question.id;
  assert.equal((await w.questions.deliveryVerdict({ id, text: 'Approve landings' })).verdict, 'deliver');
  assert.equal((await w.questions.deliveryVerdict({ id: 'oq_00000000deadbeef', text: 'x' })).verdict, 'deliver', 'an unknown row keeps today’s path');
  await w.questions.recordDelivery({ id, sessionId: OQ_SESSION, answerText: 'go ahead', answeredVia: 'desktop', answeredAtMs: T0 + 1000 });
  assert.equal((await w.questions.deliveryVerdict({ id, text: '  go   ahead ' })).verdict, 'duplicate', 'whitespace-collapsed equality');
  assert.equal((await w.questions.deliveryVerdict({ id, text: 'something else' })).verdict, 'deliver');
  await w.questions.close({ callerSessionId: OQ_SESSION, id, state: 'withdrawn', reason: 'no longer relevant at all' });
  const settled = await w.questions.deliveryVerdict({ id, text: 'go ahead' });
  assert.equal(settled.verdict, 'settled');
  assert.equal(settled.row.state, 'withdrawn');
});

test('deliveryVerdict answers deliver when the read handle cannot be opened', async () => {
  // A store whose read handle is unusable: `readRows` swallows the fault, so the row reads as unknown
  // and the verdict keeps today's path (deliver) — a store fault never becomes a refusal.
  const questions = createOwnerQuestions({
    store: async () => null,
    db: () => { throw new Error('handle down'); },
    nowMs: () => T0,
  });
  assert.equal((await questions.deliveryVerdict({ id: 'oq_x'.padEnd(19, '0'), text: 'x' })).verdict, 'deliver');
});

test('ownerDismiss closes withdrawn/owner_dismissed and is idempotent', async () => {
  const changes = [];
  const w = oqWorld({ onChange: (reason) => changes.push(reason) });
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const id = opened.question.id;
  changes.length = 0;
  const first = await w.questions.ownerDismiss({ id });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.changed, true);
  assert.equal(first.question.state, 'withdrawn');
  assert.equal(first.question.close_kind, 'owner_dismissed');
  assert.equal(first.question.close_note, 'Dismissed by the owner from the card');
  assert.equal(w.questions.openSummary(OQ_SESSION).length, 0, 'the item is gone from the next collect');
  assert.ok(changes.includes('question'), 'the frame is republished');
  const second = await w.questions.ownerDismiss({ id });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.changed, false, 'idempotent: nothing to write');
  assert.equal((await w.questions.ownerDismiss({ id: 'oq_00000000deadbeef' })).ok, false, 'an unknown id is reported, never thrown');
});

// ── Route seam: the HTTP 200 body carries alreadyClosed / evidence ───────────────────────

test('the close ROUTE passes alreadyClosed and evidence through in its 200 body', async () => {
  const w = oqRouteWorld();
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW, options: ['Approve landings'] });
  const id = opened.question.id;
  await w.questions.recordDelivery({ id, sessionId: OQ_SESSION, answerText: 'Approve landings', answeredVia: 'desktop', answeredAtMs: T0 + 1000 });

  const reclose = doorRecorder();
  await w.handlers.handlePostOwnerQuestionClose(oqReq('POST', { state: 'answered', owner_words: 'Approve landings' }), reclose, id);
  assert.equal(reclose.status, 200, reclose.body);
  const body = JSON.parse(reclose.body);
  assert.equal(body.ok, true);
  assert.equal(body.alreadyClosed, true, 'rides the 200 body');
  assert.equal(body.question.state, 'answered');
});

test('the close ROUTE reports evidence ctm_delivery for words CTM delivered', async () => {
  const w = oqRouteWorld();
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const id = opened.question.id;
  await w.questions.recordDelivery({ id, sessionId: OQ_SESSION, answerText: 'go ahead and run the read-only check', answeredVia: 'phone', answeredAtMs: T0 + 1000 });

  const closed = doorRecorder();
  await w.handlers.handlePostOwnerQuestionClose(oqReq('POST', { state: 'answered', owner_words: 'go ahead and run the read-only check' }), closed, id);
  assert.equal(closed.status, 200, closed.body);
  const body = JSON.parse(closed.body);
  assert.equal(body.ok, true);
  assert.equal(body.evidence, 'ctm_delivery');
  assert.equal(body.question.state, 'answered');
});

test('the close ROUTE refusal carries state and closeKind', async () => {
  const w = oqRouteWorld();
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const id = opened.question.id;
  await w.questions.ownerDismiss({ id });
  const refused = doorRecorder();
  await w.handlers.handlePostOwnerQuestionClose(oqReq('POST', { state: 'withdrawn', reason: 'no longer relevant at all' }), refused, id);
  assert.equal(refused.status, 409, refused.body);
  const body = JSON.parse(refused.body);
  assert.equal(body.code, 'not_open');
  assert.equal(body.state, 'withdrawn');
  assert.equal(body.closeKind, 'owner_dismissed');
});

// ── The DECIDER's Dismiss closes the question row too ─────────────────────────────
//
// The decider is the second caller of the close — its own `closeDismissedQuestion` seam from
// lib/program/owner-question-delivery.js — so a question card dismissed from the decide route retires
// the row on the owning machine, while every other kind keeps today's hide-only behaviour.

const { createOwnerAskDecider } = require('../lib/owner-asks-decide');

const SELF = 'hub-a';
const REQ = Object.freeze({ method: 'POST', url: '/api/owner-asks/decide', headers: {} });
const BROWSER = () => ({ ok: true, client: 'browser:cors' });

function questionItem(questionId) {
  return {
    id: `question:${questionId}`, kind: 'question', machine: SELF, machineName: 'Hub A',
    sessionId: 'sess-1', sessionLabel: 'S', title: 'Run the read-only check now?', detail: OQ_TEXT,
    createdAt: 1, expiresAt: null, actions: ['reply', 'open'], ref: { questionId },
  };
}

function decisionWorld({ asks = [questionItem('q1')], dismissAsk = () => true, ownerQuestions = null, log = () => {} } = {}) {
  const decider = createOwnerAskDecider({
    selfInstanceId: () => SELF,
    ownerAuthOf: BROWSER,
    localSnapshot: () => ({ machine: SELF, asks }),
    merged: () => ({ at: 0, machines: [], asks }),
    dismissAsk,
    ownerQuestions,
    log,
  });
  return { decider };
}

test('a LOCAL question Dismiss closes the row through the store AND hides the card', async () => {
  const dismissed = [];
  const closed = [];
  const { decider } = decisionWorld({
    dismissAsk: (id, fingerprint, sessionId) => { dismissed.push({ id, fingerprint, sessionId }); return true; },
    ownerQuestions: { ownerDismiss: async ({ id }) => { closed.push(id); return { ok: true, changed: true }; } },
  });
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'question:q1', decision: 'dismiss' } });
  assert.deepEqual(answer, { status: 200, payload: { ok: true, state: 'dismissed' } });
  assert.deepEqual(closed, ['q1'], 'the store closed the row the card named');
  assert.deepEqual(dismissed, [{ id: 'question:q1', fingerprint: '', sessionId: '' }], 'and the hide still ran');
});

test('a store fault on the close is REPORTED and the dismiss still answers 200 dismissed', async () => {
  const lines = [];
  const dismissed = [];
  const { decider } = decisionWorld({
    dismissAsk: (id, fingerprint, sessionId) => { dismissed.push(id); return true; },
    ownerQuestions: { ownerDismiss: async () => { throw new Error('row write down'); } },
    log: (message) => lines.push(message),
  });
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'question:q1', decision: 'dismiss' } });
  assert.deepEqual(answer, { status: 200, payload: { ok: true, state: 'dismissed' } }, 'the hide is not failed by a row-write fault');
  assert.equal(dismissed.length, 1, 'the hide still ran');
  assert.equal(lines.filter((line) => line.includes('question dismiss failed')).length, 1, 'reported exactly once');
});

test('a NON-question dismiss never touches the question store', async () => {
  const closed = [];
  const { decider } = decisionWorld({
    asks: [{ id: 'approval:req-1', kind: 'approval', machine: SELF, ref: { approvalId: 'req-1' } }],
    dismissAsk: () => true,
    ownerQuestions: { ownerDismiss: async ({ id }) => { closed.push(id); return { ok: true, changed: true }; } },
  });
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'approval:req-1', decision: 'dismiss' } });
  assert.equal(answer.status, 200);
  assert.equal(answer.payload.state, 'dismissed');
  assert.deepEqual(closed, [], 'an approval is hidden, never closed as a question');
});

test('a question dismiss with no store wired stays hide-only (a DI test / boot without the store)', async () => {
  const dismissed = [];
  const { decider } = decisionWorld({ dismissAsk: (id) => { dismissed.push(id); return true; } });
  const answer = await decider.decide({ req: REQ, body: { machine: SELF, id: 'question:q1', decision: 'dismiss' } });
  assert.deepEqual(answer, { status: 200, payload: { ok: true, state: 'dismissed' } });
  assert.deepEqual(dismissed, ['question:q1']);
});

// ── The real wiring: ownerQuestionDeciderDeps() reads the programs store off lib/api/programs ────────
//
// The decider tests above inject `ownerQuestions` directly; this pair drives the ACTUAL dep factory
// (lib/program/owner-question-delivery.js) against a configured programs store, proving the wiring
// the boot installs on the decider deps object closes the real row.

const { ownerQuestionDeciderDeps } = require('../lib/program/owner-question-delivery');

test('wiring: ownerQuestionDeciderDeps() reads the programs store and closes the real row', async () => {
  const w = oqRouteWorld(); // configure() builds the store into S._deps.ownerQuestions
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const dep = ownerQuestionDeciderDeps();
  assert.equal(typeof dep.ownerQuestions.ownerDismiss, 'function');
  const closed = await dep.ownerQuestions.ownerDismiss({ id: opened.question.id });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(w.rows()[0].state, 'withdrawn');
  assert.equal(w.rows()[0].close_kind, 'owner_dismissed');
});


