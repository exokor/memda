// @test-inputs: ../lib/program/owner-questions.js ../lib/api/programs.js ../lib/migrations/v70-owner-questions.js ../lib/storage/program-store.js ../lib/storage/program-owner-question-store.js ../lib/migrations/v64-program-store.js ../lib/program/events-render.js ../bin/owner-question-census.js ../lib/program/grant-evidence-fresh.js ../lib/program/owner-words-reasons.js ../lib/program/owner-words-match.js
'use strict';

// The owner-question core, its four doors and the census script. These tests began in
// tests/session-asks.test.js; they live in their own file because, together with the
// the message-envelope tests, that file passed the 1500-line maxFileLines cap. The few
// fixtures below are copied from it verbatim (the door token, the asker id, the response recorder and
// the env save slot), so each file stands alone.

const assert = require('node:assert/strict');
const { test, describe, before, after } = require('node:test');
const { Readable } = require('node:stream');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { PROGRAM_STORE_DDL } = require('../lib/migrations/v64-program-store');
const { OWNER_QUESTIONS_DDL, ensureOwnerQuestionsSchema, ENSURE_ONLY_QUESTION_COLUMNS } = require('../lib/migrations/v70-owner-questions');
const { census } = require('../bin/owner-question-census');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const T0 = 1_700_000_000_000;
const DOOR_TOKEN = 'session-ask-door-token';
const EM = 'ctm-asker-em';
const savedDoorEnv = {};

function doorRecorder() {
  return {
    status: 0,
    body: '',
    writeHead(status) { this.status = status; return this; },
    end(body) { this.body = String(body || ''); return this; },
  };
}

// ──────
//
// The owner-question CORE (lib/program/owner-questions.js) and its four doors
// (lib/api/programs/parts/02-handle-post.js). makes the question a ROW; makes a re-ask the same
// row; lets only the owner's own words (or the asker's withdrawal) close it.
//
// Tier: unit. The clock is a counter and the owner-evidence reader is injected, so the whole life
// cycle runs without a port, a timer or a real transcript. Only the flag test writes process.env, and
// it restores it in `finally`.

const {
  createOwnerQuestions, ownerQuestionBlock, ownerQuestionsEnabled, newOwnerQuestionId, formatAge,
  validateAsk, OWNER_QUESTION_TEXT_MIN, OWNER_QUESTION_TEXT_MAX, HOW_TO_ANSWER_MAX, ASK_MAX, ASK_MIN,
  WITHDRAW_REASON_MIN, REMIND_MAX, REMIND_AGES_MS, remindAgeMs,
} = require('../lib/program/owner-questions');
const programsApi = require('../lib/api/programs');
// The ledger's own text fingerprint, to pin the one-character hash rule through the real close path.
const { submissionTextHash } = require('../lib/program/owner-words-match');
// Gap 1: the five producers that open a question. Each builds its own ONE-line ask next to its text
// builder; this file drives those builders directly and validates their output with the surface's own
// validator — the same `validateAsk` the store runs, so a helper that could file an invalid ask fails here.
const { laneDialogOwnerAsk, laneDialogOwnerHowToAnswer } = require('../lib/program/lane-dialog-owner');
const { usageLimitOwnerAsk, usageLimitOwnerHowToAnswer } = require('../lib/program/usage-limit-owner');
const { emHeldOwnerAsk, emHeldOwnerText } = require('../lib/program/em-held-owner');
const migrateRules = require('../bin/lane-model-rules-migrate');

const OQ_TEXT = 'Say "go" and I will run the read-only check of 55 worktrees?';
const OQ_HOW = 'say "go"';
// Every new open carries the one-line ask (12..200, ends "?").
const OQ_ASK = 'Run the read-only check now?';
const OQ_SESSION = 'ctm-owner-question-em';
const OQ_OTHER_SESSION = 'ctm-owner-question-other';
// 's own bearer: the same runtime token the other program doors read.
const OQ_TOKEN = DOOR_TOKEN;

/**
 * A store over a fresh in-memory handle, with an injected clock and evidence reader. The question
 * module is bound the way production binds it: `store` is the program store's ONE owner
 * mutation — the real ops, on this temp DB — and `db` is the read handle (`lib/program/grants.js`'s
 * own shape, which is what lib/api/programs/parts/03-register.js passes).
*/
function oqWorld({ evidence = null, store: storeOverride = null } = {}) {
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

// Review / EM decision C: the owner's `/api/owner-questions` read is gated by `ownerAuthOf`, whose
// browser fetch-metadata branch is gone — the desktop caller is the EXISTING Microsoft owner session
// (`lib/owner-policy.js` isVerifiedOwner) on its own canonical origin. A fixture that presents only
// `Sec-Fetch-*` is refused `owner_session_required` now, so the owner cases carry this context.
const OWNER_ORIGIN = 'https://ctm.example.com';
function ownerSessionAuth() {
  return {
    authenticated: true,
    isLoopback: false,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner' },
    ownerSessionId: 'os-1',
    ownerGeneration: 0,
    origin: OWNER_ORIGIN,
  };
}

// A `close()` refusal carries its `code` (unchanged) PLUS the `field` the
// caller must fix and a non-empty `rule` naming why — never a bare code. Assert the trio without
// pinning the rule's exact prose, so the sentence can be reworded without a test edit.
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

test('open mints oq_ + 16 hex and stores the question verbatim; a same-normalized re-open reuses the row', async () => {
  const w = oqWorld();
  const first = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.match(first.question.id, /^oq_[0-9a-f]{16}$/);
  assert.equal(first.reused, false);
  assert.equal(first.question.question, OQ_TEXT);
  assert.equal(first.question.how_to_answer, OQ_HOW);
  assert.equal(first.question.state, 'open');
  assert.equal(first.question.asked_at_ms, T0);
  assert.equal(first.question.program_id, null);
  assert.equal(w.rows().length, 1);
  assert.equal(w.rows()[0].question_norm, OQ_TEXT.toLowerCase());

  // Case and whitespace are NOT a new question.
  const again = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: `  ${OQ_TEXT.toUpperCase()}   `, howToAnswer: OQ_HOW });
  assert.equal(again.reused, true);
  assert.equal(again.question.id, first.question.id);
  assert.equal(w.rows().length, 1, 'no second row');

  // ... but another session asking the same words is a DIFFERENT question.
  const other = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_OTHER_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  assert.equal(other.reused, false);
  assert.notEqual(other.question.id, first.question.id);
  assert.equal(w.rows().length, 2);
});

test('the text bounds and how_to_answer cap refuse with invalid_request naming the field', async () => {
  const w = oqWorld();
  assert.deepEqual(await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: 'x'.repeat(OWNER_QUESTION_TEXT_MIN - 1), howToAnswer: OQ_HOW }),
    { ok: false, code: 'invalid_request', field: 'question' });
  assert.deepEqual(await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: 'x'.repeat(OWNER_QUESTION_TEXT_MAX + 1), howToAnswer: OQ_HOW }),
    { ok: false, code: 'invalid_request', field: 'question' });
  assert.deepEqual(await w.questions.open({ ask: OQ_ASK, askerSessionId: '', question: OQ_TEXT, howToAnswer: OQ_HOW }),
    { ok: false, code: 'invalid_request', field: 'asker_session_id' });
  assert.deepEqual(await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: 'h'.repeat(HOW_TO_ANSWER_MAX + 1) }),
    { ok: false, code: 'invalid_request', field: 'how_to_answer' });
  assert.equal(newOwnerQuestionId().length, 19, 'oq_ + 16 hex');
  assert.equal(w.rows().length, 0);
});

// The option labels a
// converted EM dialog brings. Trimmed, ≤ 4, each 1..80 chars, deduped, order kept; anything else is
// `invalid_request`/`options` and writes nothing. `toRow`/`openSummary` emit `options: string[]`.
test('open() validates `options` — 1..4 labels, each 1..80 chars, deduped, order kept — and stores them', async () => {
  const w = oqWorld();
  // Optional: absent/null is [] everywhere, the pre-change byte-identical shape.
  const none = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  assert.deepEqual(none.question.options, []);
  assert.equal(w.rows()[0].options_json, null, 'no options -> NULL, never "[]"');

  // Trimmed, order kept, duplicates dropped (but an empty label is INVALID, not dropped).
  const list = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_OTHER_SESSION, question: OQ_TEXT,
    options: ['  main ', 'dev', 'main'], howToAnswer: OQ_HOW });
  assert.equal(list.ok, true, JSON.stringify(list));
  assert.deepEqual(list.question.options, ['main', 'dev']);
  assert.equal(w.rows()[1].options_json, JSON.stringify(['main', 'dev']));
  // …and the hot-path summary carries the same list.
  assert.deepEqual(w.questions.openSummary(OQ_OTHER_SESSION)[0].options, ['main', 'dev']);

  // Too many, too long, the wrong container type, or a label that trims to nothing -> invalid_request.
  for (const bad of [['a', 'b', 'c', 'd', 'e'], ['x'.repeat(81)], 'main', [''], ['  '], [null], [undefined]]) {
    assert.deepEqual(await w.questions.open({ ask: OQ_ASK, askerSessionId: 's-bad', question: OQ_TEXT, options: bad, howToAnswer: OQ_HOW }),
      { ok: false, code: 'invalid_request', field: 'options' }, JSON.stringify(bad));
  }
  assert.equal(w.rows().length, 2, 'a refused open writes nothing');

  // A non-string label is coerced (`str`) rather than refused — the store keeps TEXT, and the wire is
  // JSON, so this is the same coercion every other text field takes.
  const coerced = await w.questions.open({ ask: OQ_ASK, askerSessionId: 's-coerce', question: OQ_TEXT, options: [7], howToAnswer: OQ_HOW });
  assert.deepEqual(coerced.question.options, ['7']);
  // 4 is the cap, and 4 is allowed.
  assert.equal((await w.questions.open({ ask: OQ_ASK, askerSessionId: 's-four', question: OQ_TEXT, options: ['a', 'b', 'c', 'd'], howToAnswer: OQ_HOW })).ok, true);
});

test('rows written BEFORE the column existed read as no options (never a throw)', async () => {
  const w = oqWorld();
  await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  // A hand-edited / pre-change value this column never held.
  w.db.prepare('UPDATE owner_questions SET options_json = ? WHERE asker_session_id = ?').run('not json', OQ_SESSION);
  const read = createOwnerQuestions({ store: (op, args) => w.store.mutate(op, args), db: () => w.db, nowMs: () => T0 });
  assert.deepEqual(read.openSummary(OQ_SESSION)[0].options, []);
  assert.deepEqual(read.listOpen(OQ_SESSION)[0].options, []);
});

test('the column arrives through the ensure path, idempotently, widening a database in place', () => {
  const columns = (db) => db.prepare('PRAGMA table_info(owner_questions)').all().map((c) => c.name);
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  // A database that predates this change: the table exists WITHOUT the column (CREATE TABLE
  // IF NOT EXISTS cannot widen it, so the guarded ALTER below is the only thing that can).
  db.exec(`CREATE TABLE owner_questions (
    id                  TEXT PRIMARY KEY,
    asker_session_id    TEXT NOT NULL,
    program_id          TEXT,
    question_text       TEXT NOT NULL,
    question_norm       TEXT NOT NULL,
    how_to_answer       TEXT NOT NULL DEFAULT '',
    state               TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','answered','withdrawn')),
    asked_at_ms         INTEGER NOT NULL,
    closed_at_ms        INTEGER,
    close_note          TEXT,
    remind_count        INTEGER NOT NULL DEFAULT 0,
    last_reminded_at_ms INTEGER,
    schedule_base_ms    INTEGER NOT NULL
  )`);
  assert.equal(columns(db).includes('options_json'), false, 'the pre-change shape');
  assert.equal(columns(db).includes('ask_text'), false, 'the pre-change ask-first shape');
  assert.equal(columns(db).includes('answer_text'), false, 'the pre-change delivered-answer shape');
  ensureOwnerQuestionsSchema({ getDb: () => db });
  assert.equal(columns(db).includes('options_json'), true, 'the ensure path widened it in place');
  assert.equal(columns(db).includes('ask_text'), true, 'the ask-first column arrives the same way');
  assert.equal(columns(db).includes('answer_text'), true, 'the answer columns arrive the same way');
  assert.equal(columns(db).includes('answered_at_ms'), true);
  assert.equal(columns(db).includes('answered_via'), true);
  // The evidence key, the facts, the deadline and
  // the deadline re-raise's `reraised_from` — 4 more ensure-only columns over the earlier set of 18.
  assert.equal(columns(db).includes('evidence_key'), true);
  assert.equal(columns(db).includes('facts_text'), true);
  assert.equal(columns(db).includes('deadline_ms'), true);
  assert.equal(columns(db).includes('reraised_from'), true);
  assert.equal(columns(db).length, 22);
  // Idempotent: a second ensure (a restored snapshot, a re-open) writes nothing and does not throw.
  ensureOwnerQuestionsSchema({ getDb: () => db });
  assert.equal(columns(db).length, 22);
  // A FRESH database gets the column from the CREATE itself.
  const fresh = new Database(':memory:');
  OPEN_DBS.push(fresh);
  ensureOwnerQuestionsSchema({ getDb: () => fresh });
  assert.equal(columns(fresh).includes('options_json'), true);
  assert.equal(columns(fresh).includes('ask_text'), true);
  assert.equal(columns(fresh).includes('answer_text'), true);
  assert.deepEqual(ENSURE_ONLY_QUESTION_COLUMNS, [
    ['owner_questions', 'options_json', 'TEXT'],
    ['owner_questions', 'ask_text', "TEXT NOT NULL DEFAULT ''"],
    ['owner_questions', 'answer_text', "TEXT NOT NULL DEFAULT ''"],
    ['owner_questions', 'answered_at_ms', 'INTEGER'],
    ['owner_questions', 'answered_via', "TEXT NOT NULL DEFAULT ''"],
    ['owner_questions', 'evidence_key', "TEXT NOT NULL DEFAULT ''"],
    ['owner_questions', 'facts_text', "TEXT NOT NULL DEFAULT ''"],
    ['owner_questions', 'deadline_ms', 'INTEGER'],
    ['owner_questions', 'reraised_from', 'TEXT'],
  ]);
});

test('close(answered) fails closed without the owner\'s own words, and accepts them from an owner row', async () => {
  const w = oqWorld();
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, programId: 'prg_owner_1', question: OQ_TEXT, howToAnswer: OQ_HOW });
  // The reader answers with NO rows carrying the words: the question stays open.
  const unverified = await w.questions.close({
    callerSessionId: OQ_SESSION, id: opened.question.id, state: 'answered', ownerWords: 'go',
  });
  // The reader carries no freshness, so the miss is the FRESH-store one — and the bare
  // matcher reason never reaches the caller.
  assertRefusal(unverified, { code: 'owner_words_unverified', reason: 'quote_not_in_transcript', field: 'owner_words' });
  assert.equal(unverified.will_recheck, false);
  assert.equal(w.rows()[0].state, 'open', 'a refused close never moves the row');
  // ... and the reader was asked for THIS session, from asked_at_ms, for THIS program.
  assert.deepEqual(w.calls, [[OQ_SESSION, new Date(T0).toISOString(), 'prg_owner_1']]);

  // A reader whose owner-typed row carries the words after asked_at_ms closes it.
  const answered = 'go ahead and run the read-only check';
  const w2 = oqWorld({
    evidence: () => ({
      transcriptRows: [{ text: `ok, ${answered}`, at: new Date(T0 + 60_000).toISOString(), provenance: 'human', row_ref: 'row-1' }],
      programmaticSubmissions: [],
    }),
  });
  const opened2 = await w2.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const closed = await w2.questions.close({ callerSessionId: OQ_SESSION, id: opened2.question.id, state: 'answered', ownerWords: answered });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(closed.question.state, 'answered');
  assert.equal(closed.question.close_note, answered);
  assert.equal(closed.question.closed_at_ms, T0);
  assert.equal(w2.questions.openCount(OQ_SESSION), 0, 'a closed row is not open');

  // A reader that THROWS is the same fail-closed answer, never a free close.
  const w3 = oqWorld({ evidence: () => { throw new Error('transcript unreadable'); } });
  const opened3 = await w3.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  assertRefusal(await w3.questions.close({ callerSessionId: OQ_SESSION, id: opened3.question.id, state: 'answered', ownerWords: answered }),
    { code: 'owner_words_unverified', reason: 'evidence_unavailable', field: 'owner_words' });
  assert.equal(w3.rows()[0].state, 'open');
});

test('the same words in a NON-owner row, or echoed by CTM\'s own ledger, do NOT verify', async () => {
  const words = 'go ahead and run the read-only check';
  const at = new Date(T0 + 60_000).toISOString();
  // (a) the words live only on a program-update row.
  const w = oqWorld({
    evidence: () => ({ transcriptRows: [{ text: words, at, provenance: 'program', row_ref: 'row-1' }], programmaticSubmissions: [] }),
  });
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  assertRefusal(await w.questions.close({ callerSessionId: OQ_SESSION, id: opened.question.id, state: 'answered', ownerWords: words }),
    { code: 'owner_words_unverified', reason: 'not_human', field: 'owner_words' });
  assert.equal(w.rows()[0].state, 'open');

  // (b) a human row the CTM submission ledger also carries is CTM's own text, not the owner's.
  //
  // A carrying entry disqualifies a human row only when it is NOT itself a CTM DELIVERY. THIS case is
  // deliberately UNCHANGED: the entry's text IS the row and is not a `[program …]`/`<session-ask …>`/
  // `[CTM] ` delivery, so it disqualifies (`programmatic_match`) — the anti-forgery direction.
  // The OTHER direction is the reverse: a CTM DELIVERY notice that merely QUOTES the words no longer
  // disqualifies the row. Case (b2) pins that.
  const w2 = oqWorld({
    evidence: () => ({
      transcriptRows: [{ text: words, at, provenance: 'human', row_ref: 'row-1' }],
      programmaticSubmissions: [{ text: words, at: Date.parse(at) }],
    }),
  });
  const opened2 = await w2.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  assertRefusal(await w2.questions.close({ callerSessionId: OQ_SESSION, id: opened2.question.id, state: 'answered', ownerWords: words }),
    { code: 'owner_words_unverified', reason: 'programmatic_match', field: 'owner_words' });

  // (b2) the SAME words, but the carrying entry is a synthetic CTM program notice — a delivery envelope
  // (`[program <label>] N updates …`, the first bytes CTM types) — that only quotes them. The
  // delivery cannot have produced a `human` row, so the owner's genuine row attests (before this
  // was `programmatic_match` — see owner-words-match.js:134-165,231-239).
  const w2b = oqWorld({
    evidence: () => ({
      transcriptRows: [{ text: words, at, provenance: 'human', row_ref: 'row-1' }],
      programmaticSubmissions: [{ text: `[program prg_rc2] 2 updates · To answer: Say "${words}"..`, at: Date.parse(at) }],
    }),
  });
  const opened2b = await w2b.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const closed2b = await w2b.questions.close({ callerSessionId: OQ_SESSION, id: opened2b.question.id, state: 'answered', ownerWords: words });
  assert.equal(closed2b.ok, true, JSON.stringify(closed2b));
  assert.equal(closed2b.question.state, 'answered', 'a CTM delivery notice that only QUOTES the words no longer refuses the owner');

  // (b3) is strict: the SAME words in a NON-delivery entry (a composer/web.submit_prompt row, or
  // any other CTM-typed text that is NOT one of the three delivery shapes) still refuses the row.
  const w2c = oqWorld({
    evidence: () => ({
      transcriptRows: [{ text: words, at, provenance: 'human', row_ref: 'row-1' }],
      programmaticSubmissions: [{ text: `notice quoting the owner: ${words}`, at: Date.parse(at) }],
    }),
  });
  const opened2c = await w2c.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  assertRefusal(await w2c.questions.close({ callerSessionId: OQ_SESSION, id: opened2c.question.id, state: 'answered', ownerWords: words }),
    { code: 'owner_words_unverified', reason: 'programmatic_match', field: 'owner_words' });
});

test('not_asker / not_open / not_found / invalid_request are distinct refusals', async () => {
  const w = oqWorld();
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const id = opened.question.id;
  assertRefusal(await w.questions.close({ callerSessionId: OQ_OTHER_SESSION, id, state: 'withdrawn', reason: 'no longer relevant at all' }),
    { code: 'not_asker', field: 'caller_session_id' });
  assertRefusal(await w.questions.close({ callerSessionId: OQ_SESSION, id, state: 'withdrawn', reason: 'x'.repeat(WITHDRAW_REASON_MIN - 1) }),
    { code: 'invalid_request', field: 'reason' });
  assertRefusal(await w.questions.close({ callerSessionId: OQ_SESSION, id, state: 'answered' }),
    { code: 'invalid_request', field: 'owner_words' });
  assertRefusal(await w.questions.close({ callerSessionId: OQ_SESSION, id: 'oq_00000000deadbeef', state: 'withdrawn', reason: 'no longer relevant at all' }),
    { code: 'not_found', field: 'question_id' });

  const withdrawn = await w.questions.close({ callerSessionId: OQ_SESSION, id, state: 'withdrawn', reason: 'no longer relevant at all' });
  assert.equal(withdrawn.ok, true, JSON.stringify(withdrawn));
  assert.equal(withdrawn.question.state, 'withdrawn');
  assert.equal(withdrawn.question.close_note, 'no longer relevant at all');
  assertRefusal(await w.questions.close({ callerSessionId: OQ_SESSION, id, state: 'withdrawn', reason: 'no longer relevant at all' }),
    { code: 'not_open', field: 'state' });
});

// A one-character answer is a legitimate answer. It used to be refused
// (`words.length < 2`), and a one-character quote would otherwise substring-match almost any owner-typed
// row ("A" inside "A few ideas about memory"). So a 1-char quote counts ONLY when the owner's WHOLE
// message was that character; 2+ characters keep today's substring rule. Every refusal names field+rule.
test('a one-character owner answer closes only on an exact whole-message match; refusals name field+rule', async () => {
  // (1) the owner's entire message IS "A" -> accepted, stored verbatim.
  const exact = oqWorld({
    evidence: () => ({ transcriptRows: [{ text: 'A', at: new Date(T0 + 1).toISOString(), provenance: 'human', row_ref: 'r-1' }], programmaticSubmissions: [] }),
  });
  const o1 = await exact.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const closed = await exact.questions.close({ callerSessionId: OQ_SESSION, id: o1.question.id, state: 'answered', ownerWords: 'A' });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(closed.question.state, 'answered');
  assert.equal(closed.question.close_note, 'A', 'the words are stored verbatim');
  assert.equal(exact.rows()[0].close_note, 'A');

  // ... whitespace-collapsed: " A " normalizes to "A" and still matches the exact row.
  const padded = oqWorld({
    evidence: () => ({ transcriptRows: [{ text: ' A ', at: new Date(T0 + 1).toISOString(), provenance: 'human', row_ref: 'r-1' }], programmaticSubmissions: [] }),
  });
  const o1b = await padded.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  assert.equal((await padded.questions.close({ callerSessionId: OQ_SESSION, id: o1b.question.id, state: 'answered', ownerWords: ' A ' })).ok, true);

  // (2) the ONLY human row merely CONTAINS the character -> the substring match is NOT good enough.
  const substring = oqWorld({
    evidence: () => ({ transcriptRows: [{ text: 'A few ideas about memory', at: new Date(T0 + 1).toISOString(), provenance: 'human', row_ref: 'r-1' }], programmaticSubmissions: [] }),
  });
  const o2 = await substring.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  assertRefusal(await substring.questions.close({ callerSessionId: OQ_SESSION, id: o2.question.id, state: 'answered', ownerWords: 'A' }),
    { code: 'owner_words_unverified', reason: 'quote_not_in_transcript', field: 'owner_words' });
  assert.equal(substring.rows()[0].state, 'open', 'the protection holds — the row stays open');

  // (3) an EMPTY / whitespace-only owner_words is refused, naming the field and the rule.
  const empty = oqWorld();
  const o3 = await empty.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  for (const value of ['', '   ', undefined]) {
    assertRefusal(await empty.questions.close({ callerSessionId: OQ_SESSION, id: o3.question.id, state: 'answered', ownerWords: value }),
      { code: 'invalid_request', field: 'owner_words' });
    assert.match((await empty.questions.close({ callerSessionId: OQ_SESSION, id: o3.question.id, state: 'answered', ownerWords: value })).rule, /owner's own words/, 'the rule says what is required');
  }

  // (4) `withdrawn` with no/short reason -> field reason, a rule naming the 10..300 bound.
  const noReason = await empty.questions.close({ callerSessionId: OQ_SESSION, id: o3.question.id, state: 'withdrawn' });
  assertRefusal(noReason, { code: 'invalid_request', field: 'reason' });
  assert.match(noReason.rule, /10\.\.300/, 'the rule names the length bound');
  const shortReason = await empty.questions.close({ callerSessionId: OQ_SESSION, id: o3.question.id, state: 'withdrawn', reason: 'x'.repeat(WITHDRAW_REASON_MIN - 1) });
  assertRefusal(shortReason, { code: 'invalid_request', field: 'reason' });

  // (5) an unknown state -> field state, a rule naming the two valid states.
  const badState = await empty.questions.close({ callerSessionId: OQ_SESSION, id: o3.question.id, state: 'maybe' });
  assertRefusal(badState, { code: 'invalid_request', field: 'state' });
  assert.match(badState.rule, /answered.*withdrawn/);

  // (6) a 2+ character quote still uses the shared SUBSTRING rule (unchanged behaviour).
  const multi = oqWorld({
    evidence: () => ({ transcriptRows: [{ text: 'ok, go ahead and run the check', at: new Date(T0 + 1).toISOString(), provenance: 'human', row_ref: 'r-1' }], programmaticSubmissions: [] }),
  });
  const o4 = await multi.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  assert.equal((await multi.questions.close({ callerSessionId: OQ_SESSION, id: o4.question.id, state: 'answered', ownerWords: 'go ahead' })).ok, true);
});

// The one-character protection must reach the CTM submission
// LEDGER too, not just the transcript rows. `matchOwnerWordsRow` matches a submission by SUBSTRING, so a
// `[program <label>] …` notice that carried
// `A) Example choice …` "carried" the quote — and, sitting at or before the owner's row, disqualified that
// row as `programmatic_match`.
//
// The general rule that REPLACES the one-character special case is CTM-DELIVERY EXCLUSION —
// a carrying entry disqualifies a row only when its own text (or, failing that, its preview) is NOT a
// CTM delivery (`submissionIsCtmDelivery`). CTM's program notice IS a delivery, so it can never stand
// for the owner's `human` row (case (c)). A NON-delivery entry — a composer/web.submit_prompt row, or
// any CTM-typed text that is not one of the three envelope shapes — keeps the conservative substring
// rule, so a row it carries is still refused (cases (b)/(b2)/(d)).
//
// The fixtures below are SYNTHETIC CTM program notices (the `[program <label>] N updates …` envelope),
// matching what CTM types; a bare sentence is not a delivery and is exercised only in the refusal
// direction (case (d)).
/** A synthetic CTM program delivery notice (the `[program <label>] N updates …` envelope) embedding `words`. */
function programNotice(words, n = 1) {
  return `[program prg_owner_answer] ${n} updates · owner question open\n`
    + `To answer: Say "${words}" (or "not now")..`;
}
const NOTICE_TEXT = [
  '[program example-program] 3 updates · you are its EM',
  '- lane example-lane: working — reply to your message',
  'A) Example choice one (recommended). B) Example choice two instead.',
  'To answer: Reply "A", "B" or "C".',
].join('\n');

test('a one-character owner answer is refused ONLY by a NON-delivery submission that carries it', async () => {
  const noticeAt = T0 + 39 * 60_000;   // the synthetic program notice, before the owner's row …
  const rowAt = T0 + 72 * 60_000;      // … the synthetic owner's own "A", later
  const ownerRow = { text: 'A', at: new Date(rowAt).toISOString(), provenance: 'human', row_ref: 'r-owner' };
  assert.ok(NOTICE_TEXT.includes('A') && NOTICE_TEXT !== 'A', 'the notice really contains "A" without being it');

  // (c) the ordering this pins: a CTM delivery notice (a `[program …]` envelope) that only CONTAINS
  // "A", at/before the owner's row -> the owner's whole-message "A" closes the question (before this
  // was `programmatic_match`; excludes the delivery from the producers).
  const incident = oqWorld({
    evidence: () => ({
      transcriptRows: [ownerRow],
      programmaticSubmissions: [{ id: 'pe-23549', text: NOTICE_TEXT, at: noticeAt, ownerDevice: false }],
    }),
  });
  const oi = await incident.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const closedIncident = await incident.questions.close({ callerSessionId: OQ_SESSION, id: oi.question.id, state: 'answered', ownerWords: 'A' });
  assert.equal(closedIncident.ok, true, JSON.stringify(closedIncident));
  assert.equal(closedIncident.question.state, 'answered');
  assert.equal(closedIncident.question.close_note, 'A');

  // (a) a CTM DELIVERY notice containing "A", EXACTLY at the row (the echo window's own edge) -> still
  // closes: excludes a delivery entry from the producers regardless of timing.
  const edge = oqWorld({
    evidence: () => ({
      transcriptRows: [ownerRow],
      programmaticSubmissions: [{ text: programNotice('A'), at: rowAt, ownerDevice: false }],
    }),
  });
  const oe = await edge.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  assert.equal((await edge.questions.close({ callerSessionId: OQ_SESSION, id: oe.question.id, state: 'answered', ownerWords: 'A' })).ok, true);

  // (b) a CTM submission whose WHOLE text is exactly "A" produced the row -> still `programmatic_match`
  // (the anti-forgery rule is untouched: CTM typing the letter is not the owner typing it).
  const forged = oqWorld({
    evidence: () => ({
      transcriptRows: [ownerRow],
      programmaticSubmissions: [{ text: 'A', at: noticeAt, ownerDevice: false }],
    }),
  });
  const of = await forged.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  assertRefusal(await forged.questions.close({ callerSessionId: OQ_SESSION, id: of.question.id, state: 'answered', ownerWords: 'A' }),
    { code: 'owner_words_unverified', reason: 'programmatic_match', field: 'owner_words' });
  assert.equal(forged.rows()[0].state, 'open', 'the anti-forgery refusal keeps the row open');

  // (b2) the hash rule is UNCHANGED: a submission carrying only the quote's own fingerprint still refuses.
  const hashed = oqWorld({
    evidence: () => ({
      transcriptRows: [ownerRow],
      programmaticSubmissions: [{ textHash: submissionTextHash('A'), at: noticeAt, ownerDevice: false }],
    }),
  });
  const oh = await hashed.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  assertRefusal(await hashed.questions.close({ callerSessionId: OQ_SESSION, id: oh.question.id, state: 'answered', ownerWords: 'A' }),
    { code: 'owner_words_unverified', reason: 'programmatic_match', field: 'owner_words' });

  // (b3) with NO text, the PREVIEW is what is classified/compared: a NON-delivery preview that merely
  // contains "A" keeps the conservative substring rule -> refuses.
  const previewA = oqWorld({
    evidence: () => ({
      transcriptRows: [ownerRow],
      programmaticSubmissions: [{ text: '', preview: 'A) Example choice one', at: noticeAt, ownerDevice: false }],
    }),
  });
  const op = await previewA.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  assertRefusal(await previewA.questions.close({ callerSessionId: OQ_SESSION, id: op.question.id, state: 'answered', ownerWords: 'A' }),
    { code: 'owner_words_unverified', reason: 'programmatic_match', field: 'owner_words' });

  // … but a PREVIEW that is a CTM delivery (the notice's own opening bytes) is excluded, so the owner's
  // "A" closes — the preview is classified by the SAME shared envelope test as the text.
  const previewContains = oqWorld({
    evidence: () => ({
      transcriptRows: [ownerRow],
      programmaticSubmissions: [{ text: '', preview: programNotice('A'), at: noticeAt, ownerDevice: false }],
    }),
  });
  const oc = await previewContains.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  assert.equal((await previewContains.questions.close({ callerSessionId: OQ_SESSION, id: oc.question.id, state: 'answered', ownerWords: 'A' })).ok, true);

  // A 2+ character quote is not refused
  // by a CTM DELIVERY notice that merely EMBEDS the owner's words — CTM's notice typed ITSELF (a `peer`
  // row), never the owner's shorter `human` row "proceed". The anti-forgery rule is NOT weakened: a
  // NON-delivery submission whose WHOLE text IS the row still refuses, pinned by case (b) above.
  const twoChar = oqWorld({
    evidence: () => ({
      transcriptRows: [{ text: 'proceed', at: new Date(rowAt).toISOString(), provenance: 'human', row_ref: 'r-two' }],
      programmaticSubmissions: [{ text: programNotice('proceed'), at: noticeAt, ownerDevice: false }],
    }),
  });
  const ot = await twoChar.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const closedTwo = await twoChar.questions.close({ callerSessionId: OQ_SESSION, id: ot.question.id, state: 'answered', ownerWords: 'proceed' });
  assert.equal(closedTwo.ok, true, JSON.stringify(closedTwo));
  assert.equal(closedTwo.question.state, 'answered', 'a notice that embeds the words no longer refuses the owner');
});

// ──────
//
// The owner-question close gets the SAME freshness and the SAME rule-1 mapping as the grant door: one
// mapping module (`lib/program/owner-words-reasons.js`), two doors, one vocabulary. The freshness rides
// the evidence object returns, so the door itself needs no new argument.

test('a BEHIND store answers transcript_behind + will_recheck + the hint, never the bare reason', async () => {
  const w = oqWorld({
    evidence: () => ({
      transcriptRows: [],
      programmaticSubmissions: [],
      freshness: { fresh: false, behind_bytes: 8192, import: 'deadline' },
    }),
  });
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const refused = await w.questions.close({ callerSessionId: OQ_SESSION, id: opened.question.id, state: 'answered', ownerWords: 'go ahead' });
  assertRefusal(refused, { code: 'owner_words_unverified', reason: 'transcript_behind', field: 'owner_words' });
  assert.notEqual(refused.reason, 'quote_not_found', 'the bare matcher reason must never reach the caller');
  assert.equal(refused.will_recheck, true, 'CTM re-checks by itself, so the EM must not re-ask the owner');
  assert.deepEqual(refused.detail, { behind_bytes: 8192, import: 'deadline' });
  assert.equal(refused.hint, "CTM has not imported this session's latest prompt yet; it re-checks the owner's words automatically when the prompt arrives — do not ask the owner to retype or click.");
  assert.match(refused.rule, /do not ask the owner to retype or click/, 'this door\'s own rule sentence carries the same instruction');
  assert.equal(w.rows()[0].state, 'open', 'a behind store never closes the question');

  // It maps RULE 1 ONLY: a row that carries the words but is not the owner keeps its own reason, with
  // no freshness detail and no re-check — the matcher is still the only authority on rules 2 and 3.
  const notHuman = oqWorld({
    evidence: () => ({
      transcriptRows: [{ text: 'ok, go ahead', at: new Date(T0 + 1000).toISOString(), provenance: 'peer', row_ref: 'r-peer' }],
      programmaticSubmissions: [],
      freshness: { fresh: false, behind_bytes: 4096, import: 'deadline' },
    }),
  });
  const opened2 = await notHuman.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const other = await notHuman.questions.close({ callerSessionId: OQ_SESSION, id: opened2.question.id, state: 'answered', ownerWords: 'go ahead' });
  assertRefusal(other, { code: 'owner_words_unverified', reason: 'not_human', field: 'owner_words' });
  // A rule-2/3 miss passes through UNCHANGED — not even a `will_recheck` key.
  assert.equal(Object.hasOwn(other, 'will_recheck'), false, 'a rule-2 miss is not a freshness miss');
  assert.equal(other.detail, undefined);
  assert.equal(other.hint, undefined);
});

test('a FRESH store with no matching row answers quote_not_in_transcript and the nearest owner rows', async () => {
  const rows = [];
  for (let i = 0; i < 5; i += 1) {
    rows.push({ text: `owner prompt ${i}`, at: new Date(T0 + 60_000 + i).toISOString(), provenance: 'human', row_ref: `r-${i}` });
  }
  // Two rows that must NOT be offered: a relayed peer row, and a row older than the three newest.
  rows.push({ text: 'Another Claude session sent a message: unrelated chatter', at: new Date(T0 + 99_000).toISOString(), provenance: 'peer', row_ref: 'r-peer' });
  rows.push({ text: `owner said a lot ${'y'.repeat(120)}`, at: new Date(T0 - 60_000).toISOString(), provenance: 'owner_device', row_ref: 'r-long' });
  const w = oqWorld({
    evidence: () => ({ transcriptRows: rows, programmaticSubmissions: [], freshness: { fresh: true, behind_bytes: 0, import: 'not_needed' } }),
  });
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const refused = await w.questions.close({ callerSessionId: OQ_SESSION, id: opened.question.id, state: 'answered', ownerWords: 'go ahead' });
  assertRefusal(refused, { code: 'owner_words_unverified', reason: 'quote_not_in_transcript', field: 'owner_words' });
  assert.equal(refused.will_recheck, false, 'a fresh store will not change its own answer');
  assert.equal(refused.detail.window_start, new Date(T0).toISOString(), 'the window starts at the ask\'s own clock');
  assert.equal(refused.hint, "No owner prompt in the last 2 hours contains that quote; pass the owner's exact words (see nearest_owner_rows).");
  const nearest = refused.detail.nearest_owner_rows;
  assert.ok(Array.isArray(nearest) && nearest.length > 0 && nearest.length <= 3, JSON.stringify(refused.detail));
  assert.deepEqual(nearest.map((row) => row.preview), ['owner prompt 4', 'owner prompt 3', 'owner prompt 2'], 'newest first, the owner\'s own rows only');
  for (const row of nearest) {
    assert.ok(typeof row.at === 'string' && Number.isFinite(Date.parse(row.at)), `every row names when (${JSON.stringify(row)})`);
    assert.ok(row.preview.length <= 60, `a preview is at most 60 chars (${row.preview.length})`);
  }
});

// The ask validator itself. A missing ask is
// `ask_required`; a malformed one is `ask_invalid` carrying the `reason` that names what to fix. Both
// refuse against `field: 'ask'`, and neither writes a row — an ask-less question cannot exist after the ask gate.
test('open() refuses a missing ask with ask_required, a malformed ask with ask_invalid + reason', async () => {
  const w = oqWorld();
  assert.deepEqual(await w.questions.open({ askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW }),
    { ok: false, code: 'ask_required', field: 'ask', reason: 'required' });
  const bad = [
    ['no question mark here', 'not_a_question'],
    ['two\nlines?', 'newline'],
    ['too short?', 'length'],
    [`${'x'.repeat(200)}?`, 'length'],
  ];
  for (const [ask, reason] of bad) {
    assert.deepEqual(await w.questions.open({ ask, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW }),
      { ok: false, code: 'ask_invalid', field: 'ask', reason }, JSON.stringify(ask));
  }
  assert.equal(w.rows().length, 0, 'a refused open writes nothing at all');
  // 's bounds: 12..200 COLLAPSED characters, and the ask must end in "?".
  assert.equal((await w.questions.open({ ask: 'a'.repeat(10) + '?', askerSessionId: 's-11', question: OQ_TEXT, howToAnswer: OQ_HOW })).reason, 'length');
  const twelve = await w.questions.open({ ask: 'a'.repeat(11) + '?', askerSessionId: 's-12', question: OQ_TEXT, howToAnswer: OQ_HOW });
  assert.equal(twelve.ok, true, JSON.stringify(twelve));
  const collapsed = await w.questions.open({ ask: '  Run   the  read-only check now?  ', askerSessionId: 's-collapse', question: OQ_TEXT, howToAnswer: OQ_HOW });
  assert.equal(collapsed.question.ask, 'Run the read-only check now?', 'whitespace collapses, the ask is stored verbatim');
});

// Every call that opens an owner question carries
// the ONE ask the owner answers. The store refuses a missing ask with `ask_required`, so a call site that
// forgets it files nothing at all — this scan is the checklist, and it fails the moment the picture
// changes in either direction (a site fixed, or a new site added).
//
// THE LIST IS EMPTY AND STAYS EMPTY (Gap 1 of the follow-up pass): all five producers now build their
// ask — lib/program/watchdog-lane-steps.js#questionFor (via lane-dialog-owner#laneDialogOwnerAsk),
// lib/program/usage-limit-owner.js (usageLimitOwnerAsk),
// lib/program/em-held-owner.js (emHeldOwnerAsk) and
// bin/lane-model-rules-migrate.js (buildAsk) — plus the two doors this lane owns.
const KNOWN_MISSING_ASK = [];

// A PASS-THROUGH is not a producer. lib/program/lane-dialog-owner.js#openOwnerQuestion forwards its
// caller's `args` object straight to the owner-question store: the ask is built by the CALLER
// (watchdog-lane-steps#questionFor), so this site has no ask of its own to add. It is allowlisted here
// WITH that reason, and the assertion below pins the forwarding line verbatim, so the exemption dies the
// moment the site stops being a pass-through.
const PASS_THROUGH_ASK_SITES = {
  'lib/program/lane-dialog-owner.js': 'openOwnerQuestion forwards its caller’s `args` verbatim — the ask is built by watchdog-lane-steps#questionFor',
};

test('a source scan lists every owner-question open call and pins which of them still need `ask`', () => {
  const root = path.resolve(__dirname, '..');
  const callRe = /(?:\bquestions|ownerQuestions|store)\.open\(|openOwnerQuestion\(/;
  const missing = new Set();
  const scanned = [];
  const walk = (target) => {
    if (fs.statSync(target).isDirectory()) {
      for (const entry of fs.readdirSync(target).sort()) walk(path.join(target, entry));
      return;
    }
    if (!target.endsWith('.js')) return;
    const rel = path.relative(root, target);
    const lines = fs.readFileSync(target, 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (!callRe.test(line)) return;
      const trimmed = line.trim();
      if (trimmed.startsWith('*') || trimmed.startsWith('//')) return; // a doc comment, not a call
      scanned.push(`${rel}:${index + 1}`);
      if (Object.prototype.hasOwnProperty.call(PASS_THROUGH_ASK_SITES, rel)) return; // forwards `args`: no ask of its own
      // The ask may be threaded through an `args` object built just above the call (a producer that
      // hoists its open args), so the window reaches a few lines either side of the call.
      if (!/\bask\b/.test(lines.slice(Math.max(0, index - 12), index + 10).join('\n'))) missing.add(rel);
    });
  };
  for (const base of ['lib', 'bin']) walk(path.join(root, base));
  assert.ok(scanned.length >= 5, `the scan really walked the open calls (${scanned.length} sites)`);
  // The two doors this lane owns pass the ask — and so does the EM dialog conversion.
  for (const door of ['lib/api/programs/parts/02-handle-post.js', 'lib/api/permissions.js']) {
    assert.ok(scanned.some((site) => site.startsWith(door + ':')), `${door} is scanned`);
    assert.equal(missing.has(door), false, `${door} passes \`ask\``);
  }
  assert.deepEqual([...missing].sort(), KNOWN_MISSING_ASK,
    `an open without \`ask\` files nothing — patch it, or fix this list (${[...missing].sort().join(', ')})`);
  // Gap 1: the list is empty and the test keeps it that way — a new producer that forgets its ask turns
  // this red instead of silently filing nothing.
  assert.deepEqual(KNOWN_MISSING_ASK, [], 'every producer sends an ask — nothing is left on the missing list');
  // The ONE allowlisted pass-through, and only it.
  assert.deepEqual(Object.keys(PASS_THROUGH_ASK_SITES), ['lib/program/lane-dialog-owner.js']);
  for (const site of Object.keys(PASS_THROUGH_ASK_SITES)) {
    assert.ok(PASS_THROUGH_ASK_SITES[site].length > 0, `${site} carries its one-line reason`);
    assert.ok(scanned.some((s2) => s2.startsWith(`${site}:`)), `${site} really is an open site`);
    const src = fs.readFileSync(path.join(root, site), 'utf8');
    assert.ok(src.includes('return questions.open(args);'),
      `${site} still forwards its caller’s \`args\` verbatim — an inline ask here means it is no longer a pass-through`);
  }
});

// The invariant that makes the mapping worth having — no RESPONSE BUILDER under the program API
// or the owner-question module hands the caller the matcher's bare rule-1 reason. The matcher itself
// (lib/program/owner-words-match.js) keeps it; so does `grants.js#quoteBindsReady`, which is a pure
// helper, not a door. A literal appearing in one of these files is a door that skipped the mapping.
//
// NO EXEMPTION. The landing carried a single, exact, cited
// exemption for lane-hub-access.js:217 — the one remaining unmapped door — and reported mapping it as a
// clean follow-up. This change does that mapping (the door now runs `mapOwnerWordsMiss` over the same
// freshness-carrying reader), so the exemption is GONE: the scan asserts ZERO offenders anywhere in the
// walked tree. A new door that skips, or a second leaking line in any file, now fails here.
test('no response builder under lib/api/programs/ or lib/program/owner-questions.js answers the bare \'quote_not_found\'', () => {
  const root = path.resolve(__dirname, '..');
  const roots = [path.join(root, 'lib', 'api', 'programs'), path.join(root, 'lib', 'program', 'owner-questions.js')];
  const files = [];
  const walk = (target) => {
    if (fs.statSync(target).isDirectory()) {
      for (const entry of fs.readdirSync(target).sort()) walk(path.join(target, entry));
      return;
    }
    if (target.endsWith('.js')) files.push(target);
  };
  for (const target of roots) walk(target);
  assert.ok(files.length > 5, `the scan really walked the program API (${files.length} files)`);

  const offenders = [];
  for (const file of files) {
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
      if (line.includes("'quote_not_found'") || line.includes('"quote_not_found"')) {
        offenders.push(`${path.relative(root, file)}:${index + 1}  ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(offenders, [],
    `chat-approval no door may answer the bare matcher reason:\n${offenders.join('\n')}`);
});

test('openCount is served from memory and stays in step; noteOwnerPrompt re-keys the reminder clock', async () => {
  const w = oqWorld();
  assert.equal(w.questions.openCount(OQ_SESSION), 0);
  const first = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  assert.equal(w.questions.openCount(OQ_SESSION), 1);
  await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: `${OQ_TEXT} second`, howToAnswer: OQ_HOW });
  assert.equal(w.questions.openCount(OQ_SESSION), 2);
  assert.equal(w.questions.openCount(OQ_OTHER_SESSION), 0);
  assert.deepEqual(w.questions.listOpen(OQ_SESSION).map((row) => row.id), w.rows().map((row) => row.id), 'oldest first');
  assert.equal(w.questions.listAllOpen().length, 2);

  // The clock starts at asked_at_ms: nothing is due before the first age.
  assert.deepEqual(w.questions.dueReminders(T0 + REMIND_AGES_MS[0] - 1), []);
  assert.equal(w.questions.dueReminders(T0 + REMIND_AGES_MS[0]).length, 2);
  // One reminder booked, the next age is 2 h from the base.
  assert.equal(await w.questions.markReminded(first.question.id, T0 + REMIND_AGES_MS[0]), 1);
  assert.equal(w.questions.dueReminders(T0 + REMIND_AGES_MS[1] - 1).length, 1, 'the marked row waits for 2 h');

  // An owner prompt restarts THIS session's clock from the prompt's time.
  assert.equal(await w.questions.noteOwnerPrompt(OQ_SESSION, T0 + 60 * 60e3), 2, 'both of this asker\'s open rows moved');
  assert.equal(w.questions.dueReminders(T0 + 60 * 60e3).length, 0, 'the clock restarted at the prompt');
  assert.equal(w.questions.dueReminders(T0 + 90 * 60e3).length, 1, 'only the never-reminded row is due at 30 min');
  assert.equal(await w.questions.noteOwnerPrompt('', T0), 0);
  assert.equal(w.questions.dueReminders(T0).length, 0);
  // There is NO cap. A row keeps reminding — on `remindAgeMs`'s daily cadence past the
  // first four ages — until it is answered, withdrawn or dismissed. Book reminders THROUGH and PAST the
  // old REMIND_MAX, then put the row where "due by the clock" and "over the old cap" are both true: the
  // pre-change code skipped it (`count >= REMIND_MAX`), so this assertion fails without the change.
  const countOf = (id) => w.rows().find((row) => row.id === id).remind_count;
  for (let i = countOf(first.question.id); i <= REMIND_MAX; i += 1) await w.questions.markReminded(first.question.id, T0 + 100 * 3600e3);
  assert.equal(countOf(first.question.id), REMIND_MAX + 1, 'a row reminds past the old REMIND_MAX');
  assert.equal(await w.questions.noteOwnerPrompt(OQ_SESSION, T0), 2, 're-base both open rows onto one clock');
  const past = w.questions.dueReminders(T0 + remindAgeMs(REMIND_MAX + 1) + 1);
  assert.equal(past.some((entry) => entry.row.id === first.question.id), true, 'a row over the old cap is still due — removed it');
});

// The sidebar chip — and the standup
// "Waiting on you" overlay — read `openSummary`, the SAME in-memory map `openCount` rides, so neither
// turns a session-list broadcast (`server/parts/44-session-payload.js#_sessionPayload`) into a SQLite
// read. The map is rebuilt once from the DB and then kept in step by the open/close op results;
// `openCount` is derived from it, so the count and the rows can never disagree.
test('openSummary is rebuilt once, then updated from open/close — no DB read on the hot path', async () => {
  const w = oqWorld();
  // Count the queries the module issues, without changing any answer.
  const sql = [];
  const realPrepare = w.db.prepare.bind(w.db);
  w.db.prepare = (statement) => { sql.push(statement); return realPrepare(statement); };
  const rebuilds = () => sql.filter((statement) => statement.includes('SELECT asker_session_id, id, question_text')).length;

  assert.deepEqual(w.questions.openSummary(OQ_SESSION), [], 'nothing open yet');
  assert.equal(rebuilds(), 1, 'the first use materializes the map from the DB');
  assert.equal(w.questions.openCount(OQ_SESSION), 0);

  const first = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const second = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: `${OQ_TEXT} and one more?`, howToAnswer: OQ_HOW });
  await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_OTHER_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(second.ok, true, JSON.stringify(second));

  const rows = w.questions.openSummary(OQ_SESSION);
  assert.deepEqual(rows.map((row) => row.id), [first.question.id, second.question.id], 'oldest first');
  // The summary the card consumes now carries `ask` and `how_to_answer` too.
  // Widened it again with the DELIVERED answer (`answerText`/`answeredAt`/`answeredVia`),
  // empty until the owner sends one — the card renders "Sent to <session>: <answer>" off this same read.
  assert.deepEqual(Object.keys(rows[0]).sort(),
    ['answerText', 'answeredAt', 'answeredVia', 'ask', 'asked_at_ms', 'evidenceKey', 'how_to_answer', 'id', 'options', 'question'],
    'exactly the chip + options + ask/how_to_answer + delivered-answer + evidenceKey shape');
  assert.equal(rows[0].ask, OQ_ASK);
  assert.equal(rows[0].how_to_answer, OQ_HOW);
  assert.equal(rows[0].question, OQ_TEXT);
  assert.equal(rows[0].asked_at_ms, T0);
  assert.equal(rows[0].answerText, '', 'nothing delivered yet');
  assert.equal(rows[0].answeredAt, null);
  assert.equal(rows[0].answeredVia, '');
  assert.equal(w.questions.openSummary(OQ_OTHER_SESSION).length, 1);
  assert.equal(w.questions.openCount(OQ_SESSION), 2, 'openCount is derived from the same map');
  assert.equal(rebuilds(), 1, 'open updates the map; it never rebuilds it');

  // A delivery updates the SAME map row — the hot path still never rebuilds.
  await w.questions.recordAnswer({ id: first.question.id, answerText: 'the first arm, please', answeredVia: 'phone', answeredAtMs: T0 + 7000 });
  const answered = w.questions.openSummary(OQ_SESSION);
  assert.equal(answered.length, 2, 'a delivery adds no row');
  assert.equal(answered[0].answerText, 'the first arm, please');
  assert.equal(answered[0].answeredAt, T0 + 7000);
  assert.equal(answered[0].answeredVia, 'phone');
  assert.equal(answered[1].answerText, '', 'and never leaks onto its neighbour');
  assert.equal(rebuilds(), 1, 'recordAnswer updates the map in place; it never rebuilds it');

  // 's dedupe reuses the row, so the summary does not move.
  await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: `  ${OQ_TEXT.toUpperCase()}  `, howToAnswer: OQ_HOW });
  assert.equal(w.questions.openSummary(OQ_SESSION).length, 2, 'a reused open adds nothing');

  await w.questions.close({ callerSessionId: OQ_SESSION, id: first.question.id, state: 'withdrawn', reason: 'no longer relevant at all' });
  assert.deepEqual(w.questions.openSummary(OQ_SESSION).map((row) => row.id), [second.question.id], 'the closed row is gone');
  assert.equal(w.questions.openCount(OQ_SESSION), 1);
  assert.equal(rebuilds(), 1, 'close updates the map; it never rebuilds it');
  assert.deepEqual(w.questions.openSummary(''), [], 'a blank id is never a key');
  assert.deepEqual(w.questions.openSummary(OQ_SESSION), w.questions.openSummary(OQ_SESSION), 'a stable read');
});

// The four WRITES are
// owner-mutation ops. The module holds no write handle of its own — every INSERT/UPDATE it needs is
// named here and runs inside lib/storage/program-store.js (a primary refuses a request-zone write,
// lib/main-db-census.js#_guardRequestDbOp), which is why the ops are listed one by one.

test('open / close / noteOwnerPrompt / markReminded each call the injected store by name', async () => {
  const w = oqWorld();
  const calls = [];
  const questions = createOwnerQuestions({
    // A recording store in front of the REAL ops on this world's temp DB: the op names are asserted,
    // and the results are the real ones.
    store: (op, args) => { calls.push(op); return w.store.mutate(op, args); },
    db: () => w.db,
    nowMs: () => w.clock.ms,
  });
  assert.deepEqual(calls, [], 'constructing the module writes nothing');

  const opened = await questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  assert.deepEqual(calls, ['ownerQuestionOpen']);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  await questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: `  ${OQ_TEXT.toUpperCase()} `, howToAnswer: OQ_HOW });
  assert.deepEqual(calls, ['ownerQuestionOpen', 'ownerQuestionOpen'], 'out of the core, one op per call');

  assert.equal(await questions.noteOwnerPrompt(OQ_SESSION, 5_000), 1);
  assert.equal(calls.at(-1), 'ownerQuestionNotePrompt');
  assert.equal(await questions.markReminded(opened.question.id, 5_001), 1);
  assert.equal(calls.at(-1), 'ownerQuestionMarkReminded');

  const closed = await questions.close({ callerSessionId: OQ_SESSION, id: opened.question.id, state: 'withdrawn', reason: 'no longer relevant at all' });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(calls.at(-1), 'ownerQuestionClose');
  assert.deepEqual(calls, ['ownerQuestionOpen', 'ownerQuestionOpen', 'ownerQuestionNotePrompt', 'ownerQuestionMarkReminded', 'ownerQuestionClose']);

  // Reads never reach the store: they are SELECTs on the injected handle.
  const after = calls.length;
  assert.equal(questions.listOpen(OQ_SESSION).length, 0, 'the withdrawn row is not open');
  assert.equal(questions.listAllOpen().length, 0);
  assert.equal(questions.openCount(OQ_SESSION), 0);
  assert.deepEqual(questions.dueReminders(0), []);
  assert.equal(calls.length, after, 'no read is a store call');

  // A caller that wired no store at all is refused, never silently answered.
  assert.throws(() => createOwnerQuestions({ db: () => w.db }), /deps\.store/,
    'a module with no store cannot be built');
  assert.throws(() => createOwnerQuestions({ store: async () => null, db: null }), /deps\.db is required/,
    'a store with no read handle is refused at construction');
  const storeless = createOwnerQuestions({
    store: async () => { throw Object.assign(new Error('programs api: no program store is configured'), { code: 'store_unavailable' }); },
    db: () => w.db,
    nowMs: () => w.clock.ms,
  });
  assert.deepEqual(await storeless.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW }),
    { ok: false, code: 'invalid_request', field: 'store_unavailable' },
    'a store that is not wired is the refusal, never a silent 201');
  assertRefusal(await storeless.close({ callerSessionId: OQ_SESSION, id: 'oq_1', state: 'withdrawn', reason: 'no longer relevant at all' }),
    { code: 'not_found', field: 'question_id' });
  assert.equal(await storeless.noteOwnerPrompt(OQ_SESSION, 1), 0);
  assert.equal(await storeless.markReminded('oq_1', 1), 0);
});

test('a store that answers a PROMISE (the owner mutation on a primary) is awaited', async () => {
  const w = oqWorld();
  const questions = createOwnerQuestions({
    // db.js#programStoreMutate answers a promise on the main thread, so the core is
    // driven through that shape too — the grant doors' own `promisedStore` world.
    store: async (op, args) => w.store.mutate(op, args),
    db: () => w.db,
    nowMs: () => w.clock.ms,
  });
  const opened = await questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.reused, false);
  assert.equal(questions.openCount(OQ_SESSION), 1, 'the map is updated from the resolved op result');
  assert.equal(await questions.noteOwnerPrompt(OQ_SESSION, 1), 1);
  assert.equal(await questions.markReminded(opened.question.id, 2), 1);
  const closed = await questions.close({ callerSessionId: OQ_SESSION, id: opened.question.id, state: 'withdrawn', reason: 'no longer relevant at all' });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(closed.question.id, opened.question.id, 'the op speaks the row it moved');
  assert.equal(closed.question.state, 'withdrawn');
  assert.equal(closed.question.closed_at_ms, T0);
  assert.equal(closed.question.close_note, 'no longer relevant at all');
  assert.equal(questions.openCount(OQ_SESSION), 0, 'the map follows the resolved op result');
});

test('ownerQuestionBlock is "" with nothing open, and renders the shape for one question + one grant', () => {
  assert.equal(ownerQuestionBlock({ questions: [], pendingGrants: [], nowMs: T0 }), '');
  assert.equal(ownerQuestionBlock({ nowMs: T0 }), '');

  const asked = T0 - (23 * 3600e3 + 7 * 60e3);
  const question = {
    id: 'oq_1a2b3c4d5e6f7a8b', asker_session_id: OQ_SESSION, program_id: null, state: 'open',
    asked_at_ms: asked, question: OQ_TEXT, how_to_answer: OQ_HOW, close_note: null, closed_at_ms: null, remind_count: 0,
  };
  const grant = {
    id: 'g_dec5d9dd56b9f597', action: 'git_push',
    target: { remote_url: 'origin', sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', ref: 'main' },
    created_at: new Date(asked).toISOString(),
  };
  const block = ownerQuestionBlock({ questions: [question], pendingGrants: [grant], nowMs: T0 });
  const lines = block.split('\n');
  assert.equal(lines[0], 'Waiting on the owner (2, oldest 23h 7m):');
  assert.equal(lines[1], `1. oq_1a2b3c4d5e6f7a8b · asked 23h 7m ago — ${OQ_TEXT} To answer: ${OQ_HOW}.`);
  assert.equal(lines[2], '2. g_dec5d9dd56b9f597 · push grant pending 23h 7m — origin a1b2c3d4e5f6 -> main. To answer: the grant card in CTM.');
  assert.equal(lines[3], "Restate these to the owner at the end of this turn. When the owner answers, close it with memda_owner_question_close state 'answered'. If one needs no owner action (a grant or ruling already covers it, or the work is done), close it with state 'withdrawn', no_owner_action true and the reason, and do not mention it to the owner. Never ask the owner to dismiss a question: if it no longer applies, withdraw it yourself.");
  assert.equal(lines.length, 4);

  // Oldest first, at most BLOCK_ITEMS_MAX then `+N more`.
  const many = Array.from({ length: 7 }, (_, index) => ({
    ...question, id: `oq_${String(index).padStart(16, '0')}`, asked_at_ms: T0 - 3600e3 + index * 1000,
  }));
  const more = ownerQuestionBlock({ questions: many, pendingGrants: [], nowMs: T0 }).split('\n');
  assert.equal(more[0], 'Waiting on the owner (7, oldest 1h 0m):');
  assert.equal(more[6], '+2 more');
  assert.equal(more.length, 8, 'header + 5 items + "+2 more" + footer');
  assert.equal(more[1].startsWith('1. oq_0000000000000000'), true, 'oldest first');
});

test('formatAge renders hours under 48 h and days from 48 h', () => {
  assert.equal(formatAge(0), '0m');
  assert.equal(formatAge(59_000), '0m', 'floor minutes');
  assert.equal(formatAge(60_000), '1m');
  assert.equal(formatAge(23 * 3600e3 + 7 * 60e3), '23h 7m');
  assert.equal(formatAge(47 * 3600e3 + 59 * 60e3), '47h 59m', 'one minute short of two days is still the hours form');
  assert.equal(formatAge(2 * 24 * 3600e3), '2d 0h');
  assert.equal(formatAge(50 * 3600e3), '2d 2h', '50 h reads as 2d 2h — "50h 0m" is a number nobody counts back');
  assert.equal(formatAge(7 * 24 * 3600e3 + 5 * 3600e3 + 59 * 60e3), '7d 5h');
  assert.equal(formatAge(-1), '0m', 'a clock skew is never a negative age');
  assert.equal(formatAge(undefined), '0m', 'a missing stamp is never "NaN d"');
});

describe('the four owner-question routes', () => {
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

  test('CTM_OWNER_QUESTIONS=0 makes every route answer 404', async () => {
    const w = oqRouteWorld();
    const saved = process.env.CTM_OWNER_QUESTIONS;
    process.env.CTM_OWNER_QUESTIONS = '0';
    try {
      assert.equal(ownerQuestionsEnabled(), false);
      const calls = [
        (res) => w.handlers.handlePostOwnerQuestion(oqReq('POST', { question: OQ_TEXT }), res),
        (res) => w.handlers.handlePostOwnerQuestionClose(oqReq('POST', { state: 'withdrawn', reason: 'no longer relevant at all' }), res, 'oq_00000000deadbeef'),
        (res) => w.handlers.handleGetMyOwnerQuestions(oqReq('GET', null), res),
        (res) => w.handlers.handleGetOwnerQuestions(oqReq('GET', null, { sessionId: '' }), res, new URL('http://127.0.0.1/api/owner-questions')),
      ];
      for (const call of calls) {
        const res = doorRecorder();
        await call(res);
        assert.equal(res.status, 404, res.body);
        assert.equal(JSON.parse(res.body).code, 'not_found');
      }
    } finally {
      if (saved === undefined) delete process.env.CTM_OWNER_QUESTIONS;
      else process.env.CTM_OWNER_QUESTIONS = saved;
    }
    assert.equal(ownerQuestionsEnabled(), true, 'default ON in source');
  });

  test('open 201, mine 200, close 200/403/409/422 through the real handler seam', async () => {
    const w = oqRouteWorld();
    // Through the door: a body with no `ask` is a 400 naming the field, never a question.
    const askless = doorRecorder();
    await w.handlers.handlePostOwnerQuestion(oqReq('POST', { question: OQ_TEXT, how_to_answer: OQ_HOW }), askless);
    assert.equal(askless.status, 400, askless.body);
    assert.equal(JSON.parse(askless.body).code, 'ask_required');
    assert.equal(JSON.parse(askless.body).field, 'ask');

    const opened = doorRecorder();
    await w.handlers.handlePostOwnerQuestion(oqReq('POST', { ask: OQ_ASK, question: OQ_TEXT, how_to_answer: OQ_HOW }), opened);
    assert.equal(opened.status, 201, opened.body);
    const body = JSON.parse(opened.body);
    assert.match(body.question.id, /^oq_[0-9a-f]{16}$/);
    assert.equal(body.question.ask, OQ_ASK, 'the ask round-trips through the route');
    assert.equal(body.reused, false);
    // Through the door: the same normalized text reuses the row.
    const again = doorRecorder();
    await w.handlers.handlePostOwnerQuestion(oqReq('POST', { ask: OQ_ASK, question: ` ${OQ_TEXT.toUpperCase()} `, how_to_answer: OQ_HOW }), again);
    assert.equal(again.status, 201, again.body);
    assert.equal(JSON.parse(again.body).reused, true);

    const mine = doorRecorder();
    await w.handlers.handleGetMyOwnerQuestions(oqReq('GET', null), mine);
    assert.equal(mine.status, 200, mine.body);
    const mineBody = JSON.parse(mine.body);
    assert.deepEqual(mineBody.questions.map((row) => row.id), [body.question.id]);
    assert.deepEqual(mineBody.pending_grants, []);

    // 403: another session's bearer.
    const refused = doorRecorder();
    await w.handlers.handlePostOwnerQuestionClose(
      oqReq('POST', { state: 'withdrawn', reason: 'no longer relevant at all' }, { sessionId: OQ_OTHER_SESSION }), refused, body.question.id);
    assert.equal(refused.status, 403, refused.body);
    assert.equal(JSON.parse(refused.body).code, 'not_asker');

    // 422: no owner row carries the words.
    const unverified = doorRecorder();
    await w.handlers.handlePostOwnerQuestionClose(
      oqReq('POST', { state: 'answered', owner_words: 'go for it' }), unverified, body.question.id);
    assert.equal(unverified.status, 422, unverified.body);
    assert.equal(JSON.parse(unverified.body).code, 'owner_words_unverified');
    assert.equal(JSON.parse(unverified.body).reason, 'quote_not_in_transcript', '+ the refusal names WHY beside the code');
    assert.equal(JSON.parse(unverified.body).field, 'owner_words', 'owner-answer-short: the HTTP body names the field');
    assert.ok(JSON.parse(unverified.body).rule, 'owner-answer-short: the HTTP body names the rule');
    assert.equal(JSON.parse(unverified.body).will_recheck, false, 'a fresh store will not change its own answer');
    assert.ok(JSON.parse(unverified.body).hint, 'the hint rides the refusal');

    // 400: empty owner_words — the HTTP body names field and rule, never a bare invalid_request.
    const blank = doorRecorder();
    await w.handlers.handlePostOwnerQuestionClose(
      oqReq('POST', { state: 'answered', owner_words: '   ' }), blank, body.question.id);
    assert.equal(blank.status, 400, blank.body);
    assert.equal(JSON.parse(blank.body).code, 'invalid_request');
    assert.equal(JSON.parse(blank.body).field, 'owner_words');
    assert.match(String(JSON.parse(blank.body).rule), /owner's own words/);

    // 200: an owner-typed row carries them.
    w.evidenceRows.push({ text: 'ok, go for it', at: new Date(T0 + 1000).toISOString(), provenance: 'human', row_ref: 'r-1' });
    const closed = doorRecorder();
    await w.handlers.handlePostOwnerQuestionClose(
      oqReq('POST', { state: 'answered', owner_words: 'go for it' }), closed, body.question.id);
    assert.equal(closed.status, 200, closed.body);
    assert.equal(JSON.parse(closed.body).question.state, 'answered');

    // 409: a closed row cannot be closed again.
    const reclose = doorRecorder();
    await w.handlers.handlePostOwnerQuestionClose(
      oqReq('POST', { state: 'withdrawn', reason: 'no longer relevant at all' }), reclose, body.question.id);
    assert.equal(reclose.status, 409, reclose.body);
    assert.equal(JSON.parse(reclose.body).code, 'not_open');

    // The owner read sees the closed row is gone. Review the caller is the
    // verified owner SESSION — fetch metadata alone is refused below.
    const ownerRead = doorRecorder();
    const ownerReq = oqReq('GET', null, { sessionId: '', headers: { origin: OWNER_ORIGIN } });
    ownerReq.ctmAuth = ownerSessionAuth();
    await w.handlers.handleGetOwnerQuestions(ownerReq, ownerRead, new URL('http://127.0.0.1/api/owner-questions'));
    assert.equal(ownerRead.status, 200, ownerRead.body);
    assert.deepEqual(JSON.parse(ownerRead.body).questions, []);

    // ... and a caller with no owner auth is refused (never a loopback free pass), with the fallback
    // code the card keys on. Unchanged strength: still 403, still no rows.
    const noOwnerAuth = doorRecorder();
    await w.handlers.handleGetOwnerQuestions(oqReq('GET', null, { sessionId: '' }), noOwnerAuth, new URL('http://127.0.0.1/api/owner-questions'));
    assert.equal(noOwnerAuth.status, 403, noOwnerAuth.body);
    assert.equal(JSON.parse(noOwnerAuth.body).code, 'owner_session_required');

    // ... and fetch metadata with no session is NOT the owner either (the removed branch (a)).
    const forgedMetadata = doorRecorder();
    await w.handlers.handleGetOwnerQuestions(
      oqReq('GET', null, { sessionId: '', headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' } }),
      forgedMetadata, new URL('http://127.0.0.1/api/owner-questions'));
    assert.equal(forgedMetadata.status, 403, forgedMetadata.body);
    assert.equal(JSON.parse(forgedMetadata.body).code, 'owner_session_required');
  });
});

// ──────
//
// The read-only census (bin/owner-question-census.js) over a temp core.db and one tiny transcript
// fixture. A question can be asked and then buried by the update stream before the owner ever sees it,
// so the numbers that say "how often does that happen, and is the owner_questions record being used"
// must be re-derivable by hand, on demand, and never write anything.
//
// Tier: unit. The temp DB carries the v64 `programs` table and the v70 `owner_questions` table; the
// transcript is written here, so no real transcript is ever read.

const OQ_CENSUS_T0 = 1_700_000_000_000;
const CENSUS_SESSION = 'sess-em-census';
const CENSUS_Q1 = 'Say "go" and I will run the read-only check?';
const CENSUS_Q2 = 'Should I run the read-only check of the 55 worktrees?';
const CENSUS_RESTATE = 'Still waiting on you for the read-only check.';

/**
 * A temp world: `core.db` (v64 programs + v70 owner_questions, unless `ownerQuestions:false`) and a
 * one-session transcripts tree. Two turn ends ask the owner something; the first is answered after 12
 * injected rows, the second is never answered. One later turn end restates the second.
 */
function censusWorld({ ownerQuestions = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oq-census-'));
  const dbPath = path.join(root, 'core.db');
  const db = new Database(dbPath);
  db.exec(PROGRAM_STORE_DDL);
  if (ownerQuestions) for (const sql of OWNER_QUESTIONS_DDL) db.exec(sql);
  db.prepare('INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('prg_census', 'census', 'Census program', CENSUS_SESSION, '{}', 'active', '2026-11-14T00:00:00.000Z', '2026-11-14T00:00:00.000Z');
  if (ownerQuestions) {
    const insert = db.prepare('INSERT INTO owner_questions (id, asker_session_id, question_text, question_norm, state, asked_at_ms, closed_at_ms, schedule_base_ms) VALUES (?,?,?,?,?,?,?,?)');
    // oq_census_a covers one turn end and took 2 min to close; oq_census_b (withdrawn) took 10 min and
    // covers nothing; oq_census_c is still open. Median of [2, 10] is 6.
    insert.run('oq_census_a', CENSUS_SESSION, CENSUS_Q1, CENSUS_Q1.toLowerCase(), 'answered', OQ_CENSUS_T0 + 30_000, OQ_CENSUS_T0 + 150_000, OQ_CENSUS_T0 + 30_000);
    insert.run('oq_census_b', CENSUS_SESSION, CENSUS_Q2, CENSUS_Q2.toLowerCase(), 'withdrawn', OQ_CENSUS_T0 + 662_000, OQ_CENSUS_T0 + 1_262_000, OQ_CENSUS_T0 + 662_000);
    insert.run('oq_census_c', CENSUS_SESSION, 'a third question, still open?', 'a third question, still open?', 'open', OQ_CENSUS_T0 + 1_200_000, null, OQ_CENSUS_T0 + 1_200_000);
  }
  db.close();
  const iso = (ms) => new Date(ms).toISOString();
  const row = (type, text, at) => JSON.stringify({
    type,
    isSidechain: false,
    timestamp: iso(at),
    message: type === 'user' ? { role: 'user', content: text } : { role: 'assistant', content: [{ type: 'text', text }] },
  });
  const injected = (n, at) => row('user', `[program prg_census] lane update ${n}`, at);
  const lines = [
    row('user', 'start here', OQ_CENSUS_T0),
    row('assistant', CENSUS_Q1, OQ_CENSUS_T0 + 60_000),
    ...Array.from({ length: 12 }, (_, index) => injected(index + 1, OQ_CENSUS_T0 + 61_000 + index * 1000)),
    row('user', 'go ahead and run it', OQ_CENSUS_T0 + 5 * 60_000), // the owner answers, 12 injected rows later
    row('assistant', CENSUS_Q2, OQ_CENSUS_T0 + 10 * 60_000), // a second question, never answered
    injected(13, OQ_CENSUS_T0 + 601_000),
    row('assistant', CENSUS_RESTATE, OQ_CENSUS_T0 + 11 * 60_000), // restates at the next turn end
    injected(14, OQ_CENSUS_T0 + 661_000),
  ];
  const projectDir = path.join(root, 'projects', '-home-x-proj');
  fs.mkdirSync(projectDir, { recursive: true });
  const transcript = path.join(projectDir, `${CENSUS_SESSION}.jsonl`);
  fs.writeFileSync(transcript, `${lines.join('\n')}\n`);
  return { root, dbPath, transcriptsDir: path.join(root, 'projects'), transcript };
}

test('the census reprints the counts and the adoption on a temp DB + transcript fixture, read-only', () => {
  const world = censusWorld();
  try {
    const before = crypto.createHash('sha256').update(fs.readFileSync(world.dbPath)).digest('hex');
    const result = census({ db: world.dbPath, transcriptsDir: world.transcriptsDir, sinceMs: null });
    assert.equal(result.totals.programs, 1);
    assert.equal(result.totals.with_transcript, 1);
    assert.equal(result.totals.question_turn_ends, 2);
    const [session] = result.sessions;
    assert.equal(session.transcript, world.transcript);
    assert.equal(session.owner_rows, 2);
    assert.equal(session.injected_rows, 14);
    assert.equal(session.turn_ends, 3);
    assert.equal(session.question_turn_ends, 2);
    assert.equal(session.answered_within_1h, 1);
    assert.equal(session.buried_over_10, 1);
    assert.equal(session.restated_all_later, 1);
    assert.deepEqual(session.injected_between, { median: 7, max: 12 });
    assert.deepEqual(
      session.questions.map((q) => [q.injected_until_next_owner, q.answered_within_1h, q.buried_over_10, q.restated_all_later]),
      [[12, true, true, false], [2, false, false, true]],
    );
    assert.deepEqual(session.adoption, {
      opened: 3,
      closed: 2,
      still_open: 1,
      median_minutes_to_close: 6,
      turn_ends_with_open_row: 1,
      share_turn_ends_with_open_row: 0.5,
    });
    // The read-only proof: had the census opened the file writable, the bytes would differ.
    const after = crypto.createHash('sha256').update(fs.readFileSync(world.dbPath)).digest('hex');
    assert.equal(after, before, 'the census never wrote the database');
  } finally {
    fs.rmSync(world.root, { recursive: true, force: true });
  }
});

test('a core.db without owner_questions reports no adoption; --since windows the transcript rows', () => {
  const bare = censusWorld({ ownerQuestions: false });
  try {
    const result = census({ db: bare.dbPath, transcriptsDir: bare.transcriptsDir });
    assert.equal(result.sessions[0].adoption, null, 'a core.db predating v70 reports no adoption, never a crash');
    assert.equal(result.sessions[0].question_turn_ends, 2, 'the transcript half still reads');
  } finally {
    fs.rmSync(bare.root, { recursive: true, force: true });
  }

  const world = censusWorld();
  try {
    const [session] = census({ db: world.dbPath, transcriptsDir: world.transcriptsDir, sinceMs: OQ_CENSUS_T0 + 9 * 60_000 }).sessions;
    assert.equal(session.owner_rows, 0);
    assert.equal(session.injected_rows, 2);
    assert.equal(session.turn_ends, 2);
    assert.equal(session.question_turn_ends, 1, 'only the second question survives the cut');
    assert.equal(session.answered_within_1h, 0);
  } finally {
    fs.rmSync(world.root, { recursive: true, force: true });
  }
});

// ── The cross-session message envelope ──
// The advisory readability metric, the `not_understood` reply reason, and the census on a fixture.
// Everything here is ADVISORY: no message is refused, clipped or rewritten because of its wording; the
// one new refusal in this block is the reply REASON rule (a value CTM cannot interpret), which is the
// caller's own fix.


// ── Gap 1: the producers' ask builders ──────
//
// The rule makes the ask mandatory, so a producer whose ask is malformed files NOTHING: the owner silently
// never hears about the lane. Each builder is PURE and is asserted against the surface's own validator
// for a normal label, an empty/undefined one, and a 500-char one.

const LONG_LABEL = 'L'.repeat(500);

/** The four properties every producer ask must hold, checked with the store's OWN validator.*/
function assertValidAsk(ask, what) {
  assert.equal(typeof ask, 'string', `${what}: a string`);
  const verdict = validateAsk(ask);
  assert.equal(verdict.ok, true, `${what}: validateAsk refused ${JSON.stringify(verdict)} for ${JSON.stringify(ask.slice(0, 80))}`);
  assert.equal(ask, ask.replace(/\s+/g, ' ').trim(), `${what}: one line, whitespace already collapsed`);
  assert.ok(ask.length >= ASK_MIN && ask.length <= ASK_MAX, `${what}: ${ask.length} chars is inside ${ASK_MIN}..${ASK_MAX}`);
  assert.ok(ask.endsWith('?'), `${what}: ends in "?"`);
  assert.equal(ask.includes('\n'), false, `${what}: no newline`);
  return ask;
}

test('Gap 1: laneDialogOwnerAsk names the screen and the lane, and validates for normal/empty/500-char labels', () => {
  const normal = assertValidAsk(laneDialogOwnerAsk({ slug: 'wf-1234', kind: 'login' }), 'normal');
  assert.match(normal, /^Can you clear Claude Code's login screen blocking lane wf-1234\?$/);
  assert.match(assertValidAsk(laneDialogOwnerAsk({ slug: 'wf-1', kind: 'folder_trust_policy_failed' }), 'folder'), /the folder-trust prompt/);
  assert.match(assertValidAsk(laneDialogOwnerAsk({ slug: 'wf-1' }), 'no kind'), /^Can you clear the screen blocking lane wf-1\?$/);
  assert.match(assertValidAsk(laneDialogOwnerAsk(), 'no args'), /^Can you clear the screen blocking lane unknown\?$/);
  assert.match(assertValidAsk(laneDialogOwnerAsk({ slug: '', kind: '' }), 'empty'), /blocking lane unknown\?$/);
  // A hostile label fills the 200-char ceiling exactly — never overflows it.
  assert.equal(assertValidAsk(laneDialogOwnerAsk({ slug: LONG_LABEL, kind: 'settings_trust' }), '500-char').length, ASK_MAX);
  // The how_to_answer offers
  // the EM path only — the owner answers here (the EM's own session) or on the card, and the EM sends
  // the key — never a trip into the lane's own tab to press it there.
  const how = laneDialogOwnerHowToAnswer();
  assert.ok(how.includes('EM') && how.includes('memda_program_lane_key'),
    'the ask and the how_to_answer name the EM path and the key door the EM uses');
  assert.equal(how.includes('lane tab'), false, 'the how_to_answer never sends the owner to the lane tab');
});

test('Gap 1: usageLimitOwnerAsk names the provider and offers the same three ways out as its how_to_answer', () => {
  const normal = assertValidAsk(usageLimitOwnerAsk({ providerId: 'Claude' }), 'normal');
  assert.match(normal, /^Claude hit its usage limit/);
  const how = usageLimitOwnerHowToAnswer();
  for (const phrase of ['reset', 'switch account', 'Resume all']) assert.ok(how.includes(phrase), `how_to_answer names ${phrase}`);
  for (const phrase of ['wait for the reset', 'switch the account', 'press Resume all']) {
    assert.ok(normal.includes(phrase), `the ask offers ${phrase}`);
  }
  assert.match(assertValidAsk(usageLimitOwnerAsk(), 'no args'), /^A provider hit its usage limit/);
  assert.match(assertValidAsk(usageLimitOwnerAsk({ providerId: '' }), 'empty'), /^A provider /);
  assert.equal(assertValidAsk(usageLimitOwnerAsk({ providerId: LONG_LABEL }), '500-char').length, ASK_MAX);
});

test('Gap 1: emHeldOwnerAsk names the lane and the wait, and emHeldOwnerText carries it through', () => {
  const normal = assertValidAsk(emHeldOwnerAsk({ slug: 'wf-9', minutes: 42 }), 'normal');
  assert.match(normal, /^Lane wf-9 has waited 42 min for its EM/);
  assert.match(normal, /clear the hold in the EM tab\?$/);
  assert.match(assertValidAsk(emHeldOwnerAsk(), 'no args'), /^Lane unknown has waited 0 min for its EM/);
  assert.match(assertValidAsk(emHeldOwnerAsk({ slug: '', minutes: Number.NaN }), 'empty'), /^Lane unknown has waited 0 min/);
  assert.equal(assertValidAsk(emHeldOwnerAsk({ slug: LONG_LABEL, minutes: 1e9 }), '500-char').length, ASK_MAX);
  // The producer object carries the SAME string: emHeldOwnerText returns {text, how_to_answer, ask}.
  const out = emHeldOwnerText({ programLabel: 'prog', slug: 'wf-9', minutes: 42 });
  assert.equal(out.ask, normal);
  assert.equal(validateAsk(out.ask).ok, true);
  assert.ok(out.how_to_answer.includes('EM tab'), 'ask and how_to_answer describe one decision');
});

test('Gap 1: the migration ask offers keep / one lane / remove and validates with and without the TL ask', () => {
  const noTl = assertValidAsk(migrateRules.buildQuestion({ proposals: [{ text: 'x' }], tl_ask: null }).ask, 'no TL');
  assert.match(noTl, /^Should your 1 stored staffing word set become routing rules/);
  for (const phrase of ['keep', 'one lane', 'remove']) assert.ok(noTl.includes(phrase), `the ask offers ${phrase}`);
  const withTl = assertValidAsk(migrateRules.buildQuestion({ proposals: [{}, {}], tl_ask: { text: 'y' } }).ask, 'TL');
  assert.match(withTl, /2 stored staffing word sets/);
  assert.ok(withTl.includes('which model should the TL default to'), 'the TL ask names its own decision');
  assert.ok(migrateRules.HOW_TO_ANSWER.includes('one lane') && migrateRules.HOW_TO_ANSWER.includes('remove'),
    'the ask offers the same choices the how_to_answer spells out');
  assert.match(assertValidAsk(migrateRules.buildQuestion({ proposals: [], tl_ask: null }).ask, 'none'), /0 stored staffing word sets/);
  assert.match(assertValidAsk(migrateRules.buildQuestion({ proposals: new Array(500).fill({}), tl_ask: null }).ask, '500 proposals'), /500 stored staffing word sets/);
  assert.match(assertValidAsk(migrateRules.buildQuestion().ask, 'no args'), /^Should your 0 stored staffing word sets/);
});

// ── The DELIVERED answer persists on the question
// row while the row stays `open` (the asker closes it), and every read the cards use returns it.
test('recordAnswer stores the delivered answer on an OPEN row, replaceable, until close', async () => {
  const w = oqWorld();
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const id = opened.question.id;

  // No answer yet: the summary row carries no answerText (byte-identical to before this round).
  let summary = w.questions.openSummary(OQ_SESSION);
  assert.equal(summary.length, 1);
  assert.equal(summary[0].answerText, '', 'an unanswered row has no answerText');

  // The delivered answer is recorded; the row STAYS open.
  const first = await w.questions.recordAnswer({ id, answerText: 'go ahead', answeredVia: 'phone', answeredAtMs: T0 + 5000 });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.changed, true);
  const row = w.rows()[0];
  assert.equal(row.answer_text, 'go ahead');
  assert.equal(row.answered_at_ms, T0 + 5000);
  assert.equal(row.answered_via, 'phone');
  assert.equal(row.state, 'open', 'the asker closes the question — recordAnswer never does');

  // openSummary — the read lib/owner-asks.js#questionAsks builds the cards from — carries it.
  summary = w.questions.openSummary(OQ_SESSION);
  assert.equal(summary[0].answerText, 'go ahead');
  assert.equal(summary[0].answeredAt, T0 + 5000);
  assert.equal(summary[0].answeredVia, 'phone');

  // A SECOND send REPLACES the stored answer and still shows.
  const second = await w.questions.recordAnswer({ id, answerText: 'changed my mind', answeredVia: 'desktop', answeredAtMs: T0 + 9000 });
  assert.equal(second.ok, true, JSON.stringify(second));
  summary = w.questions.openSummary(OQ_SESSION);
  assert.equal(summary[0].answerText, 'changed my mind');
  assert.equal(summary[0].answeredVia, 'desktop');
  assert.equal(w.rows().length, 1, 'a replacement never adds a second row');

  // A row that is no longer open refuses the record (`not_open`) and the card is gone after the close.
  const withdrawn = await w.questions.close({ callerSessionId: OQ_SESSION, id, state: 'withdrawn', reason: 'no longer relevant at all' });
  assert.equal(withdrawn.ok, true, JSON.stringify(withdrawn));
  const late = await w.questions.recordAnswer({ id, answerText: 'too late', answeredVia: 'phone' });
  assert.equal(late.ok, false, JSON.stringify(late));
  assert.equal(late.changed, false);
  assert.equal(w.questions.openSummary(OQ_SESSION).length, 0, 'the card is gone after the asker closes');
  assert.equal(w.rows()[0].answer_text, 'changed my mind', 'the close leaves the last stored answer untouched');
});

// ── Correction: the delivery must name BOTH the ask and the session it reached.
// A send to session X carrying Y's ask id is refused (`wrong_session`) — Y's card never learns of an
// answer its asker did not receive — while the send itself stands.
test('a send to another session never records an answer on this asker’s row', async () => {
  const w = oqWorld();
  const opened = await w.questions.open({ ask: OQ_ASK, askerSessionId: OQ_SESSION, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const id = opened.question.id;

  const wrong = await w.questions.recordAnswer({ id, sessionId: 'sess-someone-else', answerText: 'not yours', answeredVia: 'desktop', answeredAtMs: T0 + 5000 });
  assert.equal(wrong.ok, false, JSON.stringify(wrong));
  assert.equal(wrong.changed, false);
  assert.equal(wrong.code, 'wrong_session');
  assert.equal(w.rows()[0].answer_text, '', 'a send to another session stores nothing on this row');
  assert.equal(w.rows()[0].answered_at_ms, null);
  assert.equal(w.rows()[0].answered_via, '');
  assert.equal(w.questions.openSummary(OQ_SESSION)[0].answerText, '', 'and the card’s own read stays empty');

  // The very same row, addressed to the session the text actually went to, records normally.
  const right = await w.questions.recordAnswer({ id, sessionId: OQ_SESSION, answerText: 'go ahead', answeredVia: 'desktop', answeredAtMs: T0 + 6000 });
  assert.equal(right.ok, true, JSON.stringify(right));
  assert.equal(right.changed, true);
  assert.equal(w.rows()[0].answer_text, 'go ahead');
  assert.equal(w.rows()[0].answered_via, 'desktop');
  assert.equal(w.questions.openSummary(OQ_SESSION)[0].answerText, 'go ahead');
});

test('recordAnswer on an unknown id is a plain not_open refusal, never a throw', async () => {
  const w = oqWorld();
  const missing = await w.questions.recordAnswer({ id: 'oq_00000000deadbeef', answerText: 'x', answeredVia: 'phone' });
  assert.equal(missing.ok, false);
  assert.equal(missing.changed, false);
  assert.equal(missing.code, 'not_open');
  const empty = await w.questions.recordAnswer({ id: '', answerText: 'x' });
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'invalid_request');
});
