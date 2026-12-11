'use strict';

// @test-inputs: ../lib/program/ruling-open-items.js ../lib/program/rulings.js ../lib/program/followups.js ../lib/program/owner-questions.js ../lib/program/followups-flag.js ../lib/program/watchdog.js ../lib/storage/program-store.js ../lib/storage/program-followup-store.js ../lib/storage/program-owner-question-store.js ../lib/program/store-read.js

// THE RULING
// OPEN-ITEMS PUSH. After a ruling is filed, CTM tells the EM of every program in the fan-out set what is
// open there — every open follow-up, every open owner question and every `open`/`escalated` lane
// question — one `attention` row per program, at most 20 item lines then "and N more", and NOTHING when
// the list is empty. Each listed follow-up records the ruling id in `rulings_listed_json`.
//
// Tier: unit. In-memory better-sqlite3 only, driven through the REAL stores (lib/storage/program-store.js
// + the v97 follow-up/owner-question stores) — never a real DB, the data dir, a port or a child process.
// The program-event WRITER is spied (the watchdog's own writer is integration-tested elsewhere), so the
// row this module builds is asserted field by field. The flag is set inside a body with a `finally`
// restore, never at module level.

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createFollowups } = require('../lib/program/followups');
const { createOwnerQuestions } = require('../lib/program/owner-questions');
const { createRulings } = require('../lib/program/rulings');
const {
  createRulingOpenItems, RULING_OPEN_ITEMS_NEXT_STEP,
} = require('../lib/program/ruling-open-items');
const { enqueueProgramEvent } = require('../lib/program/watchdog');

const AT_MS = Date.parse('2026-12-05T10:00:00.000Z');
const AT = new Date(AT_MS).toISOString();
const PROGRAM_ID = 'prog-ruling-sweep';
const EM_SESSION = 'sess-em-ruling-sweep';

const OPEN_DBS = [];
after(() => {
  for (const db of OPEN_DBS) db.close();
});

/** Set the flag for ONE body, restore after. AWAITED (never `return fn()`). */
async function withFlag(value, fn) {
  const saved = process.env.CTM_PROGRAM_FOLLOWUPS;
  if (value === undefined) delete process.env.CTM_PROGRAM_FOLLOWUPS;
  else process.env.CTM_PROGRAM_FOLLOWUPS = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_PROGRAM_FOLLOWUPS;
    else process.env.CTM_PROGRAM_FOLLOWUPS = saved;
  }
}

/**
 * One program with an EM, a follow-up record, an owner-question record and a set of open lane questions.
 * The lane questions are handed in as a plain array: the real SQL reader lives in
 * lib/api/programs/parts/03-register.js and is exercised by the wiring test, so here the sweep only
 * needs the shape it reads.
 */
function world({ laneQuestions = [] } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-ruling-sweep', title: 'Ruling Sweep', emCtmSessionId: EM_SESSION, charterJson: '{}', createdAt: AT,
  }).id;
  mutate('programMemberUpsert', { ctmSessionId: EM_SESSION, programId, role: 'em', ticketId: null, joinedAt: AT });

  let questionsRef = null;
  const followups = createFollowups({
    store: mutate, now: () => AT_MS,
    ownerQuestions: () => questionsRef,
    laneQuestionsFor: async () => laneQuestions,
  });
  const questions = createOwnerQuestions({ store: mutate, db: () => db, nowMs: () => AT_MS });
  questionsRef = questions;

  const calls = [];
  const spy = async (s, pid, target, kind, payload, at) => {
    calls.push({ store: s, programId: pid, target, kind, payload, at });
    // The real writer refuses a missing target; the sweep must never be the reason a row is dropped, so
    // mirror that shape only for the programs the sweep is expected to reach.
    return target ? calls.length : null;
  };

  const sweep = createRulingOpenItems({
    store: mutate,
    enqueueProgramEvent: spy,
    emTargetFor: () => EM_SESSION,
    followups,
    now: () => AT_MS,
    log: { error: () => {} },
  });
  return { db, store, mutate, programId, followups, questions, sweep, calls, laneQuestions };
}

async function openFollowup(w, text = 'push the design branch to main', over = {}) {
  const res = await w.followups.add({ programId: w.programId, sourceKind: 'em', kind: 'implement', text, ...over });
  assert.equal(res.ok, true, `follow-up add should succeed: ${JSON.stringify(res)}`);
  return res;
}

async function openQuestion(w, over = {}) {
  const res = await w.questions.open({
    askerSessionId: EM_SESSION, programId: w.programId,
    ask: 'Shall I push the branch to main?',
    question: 'The branch is ready; pushing to main is the last step.',
    howToAnswer: 'Say go, or say what to change.',
    ...over,
  });
  assert.equal(res.ok, true, `question open should succeed: ${JSON.stringify(res)}`);
  return res;
}

// =============================================================================================
// ONE attention row per program, the payload, at most 20 lines plus "and N more"
// =============================================================================================

test('one run lists every open item, newest first, with the id/reason/next_step', async () => {
  await withFlag('1', async () => {
    const w = world({
      laneQuestions: [{ id: 'q_lane1', question: 'which branch do I push?', asked_at: new Date(AT_MS - 3600e3).toISOString(), lane_slug: 'lane-design' }],
    });
    const fu = await openFollowup(w, 'push the design branch to main');
    const oq = await openQuestion(w);

    const out = await w.sweep.notify({ rulingId: 'rul_1', version: 3, programIds: [w.programId] });
    assert.deepEqual(out, { sent: 1 });

    assert.equal(w.calls.length, 1, 'one program ⇒ exactly one row');
    const row = w.calls[0];
    assert.equal(row.programId, w.programId);
    assert.equal(row.target, EM_SESSION, 'the program EM is the addressee');
    assert.equal(row.kind, 'attention');
    assert.equal(row.at, AT_MS, 'stamped from the injected clock');
    assert.equal(row.payload.id, `ruling_open_items:rul_1:${w.programId}`);
    assert.equal(row.payload.reason, 'ruling_open_items');
    assert.equal(row.payload.next_step, RULING_OPEN_ITEMS_NEXT_STEP);
    assert.equal(row.payload.ruling_id, 'rul_1');
    assert.match(row.payload.detail, /^Ruling rul_1 \(v3\) was added\. Open items it may settle:\n/);
    // Three classes, newest first, each in its line shape.
    assert.deepEqual(row.payload.items.map((i) => i.type).sort(), ['followup', 'lane_question', 'owner_question']);
    assert.match(row.payload.detail, new RegExp(`- ${fu.id} \\[implement\\] push the design branch to main`));
    assert.match(row.payload.detail, new RegExp(`- ${oq.question.id} Shall I push the branch to main\\?`));
    assert.match(row.payload.detail, /- q_lane1 lane lane-design: which branch do I push\?/);
  });
});

test('only the newest 20 items are shown, then "and N more", and `items` carries exactly those', async () => {
  await withFlag('1', async () => {
    const w = world();
    for (let i = 0; i < 25; i += 1) {
      // Distinct text, oldest first by insertion order; the sweep sorts newest-first and keeps the 20 newest.
      await openFollowup(w, `follow-up number ${String(i).padStart(2, '0')} to push`);
    }
    const out = await w.sweep.notify({ rulingId: 'rul_2', version: 1, programIds: [w.programId] });
    assert.deepEqual(out, { sent: 1 });
    const { payload } = w.calls[0];
    assert.equal(payload.items.length, 20, 'the payload names exactly the 20 shown');
    assert.equal((payload.detail.match(/^- fu_/gm) || []).length, 20, '20 item lines');
    assert.match(payload.detail, /\nand 5 more$/, 'the overflow is one "and N more" line');
  });
});

// =============================================================================================
// Nothing is enqueued when the list is empty
// =============================================================================================

test('a program with nothing open produces no row at all', async () => {
  await withFlag('1', async () => {
    const w = world();
    const out = await w.sweep.notify({ rulingId: 'rul_3', version: 1, programIds: [w.programId] });
    assert.deepEqual(out, { sent: 0 });
    assert.equal(w.calls.length, 0, 'an empty list sends nothing');
  });
});

test('a settled follow-up and a closed question are no longer listed', async () => {
  await withFlag('1', async () => {
    const w = world();
    const fu = await openFollowup(w);
    const oq = await openQuestion(w);
    await w.followups.settle({ programId: w.programId, id: fu.id, state: 'waived', note: 'no longer needed at all' });
    await w.questions.close({ callerSessionId: EM_SESSION, id: oq.question.id, state: 'withdrawn', reason: 'the moment passed for it' });

    const out = await w.sweep.notify({ rulingId: 'rul_4', version: 1, programIds: [w.programId] });
    assert.deepEqual(out, { sent: 0 });
    assert.equal(w.calls.length, 0);
  });
});

// =============================================================================================
// Every listed follow-up records the ruling id (idempotent)
// =============================================================================================

test('each listed follow-up gains the ruling id in rulings_listed_json, exactly once', async () => {
  await withFlag('1', async () => {
    const w = world();
    const a = await openFollowup(w, 'first open item to settle');
    const b = await openFollowup(w, 'second open item to settle');

    await w.sweep.notify({ rulingId: 'rul_5', version: 1, programIds: [w.programId] });
    assert.deepEqual(JSON.parse((await w.followups.get({ id: a.id })).rulings_listed_json), ['rul_5']);
    assert.deepEqual(JSON.parse((await w.followups.get({ id: b.id })).rulings_listed_json), ['rul_5']);

    // A second sweep of the SAME ruling is idempotent; a different ruling appends.
    await w.sweep.notify({ rulingId: 'rul_5', version: 1, programIds: [w.programId] });
    assert.deepEqual(JSON.parse((await w.followups.get({ id: a.id })).rulings_listed_json), ['rul_5']);
    await w.sweep.notify({ rulingId: 'rul_6', version: 2, programIds: [w.programId] });
    assert.deepEqual(JSON.parse((await w.followups.get({ id: a.id })).rulings_listed_json), ['rul_5', 'rul_6']);
  });
});

test('a follow-up beyond the 20-line cap is NOT recorded (only the listed ones count)', async () => {
  await withFlag('1', async () => {
    const w = world();
    const ids = [];
    for (let i = 0; i < 21; i += 1) ids.push((await openFollowup(w, `item ${String(i).padStart(2, '0')} to push now`)).id);
    await w.sweep.notify({ rulingId: 'rul_7', version: 1, programIds: [w.programId] });
    const listed = [];
    for (const id of ids) {
      const row = await w.followups.get({ id });
      if (row.rulings_listed_json) listed.push(id);
    }
    assert.equal(listed.length, 20, 'the 20 shown are recorded; the overflow is not');
  });
});

// =============================================================================================
// With the flag off nothing is enqueued; the record still works
// =============================================================================================

test('CTM_PROGRAM_FOLLOWUPS=0 enqueues nothing and records no ruling', async () => {
  const w = world();
  const fu = await openFollowup(w);
  await withFlag('0', async () => {
    const out = await w.sweep.notify({ rulingId: 'rul_8', version: 1, programIds: [w.programId] });
    assert.deepEqual(out, { sent: 0, skipped: 'flag_off' });
    assert.equal(w.calls.length, 0);
    assert.equal((await w.followups.get({ id: fu.id })).rulings_listed_json, null, 'no bookkeeping write either');
  });
});

// =============================================================================================
// Failure is reported, never thrown — one bad program does not stop the others
// =============================================================================================

test('a failing program is reported and the rest of the fan-out still runs', async () => {
  await withFlag('1', async () => {
    const w = world();
    await openFollowup(w);
    let seen = 0;
    const sweep = createRulingOpenItems({
      store: w.mutate,
      enqueueProgramEvent: async () => { seen += 1; throw new Error('writer down'); },
      emTargetFor: () => EM_SESSION,
      followups: w.followups,
      now: () => AT_MS,
      log: { error: () => {} },
    });
    const out = await sweep.notify({ rulingId: 'rul_9', version: 1, programIds: [w.programId, w.programId] });
    assert.deepEqual(out, { sent: 0 }, 'a throw is swallowed, never propagated');
    assert.equal(seen, 2, 'every program was still attempted');
  });
});

// =============================================================================================
// The wiring: addRuling fans the sweep out through the REAL writer
// =============================================================================================

test('addRuling runs the sweep after the fan-out, through the watchdog writer', async () => {
  await withFlag('1', async () => {
    const w = world();
    await openFollowup(w, 'push the release branch to origin');
    const rulings = createRulings({
      store: w.mutate,
      db: () => w.db,
      router: null,
      now: () => AT_MS,
      openItemsFor: () => createRulingOpenItems({
        store: w.mutate,
        enqueueProgramEvent,
        emTargetFor: () => EM_SESSION,
        followups: w.followups,
        now: () => AT_MS,
        log: { error: () => {} },
      }),
    });
    const added = await rulings.addRuling({ scope: 'program', programId: w.programId, textVerbatim: 'The branch may be pushed to origin.' });
    assert.ok(added.id, 'the ruling was stored');

    const rows = w.db.prepare("SELECT * FROM program_events WHERE kind = 'attention'").all();
    const sweepRow = rows.find((row) => String(row.payload_json).includes('ruling_open_items'));
    assert.ok(sweepRow, 'the sweep enqueued one attention row through the real writer');
    const payload = JSON.parse(sweepRow.payload_json);
    assert.equal(payload.id, `ruling_open_items:${added.id}:${w.programId}`);
    assert.equal(payload.reason, 'ruling_open_items');
    assert.equal(String(sweepRow.target_ctm_session_id), EM_SESSION);
  });
});
